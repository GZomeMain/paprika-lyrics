"""Base interfaces, cooldown tracking, and helpers for lyric providers."""

from __future__ import annotations

from abc import ABC, abstractmethod
from collections import OrderedDict
from dataclasses import dataclass, field
import math
import threading
import time
from typing import Callable


MAX_RETRY_AFTER_S = 300.0
DEFAULT_RETRY_AFTER_S = 10.0

_DUPLICATE_LINE_THRESHOLD = 3
_MIN_DUPLICATE_TEXT_CHARS = 2


@dataclass
class TrackQuery:
    """Normalized track descriptor shared across all providers in a single load."""

    title: str
    artist: str
    clean_title: str
    primary_artist: str
    album: str | None = None
    duration_ms: float | None = None
    spotify_track_id: str | None = None
    isrc: str | None = None
    metadata_source: str = "smtc"
    cache_key: str = ""


@dataclass
class LyricResult:
    """Normalized result returned by a LyricProvider on a hit."""

    lines: list[dict]
    source: str
    attribution: dict
    track_id: str | None = None
    syllables: int = 0
    timing: str = ""
    provider_id: str = ""
    cacheable: bool = True
    extra_diag: dict = field(default_factory=dict)


def parse_retry_after(
    res,
    default_s: float = DEFAULT_RETRY_AFTER_S,
    max_s: float = MAX_RETRY_AFTER_S,
) -> float:
    """Parses Retry-After header seconds from an HTTP response, clamped to (0, max_s]."""
    headers = getattr(res, "headers", None) or {}
    raw = headers.get("Retry-After") if hasattr(headers, "get") else None
    if raw is None and hasattr(headers, "get"):
        raw = headers.get("retry-after")
    if raw is not None:
        try:
            secs = float(str(raw).strip())
            if math.isfinite(secs) and secs > 0:
                return min(secs, max_s)
        except (ValueError, TypeError):
            pass
    return default_s


class ProviderCooldown:
    """Thread-safe per-provider monotonic cooldown tracker."""

    def __init__(self, default_s: float = DEFAULT_RETRY_AFTER_S, max_s: float = MAX_RETRY_AFTER_S):
        self._lock = threading.Lock()
        self._until = 0.0
        self.default_s = float(default_s)
        self.max_s = float(max_s)

    def remaining(self) -> float:
        with self._lock:
            return max(0.0, self._until - time.monotonic())

    def active(self) -> bool:
        return self.remaining() > 0.0

    def trip(self, seconds: float | None = None) -> float:
        dur = self.default_s if seconds is None else max(0.0, min(float(seconds), self.max_s))
        if dur <= 0.0:
            return 0.0
        with self._lock:
            self._until = max(self._until, time.monotonic() + dur)
        return dur

    def trip_from_response(self, res) -> float:
        secs = parse_retry_after(res, default_s=self.default_s, max_s=self.max_s)
        return self.trip(secs)

    def reset(self) -> None:
        with self._lock:
            self._until = 0.0


class NegativeMissCache:
    """Bounded in-memory TTL cache recording recent per-provider track misses."""

    def __init__(self, max_entries: int = 500, ttl_seconds: float = 3600.0):
        self._lock = threading.Lock()
        self._max_entries = max(1, int(max_entries))
        self._ttl_seconds = max(0.0, float(ttl_seconds))
        self._entries: OrderedDict[tuple[str, str], float] = OrderedDict()

    def is_miss(self, provider: str, key: str) -> bool:
        if not provider or not key or self._ttl_seconds <= 0.0:
            return False
        now = time.monotonic()
        entry_key = (provider, key)
        with self._lock:
            expires_at = self._entries.get(entry_key)
            if expires_at is None:
                return False
            if now >= expires_at:
                self._entries.pop(entry_key, None)
                return False
            self._entries.move_to_end(entry_key)
            return True

    def record_miss(self, provider: str, key: str, ttl_seconds: float | None = None) -> None:
        if not provider or not key:
            return
        ttl = self._ttl_seconds if ttl_seconds is None else max(0.0, float(ttl_seconds))
        if ttl <= 0.0:
            return
        expires_at = time.monotonic() + ttl
        entry_key = (provider, key)
        with self._lock:
            if entry_key in self._entries:
                self._entries.move_to_end(entry_key)
            self._entries[entry_key] = expires_at
            while len(self._entries) > self._max_entries:
                self._entries.popitem(last=False)

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()

    def __len__(self) -> int:
        with self._lock:
            return len(self._entries)


def lines_look_corrupt(lines) -> bool:
    """
    Flags payloads where >=3 identical non-background lead lines share the same
    positive rounded millisecond timestamp (indicating broken offset clamping).
    """
    if not isinstance(lines, list) or not lines:
        return False
    seen: dict[tuple[int, str], int] = {}
    for line in lines:
        if not isinstance(line, dict) or line.get("isBackground"):
            continue
        text = (line.get("text") or "").strip().lower()
        if len(text) < _MIN_DUPLICATE_TEXT_CHARS:
            continue
        ts = line.get("startTimeMs")
        if not isinstance(ts, (int, float)) or not math.isfinite(ts) or ts <= 0:
            continue
        key = (int(round(ts)), text)
        count = seen.get(key, 0) + 1
        if count >= _DUPLICATE_LINE_THRESHOLD:
            return True
        seen[key] = count
    return False


def is_html_response(res) -> bool:
    """Returns True if an HTTP response appears to be an HTML error/anti-bot page."""
    headers = getattr(res, "headers", None) or {}
    ctype = ""
    if hasattr(headers, "get"):
        ctype = str(headers.get("Content-Type") or headers.get("content-type") or "").lower()
    if "text/html" in ctype or "application/xhtml" in ctype:
        return True
    text = getattr(res, "text", None)
    if isinstance(text, str):
        head = text.lstrip()[:64].lower()
        if head.startswith("<!doctype html") or head.startswith("<html"):
            return True
    return False


class LyricProvider(ABC):
    """Contract for a pluggable lyric provider in Paprika's fetch waterfall."""

    name: str = ""
    priority: int = 100
    supports_syllables: bool = False

    def enabled(self) -> bool:
        return True

    def in_cooldown(self) -> bool:
        return False

    @abstractmethod
    def fetch(
        self,
        query: TrackQuery,
        *,
        lrclib_getter: Callable[[], list[dict]] | None = None,
    ) -> LyricResult | None:
        """Attempts to fetch and normalize lyrics for `query`. Returns None on miss."""
