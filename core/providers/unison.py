"""Unison (Better Lyrics) keyless community lyrics provider.

Uses the public Unison API (`https://unison.betterlyrics.org/lyrics`) as a
keyless source of TTML rich-sync (word/syllable) and LRC synced lyrics.
Preserves attribution to Unison and the lyric submitter per the Unison
Community License.
"""

from __future__ import annotations

import re
from typing import Callable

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
        "url": UNISON_URL,
        "hasProfileBanner": False,
    }


def build_unison_attribution(
    submitter: dict | None = None,
    songwriters: list[str] | None = None,
) -> dict:
    return {
        "provider": "unison",
        "provider_label": "Unison",
        "raw_source": "unison",
        "songwriters": list(songwriters or []),
        "maker": _clean_submitter(submitter) if isinstance(submitter, dict) and "displayName" in submitter else submitter,
        "uploader": None,
        "url": UNISON_URL,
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

    def fetch(
        self,
        query: TrackQuery,
        *,
        lrclib_getter: Callable[[], list[dict]] | None = None,
    ) -> LyricResult | None:
        if not self.enabled() or self.in_cooldown():
            return None

        song = (query.clean_title or query.title or "").strip()
        artist = (query.primary_artist or query.artist or "").strip()
        if not song or not artist:
            return None

        url = f"{self._get_base_url()}/lyrics"
        headers = {"User-Agent": f"PaprikaLyrics/{APP_VERSION}"}
        getter = self._http_get or http_get
        try:
            res = getter(
                url,
                params={"song": song, "artist": artist},
                headers=headers,
                timeout=self.timeout_s,
            )
        except Exception as exc:
            debug_log("Unison request failed:", exc)
            return None

        if res is None:
            return None
        status = getattr(res, "status_code", None)
        if status == 404:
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
            is_lrc = False
        elif fmt == "lrc" and sync_type != "plain":
            lines = parse_lrc(raw_lyrics)
            if not lines:
                return None
            is_lrc = True
        else:
            # Skip plain / unsynced lyrics so synced providers can answer instead.
            return None

        if lines_look_corrupt(lines):
            return None

        # LRC gets synthetic word tokens from parse_lrc(), so report 0 syllables / "Line"
        # to match LRCLIB diagnostics and avoid mislabeling line sync as syllable sync.
        syl_count = 0 if is_lrc else count_syllables(lines)
        timing = "Syllable" if syl_count > 0 else "Line"
        maker = _clean_submitter(data.get("submitter"))
        attribution = build_unison_attribution(submitter=maker, songwriters=songwriters)

        return LyricResult(
            lines=lines,
            source=UNISON_SOURCE_LABEL,
            attribution=attribution,
            track_id=query.spotify_track_id,
            syllables=syl_count,
            timing=timing,
            provider_id="unison",
        )
