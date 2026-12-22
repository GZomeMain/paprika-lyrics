"""AMLL TTML DB keyless syllable-synced lyrics provider (CC0-1.0 community DB)."""

from __future__ import annotations

from typing import Callable
import config
from config import APP_VERSION, debug_log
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
    """Direct CDN lookup against amll-dev/amll-ttml-db spotify-lyrics/{id}.ttml."""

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
        cooldown: ProviderCooldown | None = None,
    ):
        self._http_get = http_get_fn
        self._spotify_resolver = spotify_resolver
        self._base_url = base_url
        self.timeout_s = float(timeout_s)
        self.cooldown = cooldown or ProviderCooldown(default_s=30.0, max_s=300.0)

    def enabled(self) -> bool:
        return bool(config.ENABLE_AMLL_PROVIDER)

    def in_cooldown(self) -> bool:
        return self.cooldown.active()

    def _get_base_url(self) -> str:
        return (self._base_url or config.AMLL_BASE_URL).rstrip("/")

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

    def fetch(
        self,
        query: TrackQuery,
        *,
        lrclib_getter: Callable[[], list[dict]] | None = None,
    ) -> LyricResult | None:
        if not self.enabled() or self.in_cooldown():
            return None
        spotify_id = self._resolve_spotify_id(query)
        if not spotify_id:
            return None

        url = f"{self._get_base_url()}/spotify-lyrics/{spotify_id}.ttml"
        headers = {"User-Agent": f"PaprikaLyrics/{APP_VERSION}"}
        getter = self._http_get or http_get
        try:
            res = getter(url, headers=headers, timeout=self.timeout_s)
        except Exception as exc:
            debug_log("AMLL TTML request failed:", exc)
            return None

        if res is None:
            return None
        status = getattr(res, "status_code", None)
        if status == 404:
            return None
        if status in (429, 503):
            wait_s = self.cooldown.trip_from_response(res)
            debug_log(f"AMLL TTML rate-limited/unavailable (HTTP {status}); backing off {wait_s:.0f}s.")
            return None
        if status != 200:
            debug_log(f"AMLL TTML returned HTTP {status} for {spotify_id}.")
            return None

        raw_text = getattr(res, "text", None)
        if not isinstance(raw_text, str) or not raw_text.strip():
            return None
        raw_text = raw_text.lstrip("\ufeff")

        lines, meta = parse_ttml(raw_text, filename_hint=f"{spotify_id}.ttml")
        if meta.get("error") or not lines or lines_look_corrupt(lines):
            debug_log("AMLL TTML parse rejected payload:", meta.get("error") or "empty/corrupt")
            return None

        syl_count = count_syllables(lines)
        timing = "Syllable" if syl_count > 0 else "Line"
        resolved_tid = meta.get("spotify_id") or spotify_id
        return LyricResult(
            lines=lines,
            source=AMLL_SOURCE_LABEL,
            attribution=build_amll_attribution(),
            track_id=resolved_tid,
            syllables=syl_count,
            timing=timing,
            provider_id="amll",
        )
