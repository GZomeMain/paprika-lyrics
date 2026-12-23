"""BiniLyrics / LyricsPlus keyless syllable-synced lyric provider.

Primary live endpoint (verified healthy over valid TLSv1.3):
  GET https://lyricsplus.binimum.org/v2/lyrics/get

Supports direct ISRC lookup (`?isrc=...`) and metadata lookup
(`?title=...&artist=...&album=...&duration=...`), returning KpoeTools
word-synced JSON (`type: "Word"`, `lyrics[].syllabus[]`). If a TTML payload
is returned instead, it delegates to `core.ttml.parse_ttml()`.
"""

from __future__ import annotations

from typing import Callable

import config
from config import APP_VERSION, debug_log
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
from core.ttml import parse_ttml


BINILYRICS_SOURCE_LABEL = "BiniLyrics"
BINILYRICS_URL = "https://lyricsplus.binimum.org"
BINILYRICS_TIMEOUT_S = 3.0


def build_binilyrics_attribution(
    *,
    source_url: str | None = None,
    songwriters: list[str] | None = None,
    upstream_source: str | None = None,
) -> dict:
    return {
        "provider": "binilyrics",
        "provider_label": BINILYRICS_SOURCE_LABEL,
        "raw_source": str(upstream_source or "binilyrics").strip().lower(),
        "songwriters": [str(w).strip() for w in (songwriters or []) if str(w).strip()],
        "maker": None,
        "uploader": None,
        "url": str(source_url or BINILYRICS_URL).strip() or BINILYRICS_URL,
    }


def _extract_songwriters(meta: dict | None) -> list[str]:
    if not isinstance(meta, dict):
        return []
    raw = meta.get("songWriters") or meta.get("songwriters")
    if not isinstance(raw, list):
        return []
    seen: set[str] = set()
    out: list[str] = []
    for item in raw:
        name = str(item or "").strip()
        if not name:
            continue
        key = name.lower()
        if key not in seen:
            seen.add(key)
            out.append(name)
    return out


def _is_background_item(item: dict, agents: dict, line_text: str) -> bool:
    elem = item.get("element")
    if isinstance(elem, dict):
        singer = str(elem.get("singer") or "").strip()
        if singer and isinstance(agents, dict):
            agent = agents.get(singer)
            if isinstance(agent, dict):
                atype = str(agent.get("type") or "").strip().lower()
                if atype in ("bg", "background", "other"):
                    return True
        if str(elem.get("type") or "").strip().lower() in ("bg", "background"):
            return True
    return bool(is_backing_vocal_text(line_text))


def _syllabus_to_words(syllabus: list) -> list[dict]:
    """Converts KpoeTools `syllabus[]` items into word-grouped dicts.

    Adjacent syllables whose raw text does NOT end with whitespace are joined
    into a single `build_word()` entry so English words never split apart.
    """
    words: list[dict] = []
    current_sylls: list[dict] = []

    def _flush() -> None:
        if current_sylls:
            words.append(build_word(list(current_sylls)))
            current_sylls.clear()

    for syl in syllabus:
        if not isinstance(syl, dict):
            continue
        raw_text = str(syl.get("text") or "")
        if not raw_text:
            continue
        # Leading whitespace starts a new word boundary if we already have syllables.
        if raw_text[0].isspace() and current_sylls:
            _flush()
        cleaned = clean_syllable_text(raw_text)
        if not cleaned:
            if raw_text[-1].isspace():
                _flush()
            continue

        try:
            start_ms = float(syl.get("time", 0.0))
        except (TypeError, ValueError):
            start_ms = 0.0
        try:
            dur_ms = float(syl.get("duration", 0.0))
        except (TypeError, ValueError):
            dur_ms = 0.0
        end_ms = max(start_ms, start_ms + max(0.0, dur_ms))

        current_sylls.append({
            "text": cleaned,
            "raw": raw_text,
            "startTimeMs": start_ms,
            "endTimeMs": end_ms,
        })

        # Trailing whitespace closes the current word.
        if raw_text[-1].isspace():
            _flush()

    _flush()
    return words


def parse_kpoetools_lyrics(payload: dict) -> tuple[list[dict], dict]:
    """Parses a KpoeTools / LyricsPlus v2 JSON payload into normalized lines."""
    if not isinstance(payload, dict):
        return [], {}
    raw_lines = payload.get("lyrics")
    if not isinstance(raw_lines, list) or not raw_lines:
        return [], {}

    meta = payload.get("metadata") if isinstance(payload.get("metadata"), dict) else {}
    agents = meta.get("agents") if isinstance(meta.get("agents"), dict) else {}
    lines: list[dict] = []

    for item in raw_lines:
        if not isinstance(item, dict):
            continue
        try:
            line_start = float(item.get("time", 0.0))
        except (TypeError, ValueError):
            line_start = 0.0
        try:
            line_dur = float(item.get("duration", 0.0))
        except (TypeError, ValueError):
            line_dur = 0.0
        line_end = max(line_start, line_start + max(0.0, line_dur))
        line_text = str(item.get("text") or "").strip()

        raw_syls = item.get("syllabus")
        words: list[dict] = []
        if isinstance(raw_syls, list) and raw_syls:
            words = _syllabus_to_words(raw_syls)
            if words:
                line_start = words[0]["startTimeMs"]
                line_end = max(line_end, words[-1]["endTimeMs"])
                if not line_text:
                    line_text = " ".join(w["text"] for w in words).strip()

        if not line_text and not words:
            continue

        if not words:
            words = [{
                "text": line_text,
                "startTimeMs": line_start,
                "endTimeMs": line_end,
                "syllables": [{
                    "text": line_text,
                    "raw": line_text,
                    "startTimeMs": line_start,
                    "endTimeMs": line_end,
                }],
            }]

        lines.append({
            "startTimeMs": line_start,
            "endTimeMs": line_end,
            "text": line_text,
            "words": words,
            "isBackground": _is_background_item(item, agents, line_text),
        })

    return lines, meta


class BiniLyricsProvider(LyricProvider):
    """Keyless lookup against LyricsPlus / BiniLyrics v2 API."""

    name = "binilyrics"
    priority = 12
    supports_syllables = True

    def __init__(
        self,
        *,
        http_get_fn: Callable | None = None,
        base_url: str | None = None,
        timeout_s: float = BINILYRICS_TIMEOUT_S,
        cooldown: ProviderCooldown | None = None,
    ):
        self._http_get = http_get_fn
        self._base_url = base_url
        self.timeout_s = float(timeout_s)
        self.cooldown = cooldown or ProviderCooldown(default_s=30.0, max_s=300.0)

    def enabled(self) -> bool:
        return bool(getattr(config, "ENABLE_BINILYRICS", True))

    def in_cooldown(self) -> bool:
        return self.cooldown.active()

    def _get_base_url(self) -> str:
        return (
            self._base_url
            or getattr(config, "BINILYRICS_BASE_URL", BINILYRICS_URL)
        ).rstrip("/")

    def _request_params_list(self, query: TrackQuery) -> list[dict]:
        attempts: list[dict] = []
        isrc = (query.isrc or "").strip()
        if isrc:
            attempts.append({"isrc": isrc})

        title = (query.clean_title or query.title or "").strip()
        artist = (query.primary_artist or query.artist or "").strip()
        if title and artist:
            params: dict = {"title": title, "artist": artist}
            album = (query.album or "").strip()
            if album:
                params["album"] = album
            if query.duration_ms and query.duration_ms > 0:
                params["duration"] = int(round(float(query.duration_ms) / 1000.0))
            attempts.append(params)
        return attempts

    def fetch(
        self,
        query: TrackQuery,
        *,
        lrclib_getter: Callable[[], list[dict]] | None = None,
    ) -> LyricResult | None:
        if not self.enabled() or self.in_cooldown():
            return None

        attempts = self._request_params_list(query)
        if not attempts:
            return None

        url = f"{self._get_base_url()}/v2/lyrics/get"
        headers = {"User-Agent": f"PaprikaLyrics/{APP_VERSION}"}
        getter = self._http_get or http_get

        for params in attempts:
            if self.in_cooldown():
                return None
            try:
                res = getter(
                    url,
                    params=params,
                    headers=headers,
                    timeout=self.timeout_s,
                )
            except Exception as exc:
                debug_log("BiniLyrics request failed:", exc)
                return None

            if res is None:
                return None
            status = getattr(res, "status_code", None)
            if status == 404:
                continue
            if status in (429, 503):
                wait_s = self.cooldown.trip_from_response(res)
                debug_log(
                    f"BiniLyrics rate-limited/unavailable (HTTP {status}); backing off {wait_s:.0f}s."
                )
                return None
            if status != 200 or is_html_response(res):
                continue

            # Support raw TTML responses if ever served directly.
            text = getattr(res, "text", "") or ""
            stripped = text.lstrip("\ufeff \t\r\n")
            if stripped.startswith("<tt"):
                lines, meta = parse_ttml(
                    text.lstrip("\ufeff"),
                    filename_hint="binilyrics.ttml",
                    explicit_word_spaces=True,
                )
                if not meta.get("error") and lines and not lines_look_corrupt(lines):
                    syl_count = count_syllables(lines)
                    timing = "Syllable" if syl_count > 0 else "Line"
                    return LyricResult(
                        lines=lines,
                        source=BINILYRICS_SOURCE_LABEL,
                        attribution=build_binilyrics_attribution(
                            source_url=self._get_base_url(),
                        ),
                        track_id=query.spotify_track_id,
                        syllables=syl_count,
                        timing=timing,
                        provider_id="binilyrics",
                    )
                continue

            try:
                payload = res.json()
            except Exception:
                continue
            if not isinstance(payload, dict):
                continue

            ttml_str = payload.get("ttml")
            if isinstance(ttml_str, str) and ttml_str.lstrip().startswith("<tt"):
                lines, meta = parse_ttml(
                    ttml_str.lstrip("\ufeff"),
                    filename_hint="binilyrics.ttml",
                    explicit_word_spaces=True,
                )
                if not meta.get("error") and lines and not lines_look_corrupt(lines):
                    syl_count = count_syllables(lines)
                    timing = "Syllable" if syl_count > 0 else "Line"
                    return LyricResult(
                        lines=lines,
                        source=BINILYRICS_SOURCE_LABEL,
                        attribution=build_binilyrics_attribution(
                            source_url=payload.get("sourceUrl") or self._get_base_url(),
                        ),
                        track_id=query.spotify_track_id,
                        syllables=syl_count,
                        timing=timing,
                        provider_id="binilyrics",
                    )
                continue

            lines, meta = parse_kpoetools_lyrics(payload)
            if not lines or lines_look_corrupt(lines):
                continue

            payload_type = str(payload.get("type") or "").strip().lower()
            is_line_only = payload_type == "line"
            syl_count = 0 if is_line_only else count_syllables(lines)
            timing = "Syllable" if syl_count > 0 else "Line"
            attribution = build_binilyrics_attribution(
                source_url=meta.get("sourceUrl") or self._get_base_url(),
                songwriters=_extract_songwriters(meta),
                upstream_source=meta.get("source"),
            )
            return LyricResult(
                lines=lines,
                source=BINILYRICS_SOURCE_LABEL,
                attribution=attribution,
                track_id=query.spotify_track_id,
                syllables=syl_count,
                timing=timing,
                provider_id="binilyrics",
            )

        return None
