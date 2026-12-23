"""Pluggable lyric provider pipeline for Paprika Lyrics."""

from core.providers.base import (
    LyricProvider,
    LyricResult,
    NegativeMissCache,
    ProviderCooldown,
    TrackQuery,
    is_html_response,
    lines_look_corrupt,
    parse_retry_after,
)
from core.providers.amll import AmllTtmlProvider, build_amll_attribution
from core.providers.better_lyrics import (
    BetterLyricsPortatoProvider,
    BetterLyricsProvider,
    build_better_lyrics_attribution,
    build_better_lyrics_portato_attribution,
)
from core.providers.binilyrics import (
    BiniLyricsProvider,
    build_binilyrics_attribution,
    parse_kpoetools_lyrics,
)
from core.providers.lrclib import LrclibProvider, build_lrclib_attribution
from core.providers.musixmatch import (
    MusixmatchProvider,
    build_musixmatch_attribution,
    parse_richsync,
)
from core.providers.qrc import QrcProvider, build_qrc_attribution, parse_qrc
from core.providers.spicy import SpicyProvider
from core.providers.unison import UnisonProvider, build_unison_attribution
from core.providers.yrc import NetEaseYrcProvider, build_netease_attribution, parse_yrc

__all__ = [
    "LyricProvider",
    "LyricResult",
    "NegativeMissCache",
    "ProviderCooldown",
    "TrackQuery",
    "is_html_response",
    "lines_look_corrupt",
    "parse_retry_after",
    "AmllTtmlProvider",
    "BetterLyricsPortatoProvider",
    "BetterLyricsProvider",
    "BiniLyricsProvider",
    "MusixmatchProvider",
    "NetEaseYrcProvider",
    "QrcProvider",
    "SpicyProvider",
    "UnisonProvider",
    "LrclibProvider",
    "build_amll_attribution",
    "build_better_lyrics_attribution",
    "build_better_lyrics_portato_attribution",
    "build_binilyrics_attribution",
    "build_lrclib_attribution",
    "build_musixmatch_attribution",
    "build_netease_attribution",
    "build_qrc_attribution",
    "build_unison_attribution",
    "parse_kpoetools_lyrics",
    "parse_qrc",
    "parse_richsync",
    "parse_yrc",
]
