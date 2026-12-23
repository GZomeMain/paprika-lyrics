"""Better Lyrics (TTML) and Better Lyrics Portato (QQ QRC) providers.

Live verified endpoints:
  - Better Lyrics:         GET https://api.betterlyrics.org/getLyrics
                           (fallback https://lyrics-api.boidu.dev/getLyrics)
  - Better Lyrics Portato: GET https://lyrics-api.boidu.dev/qq/getLyrics

Cached queries are keyless; uncached upstream queries return HTTP 401 unless
an optional `X-API-Key` header is supplied. HTTP 401 is treated cleanly as a
miss (not an outage) so cached hits continue working without error noise.
"""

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
    is_html_response,
    lines_look_corrupt,
)
from core.providers.qrc import parse_qrc
from core.resolver import http_get
from core.ttml import parse_ttml


BETTER_LYRICS_SOURCE_LABEL = "Better Lyrics"
BETTER_LYRICS_URL = "https://api.betterlyrics.org"
BETTER_LYRICS_FALLBACK_URL = "https://lyrics-api.boidu.dev"
BETTER_LYRICS_PORTATO_SOURCE_LABEL = "Better Lyrics Portato"
BETTER_LYRICS_PORTATO_URL = "https://lyrics-api.boidu.dev"
BETTER_LYRICS_TIMEOUT_S = 3.0


def build_better_lyrics_attribution(
    *,
    url: str | None = None,
    songwriters: list[str] | None = None,
) -> dict:
    return {
        "provider": "better_lyrics",
        "provider_label": BETTER_LYRICS_SOURCE_LABEL,
        "raw_source": "better_lyrics",
        "songwriters": [str(w).strip() for w in (songwriters or []) if str(w).strip()],
        "maker": None,
        "uploader": None,
        "url": str(url or "https://betterlyrics.org").strip() or "https://betterlyrics.org",
    }


def build_better_lyrics_portato_attribution(
    *,
    url: str | None = None,
) -> dict:
    return {
        "provider": "better_lyrics_portato",
        "provider_label": BETTER_LYRICS_PORTATO_SOURCE_LABEL,
        "raw_source": "better_lyrics_portato",
        "songwriters": [],
        "maker": None,
        "uploader": None,
        "url": str(url or "https://betterlyrics.org").strip() or "https://betterlyrics.org",
    }


def _build_headers(api_key: str | None = None) -> dict[str, str]:
    headers = {"User-Agent": f"PaprikaLyrics/{APP_VERSION}"}
    key = (api_key if api_key is not None else getattr(config, "BETTER_LYRICS_API_KEY", "")) or ""
    key = str(key).strip()
    if key:
        headers["X-API-Key"] = key
    return headers


class BetterLyricsProvider(LyricProvider):
    """Keyless (cached) TTML lookup against Better Lyrics API."""

    name = "better_lyrics"
    priority = 14
    supports_syllables = True

    def __init__(
        self,
        *,
        http_get_fn: Callable | None = None,
        base_url: str | None = None,
        api_key: str | None = None,
        timeout_s: float = BETTER_LYRICS_TIMEOUT_S,
        cooldown: ProviderCooldown | None = None,
    ):
        self._http_get = http_get_fn
        self._base_url = base_url
        self._api_key = api_key
        self.timeout_s = float(timeout_s)
        self.cooldown = cooldown or ProviderCooldown(default_s=30.0, max_s=300.0)

    def enabled(self) -> bool:
        return bool(getattr(config, "ENABLE_BETTER_LYRICS", True))

    def in_cooldown(self) -> bool:
        return self.cooldown.active()

    def _endpoints(self) -> list[str]:
        if self._base_url:
            return [self._base_url.rstrip("/")]
        primary = getattr(config, "BETTER_LYRICS_BASE_URL", BETTER_LYRICS_URL).rstrip("/")
        if primary == BETTER_LYRICS_FALLBACK_URL:
            return [primary]
        return [primary, BETTER_LYRICS_FALLBACK_URL]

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

        params: dict = {"s": song, "a": artist}
        album = (query.album or "").strip()
        if album:
            params["al"] = album
        if query.duration_ms and query.duration_ms > 0:
            params["d"] = int(round(float(query.duration_ms) / 1000.0))

        headers = _build_headers(self._api_key)
        getter = self._http_get or http_get

        for base in self._endpoints():
            if self.in_cooldown():
                return None
            url = f"{base}/getLyrics"
            try:
                res = getter(
                    url,
                    params=params,
                    headers=headers,
                    timeout=self.timeout_s,
                )
            except Exception as exc:
                debug_log("Better Lyrics request failed:", exc)
                continue

            if res is None:
                continue
            status = getattr(res, "status_code", None)
            if status in (401, 404, 422):
                # 401 means uncached query without an optional X-API-Key.
                return None
            if status in (429, 503):
                wait_s = self.cooldown.trip_from_response(res)
                debug_log(
                    f"Better Lyrics rate-limited/unavailable (HTTP {status}); backing off {wait_s:.0f}s."
                )
                return None
            if status != 200 or is_html_response(res):
                continue

            try:
                payload = res.json()
            except Exception:
                continue
            if not isinstance(payload, dict):
                continue
            raw_ttml = payload.get("ttml")
            if not isinstance(raw_ttml, str) or not raw_ttml.strip():
                continue

            lines, meta = parse_ttml(
                raw_ttml.lstrip("\ufeff"),
                filename_hint="better_lyrics.ttml",
                explicit_word_spaces=True,
            )
            if meta.get("error") or not lines or lines_look_corrupt(lines):
                debug_log(
                    "Better Lyrics TTML rejected:",
                    meta.get("error") or "empty/corrupt",
                )
                return None

            syl_count = count_syllables(lines)
            timing = "Syllable" if syl_count > 0 else "Line"
            return LyricResult(
                lines=lines,
                source=BETTER_LYRICS_SOURCE_LABEL,
                attribution=build_better_lyrics_attribution(),
                track_id=query.spotify_track_id,
                syllables=syl_count,
                timing=timing,
                provider_id="better_lyrics",
            )

        return None


class BetterLyricsPortatoProvider(LyricProvider):
    """Keyless (cached) QQ Music QRC lookup via Better Lyrics Portato."""

    name = "better_lyrics_portato"
    priority = 18
    supports_syllables = True

    def __init__(
        self,
        *,
        http_get_fn: Callable | None = None,
        base_url: str | None = None,
        api_key: str | None = None,
        timeout_s: float = BETTER_LYRICS_TIMEOUT_S,
        cooldown: ProviderCooldown | None = None,
    ):
        self._http_get = http_get_fn
        self._base_url = base_url
        self._api_key = api_key
        self.timeout_s = float(timeout_s)
        self.cooldown = cooldown or ProviderCooldown(default_s=30.0, max_s=300.0)

    def enabled(self) -> bool:
        return bool(getattr(config, "ENABLE_BETTER_LYRICS_PORTATO", True))

    def in_cooldown(self) -> bool:
        return self.cooldown.active()

    def _get_base_url(self) -> str:
        return (
            self._base_url
            or getattr(config, "BETTER_LYRICS_PORTATO_BASE_URL", BETTER_LYRICS_PORTATO_URL)
        ).rstrip("/")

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

        url = f"{self._get_base_url()}/qq/getLyrics"
        headers = _build_headers(self._api_key)
        getter = self._http_get or http_get
        try:
            res = getter(
                url,
                params={"s": song, "a": artist},
                headers=headers,
                timeout=self.timeout_s,
            )
        except Exception as exc:
            debug_log("Better Lyrics Portato request failed:", exc)
            return None

        if res is None:
            return None
        status = getattr(res, "status_code", None)
        if status in (401, 404, 422):
            return None
        if status in (429, 503):
            wait_s = self.cooldown.trip_from_response(res)
            debug_log(
                f"Better Lyrics Portato rate-limited/unavailable (HTTP {status}); backing off {wait_s:.0f}s."
            )
            return None
        if status != 200 or is_html_response(res):
            return None

        raw_payload = ""
        ttml_payload = ""
        try:
            payload = res.json()
        except Exception:
            payload = None

        if isinstance(payload, dict):
            if isinstance(payload.get("ttml"), str):
                ttml_payload = payload["ttml"]
            elif isinstance(payload.get("qrc"), str):
                raw_payload = payload["qrc"]
            elif isinstance(payload.get("lyrics"), str):
                cand = payload["lyrics"]
                if cand.lstrip().startswith("<tt"):
                    ttml_payload = cand
                else:
                    raw_payload = cand
            elif isinstance(payload.get("lyric"), str):
                raw_payload = payload["lyric"]
        elif isinstance(getattr(res, "text", None), str):
            raw_payload = res.text

        lines: list[dict] = []
        if ttml_payload.strip():
            lines, meta = parse_ttml(
                ttml_payload.lstrip("\ufeff"),
                filename_hint="better_lyrics_portato.ttml",
                explicit_word_spaces=True,
            )
            if meta.get("error"):
                return None
        elif raw_payload.strip():
            if raw_payload.lstrip().startswith("<tt"):
                lines, meta = parse_ttml(
                    raw_payload.lstrip("\ufeff"),
                    filename_hint="better_lyrics_portato.ttml",
                    explicit_word_spaces=True,
                )
                if meta.get("error"):
                    return None
            else:
                lines = parse_qrc(raw_payload)

        if not lines or lines_look_corrupt(lines):
            return None

        syl_count = count_syllables(lines)
        timing = "Syllable" if syl_count > 0 else "Line"
        return LyricResult(
            lines=lines,
            source=BETTER_LYRICS_PORTATO_SOURCE_LABEL,
            attribution=build_better_lyrics_portato_attribution(),
            track_id=query.spotify_track_id,
            syllables=syl_count,
            timing=timing,
            provider_id="better_lyrics_portato",
        )
