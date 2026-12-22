"""QQ Music QRC plaintext word-synced parser and optional provider hook.

Note: Live QQ Music `lyric_download.fcg` responses use a hex-encoded, modified
TripleDES (non-standard S-box) + zlib payload. By default live QQ scraping is
disabled (`ENABLE_QQ_QRC_LIVE=False`); this module provides a clean plaintext
`parse_qrc()` parser and pluggable `QrcProvider` for plaintext QRC sources.
"""

from __future__ import annotations

import re
from typing import Callable
import config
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
    lines_look_corrupt,
)


QRC_SOURCE_LABEL = "QQ Music (QRC)"
QRC_URL = "https://y.qq.com"
_EXTENDED_SYL_MS = 550.0

_QRC_META_RE = re.compile(r"^\[([a-zA-Z]+):(.*)\]$")
_QRC_LINE_RE = re.compile(r"^\[(\d+),(\d+)\](.*)$")
# Word token precedes timestamp in QRC: word(startMs,durMs)
_QRC_WORD_RE = re.compile(r"([^()]+?)\((\d+),(\d+)\)")


def build_qrc_attribution() -> dict:
    return {
        "provider": "qq_music",
        "provider_label": "QQ Music",
        "raw_source": "qq_qrc",
        "songwriters": [],
        "maker": None,
        "uploader": None,
        "url": QRC_URL,
    }


def parse_qrc(text: str) -> list[dict]:
    """Parses plaintext QRC lyrics into Paprika's normalized line/syllable schema."""
    if not isinstance(text, str) or not text.strip():
        return []

    offset_ms = 0.0
    raw_lines: list[str] = []
    for raw_line in text.splitlines():
        stripped = raw_line.strip()
        if not stripped:
            continue
        m_meta = _QRC_META_RE.match(stripped)
        if m_meta and not m_meta.group(1).isdigit():
            if m_meta.group(1).lower() == "offset":
                try:
                    offset_ms = float(m_meta.group(2).strip())
                except (ValueError, TypeError):
                    offset_ms = 0.0
            continue
        raw_lines.append(stripped)

    lines: list[dict] = []
    for stripped in raw_lines:
        m_line = _QRC_LINE_RE.match(stripped)
        if not m_line:
            continue
        line_start = max(0.0, float(m_line.group(1)) + offset_ms)
        line_dur = max(0.0, float(m_line.group(2)))
        payload = m_line.group(3)

        tokens = list(_QRC_WORD_RE.finditer(payload))
        if not tokens:
            continue

        words: list[dict] = []
        current_syls: list[dict] = []
        text_parts: list[str] = []

        for idx, tok in enumerate(tokens):
            raw_txt = tok.group(1)
            tok_start = max(0.0, float(tok.group(2)) + offset_ms)
            tok_dur = float(tok.group(3))
            if tok_dur <= 0.0:
                if idx + 1 < len(tokens):
                    next_start = max(0.0, float(tokens[idx + 1].group(2)) + offset_ms)
                    tok_dur = max(1.0, next_start - tok_start) if next_start > tok_start else 1.0
                else:
                    tok_dur = 1.0
            tok_end = tok_start + tok_dur
            text_parts.append(raw_txt)

            cleaned = clean_syllable_text(raw_txt)
            if cleaned:
                current_syls.append({
                    "text": cleaned,
                    "raw": raw_txt,
                    "startTimeMs": tok_start,
                    "endTimeMs": tok_end,
                    "isExtended": tok_dur >= _EXTENDED_SYL_MS,
                })
            if raw_txt != raw_txt.rstrip() and current_syls:
                words.append(build_word(current_syls))
                current_syls = []

        if current_syls:
            words.append(build_word(current_syls))

        full_text = "".join(text_parts).strip()
        if not full_text or not words:
            continue

        last_end = words[-1]["endTimeMs"]
        line_end = max(line_start + line_dur, last_end)
        if line_end <= line_start:
            line_end = line_start + 100.0

        lines.append({
            "startTimeMs": line_start,
            "endTimeMs": line_end,
            "text": full_text,
            "words": words,
            "isBackground": is_backing_vocal_text(full_text),
        })

    lines.sort(key=lambda l: (l["startTimeMs"], bool(l.get("isBackground"))))
    return lines


class QrcProvider(LyricProvider):
    """Plaintext QRC provider adapter (live encrypted QQ scraping disabled by default)."""

    name = "qq_qrc"
    priority = 35
    supports_syllables = True

    def __init__(
        self,
        *,
        qrc_fetcher: Callable[[TrackQuery], str | None] | None = None,
        cooldown: ProviderCooldown | None = None,
    ):
        self._qrc_fetcher = qrc_fetcher
        self.cooldown = cooldown or ProviderCooldown(default_s=60.0, max_s=300.0)

    def enabled(self) -> bool:
        return bool(self._qrc_fetcher) or bool(config.ENABLE_QQ_QRC_LIVE)

    def in_cooldown(self) -> bool:
        return self.cooldown.active()

    def fetch(
        self,
        query: TrackQuery,
        *,
        lrclib_getter: Callable[[], list[dict]] | None = None,
    ) -> LyricResult | None:
        if not self.enabled() or self.in_cooldown() or self._qrc_fetcher is None:
            return None
        try:
            raw_qrc = self._qrc_fetcher(query)
        except Exception:
            return None
        if not isinstance(raw_qrc, str) or not raw_qrc.strip():
            return None
        lines = parse_qrc(raw_qrc)
        if not lines or lines_look_corrupt(lines):
            return None
        syl_count = count_syllables(lines)
        if syl_count <= 0:
            return None
        return LyricResult(
            lines=lines,
            source=QRC_SOURCE_LABEL,
            attribution=build_qrc_attribution(),
            track_id=query.spotify_track_id,
            syllables=syl_count,
            timing="Syllable",
            provider_id="qq_music",
        )
