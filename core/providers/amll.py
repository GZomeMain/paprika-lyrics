"""AMLL TTML DB keyless syllable-synced lyrics provider (CC0-1.0 community DB)."""

from __future__ import annotations

import json
import os
from pathlib import Path
import re
import threading
import time
from typing import Callable

import config
from config import APP_VERSION, DATA_DIR, debug_log
from core.metadata import extract_clean_metadata
from core.parser import count_syllables
from core.providers.base import (
    LyricProvider,
    LyricResult,
    ProviderCooldown,
    TrackQuery,
    lines_look_corrupt,
)
from core.resolver import http_get, resolve_spotify_track_id
from core.ttml import parse_ttml
from storage import CACHE


AMLL_SOURCE_LABEL = "AMLL TTML DB"
AMLL_REPO_URL = "https://github.com/amll-dev/amll-ttml-db"
AMLL_TIMEOUT_S = 3.0
AMLL_INDEX_TIMEOUT_S = 5.0
AMLL_INDEX_TTL_S = 24 * 60 * 60.0
AMLL_INDEX_FILENAME = "amll_index.jsonl"
AMLL_INDEX_META_FILENAME = "amll_index.meta.json"

_NORM_PUNCT_RE = re.compile(r"[^\w\s]+", re.UNICODE)
_SPACE_RE = re.compile(r"\s+")
_RAW_TS_RE = re.compile(r"^(\d+)-")


def build_amll_attribution() -> dict:
    return {
        "provider": "amll",
        "provider_label": "AMLL TTML DB",
        "raw_source": "amll-ttml-db",
        "songwriters": [],
        "maker": None,
        "uploader": None,
        "url": AMLL_REPO_URL,
    }


def _norm_key_part(text: str) -> str:
    if not text:
        return ""
    cleaned = _NORM_PUNCT_RE.sub(" ", str(text).lower())
    return _SPACE_RE.sub(" ", cleaned).strip()


def _raw_file_timestamp(raw_file: str) -> int:
    m = _RAW_TS_RE.match(raw_file or "")
    if not m:
        return 0
    try:
        return int(m.group(1))
    except (ValueError, TypeError):
        return 0


def _write_text_atomic(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)


def _extract_meta_map(raw_meta) -> dict[str, list[str]]:
    out: dict[str, list[str]] = {}
    if not isinstance(raw_meta, list):
        return out
    for pair in raw_meta:
        if not (isinstance(pair, list) and len(pair) >= 2):
            continue
        k = str(pair[0] or "").strip()
        vals = pair[1]
        if not k or not isinstance(vals, list):
            continue
        clean_vals = [str(v).strip() for v in vals if v is not None and str(v).strip()]
        if clean_vals:
            out[k] = clean_vals
    return out


def parse_amll_index(jsonl_text: str) -> dict[tuple[str, str], list[dict]]:
    """
    Parses AMLL `metadata/raw-lyrics-index.jsonl` into a lookup dict keyed by
    normalized `(clean_title, primary_artist)`.
    """
    index: dict[tuple[str, str], list[dict]] = {}
    if not isinstance(jsonl_text, str) or not jsonl_text.strip():
        return index
    for line in jsonl_text.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except Exception:
            continue
        if not isinstance(obj, dict):
            continue
        raw_file = str(obj.get("rawLyricFile") or "").strip()
        if not raw_file:
            continue
        meta = _extract_meta_map(obj.get("metadata"))
        names = meta.get("musicName") or []
        artists = meta.get("artists") or []
        if not names or not artists:
            continue
        albums = meta.get("album") or []
        norm_albums = {_norm_key_part(a) for a in albums if _norm_key_part(a)}
        ts = _raw_file_timestamp(raw_file)
        entry = {
            "raw_file": raw_file,
            "albums": norm_albums,
            "ts": ts,
            "spotify_ids": meta.get("spotifyId") or [],
        }
        seen_keys: set[tuple[str, str]] = set()
        for name in names:
            for artist in artists:
                c_title, p_artist, _ = extract_clean_metadata(name, artist)
                k_title = _norm_key_part(c_title or name)
                k_artist = _norm_key_part(p_artist or artist)
                if not k_title or not k_artist:
                    continue
                key = (k_title, k_artist)
                if key in seen_keys:
                    continue
                seen_keys.add(key)
                index.setdefault(key, []).append(entry)
    return index


def _cached_spotify_track_id(query: TrackQuery) -> str | None:
    """Checks the disposable tracks LRU cache without triggering a network call."""
    if not query.clean_title or not query.primary_artist:
        return None
    base_key = f"{query.clean_title}___{query.primary_artist}".lower()
    keys = []
    if query.album:
        keys.append(f"{base_key}___{str(query.album).lower()}")
    keys.append(base_key)
    for k in keys:
        try:
            tid = CACHE.get_track(k)
        except Exception:
            tid = None
        if tid:
            return str(tid)
    return None


class AmllTtmlProvider(LyricProvider):
    """Direct CDN lookup against amll-dev/amll-ttml-db with ETag-cached index fallback."""

    name = "amll"
    priority = 20
    supports_syllables = True

    def __init__(
        self,
        *,
        http_get_fn: Callable | None = None,
        spotify_resolver: Callable | None = None,
        base_url: str | None = None,
        timeout_s: float = AMLL_TIMEOUT_S,
        index_timeout_s: float = AMLL_INDEX_TIMEOUT_S,
        index_ttl_s: float = AMLL_INDEX_TTL_S,
        index_dir: Path | None = None,
        cooldown: ProviderCooldown | None = None,
    ):
        self._http_get = http_get_fn
        self._spotify_resolver = spotify_resolver
        self._base_url = base_url
        self.timeout_s = float(timeout_s)
        self.index_timeout_s = float(index_timeout_s)
        self.index_ttl_s = float(index_ttl_s)
        self._index_dir = Path(index_dir) if index_dir is not None else DATA_DIR
        self.cooldown = cooldown or ProviderCooldown(default_s=30.0, max_s=300.0)
        self._index_lock = threading.Lock()
        self._index_cache: dict[tuple[str, str], list[dict]] | None = None
        self._index_loaded_at: float = 0.0

    def enabled(self) -> bool:
        return bool(config.ENABLE_AMLL_PROVIDER)

    def in_cooldown(self) -> bool:
        return self.cooldown.active()

    def _get_base_url(self) -> str:
        return (self._base_url or config.AMLL_BASE_URL).rstrip("/")

    def _index_paths(self) -> tuple[Path, Path]:
        return (
            self._index_dir / AMLL_INDEX_FILENAME,
            self._index_dir / AMLL_INDEX_META_FILENAME,
        )

    def _read_index_meta(self) -> dict:
        _, meta_path = self._index_paths()
        try:
            if meta_path.exists():
                data = json.loads(meta_path.read_text(encoding="utf-8"))
                return data if isinstance(data, dict) else {}
        except Exception:
            pass
        return {}

    def _write_index_meta(self, etag: str, fetched_at: float) -> None:
        _, meta_path = self._index_paths()
        try:
            _write_text_atomic(
                meta_path,
                json.dumps({"etag": etag, "fetched_at": float(fetched_at)}),
            )
        except Exception as exc:
            debug_log("AMLL index meta write failed:", exc)

    def _get_index(self) -> dict[tuple[str, str], list[dict]]:
        """Lazy-loads and refreshes (<= once per 24h via ETag) the AMLL index."""
        now = time.time()
        with self._index_lock:
            index_path, _ = self._index_paths()
            meta = self._read_index_meta()
            fetched_at = float(meta.get("fetched_at") or 0.0)
            etag = str(meta.get("etag") or "").strip()

            # Fast path: in-memory index is still fresh.
            if self._index_cache is not None and (now - self._index_loaded_at) < self.index_ttl_s:
                return self._index_cache

            # Disk cache exists and is fresh: load without network.
            if index_path.exists() and (now - fetched_at) < self.index_ttl_s:
                try:
                    raw = index_path.read_text(encoding="utf-8")
                    self._index_cache = parse_amll_index(raw)
                    self._index_loaded_at = fetched_at or now
                    return self._index_cache
                except Exception as exc:
                    debug_log("AMLL disk index read failed:", exc)

            # Refresh over HTTP using If-None-Match when we have a cached ETag.
            url = f"{self._get_base_url()}/metadata/raw-lyrics-index.jsonl"
            headers = {"User-Agent": f"PaprikaLyrics/{APP_VERSION}"}
            if etag and index_path.exists():
                headers["If-None-Match"] = etag
            getter = self._http_get or http_get
            try:
                res = getter(url, headers=headers, timeout=self.index_timeout_s)
            except Exception as exc:
                debug_log("AMLL index refresh failed:", exc)
                res = None

            status = getattr(res, "status_code", None) if res is not None else None
            if status == 304 and index_path.exists():
                self._write_index_meta(etag, now)
                if self._index_cache is None:
                    try:
                        self._index_cache = parse_amll_index(index_path.read_text(encoding="utf-8"))
                    except Exception:
                        self._index_cache = {}
                self._index_loaded_at = now
                return self._index_cache

            if status == 200:
                raw_text = getattr(res, "text", None)
                if isinstance(raw_text, str) and raw_text.strip():
                    resp_headers = getattr(res, "headers", None) or {}
                    new_etag = ""
                    if hasattr(resp_headers, "get"):
                        new_etag = str(resp_headers.get("ETag") or resp_headers.get("etag") or "").strip()
                    try:
                        _write_text_atomic(index_path, raw_text)
                        self._write_index_meta(new_etag, now)
                    except Exception as exc:
                        debug_log("AMLL index cache write failed:", exc)
                    self._index_cache = parse_amll_index(raw_text)
                    self._index_loaded_at = now
                    return self._index_cache

            if status in (429, 503):
                self.cooldown.trip_from_response(res)

            # Graceful offline fallback: use whatever is already on disk.
            if index_path.exists():
                try:
                    if self._index_cache is None:
                        self._index_cache = parse_amll_index(index_path.read_text(encoding="utf-8"))
                    self._index_loaded_at = now
                    return self._index_cache
                except Exception as exc:
                    debug_log("AMLL fallback disk index read failed:", exc)

            if self._index_cache is None:
                self._index_cache = {}
            self._index_loaded_at = now
            return self._index_cache

    def _find_index_match(self, query: TrackQuery) -> dict | None:
        c_title, p_artist, _ = extract_clean_metadata(
            query.clean_title or query.title,
            query.primary_artist or query.artist,
        )
        key = (_norm_key_part(c_title), _norm_key_part(p_artist))
        if not key[0] or not key[1]:
            return None
        index = self._get_index()
        candidates = index.get(key)
        if not candidates:
            return None
        target_album = _norm_key_part(query.album or "")
        def _sort_key(entry: dict) -> tuple[int, int]:
            album_hit = 1 if (target_album and target_album in entry.get("albums", ())) else 0
            return (album_hit, int(entry.get("ts") or 0))
        return max(candidates, key=_sort_key)

    def _resolve_spotify_id(self, query: TrackQuery) -> str | None:
        if query.spotify_track_id:
            return query.spotify_track_id
        cached_id = _cached_spotify_track_id(query)
        if cached_id:
            query.spotify_track_id = cached_id
            return cached_id
        resolver = self._spotify_resolver or resolve_spotify_track_id
        try:
            tid = resolver(query.title, query.artist, query.album, query.duration_ms)
        except Exception as exc:
            debug_log("AMLL Spotify ID resolve failed:", exc)
            return None
        if tid:
            query.spotify_track_id = str(tid)
            return query.spotify_track_id
        return None

    def _fetch_and_parse_ttml(self, url: str, filename_hint: str, fallback_tid: str | None) -> tuple[LyricResult | None, int | None]:
        headers = {"User-Agent": f"PaprikaLyrics/{APP_VERSION}"}
        getter = self._http_get or http_get
        try:
            res = getter(url, headers=headers, timeout=self.timeout_s)
        except Exception as exc:
            debug_log("AMLL TTML request failed:", exc)
            return None, None
        if res is None:
            return None, None
        status = getattr(res, "status_code", None)
        if status == 404:
            return None, 404
        if status in (429, 503):
            wait_s = self.cooldown.trip_from_response(res)
            debug_log(f"AMLL TTML rate-limited/unavailable (HTTP {status}); backing off {wait_s:.0f}s.")
            return None, status
        if status != 200:
            debug_log(f"AMLL TTML returned HTTP {status} for {filename_hint}.")
            return None, status

        raw_text = getattr(res, "text", None)
        if not isinstance(raw_text, str) or not raw_text.strip():
            return None, status
        raw_text = raw_text.lstrip("\ufeff")

        lines, meta = parse_ttml(raw_text, filename_hint=filename_hint)
        if meta.get("error") or not lines or lines_look_corrupt(lines):
            debug_log("AMLL TTML parse rejected payload:", meta.get("error") or "empty/corrupt")
            return None, status

        syl_count = count_syllables(lines)
        timing = "Syllable" if syl_count > 0 else "Line"
        resolved_tid = meta.get("spotify_id") or fallback_tid
        return LyricResult(
            lines=lines,
            source=AMLL_SOURCE_LABEL,
            attribution=build_amll_attribution(),
            track_id=resolved_tid,
            syllables=syl_count,
            timing=timing,
            provider_id="amll",
        ), 200

    def fetch(
        self,
        query: TrackQuery,
        *,
        lrclib_getter: Callable[[], list[dict]] | None = None,
    ) -> LyricResult | None:
        if not self.enabled() or self.in_cooldown():
            return None

        base_url = self._get_base_url()
        spotify_id = self._resolve_spotify_id(query)
        if spotify_id:
            result, status = self._fetch_and_parse_ttml(
                f"{base_url}/spotify-lyrics/{spotify_id}.ttml",
                f"{spotify_id}.ttml",
                spotify_id,
            )
            if result is not None:
                return result
            if status in (429, 503):
                return None

        # Fallback: ETag-cached metadata/raw-lyrics-index.jsonl -> raw-lyrics/{file}
        match = self._find_index_match(query)
        if not match:
            return None
        raw_file = match["raw_file"]
        result, _ = self._fetch_and_parse_ttml(
            f"{base_url}/raw-lyrics/{raw_file}",
            raw_file,
            spotify_id or ((match.get("spotify_ids") or [None])[0]),
        )
        return result
