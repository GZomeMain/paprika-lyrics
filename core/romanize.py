"""
Universal on-the-fly romanization / transliteration post-processor.

Runs asynchronously AFTER initial lyric render so the `T` shortcut works even on
LRCLIB, QRC, and plain TTML tracks that ship without embedded secondary lines.

Tiering (zero ML bloat, lazy-imported on first use):
  - Pure-stdlib script detection (no external deps).
  - Pure-Python Hangul (Revised Romanization) and Cyrillic transliteration.
  - Optional lazy-imported upgrades when installed: `pykakasi` (Japanese) and
    `pypinyin` (Chinese).
  - Bundled universal fallback: `uroman` (Japanese, Chinese, Arabic, Indic,
    Thai, Greek, Hebrew, etc.).

Translation is intentionally NOT implemented here (hook stays extensible via
`enrich_lines_secondary` without bundling heavy MT models or brittle scrapers).
"""

from __future__ import annotations

import threading
from typing import Any

# Lazy-loaded singleton backends (initialized only when a non-Latin track arrives).
_BACKEND_LOCK = threading.Lock()
_KAKASI_STATE: Any = None       # None = untried, False = unavailable, obj = converter
_PYPINYIN_STATE: Any = None     # None = untried, False = unavailable, module = pypinyin
_UROMAN_STATE: Any = None       # None = untried, False = unavailable, obj = Uroman instance

# Standard Revised Romanization tables for Hangul syllable decomposition.
_HANGUL_INITIALS = (
    "g", "kk", "n", "d", "tt", "r", "m", "b", "pp",
    "s", "ss", "", "j", "jj", "ch", "k", "t", "p", "h",
)
_HANGUL_MEDIALS = (
    "a", "ae", "ya", "yae", "eo", "e", "yeo", "ye", "o",
    "wa", "wae", "oe", "yo", "u", "wo", "we", "wi", "yu",
    "eu", "ui", "i",
)
_HANGUL_FINALS = (
    "", "k", "k", "k", "n", "n", "n", "t", "l", "k",
    "m", "p", "l", "l", "p", "l", "m", "p", "p", "t",
    "t", "ng", "t", "t", "k", "t", "p", "t",
)

# Common Cyrillic -> Latin transliteration table (Russian + Ukrainian/Belarusian/Bulgarian/Serbian).
_CYRILLIC_MAP: dict[str, str] = {
    "а": "a", "б": "b", "в": "v", "г": "g", "д": "d", "е": "e", "ё": "yo",
    "ж": "zh", "з": "z", "и": "i", "й": "y", "к": "k", "л": "l", "м": "m",
    "н": "n", "о": "o", "п": "p", "р": "r", "с": "s", "т": "t", "у": "u",
    "ф": "f", "х": "kh", "ц": "ts", "ч": "ch", "ш": "sh", "щ": "shch",
    "ъ": "", "ы": "y", "ь": "", "э": "e", "ю": "yu", "я": "ya",
    "ґ": "g", "є": "ye", "і": "i", "ї": "yi", "ў": "u",
    "ђ": "dj", "ј": "j", "љ": "lj", "њ": "nj", "ћ": "c", "џ": "dz",
}


def _is_kana(cp: int) -> bool:
    return (
        0x3040 <= cp <= 0x30FF      # Hiragana + Katakana
        or 0x31F0 <= cp <= 0x31FF   # Katakana Phonetic Extensions
        or 0xFF66 <= cp <= 0xFF9F   # Halfwidth Katakana
    )


def _is_hangul(cp: int) -> bool:
    return (
        0xAC00 <= cp <= 0xD7AF      # Hangul Syllables
        or 0x1100 <= cp <= 0x11FF   # Hangul Jamo
        or 0x3130 <= cp <= 0x318F   # Hangul Compatibility Jamo
    )


def _is_cjk(cp: int) -> bool:
    return (
        0x4E00 <= cp <= 0x9FFF      # CJK Unified Ideographs
        or 0x3400 <= cp <= 0x4DBF   # CJK Extension A
    )


def _is_cyrillic(cp: int) -> bool:
    return 0x0400 <= cp <= 0x052F


def _is_other_non_latin(cp: int) -> bool:
    return (
        0x0370 <= cp <= 0x03FF      # Greek
        or 0x0590 <= cp <= 0x05FF   # Hebrew
        or 0x0600 <= cp <= 0x06FF   # Arabic
        or 0x0750 <= cp <= 0x077F   # Arabic Supplement
        or 0x0900 <= cp <= 0x0DFF   # Indic scripts (Devanagari..Sinhala)
        or 0x0E00 <= cp <= 0x0EFF   # Thai + Lao
        or 0x10A0 <= cp <= 0x10FF   # Georgian
        or 0x0530 <= cp <= 0x058F   # Armenian
    )


def detect_script(text: str) -> str:
    """
    Classifies the dominant script in a line of text.
    Returns one of: 'japanese', 'korean', 'chinese', 'cyrillic',
    'other_non_latin', or 'latin'.
    """
    if not text:
        return "latin"
    counts = {
        "kana": 0,
        "korean": 0,
        "chinese": 0,
        "cyrillic": 0,
        "other_non_latin": 0,
    }
    for ch in text:
        cp = ord(ch)
        if cp < 0x0370:
            continue
        if _is_kana(cp):
            counts["kana"] += 1
        elif _is_hangul(cp):
            counts["korean"] += 1
        elif _is_cjk(cp):
            counts["chinese"] += 1
        elif _is_cyrillic(cp):
            counts["cyrillic"] += 1
        elif _is_other_non_latin(cp):
            counts["other_non_latin"] += 1

    # Any Kana alongside Kanji means Japanese.
    if counts["kana"] > 0:
        return "japanese"
    best_key = max(("korean", "chinese", "cyrillic", "other_non_latin"), key=counts.__getitem__)
    if counts[best_key] > 0:
        return best_key
    return "latin"


def detect_lines_script(lines: list[dict] | None) -> str:
    """Detects the dominant non-Latin script across a track's lead lines."""
    if not lines:
        return "latin"
    has_kana = False
    tallies: dict[str, int] = {
        "japanese": 0,
        "korean": 0,
        "chinese": 0,
        "cyrillic": 0,
        "other_non_latin": 0,
    }
    for line in lines:
        if not isinstance(line, dict) or line.get("isBackground"):
            continue
        txt = str(line.get("text") or "")
        if not txt:
            continue
        sc = detect_script(txt)
        if sc == "japanese":
            has_kana = True
            tallies["japanese"] += 1
        elif sc in tallies:
            tallies[sc] += 1
    if has_kana:
        return "japanese"
    best = max(tallies, key=tallies.__getitem__)
    return best if tallies[best] > 0 else "latin"


def needs_romanization(lines: list[dict] | None, source: str = "") -> bool:
    """
    Returns True if the track has non-Latin lead lines missing transliteration.
    Skips local TTML overrides (user-curated files) and purely Latin tracks.
    """
    if not lines:
        return False
    if source and "local" in source.lower():
        return False
    non_latin_total = 0
    non_latin_missing = 0
    for line in lines:
        if not isinstance(line, dict) or line.get("isBackground"):
            continue
        txt = str(line.get("text") or "").strip()
        if not txt:
            continue
        if detect_script(txt) == "latin":
            continue
        non_latin_total += 1
        if not str(line.get("transliteration") or "").strip():
            non_latin_missing += 1
    if non_latin_total == 0:
        return False
    return non_latin_missing > 0


def romanize_hangul(text: str) -> str:
    """Pure-Python Hangul -> Revised Romanization."""
    out: list[str] = []
    for ch in text:
        cp = ord(ch)
        if 0xAC00 <= cp <= 0xD7A3:
            s_index = cp - 0xAC00
            l_idx = s_index // 588
            v_idx = (s_index % 588) // 28
            t_idx = s_index % 28
            out.append(_HANGUL_INITIALS[l_idx])
            out.append(_HANGUL_MEDIALS[v_idx])
            out.append(_HANGUL_FINALS[t_idx])
        else:
            out.append(ch)
    return "".join(out)


def romanize_cyrillic(text: str) -> str:
    """Pure-Python Cyrillic -> Latin transliteration preserving capitalization."""
    out: list[str] = []
    for ch in text:
        low = ch.lower()
        mapped = _CYRILLIC_MAP.get(low)
        if mapped is None:
            out.append(ch)
        elif ch != low and mapped:
            out.append(mapped.capitalize())
        else:
            out.append(mapped)
    return "".join(out)


def _get_pykakasi():
    global _KAKASI_STATE
    with _BACKEND_LOCK:
        if _KAKASI_STATE is None:
            try:
                import pykakasi  # type: ignore[import-not-found]
                _KAKASI_STATE = pykakasi.kakasi()
            except Exception:
                _KAKASI_STATE = False
        return _KAKASI_STATE or None


def _get_pypinyin():
    global _PYPINYIN_STATE
    with _BACKEND_LOCK:
        if _PYPINYIN_STATE is None:
            try:
                import pypinyin  # type: ignore[import-not-found]
                _PYPINYIN_STATE = pypinyin
            except Exception:
                _PYPINYIN_STATE = False
        return _PYPINYIN_STATE or None


def _get_uroman():
    global _UROMAN_STATE
    with _BACKEND_LOCK:
        if _UROMAN_STATE is None:
            try:
                import uroman  # type: ignore[import-not-found]
                _UROMAN_STATE = uroman.Uroman()
            except Exception:
                _UROMAN_STATE = False
        return _UROMAN_STATE or None


def _try_pykakasi(text: str) -> str | None:
    kks = _get_pykakasi()
    if kks is None:
        return None
    try:
        items = kks.convert(text)
        parts: list[str] = []
        for item in items:
            hep = str(item.get("hepburn") or item.get("orig") or "")
            if not hep:
                continue
            if parts and not parts[-1].endswith(" ") and not hep.startswith(" "):
                if parts[-1][-1].isalnum() and hep[0].isalnum():
                    parts.append(" ")
            parts.append(hep)
        return " ".join("".join(parts).split())
    except Exception:
        return None


def _try_pypinyin(text: str) -> str | None:
    mod = _get_pypinyin()
    if mod is None:
        return None
    try:
        tokens = mod.lazy_pinyin(text, style=mod.Style.NORMAL)
        parts: list[str] = []
        for tok in tokens:
            t = str(tok)
            if not t:
                continue
            if parts and parts[-1][-1].isalnum() and t[0].isalnum():
                parts.append(" ")
            parts.append(t)
        return " ".join("".join(parts).split())
    except Exception:
        return None


def _try_uroman(text: str) -> str | None:
    ur = _get_uroman()
    if ur is None:
        return None
    try:
        result = ur.romanize_string(text)
        return " ".join(str(result).split()) if result else None
    except Exception:
        return None


def romanize_text(text: str, script: str | None = None) -> str:
    """
    Romanizes a single line of text. Returns '' when text is already Latin,
    empty, or no converter produced a distinct romanized string.
    """
    cleaned = str(text or "").strip()
    if not cleaned:
        return ""
    resolved = script or detect_script(cleaned)
    if resolved == "latin":
        return ""

    result: str | None = None
    if resolved == "japanese":
        result = _try_pykakasi(cleaned) or _try_uroman(cleaned)
    elif resolved == "chinese":
        result = _try_pypinyin(cleaned) or _try_uroman(cleaned)
    elif resolved == "korean":
        result = romanize_hangul(cleaned)
    elif resolved == "cyrillic":
        result = romanize_cyrillic(cleaned)
    else:
        result = _try_uroman(cleaned)

    if not result:
        return ""
    normalized = " ".join(result.split()).strip()
    if not normalized or normalized == cleaned:
        return ""
    return normalized


def enrich_lines_secondary(
    lines: list[dict] | None,
    source: str = "",
) -> tuple[list[dict], list[dict]]:
    """
    Enriches lead lines missing `transliteration` (extensible hook for future
    secondary-line processors). Does not mutate input dicts in place.

    Returns:
        (enriched_lines, patches) where each patch is
        {"index": int, "transliteration": str}.
    """
    if not lines or not needs_romanization(lines, source):
        return (list(lines) if lines else []), []

    dominant_script = detect_lines_script(lines)
    if dominant_script == "latin":
        return list(lines), []

    enriched: list[dict] = []
    patches: list[dict] = []
    for idx, line in enumerate(lines):
        if not isinstance(line, dict):
            enriched.append(line)
            continue
        if line.get("isBackground") or str(line.get("transliteration") or "").strip():
            enriched.append(line)
            continue
        txt = str(line.get("text") or "").strip()
        if not txt:
            enriched.append(line)
            continue
        line_script = detect_script(txt)
        if line_script == "latin":
            enriched.append(line)
            continue
        # Preserve dominant script for pure Kanji lines in a Japanese song.
        effective_script = (
            "japanese"
            if dominant_script == "japanese" and line_script == "chinese"
            else line_script
        )
        rom = romanize_text(txt, script=effective_script)
        if rom:
            updated = dict(line)
            updated["transliteration"] = rom
            enriched.append(updated)
            patches.append({"index": idx, "transliteration": rom})
        else:
            enriched.append(line)
    return enriched, patches
