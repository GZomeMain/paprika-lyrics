"""Musixmatch desktop API richsync (word-synced) lyrics provider.

Uses the unofficial desktop API (`apic-desktop.musixmatch.com/ws/1.1/`) as a
polite, best-effort fallback with anonymous token caching, `has_richsync` gating,
strict timeouts, and aggressive cooldown backoff on captcha/401/402/429 responses.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import threading
import time
from typing import Callable

import config
from config import DATA_DIR, debug_log
from core.parser import (
    build_word,
    clean_syllable_text,
    count_syllables,
    is_backing_vocal_text,
)
from core.providers.base import (
    LyricProvider,
    LyricResult,
    ProviderCooldown,
    TrackQuery,
    is_html_response,
    lines_look_corrupt,
)
from core.resolver import http_get


MUSIXMATCH_SOURCE_LABEL = "Musixmatch"
MUSIXMATCH_URL = "https://www.musixmatch.com"
MUSIXMATCH_API_BASE = "https://apic-desktop.musixmatch.com/ws/1.1"
MUSIXMATCH_APP_ID = "web-desktop-app-v1.0"
MUSIXMATCH_TIMEOUT_S = 3.0
MUSIXMATCH_TOKEN_TTL_S = 6 * 60 * 60.0
MUSIXMATCH_TOKEN_FILENAME = "musixmatch_token.json"
_EXTENDED_SYL_MS = 550.0
_BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)


def build_musixmatch_attribution() -> dict:
    return {
        "provider": "musixmatch",
        "provider_label": "Musixmatch",
        "raw_source": "musixmatch_richsync",
        "songwriters": [],
        "maker": None,
        "uploader": None,
        "url": MUSIXMATCH_URL,
    }


def _write_json_atomic(path: Path, payload: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(payload), encoding="utf-8")
    os.replace(tmp, path)


def parse_richsync(body_json) -> list[dict]:
    """
    Parses Musixmatch `richsync_body` (stringified JSON array or decoded list)
    into Paprika's normalized line/word schema.
    """
    if isinstance(body_json, str):
        stripped = body_json.strip()
        if not stripped:
            return []
        try:
            data = json.loads(stripped)
        except Exception:
            return []
    elif isinstance(body_json, list):
        data = body_json
    else:
        return []

    if not isinstance(data, list) or not data:
        return []

    lines: list[dict] = []
    valid_entries = [e for e in data if isinstance(e, dict) and e.get("ts") is not None]
    for idx, entry in enumerate(valid_entries):
        try:
            line_start_s = float(entry["ts"])
        except (TypeError, ValueError):
            continue
        if line_start_s < 0:
            line_start_s = 0.0
        line_start_ms = line_start_s * 1000.0

        line_end_ms = 0.0
        if entry.get("te") is not None:
            try:
                line_end_ms = float(entry["te"]) * 1000.0
            except (TypeError, ValueError):
                line_end_ms = 0.0
        if line_end_ms <= line_start_ms and idx + 1 < len(valid_entries):
            try:
                next_ts_ms = float(valid_entries[idx + 1]["ts"]) * 1000.0
                if next_ts_ms > line_start_ms:
                    line_end_ms = next_ts_ms
            except (TypeError, ValueError):
                pass

        raw_chunks = entry.get("l")
        if not isinstance(raw_chunks, list) or not raw_chunks:
            continue

        # Pre-parse numeric offsets so each chunk duration can look ahead.
        parsed_chunks: list[tuple[str, float]] = []
        for ch in raw_chunks:
            if not isinstance(ch, dict):
                continue
            text = ch.get("c")
            if not isinstance(text, str):
                continue
            try:
                offset_s = float(ch.get("o", 0.0))
            except (TypeError, ValueError):
                offset_s = 0.0
            if offset_s < 0:
                offset_s = 0.0
            parsed_chunks.append((text, (line_start_s + offset_s) * 1000.0))

        if not parsed_chunks:
            continue

        words: list[dict] = []
        current_syls: list[dict] = []
        text_parts: list[str] = []

        for c_idx, (raw_txt, start_ms) in enumerate(parsed_chunks):
            text_parts.append(raw_txt)
            if c_idx + 1 < len(parsed_chunks):
                next_start = parsed_chunks[c_idx + 1][1]
                dur_ms = (next_start - start_ms) if next_start > start_ms else 1.0
            elif line_end_ms > start_ms:
                dur_ms = line_end_ms - start_ms
            else:
                dur_ms = 120.0
            dur_ms = max(1.0, dur_ms)
            end_ms = start_ms + dur_ms

            cleaned = clean_syllable_text(raw_txt)
            if cleaned:
                current_syls.append({
                    "text": cleaned,
                    "raw": raw_txt,
                    "startTimeMs": start_ms,
                    "endTimeMs": end_ms,
                    "isExtended": dur_ms >= _EXTENDED_SYL_MS,
                })
                # Trailing whitespace marks end of word.
                if raw_txt != raw_txt.rstrip() and current_syls:
                    words.append(build_word(current_syls))
                    current_syls = []
            elif raw_txt.strip() == "" and current_syls:
                # Standalone whitespace chunk (" ") separates words.
                words.append(build_word(current_syls))
                current_syls = []

        if current_syls:
            words.append(build_word(current_syls))

        full_text = (str(entry.get("x") or "").strip() or "".join(text_parts).strip())
        if not full_text or not words:
            continue

        last_end = words[-1]["endTimeMs"]
        final_end = max(line_end_ms, last_end)
        if final_end <= line_start_ms:
            final_end = line_start_ms + 100.0

        lines.append({
            "startTimeMs": line_start_ms,
            "endTimeMs": final_end,
            "text": full_text,
            "words": words,
            "isBackground": is_backing_vocal_text(full_text),
        })

    lines.sort(key=lambda l: (l["startTimeMs"], bool(l.get("isBackground"))))
    return lines


def _extract_mxm_message(res) -> tuple[dict, dict, int]:
    """Extracts `(header, body, status_code)` from a Musixmatch JSON envelope."""
    if res is None or is_html_response(res):
        return {}, {}, 0
    if getattr(res, "status_code", None) != 200:
        return {}, {}, int(getattr(res, "status_code", 0) or 0)
    try:
        payload = res.json()
    except Exception:
        return {}, {}, 0
    if not isinstance(payload, dict):
        return {}, {}, 0
    msg = payload.get("message")
    if not isinstance(msg, dict):
        return {}, {}, 0
    header = msg.get("header") if isinstance(msg.get("header"), dict) else {}
    body = msg.get("body") if isinstance(msg.get("body"), dict) else {}
    try:
        code = int(header.get("status_code") or 0)
    except (TypeError, ValueError):
        code = 0
    return header, body, code


def _is_dummy_token(token: str) -> bool:
    """Returns True for placeholder/blocked tokens like all-zeros or UpgradeOnly."""
    t = (token or "").strip()
    if not t:
        return True
    if t == "UpgradeOnlyUpgradeOnlyUpgradeOnlyUpgradeOnly":
        return True
    if len(t) >= 16 and set(t) == {"0"}:
        return True
    return False


class MusixmatchProvider(LyricProvider):
    """Best-effort keyless Musixmatch desktop richsync provider."""

    name = "musixmatch"
    priority = 25
    supports_syllables = True

    def __init__(
        self,
        *,
        http_get_fn: Callable | None = None,
        token_dir: Path | None = None,
        token_ttl_s: float = MUSIXMATCH_TOKEN_TTL_S,
        timeout_s: float = MUSIXMATCH_TIMEOUT_S,
        cooldown: ProviderCooldown | None = None,
    ):
        self._http_get = http_get_fn
        self._token_dir = Path(token_dir) if token_dir is not None else DATA_DIR
        self.token_ttl_s = float(token_ttl_s)
        self.timeout_s = float(timeout_s)
        self.cooldown = cooldown or ProviderCooldown(default_s=120.0, max_s=300.0)
        self._token_lock = threading.Lock()
        self._token: str = ""
        self._token_saved_at: float = 0.0
        self._cookies: dict[str, str] = {}

    def enabled(self) -> bool:
        return bool(config.ENABLE_MUSIXMATCH)

    def in_cooldown(self) -> bool:
        return self.cooldown.active()

    def _token_path(self) -> Path:
        return self._token_dir / MUSIXMATCH_TOKEN_FILENAME

    def _headers(self) -> dict[str, str]:
        headers = {"User-Agent": _BROWSER_UA}
        if self._cookies:
            headers["Cookie"] = "; ".join(f"{k}={v}" for k, v in self._cookies.items() if v)
        return headers

    def _capture_cookies(self, res) -> None:
        resp_cookies = getattr(res, "cookies", None)
        if hasattr(resp_cookies, "get"):
            for name in ("AWSELB", "x-mxm-user-id"):
                val = resp_cookies.get(name)
                if val:
                    self._cookies[name] = str(val)

    def _load_cached_token(self) -> None:
        path = self._token_path()
        try:
            if not path.exists():
                return
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict) and data.get("token"):
                self._token = str(data["token"]).strip()
                self._token_saved_at = float(data.get("saved_at") or 0.0)
                if isinstance(data.get("cookies"), dict):
                    self._cookies = {
                        str(k): str(v) for k, v in data["cookies"].items() if k and v
                    }
        except Exception:
            pass

    def _clear_token(self) -> None:
        with self._token_lock:
            self._token = ""
            self._token_saved_at = 0.0
            try:
                self._token_path().unlink(missing_ok=True)
            except Exception:
                pass

    def _get_token(self, force_refresh: bool = False) -> str:
        now = time.time()
        with self._token_lock:
            if not force_refresh:
                if not self._token:
                    self._load_cached_token()
                if self._token and (now - self._token_saved_at) < self.token_ttl_s:
                    return self._token

            getter = self._http_get or http_get
            try:
                res = getter(
                    f"{MUSIXMATCH_API_BASE}/token.get",
                    params={"app_id": MUSIXMATCH_APP_ID, "format": "json"},
                    headers=self._headers(),
                    timeout=self.timeout_s,
                )
            except Exception as exc:
                debug_log("Musixmatch token.get failed:", exc)
                return ""
            if res is None:
                return ""
            self._capture_cookies(res)
            header, body, code = _extract_mxm_message(res)
            hint = str(header.get("hint") or "").strip().lower()
            if hint == "captcha" or code in (402, 429):
                self.cooldown.trip_from_response(res)
                debug_log(f"Musixmatch token.get blocked (status={code}, hint={hint}); cooling down.")
                return ""
            if code != 200:
                return ""
            token = str(body.get("user_token") or "").strip()
            if _is_dummy_token(token):
                self.cooldown.trip_from_response(res)
                debug_log("Musixmatch token.get returned a dummy/blocked token; cooling down.")
                return ""
            self._token = token
            self._token_saved_at = now
            try:
                _write_json_atomic(
                    self._token_path(),
                    {"token": token, "saved_at": now, "cookies": self._cookies},
                )
            except Exception as exc:
                debug_log("Musixmatch token cache write failed:", exc)
            return token

    def _api_get(self, endpoint: str, params: dict) -> tuple[dict, dict, int]:
        getter = self._http_get or http_get
        token = self._get_token()
        if not token:
            return {}, {}, 0

        for attempt in range(2):
            full_params = {
                "app_id": MUSIXMATCH_APP_ID,
                "format": "json",
                "usertoken": token,
                **params,
            }
            try:
                res = getter(
                    f"{MUSIXMATCH_API_BASE}/{endpoint}",
                    params=full_params,
                    headers=self._headers(),
                    timeout=self.timeout_s,
                )
            except Exception as exc:
                debug_log(f"Musixmatch {endpoint} failed:", exc)
                return {}, {}, 0
            if res is None:
                return {}, {}, 0
            self._capture_cookies(res)
            header, body, code = _extract_mxm_message(res)
            hint = str(header.get("hint") or "").strip().lower()

            if hint == "captcha" or code in (402, 429):
                self.cooldown.trip_from_response(res)
                debug_log(f"Musixmatch {endpoint} blocked (status={code}, hint={hint}); cooling down.")
                return header, body, code

            if code == 401:
                if attempt == 0:
                    self._clear_token()
                    token = self._get_token(force_refresh=True)
                    if token:
                        continue
                self.cooldown.trip_from_response(res)
                return header, body, code

            return header, body, code
        return {}, {}, 0

    def fetch(
        self,
        query: TrackQuery,
        *,
        lrclib_getter: Callable[[], list[dict]] | None = None,
    ) -> LyricResult | None:
        if not self.enabled() or self.in_cooldown():
            return None

        match_params: dict = {
            "q_track": query.clean_title or query.title,
            "q_artist": query.primary_artist or query.artist,
            "namespace": "lyrics_richsynched",
            "optional_calls": "track.richsync",
        }
        if query.duration_ms and query.duration_ms > 0:
            match_params["q_duration"] = int(round(query.duration_ms / 1000.0))

        # `matcher.track.get` returns 404 "endpoint not found" on apic-desktop;
        # matching goes through `macro.subtitles.get` -> body.macro_calls.
        _, macro_body, macro_code = self._api_get("macro.subtitles.get", match_params)
        if macro_code != 200:
            return None
        macro_calls = macro_body.get("macro_calls") if isinstance(macro_body.get("macro_calls"), dict) else {}
        track_call = macro_calls.get("matcher.track.get") if isinstance(macro_calls.get("matcher.track.get"), dict) else {}
        track = ((track_call.get("message") or {}).get("body") or {}).get("track")
        if not isinstance(track, dict) or not track:
            return None
        if not track.get("has_richsync"):
            return None

        # Use inline richsync if macro.subtitles.get already included it.
        rich_call = macro_calls.get("track.richsync.get") if isinstance(macro_calls.get("track.richsync.get"), dict) else {}
        inline_rich = ((rich_call.get("message") or {}).get("body") or {}).get("richsync")
        raw_body = inline_rich.get("richsync_body") if isinstance(inline_rich, dict) else None

        if not raw_body:
            track_id = track.get("track_id")
            commontrack_id = track.get("commontrack_id")
            rich_params = {}
            if track_id:
                rich_params["track_id"] = track_id
            elif commontrack_id:
                rich_params["commontrack_id"] = commontrack_id
            else:
                return None

            _, rich_body, rich_code = self._api_get("track.richsync.get", rich_params)
            if rich_code != 200:
                return None
            richsync = rich_body.get("richsync") if isinstance(rich_body.get("richsync"), dict) else {}
            raw_body = richsync.get("richsync_body")
        lines = parse_richsync(raw_body)
        if not lines or lines_look_corrupt(lines):
            return None
        syl_count = count_syllables(lines)
        if syl_count <= 0:
            return None

        return LyricResult(
            lines=lines,
            source=MUSIXMATCH_SOURCE_LABEL,
            attribution=build_musixmatch_attribution(),
            track_id=query.spotify_track_id,
            syllables=syl_count,
            timing="Syllable",
            provider_id="musixmatch",
        )
