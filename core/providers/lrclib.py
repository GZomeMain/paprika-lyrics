"""LRCLIB line-synced provider adapter."""

from __future__ import annotations

from typing import Callable
from core.providers.base import LyricProvider, LyricResult, TrackQuery


def build_lrclib_attribution() -> dict:
    return {
        "provider": "lrclib",
        "provider_label": "LRCLIB",
        "raw_source": "LRCLIB",
        "songwriters": [],
        "maker": None,
        "uploader": None,
        "url": "https://lrclib.net",
    }


class LrclibProvider(LyricProvider):
    """Wraps LRCLIB line-synced lookup for use in the provider pipeline."""

    name = "lrclib"
    priority = 90
    supports_syllables = False

    def __init__(self, fetch_fn: Callable):
        self._fetch_fn = fetch_fn

    def fetch(
        self,
        query: TrackQuery,
        *,
        lrclib_getter: Callable[[], list[dict]] | None = None,
    ) -> LyricResult | None:
        lines = lrclib_getter() if lrclib_getter is not None else self._fetch_fn(
            query.clean_title, query.primary_artist, query.duration_ms, query.album
        )
        if not lines:
            return None
        return LyricResult(
            lines=lines,
            source="LRCLIB",
            attribution=build_lrclib_attribution(),
            track_id=query.spotify_track_id,
            syllables=0,
            timing="Line",
            provider_id="lrclib",
        )
