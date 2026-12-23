"""Unison (Better Lyrics) keyless community lyrics provider.

Uses the public Unison API (`https://unison.betterlyrics.org/lyrics`) as a
keyless source of TTML rich-sync (word/syllable), LRC synced, and plain lyrics.
Preserves mandatory clickable attribution to Unison (`/song/{videoId}`) and the
lyric submitter (`/curator/{keyId}`) per the Unison Community License.
"""

from __future__ import annotations

import re
from typing import Callable
from urllib.parse import quote

import config
from config import APP_VERSION, debug_log
from core.parser import count_syllables, parse_lrc
from core.providers.base import (
    LyricProvider,
    LyricResult,
    ProviderCooldown,
    TrackQuery,
    is_html_response,
    lines_look_corrupt,
)
from core.resolver import http_get
from core.ttml import parse_ttml


UNISON_SOURCE_LABEL = "Unison"
UNISON_URL = "https://unison.betterlyrics.org"
UNISON_TIMEOUT_S = 3.0

_COMPOSER_SW_RE = re.compile(
    r'<composer:meta\s+[^>]*key=["\']songwriter["\'][^>]*value=["\']([^"\']+)["\']',
    re.IGNORECASE,
)


def _extract_composer_songwriters(ttml_text: str) -> list[str]:
    if not isinstance(ttml_text, str) or "songwriter" not in ttml_text:
        return []
    seen: set[str] = set()
    out: list[str] = []
    for raw in _COMPOSER_SW_RE.findall(ttml_text):
        name = raw.strip()
        if not name:
            continue
        key = name.lower()
        if key not in seen:
            seen.add(key)
            out.append(name)
    return out


def _song_url(video_id: str | None) -> str:
    vid = str(video_id or "").strip()
    if vid:
        return f"{UNISON_URL}/song/{quote(vid, safe='')}"
    return UNISON_URL


def _curator_url(key_id: str | None) -> str:
    kid = str(key_id or "").strip()
    if kid:
        return f"{UNISON_URL}/curator/{quote(kid, safe='')}"
    return UNISON_URL


def _clean_submitter(raw_submitter) -> dict | None:
    if not isinstance(raw_submitter, dict):
        return None
    display_name = str(raw_submitter.get("displayName") or "").strip()
    key_id = str(raw_submitter.get("keyId") or "").strip()
    avatar = str(raw_submitter.get("avatarUrl") or "").strip() or None
    if not display_name and not key_id:
        return None
    return {
        "id": key_id or None,
        "username": display_name or None,
        "avatar": avatar,
        "url": _curator_url(key_id),
        "hasProfileBanner": False,
    }


def _parse_plain_lyrics(text: str) -> list[dict]:
    lines: list[dict] = []
    for raw in (text or "").splitlines():
        txt = raw.strip()
        if not txt:
            continue
        lines.append({
            "startTimeMs": 0.0,
            "endTimeMs": 0.0,
            "text": txt,
            "words": [],
            "isBackground": False,
        })
    return lines


def _response_header(res, name: str) -> str:
    headers = getattr(res, "headers", None) or {}
    if not hasattr(headers, "get"):
        return ""
    val = headers.get(name)
    if val is None:
        val = headers.get(name.lower())
    return str(val or "").strip()


def _is_lookup_pending(res) -> bool:
    """Returns True when a 503 response is Unison's per-track LOOKUP_PENDING."""
    try:
        payload = res.json()
    except Exception:
        return False
    if not isinstance(payload, dict):
        return False
    return str(payload.get("code") or "").strip().upper() == "LOOKUP_PENDING"


def build_unison_attribution(
    submitter: dict | None = None,
    songwriters: list[str] | None = None,
    *,
    video_id: str | None = None,
) -> dict:
    maker = (
        _clean_submitter(submitter)
        if isinstance(submitter, dict) and "displayName" in submitter
        else submitter
    )
    submitter_name = ""
    submitter_url = ""
    if isinstance(maker, dict):
        submitter_name = str(maker.get("username") or "").strip()
        submitter_url = str(maker.get("url") or "").strip()
        if not submitter_url and maker.get("id"):
            submitter_url = _curator_url(maker.get("id"))
    return {
        "provider": "unison",
        "provider_label": UNISON_SOURCE_LABEL,
        "raw_source": "unison",
        "songwriters": list(songwriters or []),
        "maker": maker,
        "uploader": None,
        "url": _song_url(video_id),
        "submitter_name": submitter_name or None,
        "submitter_url": submitter_url or None,
    }


class UnisonProvider(LyricProvider):
    """Keyless lookup against Unison (unison.betterlyrics.org)."""

    name = "unison"
    priority = 15
    supports_syllables = True

    def __init__(
        self,
        *,
        http_get_fn: Callable | None = None,
        base_url: str | None = None,
        timeout_s: float = UNISON_TIMEOUT_S,
        cooldown: ProviderCooldown | None = None,
    ):
        self._http_get = http_get_fn
        self._base_url = base_url
        self.timeout_s = float(timeout_s)
        self.cooldown = cooldown or ProviderCooldown(default_s=30.0, max_s=300.0)

    def enabled(self) -> bool:
        return bool(config.ENABLE_UNISON)

    def in_cooldown(self) -> bool:
        return self.cooldown.active()

    def _get_base_url(self) -> str:
        return (self._base_url or config.UNISON_BASE_URL).rstrip("/")

    def _build_params(self, query: TrackQuery, *, video_id: str | None = None) -> dict | None:
        vid = str(video_id or "").strip()
        if vid:
            return {"v": vid}

        song = (query.clean_title or query.title or "").strip()
        artist = (query.primary_artist or query.artist or "").strip()
        if song and artist:
            params: dict = {"song": song, "artist": artist}
            album = (query.album or "").strip()
            if album:
                params["album"] = album
            if query.duration_ms and query.duration_ms > 0:
                params["duration"] = int(round(float(query.duration_ms) / 1000.0))
            if query.spotify_track_id:
                params["spotify"] = str(query.spotify_track_id).strip()
            if query.isrc:
                params["isrc"] = str(query.isrc).strip()
            return params

        if query.isrc:
            return {"isrc": str(query.isrc).strip()}
        if query.spotify_track_id:
            return {"spotify": str(query.spotify_track_id).strip()}
        return None

    def fetch(
        self,
        query: TrackQuery,
        *,
        lrclib_getter: Callable[[], list[dict]] | None = None,
        cached_entry: dict | None = None,
        video_id: str | None = None,
    ) -> LyricResult | None:
        if not self.enabled() or self.in_cooldown():
            return None

        params = self._build_params(query, video_id=video_id)
        if not params:
            return None

        url = f"{self._get_base_url()}/lyrics"
        headers = {"User-Agent": f"PaprikaLyrics/{APP_VERSION}"}

        # Guardrail: only send If-None-Match when cached lines are present so an
        # LRU-evicted entry can never receive a bodyless 304.
        cached_lines = (
            cached_entry.get("lines")
            if isinstance(cached_entry, dict)
            else None
        )
        cached_etag = (
            str(cached_entry.get("etag") or "").strip()
            if isinstance(cached_entry, dict)
            else ""
        )
        if cached_etag and isinstance(cached_lines, list) and cached_lines:
            headers["If-None-Match"] = cached_etag

        getter = self._http_get or http_get
        try:
            res = getter(
                url,
                params=params,
                headers=headers,
                timeout=self.timeout_s,
            )
        except Exception as exc:
            debug_log("Unison request failed:", exc)
            return None

        if res is None:
            return None
        status = getattr(res, "status_code", None)
        if status == 304:
            if isinstance(cached_lines, list) and cached_lines and not lines_look_corrupt(cached_lines):
                cached_attr = cached_entry.get("attribution") if isinstance(cached_entry, dict) else None
                syl_count = int(cached_entry.get("syllables") or 0) if isinstance(cached_entry, dict) else 0
                timing = "Syllable" if syl_count > 0 else "Line"
                new_etag = _response_header(res, "ETag") or cached_etag
                return LyricResult(
                    lines=cached_lines,
                    source=UNISON_SOURCE_LABEL,
                    attribution=cached_attr or build_unison_attribution(),
                    track_id=query.spotify_track_id,
                    syllables=syl_count,
                    timing=timing,
                    provider_id="unison",
                    extra_diag={"etag": new_etag} if new_etag else {},
                )
            return None
        if status == 404:
            return None
        if status == 503 and _is_lookup_pending(res):
            # Guardrail: 503 LOOKUP_PENDING is per-track while BiniLink resolves
            # an ID, NOT a global outage. Do not trip the global cooldown.
            debug_log("Unison returned 503 LOOKUP_PENDING for track; skipping without cooldown.")
            return None
        if status in (429, 503):
            wait_s = self.cooldown.trip_from_response(res)
            debug_log(f"Unison rate-limited/unavailable (HTTP {status}); backing off {wait_s:.0f}s.")
            return None
        if status != 200 or is_html_response(res):
            return None

        try:
            payload = res.json()
        except Exception:
            return None
        if not isinstance(payload, dict) or not payload.get("success"):
            return None
        data = payload.get("data")
        if not isinstance(data, dict):
            return None

        raw_lyrics = data.get("lyrics")
        if not isinstance(raw_lyrics, str) or not raw_lyrics.strip():
            return None
        raw_lyrics = raw_lyrics.lstrip("\ufeff")

        fmt = str(data.get("format") or "").strip().lower()
        sync_type = str(data.get("syncType") or "").strip().lower()
        entry_id = data.get("id") or "track"
        songwriters: list[str] = []
        is_lrc = False
        is_plain = False

        if fmt == "ttml" or raw_lyrics.lstrip().startswith("<tt"):
            lines, meta = parse_ttml(
                raw_lyrics,
                filename_hint=f"unison_{entry_id}.ttml",
                explicit_word_spaces=True,
            )
            if meta.get("error") or not lines:
                debug_log("Unison TTML parse rejected payload:", meta.get("error") or "empty")
                return None
            songwriters = _extract_composer_songwriters(raw_lyrics)
        elif fmt == "lrc" and sync_type != "plain":
            lines = parse_lrc(raw_lyrics)
            if not lines:
                return None
            is_lrc = True
        elif fmt == "plain" or sync_type == "plain":
            lines = _parse_plain_lyrics(raw_lyrics)
            if not lines:
                return None
            is_plain = True
        else:
            return None

        if lines_look_corrupt(lines):
            return None

        syl_count = 0 if (is_lrc or is_plain) else count_syllables(lines)
        timing = "Plain" if is_plain else ("Syllable" if syl_count > 0 else "Line")
        maker = _clean_submitter(data.get("submitter"))
        resp_video_id = str(data.get("videoId") or video_id or "").strip() or None
        attribution = build_unison_attribution(
            submitter=maker,
            songwriters=songwriters,
            video_id=resp_video_id,
        )
        etag = _response_header(res, "ETag")

        return LyricResult(
            lines=lines,
            source=UNISON_SOURCE_LABEL,
            attribution=attribution,
            track_id=query.spotify_track_id,
            syllables=syl_count,
            timing=timing,
            provider_id="unison",
            extra_diag={"etag": etag} if etag else {},
        )
