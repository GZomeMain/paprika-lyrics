"""NetEase Cloud Music YRC word-synced lyrics parser and best-effort provider."""

from __future__ import annotations

import re
from typing import Callable
import config
from config import debug_log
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


NETEASE_SOURCE_LABEL = "NetEase (YRC)"
NETEASE_SEARCH_URL = "https://music.163.com/api/cloudsearch/pc"
NETEASE_LYRIC_URL = "https://music.163.com/api/song/lyric/v1"
NETEASE_URL = "https://music.163.com"
NETEASE_TIMEOUT_S = 2.5
NETEASE_DURATION_TOLERANCE_MS = 7000.0
_EXTENDED_SYL_MS = 550.0
_BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)

_YRC_LINE_RE = re.compile(r"^\[(\d+),(\d+)\](.*)$")
_YRC_WORD_RE = re.compile(r"\((\d+),(\d+),\d+\)(.*?)(?=\(\d+,\d+,\d+\)|$)")
_LRC_TIME_RE = re.compile(r"^\[(\d+):(\d+(?:\.\d+)?)\](.*)$")


def build_netease_attribution() -> dict:
    return {
        "provider": "netease",
        "provider_label": "NetEase Cloud Music",
        "raw_source": "netease_yrc",
        "songwriters": [],
        "maker": None,
        "uploader": None,
        "url": NETEASE_URL,
    }


def _parse_timed_aux_lrc(text: str) -> list[tuple[float, str]]:
    """Parses optional aligned translation/transliteration LRC lines to (ms, text)."""
    entries: list[tuple[float, str]] = []
    if not isinstance(text, str) or not text.strip():
        return entries
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("{"):
            continue
        m = _LRC_TIME_RE.match(line)
        if not m:
            continue
        mins = int(m.group(1))
        secs = float(m.group(2))
        body = m.group(3).strip()
        if body:
            entries.append((mins * 60_000.0 + secs * 1000.0, body))
    entries.sort(key=lambda item: item[0])
    return entries


def _nearest_aux_text(entries: list[tuple[float, str]], target_ms: float, max_diff_ms: float = 500.0) -> str:
    if not entries:
        return ""
    best_text = ""
    best_diff = max_diff_ms + 1.0
    for ts_ms, txt in entries:
        diff = abs(ts_ms - target_ms)
        if diff < best_diff:
            best_diff = diff
            best_text = txt
    return best_text if best_diff <= max_diff_ms else ""


def parse_yrc(
    text: str,
    translation_text: str = "",
    transliteration_text: str = "",
) -> list[dict]:
    """
    Parses NetEase YRC word-synced lyrics into Paprika's normalized line schema.
    Skips JSON metadata headers and clamps zero/negative durations defensively.
    """
    if not isinstance(text, str) or not text.strip():
        return []

    trans_entries = _parse_timed_aux_lrc(translation_text)
    roma_entries = _parse_timed_aux_lrc(transliteration_text)

    lines: list[dict] = []
    for raw_line in text.splitlines():
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("{"):
            continue
        m_line = _YRC_LINE_RE.match(stripped)
        if not m_line:
            continue
        line_start = float(m_line.group(1))
        line_dur = max(0.0, float(m_line.group(2)))
        payload = m_line.group(3)

        tokens = list(_YRC_WORD_RE.finditer(payload))
        if not tokens:
            continue

        words: list[dict] = []
        current_syls: list[dict] = []
        text_parts: list[str] = []

        for idx, tok in enumerate(tokens):
            tok_start = float(tok.group(1))
            tok_dur = float(tok.group(2))
            raw_txt = tok.group(3)
            if tok_dur <= 0.0:
                if idx + 1 < len(tokens):
                    next_start = float(tokens[idx + 1].group(1))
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
            # Trailing whitespace marks a word boundary in YRC payloads.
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

        line_dict = {
            "startTimeMs": line_start,
            "endTimeMs": line_end,
            "text": full_text,
            "words": words,
            "isBackground": is_backing_vocal_text(full_text),
        }
        if trans_entries:
            line_dict["translation"] = _nearest_aux_text(trans_entries, line_start)
        if roma_entries:
            line_dict["transliteration"] = _nearest_aux_text(roma_entries, line_start)
        lines.append(line_dict)

    lines.sort(key=lambda l: (l["startTimeMs"], bool(l.get("isBackground"))))
    return lines


def _norm_text(val: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"[^\w\s]", "", (val or "").lower())).strip()


def _pick_netease_song_id(songs: list, query: TrackQuery) -> int | None:
    if not isinstance(songs, list) or not songs:
        return None
    target_title = _norm_text(query.clean_title or query.title)
    target_artist = _norm_text(query.primary_artist or query.artist)
    target_dur = query.duration_ms if (query.duration_ms and query.duration_ms > 0) else None

    best_id = None
    best_score = float("inf")
    for song in songs:
        if not isinstance(song, dict) or not song.get("id"):
            continue
        s_title = _norm_text(str(song.get("name") or ""))
        artists = song.get("ar") or song.get("artists") or []
        artist_names = [_norm_text(str(a.get("name") or "")) for a in artists if isinstance(a, dict)]
        title_ok = bool(target_title and (target_title == s_title or target_title in s_title or s_title in target_title))
        artist_ok = (not target_artist) or any(
            target_artist in a or a in target_artist for a in artist_names if a
        )
        if not title_ok or not artist_ok:
            continue

        dur_penalty = 0.0
        if target_dur is not None:
            raw_dt = song.get("dt") or song.get("duration")
            try:
                song_dt = float(raw_dt)
            except (TypeError, ValueError):
                song_dt = 0.0
            if song_dt > 0:
                diff = abs(song_dt - target_dur)
                if diff > NETEASE_DURATION_TOLERANCE_MS:
                    continue
                dur_penalty = diff
            else:
                dur_penalty = NETEASE_DURATION_TOLERANCE_MS

        exact_bonus = 0.0 if s_title == target_title else 500.0
        score = dur_penalty + exact_bonus
        if score < best_score:
            best_score = score
            best_id = int(song["id"])
    return best_id


class NetEaseYrcProvider(LyricProvider):
    """Best-effort keyless NetEase YRC word-synced provider with fail-fast guards."""

    name = "netease_yrc"
    priority = 30
    supports_syllables = True

    def __init__(
        self,
        *,
        http_get_fn: Callable | None = None,
        http_post_fn: Callable | None = None,
        timeout_s: float = NETEASE_TIMEOUT_S,
        cooldown: ProviderCooldown | None = None,
    ):
        self._http_get = http_get_fn
        self._http_post = http_post_fn
        self.timeout_s = float(timeout_s)
        self.cooldown = cooldown or ProviderCooldown(default_s=60.0, max_s=300.0)

    def enabled(self) -> bool:
        return bool(config.ENABLE_NETEASE_YRC)

    def in_cooldown(self) -> bool:
        return self.cooldown.active()

    def _headers(self) -> dict[str, str]:
        return {
            "Referer": "https://music.163.com/",
            "Origin": "https://music.163.com",
            "User-Agent": _BROWSER_UA,
            "Content-Type": "application/x-www-form-urlencoded",
        }

    def _default_post(self, url: str, data: dict, headers: dict, timeout: float):
        import requests
        return requests.post(url, data=data, headers=headers, timeout=timeout)

    def _search_song_id(self, query: TrackQuery) -> int | None:
        search_term = f"{query.clean_title or query.title} {query.primary_artist or query.artist}".strip()
        if not search_term:
            return None
        poster = self._http_post or self._default_post
        try:
            res = poster(
                NETEASE_SEARCH_URL,
                data={"s": search_term, "type": 1, "limit": 5, "offset": 0},
                headers=self._headers(),
                timeout=self.timeout_s,
            )
        except Exception as exc:
            debug_log("NetEase YRC search failed:", exc)
            return None

        if res is None:
            return None
        status = getattr(res, "status_code", None)
        if status in (403, 429, 503):
            wait_s = self.cooldown.trip_from_response(res)
            debug_log(f"NetEase YRC search blocked/rate-limited (HTTP {status}); backing off {wait_s:.0f}s.")
            return None
        if status != 200 or is_html_response(res):
            return None
        try:
            payload = res.json()
        except Exception:
            return None
        if not isinstance(payload, dict):
            return None
        songs = ((payload.get("result") or {}).get("songs") or []) if isinstance(payload.get("result"), dict) else []
        return _pick_netease_song_id(songs, query)

    def fetch(
        self,
        query: TrackQuery,
        *,
        lrclib_getter: Callable[[], list[dict]] | None = None,
    ) -> LyricResult | None:
        if not self.enabled() or self.in_cooldown():
            return None
        song_id = self._search_song_id(query)
        if not song_id:
            return None

        getter = self._http_get or http_get
        try:
            res = getter(
                NETEASE_LYRIC_URL,
                params={
                    "id": song_id,
                    "lv": -1,
                    "tv": -1,
                    "rv": -1,
                    "kv": -1,
                    "yv": -1,
                    "ytv": -1,
                    "yrv": -1,
                },
                headers=self._headers(),
                timeout=self.timeout_s,
            )
        except Exception as exc:
            debug_log("NetEase YRC lyric request failed:", exc)
            return None

        if res is None:
            return None
        status = getattr(res, "status_code", None)
        if status in (403, 429, 503):
            wait_s = self.cooldown.trip_from_response(res)
            debug_log(f"NetEase YRC lyric blocked/rate-limited (HTTP {status}); backing off {wait_s:.0f}s.")
            return None
        if status != 200 or is_html_response(res):
            return None
        try:
            payload = res.json()
        except Exception:
            return None
        if not isinstance(payload, dict):
            return None

        yrc_block = payload.get("yrc")
        yrc_text = yrc_block.get("lyric") if isinstance(yrc_block, dict) else ""
        if not isinstance(yrc_text, str) or not yrc_text.strip():
            return None

        ytlrc_block = payload.get("ytlrc")
        yromalrc_block = payload.get("yromalrc")
        trans_text = ytlrc_block.get("lyric") if isinstance(ytlrc_block, dict) else ""
        roma_text = yromalrc_block.get("lyric") if isinstance(yromalrc_block, dict) else ""

        lines = parse_yrc(yrc_text, translation_text=trans_text or "", transliteration_text=roma_text or "")
        if not lines or lines_look_corrupt(lines):
            return None
        syl_count = count_syllables(lines)
        if syl_count <= 0:
            return None

        return LyricResult(
            lines=lines,
            source=NETEASE_SOURCE_LABEL,
            attribution=build_netease_attribution(),
            track_id=query.spotify_track_id,
            syllables=syl_count,
            timing="Syllable",
            provider_id="netease",
        )
