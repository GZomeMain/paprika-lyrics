import copy
import json
import os
import shutil
import tempfile
import threading
import time
from pathlib import Path
from config import (
    CACHE_FILE,
    CACHE_TTL_SECONDS,
    DEFAULT_CACHE_TTL_SECONDS,
    LYRICS_CACHE_FILE,
    MAX_CACHE_TTL_SECONDS,
    USER_STATE_FILE,
    clamp_cache_ttl,
)

# Re-clamp CACHE_TTL_SECONDS at storage module level to ensure Section 7 compliance
CACHE_TTL_SECONDS = clamp_cache_ttl(CACHE_TTL_SECONDS)

_STATE_KEYS = ("latency_ms", "window", "ttml", "settings", "customization")
_CACHE_KEYS = ("tracks", "lyrics")


def _default_state() -> dict:
    return {
        "latency_ms": {},
        "window": {},
        # Local TTML library: the index of the files on disk and the user's
        # per-track choice of file. Kept apart from `lyrics` because a local
        # file is authoritative and re-read from disk, never cached.
        "ttml": {"files": {}, "bindings": {}},
        "settings": {},
        "customization": {"state": {}, "presets": {}, "active_preset_id": "default"},
    }


def _default_cache() -> dict:
    return {
        "tracks": {},
        "lyrics": {},
    }


def _backup_corrupt_file(path: Path) -> Path | None:
    """Copies a corrupt file to `<filename>.corrupt.bak` before resetting it."""
    backup_path = path.with_name(f"{path.name}.corrupt.bak")
    try:
        shutil.copy2(path, backup_path)
        return backup_path
    except Exception as exc:
        print(f"⚠️ [Storage] Failed to back up corrupt file {path}: {exc}")
        return None


class CacheManager:
    """
    Thread-safe storage facade separating durable user state (`user_state.json`)
    from disposable network caches (`lyrics_cache.json`), with debounced atomic
    disk persistence and automatic one-time migration from legacy `spotify_cache.json`.

    Lock ordering invariant: whenever both locks are needed, `_io_lock` is
    ALWAYS acquired before `_lock`. Nothing acquires `_io_lock` while holding `_lock`.
    """

    MAX_LYRICS_ENTRIES = 250      # Rich syllable timing trees (~1-2MB total)
    MAX_TRACK_ENTRIES = 800       # Spotify ID string mappings
    MAX_LATENCY_ENTRIES = 800     # Track latency offsets
    MAX_TTML_BINDINGS = 500       # Track -> local TTML file choices

    def __init__(
        self,
        filepath: Path | None = None,
        *,
        state_filepath: Path | None = None,
        cache_filepath: Path | None = None,
        legacy_filepath: Path | None = None,
    ):
        if filepath is not None:
            resolved_state = Path(state_filepath) if state_filepath is not None else Path(filepath)
            resolved_cache = (
                Path(cache_filepath)
                if cache_filepath is not None
                else resolved_state.with_name(f"{resolved_state.stem}.lyrics_cache.json")
            )
            resolved_legacy = Path(legacy_filepath) if legacy_filepath is not None else None
        else:
            resolved_state = Path(state_filepath) if state_filepath is not None else USER_STATE_FILE
            resolved_cache = Path(cache_filepath) if cache_filepath is not None else LYRICS_CACHE_FILE
            resolved_legacy = Path(legacy_filepath) if legacy_filepath is not None else CACHE_FILE

        self.state_filepath: Path = resolved_state
        self.cache_filepath: Path = resolved_cache
        self.legacy_filepath: Path | None = resolved_legacy
        # Backward-compatible attribute pointing at durable user state.
        self.filepath: Path = self.state_filepath

        self._lock = threading.RLock()
        self._io_lock = threading.Lock()
        self._save_timer: threading.Timer | None = None
        self._cache_save_timer: threading.Timer | None = None

        self._state_gen = 0
        self._state_flushed_gen = 0
        self._cache_gen = 0
        self._cache_flushed_gen = 0

        # NOTE: expiry is pruned lazily (on access and at flush time). Pruning here
        # would turn a plain `import storage` into a cache-file rewrite.
        self._state_data: dict = _default_state()
        self._cache_data: dict = _default_cache()
        self._init_stores()

    def _init_stores(self):
        migrated = False
        if (
            not self.state_filepath.exists()
            and self.legacy_filepath is not None
            and self.legacy_filepath.exists()
        ):
            migrated = self._migrate_from_legacy(self.legacy_filepath)

        if not migrated:
            self._state_data = self._load_state(self.state_filepath)
            self._cache_data = self._load_cache(self.cache_filepath)

    def _migrate_from_legacy(self, legacy_path: Path) -> bool:
        """
        One-time non-destructive migration from legacy `spotify_cache.json`.
        Leaves the legacy file untouched on disk. Never raises at import time
        if the directory is read-only.
        """
        try:
            with open(legacy_path, "r", encoding="utf-8") as f:
                legacy = json.load(f)
            if not isinstance(legacy, dict):
                raise ValueError(f"Expected JSON object in legacy cache, got {type(legacy).__name__}")
        except Exception as exc:
            backup = _backup_corrupt_file(legacy_path)
            suffix = f" (backed up to {backup})" if backup else ""
            print(f"⚠️ [Storage] Failed to read legacy cache for migration{suffix}: {exc}")
            return False

        state = _default_state()
        for key in _STATE_KEYS:
            if key in legacy:
                val = legacy[key]
                if isinstance(val, dict):
                    state[key] = copy.deepcopy(val)
                elif key in ("latency_ms", "window", "ttml", "settings", "customization"):
                    # Preserve non-dict values for callers/tests that handle them, or
                    # keep dict defaults for nested structures.
                    state[key] = copy.deepcopy(val) if key == "window" else {}
        if isinstance(state.get("ttml"), dict):
            state["ttml"].setdefault("files", {})
            state["ttml"].setdefault("bindings", {})
        if isinstance(state.get("customization"), dict):
            state["customization"].setdefault("state", {})
            state["customization"].setdefault("presets", {})
            state["customization"].setdefault("active_preset_id", "default")

        cache = _default_cache()
        if isinstance(legacy.get("tracks"), dict):
            cache["tracks"] = copy.deepcopy(legacy["tracks"])
        if isinstance(legacy.get("lyrics"), dict):
            cache["lyrics"] = copy.deepcopy(legacy["lyrics"])
            self._prune_expired_lyrics(cache)

        self._state_data = state

        if self.cache_filepath.exists():
            self._cache_data = self._load_cache(self.cache_filepath)
        else:
            self._cache_data = cache

        try:
            state_raw = json.dumps(self._state_data, separators=(",", ":"))
            self._save_atomic(self.state_filepath, state_raw)
        except Exception as exc:
            # Guardrail: read-only dir at import time warns instead of crashing.
            print(f"⚠️ [Storage] Migration write for user state failed: {exc}")
            self._state_gen += 1

        if not self.cache_filepath.exists():
            try:
                cache_raw = json.dumps(self._cache_data, separators=(",", ":"))
                self._save_atomic(self.cache_filepath, cache_raw)
            except Exception as exc:
                print(f"⚠️ [Storage] Migration write for lyrics cache failed: {exc}")
                self._cache_gen += 1

        return True

    def _load_state(self, path: Path) -> dict:
        default_state = _default_state()
        if not path.exists():
            return default_state
        try:
            with open(path, "r", encoding="utf-8") as f:
                data = json.load(f)
            if not isinstance(data, dict):
                raise ValueError(f"Expected JSON object in user state, got {type(data).__name__}")
            for k, v in default_state.items():
                data.setdefault(k, copy.deepcopy(v))
            return data
        except Exception as exc:
            backup = _backup_corrupt_file(path)
            suffix = f" (backed up to {backup})" if backup else ""
            print(f"⚠️ [Storage] Failed to read user state, reinitializing{suffix}: {exc}")
            return default_state

    def _load_cache(self, path: Path) -> dict:
        default_cache = _default_cache()
        if not path.exists():
            return default_cache
        try:
            with open(path, "r", encoding="utf-8") as f:
                data = json.load(f)
            if not isinstance(data, dict):
                raise ValueError(f"Expected JSON object in lyrics cache, got {type(data).__name__}")
            for k, v in default_cache.items():
                data.setdefault(k, copy.deepcopy(v))
            return data
        except Exception as exc:
            print(f"⚠️ [Storage] Failed to read lyrics cache, reinitializing: {exc}")
            return default_cache

    def _save_atomic(self, target_path: Path, raw_json: str):
        """
        Atomic write: writes UTF-8 to a unique temp file in the same directory,
        flushes & fsyncs, closes the handle (required before os.replace on Windows),
        then atomically replaces `target_path`. Re-raises on failure so callers
        like `flush_sync()` accurately report errors.
        """
        tmp_path: Path | None = None
        try:
            target_path.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(
                mode="w",
                encoding="utf-8",
                dir=target_path.parent,
                prefix=f".{target_path.stem}.",
                suffix=".tmp",
                delete=False,
            ) as f:
                tmp_path = Path(f.name)
                f.write(raw_json)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp_path, target_path)
        except Exception:
            if tmp_path is not None:
                try:
                    tmp_path.unlink(missing_ok=True)
                except Exception:
                    pass
            raise

    def _schedule_save(self, delay: float = 0.5):
        """Debounces durable user-state disk writes."""
        self._state_gen += 1
        if self._save_timer:
            self._save_timer.cancel()
        self._save_timer = threading.Timer(delay, self._flush_state_safe)
        self._save_timer.daemon = True
        self._save_timer.start()

    def _schedule_cache_save(self, delay: float = 0.5):
        """Debounces disposable lyrics-cache disk writes."""
        self._cache_gen += 1
        if self._cache_save_timer:
            self._cache_save_timer.cancel()
        self._cache_save_timer = threading.Timer(delay, self._flush_cache_safe)
        self._cache_save_timer.daemon = True
        self._cache_save_timer.start()

    def _flush_state_safe(self):
        try:
            self._flush_state()
        except Exception as exc:
            print(f"⚠️ [Storage] User state flush failed: {exc}")

    def _flush_cache_safe(self):
        try:
            self._flush_cache()
        except Exception as exc:
            print(f"⚠️ [Storage] Lyrics cache flush failed: {exc}")

    def _flush_state(self):
        with self._io_lock:
            with self._lock:
                if self._save_timer:
                    self._save_timer.cancel()
                    self._save_timer = None
                gen = self._state_gen
                if gen == self._state_flushed_gen:
                    return
                raw_json = json.dumps(self._state_data, separators=(",", ":"))
            self._save_atomic(self.state_filepath, raw_json)
            with self._lock:
                self._state_flushed_gen = max(self._state_flushed_gen, gen)

    def _flush_cache(self):
        with self._io_lock:
            with self._lock:
                if self._cache_save_timer:
                    self._cache_save_timer.cancel()
                    self._cache_save_timer = None
                gen = self._cache_gen
                if gen == self._cache_flushed_gen:
                    return
                # Drop anything that aged out while the app was running.
                self._prune_expired_lyrics(self._cache_data)
                raw_json = json.dumps(self._cache_data, separators=(",", ":"))
            self._save_atomic(self.cache_filepath, raw_json)
            with self._lock:
                self._cache_flushed_gen = max(self._cache_flushed_gen, gen)

    def flush(self):
        """Explicitly flushes dirty in-memory stores to disk immediately (thread-safe)."""
        with self._io_lock:
            with self._lock:
                if self._save_timer:
                    self._save_timer.cancel()
                    self._save_timer = None
                if self._cache_save_timer:
                    self._cache_save_timer.cancel()
                    self._cache_save_timer = None

                state_gen = self._state_gen
                cache_gen = self._cache_gen

                state_raw = None
                if state_gen != self._state_flushed_gen:
                    state_raw = json.dumps(self._state_data, separators=(",", ":"))

                cache_raw = None
                if cache_gen != self._cache_flushed_gen:
                    self._prune_expired_lyrics(self._cache_data)
                    cache_raw = json.dumps(self._cache_data, separators=(",", ":"))

            if state_raw is not None:
                self._save_atomic(self.state_filepath, state_raw)
                with self._lock:
                    self._state_flushed_gen = max(self._state_flushed_gen, state_gen)

            if cache_raw is not None:
                self._save_atomic(self.cache_filepath, cache_raw)
                with self._lock:
                    self._cache_flushed_gen = max(self._cache_flushed_gen, cache_gen)

    def flush_sync(self) -> bool:
        """
        Flush for process shutdown, and the one call that cannot be debounced.

        Cancels pending timers for both durable user state and disposable cache
        and writes immediately. Returns whether the write succeeded without raising.
        """
        try:
            self.flush()
            return True
        except Exception as exc:
            print(f"⚠️ [Storage] Final cache flush failed: {exc}")
            return False

    def clear_lyrics_cache(self) -> dict:
        """
        Clears only disposable network caches (`tracks`, `lyrics`) and flushes
        `lyrics_cache.json` immediately. Durable user state (`user_state.json`)
        is never touched.

        Acquires `_io_lock` before `_lock` to preserve global lock ordering and
        avoid deadlocks with concurrent flushes.
        """
        with self._io_lock:
            with self._lock:
                if self._cache_save_timer:
                    self._cache_save_timer.cancel()
                    self._cache_save_timer = None
                cleared_tracks = len(self._cache_data.get("tracks") or {})
                cleared_lyrics = len(self._cache_data.get("lyrics") or {})
                self._cache_data = _default_cache()
                self._cache_gen += 1
                gen = self._cache_gen
                raw_json = json.dumps(self._cache_data, separators=(",", ":"))
            self._save_atomic(self.cache_filepath, raw_json)
            with self._lock:
                self._cache_flushed_gen = max(self._cache_flushed_gen, gen)
        return {
            "cleared_tracks": cleared_tracks,
            "cleared_lyrics": cleared_lyrics,
        }

    # =========================================================================
    # Track ID Resolution Cache (Bounded LRU — Disposable)
    # =========================================================================
    def get_track(self, cache_key: str) -> str | None:
        with self._lock:
            tracks = self._cache_data["tracks"]
            if cache_key in tracks:
                # Mark as recently used by moving to end
                val = tracks.pop(cache_key)
                tracks[cache_key] = val
                return val
            return None

    def set_track(self, cache_key: str, track_id: str):
        with self._lock:
            tracks = self._cache_data["tracks"]
            if cache_key in tracks:
                del tracks[cache_key]
            elif len(tracks) >= self.MAX_TRACK_ENTRIES:
                # Evict oldest entry
                oldest = next(iter(tracks))
                del tracks[oldest]

            tracks[cache_key] = track_id
            self._schedule_cache_save()

    # =========================================================================
    # Synced Lyrics Cache (Bounded LRU + TTL — Disposable)
    # =========================================================================
    def _is_expired(self, payload: dict, max_age_s: int | None = None) -> bool:
        """
        A lyric payload is stale when it predates the configured TTL or the 30-day hard cap.
        Enforces Section 7: any lyric older than min(CACHE_TTL_SECONDS, 30*86400)
        is strictly treated as expired and evicted. No caching can be unbounded or set to 0.
        """
        raw_ttl = CACHE_TTL_SECONDS if max_age_s is None else max_age_s
        effective_ttl = clamp_cache_ttl(raw_ttl)
        effective_ttl = min(effective_ttl, MAX_CACHE_TTL_SECONDS)

        saved_at = payload.get("saved_at")
        if not isinstance(saved_at, (int, float)):
            # Legacy entries (pre-TTL) are treated as expired so they get refreshed once.
            return True
        return (time.time() - saved_at) > effective_ttl

    def _prune_expired_lyrics(self, data: dict) -> bool:
        """Drops every expired lyric entry. Returns True if anything was removed."""
        lyrics_map = data.get("lyrics")
        if not isinstance(lyrics_map, dict) or not lyrics_map:
            return False
        stale = [k for k, v in lyrics_map.items() if not isinstance(v, dict) or self._is_expired(v)]
        for k in stale:
            del lyrics_map[k]
        return bool(stale)

    def get_lyrics(self, cache_key: str, required_version: int, max_age_s: int | None = None) -> dict | None:
        with self._lock:
            lyrics_map = self._cache_data["lyrics"]
            payload = lyrics_map.get(cache_key)
            if not payload:
                return None
            if payload.get("parser_version") != required_version or self._is_expired(payload, max_age_s):
                # Version bump or expiry: evict so a fresh copy is fetched.
                del lyrics_map[cache_key]
                self._schedule_cache_save()
                return None
            # Refresh LRU positioning
            val = lyrics_map.pop(cache_key)
            lyrics_map[cache_key] = val
            return val

    def set_lyrics(self, cache_key: str, payload: dict):
        with self._lock:
            lyrics_map = self._cache_data["lyrics"]
            payload = dict(payload)
            payload["saved_at"] = time.time()
            if cache_key in lyrics_map:
                del lyrics_map[cache_key]
            elif len(lyrics_map) >= self.MAX_LYRICS_ENTRIES:
                oldest = next(iter(lyrics_map))
                del lyrics_map[oldest]

            lyrics_map[cache_key] = payload
            self._schedule_cache_save()

    def update_lyrics_lines(self, cache_key: str, lines: list[dict]) -> bool:
        """
        Updates only the `lines` payload of an existing, unexpired cache entry
        while preserving its original `saved_at` timestamp so enrichment never
        extends the Section 7 TTL cap.
        """
        with self._lock:
            lyrics_map = self._cache_data["lyrics"]
            entry = lyrics_map.get(cache_key)
            if not isinstance(entry, dict) or self._is_expired(entry):
                return False
            updated = dict(entry)
            updated["lines"] = lines
            lyrics_map[cache_key] = updated
            self._schedule_cache_save()
            return True

    def drop_lyrics(self, cache_key: str) -> bool:
        """Evicts one lyric payload. Used when a cached copy fails validation."""
        with self._lock:
            if cache_key in self._cache_data["lyrics"]:
                del self._cache_data["lyrics"][cache_key]
                self._schedule_cache_save()
                return True
            return False

    def scrub_lyrics(self, required_version: int | None = None) -> int:
        """
        Sweeps out lyric payloads the current parser cannot trust: entries from an
        older PARSER_VERSION, anything past its TTL, and malformed entries.
        Returns the number of entries removed.
        """
        with self._lock:
            lyrics_map = self._cache_data.get("lyrics")
            if not isinstance(lyrics_map, dict) or not lyrics_map:
                return 0
            stale = [
                key for key, payload in lyrics_map.items()
                if not isinstance(payload, dict)
                or (required_version is not None
                    and payload.get("parser_version") != required_version)
                or self._is_expired(payload)
            ]
            for key in stale:
                del lyrics_map[key]
            if stale:
                self._schedule_cache_save()
            return len(stale)

    # =========================================================================
    # Latency Offset Store (Durable)
    # =========================================================================
    def get_latency(self, track_key: str, default_ms: int) -> int:
        with self._lock:
            return self._state_data["latency_ms"].get(track_key, default_ms)

    def set_latency(self, track_key: str, offset_ms: int):
        with self._lock:
            latencies = self._state_data["latency_ms"]
            clamped = max(-3000, min(3000, int(offset_ms)))
            if track_key in latencies:
                del latencies[track_key]
            elif len(latencies) >= self.MAX_LATENCY_ENTRIES:
                oldest = next(iter(latencies))
                del latencies[oldest]

            latencies[track_key] = clamped
            self._schedule_save(delay=0.4)

    # =========================================================================
    # Local TTML Library (index + per-track bindings — Durable)
    # =========================================================================
    def _ttml(self) -> dict:
        section = self._state_data.get("ttml")
        if not isinstance(section, dict):
            section = {"files": {}, "bindings": {}}
            self._state_data["ttml"] = section
        section.setdefault("files", {})
        section.setdefault("bindings", {})
        return section

    def get_ttml_files(self) -> dict:
        """Copy of the library index (entries are copied too, so callers may
        annotate them for the UI without touching persisted state)."""
        with self._lock:
            files = self._ttml().get("files") or {}
            return {k: dict(v) for k, v in files.items() if isinstance(v, dict)}

    def set_ttml_files(self, files: dict):
        """Replaces the whole index. The library owns it and always writes the
        complete, reconciled set — a merge would let deleted files linger."""
        with self._lock:
            self._ttml()["files"] = {
                k: dict(v) for k, v in (files or {}).items() if isinstance(v, dict)
            }
            self._schedule_save(delay=0.6)

    def drop_ttml_file(self, key: str) -> bool:
        with self._lock:
            files = self._ttml().get("files") or {}
            if key in files:
                del files[key]
                self._schedule_save(delay=0.4)
                return True
            return False

    def ttml_bindings(self) -> dict:
        with self._lock:
            bindings = self._ttml().get("bindings") or {}
            return {
                k: (dict(v) if isinstance(v, dict) else v)
                for k, v in bindings.items()
            }

    def set_ttml_binding(self, track_key: str, file: str, enabled: bool = True):
        """
        Records which local TTML file a track uses.

        `enabled=False` is a real state, not the absence of one: it is how a
        user says "online lyrics for this song" and keeps the auto-match from
        quietly taking the song back on the next launch.
        """
        with self._lock:
            bindings = self._ttml()["bindings"]
            if track_key in bindings:
                del bindings[track_key]
            elif len(bindings) >= self.MAX_TTML_BINDINGS:
                oldest = next(iter(bindings))
                del bindings[oldest]
            bindings[track_key] = {"file": str(file or ""), "enabled": bool(enabled)}
            self._schedule_save(delay=0.4)

    def drop_ttml_binding(self, track_key: str) -> bool:
        with self._lock:
            bindings = self._ttml().get("bindings") or {}
            if track_key in bindings:
                del bindings[track_key]
                self._schedule_save(delay=0.4)
                return True
            return False

    def prune_ttml_bindings(self, valid_files) -> int:
        """Drops bindings whose file is gone. Marker-only (disabled) entries are
        kept: they name no file, and forgetting them would restore a match the
        user explicitly turned off."""
        valid = {str(f) for f in (valid_files or ())}
        with self._lock:
            bindings = self._ttml().get("bindings") or {}
            stale = [
                key for key, value in bindings.items()
                if isinstance(value, dict) and value.get("file") and value["file"] not in valid
            ]
            for key in stale:
                del bindings[key]
            if stale:
                self._schedule_save(delay=0.6)
            return len(stale)

    # =========================================================================
    # Window Geometry Persistence (Durable)
    # =========================================================================
    def get_window_geometry(self) -> dict:
        with self._lock:
            win = self._state_data.get("window")
            return dict(win) if isinstance(win, dict) else {}

    def save_window_size(self, width: int, height: int):
        with self._lock:
            win = self._state_data.setdefault("window", {})
            win["width"] = width
            win["height"] = height
            self._schedule_save(delay=0.6)

    def save_window_position(self, x: int | None, y: int | None):
        with self._lock:
            win = self._state_data.setdefault("window", {})
            if x is not None and y is not None:
                win["x"] = x
                win["y"] = y
                self._schedule_save(delay=0.6)

    def save_mini_size(self, width: int, height: int):
        with self._lock:
            win = self._state_data.setdefault("window", {})
            win["mini"] = {"width": int(width), "height": int(height)}
            self._schedule_save(delay=0.6)

    def get_mini_size(self) -> dict:
        with self._lock:
            win = self._state_data.get("window")
            mini = win.get("mini") if isinstance(win, dict) else None
            return dict(mini) if isinstance(mini, dict) else {}

    # =========================================================================
    # Persistent User Settings (Key-Value — Durable)
    # =========================================================================
    def get_profiles(self) -> dict:
        with self._lock:
            settings = self._state_data.setdefault("settings", {})
            profiles = settings.get("profiles")
            return dict(profiles) if isinstance(profiles, dict) else {}

    def save_profiles(self, profiles: dict):
        with self._lock:
            settings = self._state_data.setdefault("settings", {})
            settings["profiles"] = dict(profiles) if isinstance(profiles, dict) else {}
            self._schedule_save(delay=0.4)

    def get_setting(self, key: str, default=None):
        with self._lock:
            settings = self._state_data.setdefault("settings", {})
            return settings.get(key, default)

    def set_setting(self, key: str, value):
        with self._lock:
            settings = self._state_data.setdefault("settings", {})
            if value is None:
                settings.pop(key, None)
            else:
                settings[key] = value
            self._schedule_save(delay=0.4)

    # =========================================================================
    # Advanced Customization Persistence (Durable)
    # =========================================================================
    def _customization(self) -> dict:
        """Internal helper returning the customization root dict under lock."""
        cust = self._state_data.setdefault("customization", {})
        if not isinstance(cust, dict):
            cust = self._state_data["customization"] = {}
        cust.setdefault("state", {})
        cust.setdefault("presets", {})
        cust.setdefault("active_preset_id", "default")
        return cust

    def get_customization_state(self) -> dict:
        """Returns deep copy of persistent customization state."""
        with self._lock:
            cust = self._customization()
            return copy.deepcopy(cust.get("state") or {})

    def save_customization_state(self, state: dict, active_preset_id: str | None = None):
        """Persists customization state dictionary and optional active preset ID."""
        with self._lock:
            cust = self._customization()
            cust["state"] = copy.deepcopy(state) if isinstance(state, dict) else {}
            if active_preset_id is not None:
                cust["active_preset_id"] = str(active_preset_id)
            self._schedule_save(delay=0.4)

    def get_customization_active_preset(self) -> str:
        """Returns the ID of the currently active preset."""
        with self._lock:
            cust = self._customization()
            return str(cust.get("active_preset_id", "default"))

    def set_customization_active_preset(self, preset_id: str):
        """Updates the currently active preset ID."""
        with self._lock:
            cust = self._customization()
            cust["active_preset_id"] = str(preset_id)
            self._schedule_save(delay=0.4)

    def get_custom_presets(self) -> dict:
        """Returns all user-defined custom presets."""
        with self._lock:
            cust = self._customization()
            return copy.deepcopy(cust.get("presets") or {})

    def get_custom_preset(self, preset_id: str) -> dict | None:
        """Returns a single user-defined custom preset or None."""
        with self._lock:
            cust = self._customization()
            presets = cust.get("presets") or {}
            preset = presets.get(preset_id)
            return copy.deepcopy(preset) if isinstance(preset, dict) else None

    def save_custom_preset(self, preset_id: str, preset_data: dict):
        """Saves or updates a user-defined custom preset."""
        with self._lock:
            cust = self._customization()
            presets = cust.setdefault("presets", {})
            presets[str(preset_id)] = copy.deepcopy(preset_data) if isinstance(preset_data, dict) else {}
            self._schedule_save(delay=0.4)

    def delete_custom_preset(self, preset_id: str) -> bool:
        """Deletes a user-defined custom preset by ID. Returns True if deleted."""
        with self._lock:
            cust = self._customization()
            presets = cust.setdefault("presets", {})
            if preset_id in presets:
                del presets[preset_id]
                self._schedule_save(delay=0.4)
                return True
            return False


CACHE = CacheManager()
