"""Spicy Lyrics provider adapter wrapping core.lyrics helpers."""

from __future__ import annotations

from typing import Callable
from core.parser import count_syllables
from core.providers.base import LyricProvider, LyricResult, TrackQuery


class SpicyProvider(LyricProvider):
    """Adapts Spicy Lyrics fetch functions so tests patching core.lyrics stay compatible."""

    name = "spicy"
    priority = 10
    supports_syllables = True

    def __init__(
        self,
        *,
        get_api_key_fn: Callable[[], str],
        in_cooldown_fn: Callable[[], bool],
        resolve_track_id_fn: Callable,
        fetch_with_id_fn: Callable,
        fallback_attribution_fn: Callable[[str], dict],
    ):
        self._get_api_key = get_api_key_fn
        self._in_cooldown = in_cooldown_fn
        self._resolve_track_id = resolve_track_id_fn
        self._fetch_with_id = fetch_with_id_fn
        self._fallback_attribution = fallback_attribution_fn

    def enabled(self) -> bool:
        return bool(self._get_api_key())

    def in_cooldown(self) -> bool:
        return bool(self._in_cooldown())

    def fetch(
        self,
        query: TrackQuery,
        *,
        lrclib_getter: Callable[[], list[dict]] | None = None,
    ) -> LyricResult | None:
        if not self.enabled() or self.in_cooldown():
            return None
        tid = query.spotify_track_id
        if not tid:
            tid = self._resolve_track_id(query.title, query.artist, query.album, query.duration_ms)
            if tid:
                query.spotify_track_id = str(tid)
        if not tid:
            return None

        # Pass lrclib_getter lazily so Spicy HTTP never blocks on slow LRCLIB.
        try:
            spicy = self._fetch_with_id(tid, lrclib_getter=lrclib_getter)
        except TypeError:
            # Backwards compatibility for fakes accepting only (track_id, lrclib_lines=...).
            spicy = self._fetch_with_id(tid, lrclib_lines=None)

        if not spicy:
            return None
        if len(spicy) >= 3:
            lines, source, attribution = spicy[0], spicy[1], spicy[2]
        elif len(spicy) == 2:
            lines, source = spicy[0], spicy[1]
            attribution = self._fallback_attribution(source)
        else:
            return None
        if not lines:
            return None
        syl_count = count_syllables(lines)
        timing = "Static" if all(isinstance(l, dict) and l.get("isStatic") for l in lines) else (
            "Syllable" if syl_count > 0 else "Line"
        )
        return LyricResult(
            lines=lines,
            source=source,
            attribution=attribution or self._fallback_attribution(source),
            track_id=tid,
            syllables=syl_count,
            timing=timing,
            provider_id=(attribution or {}).get("provider", "unknown"),
        )
