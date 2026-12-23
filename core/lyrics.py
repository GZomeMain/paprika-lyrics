from concurrent.futures import ThreadPoolExecutor
import threading
import time
from typing import Callable
import config
from config import (get_spicy_api_key, APP_VERSION, PARSER_VERSION,
                    debug_log, warn_missing_api_key)
from storage import CACHE
from core.metadata import extract_clean_metadata, track_cache_key
from core.resolver import http_get, resolve_spotify_track_id
from core.parser import count_syllables, parse_spicy_body, parse_lrc
from core.ttml_library import TTML_LIBRARY
from core.providers import (
    AmllTtmlProvider,
    BetterLyricsPortatoProvider,
    BetterLyricsProvider,
    BiniLyricsProvider,
    MusixmatchProvider,
    NetEaseYrcProvider,
    NegativeMissCache,
    QrcProvider,
    TrackQuery,
    UnisonProvider,
    build_amll_attribution,
    build_better_lyrics_attribution,
    build_better_lyrics_portato_attribution,
    build_binilyrics_attribution,
    build_lrclib_attribution,
    build_musixmatch_attribution,
    build_netease_attribution,
    build_qrc_attribution,
    build_unison_attribution,
    lines_look_corrupt as _shared_lines_look_corrupt,
)

ASYNC_EXECUTOR = ThreadPoolExecutor(max_workers=4)

_MISS_CACHE = NegativeMissCache(
    max_entries=config.PROVIDER_MISS_MAX_ENTRIES,
    ttl_seconds=config.PROVIDER_MISS_TTL_SECONDS,
)


def _spicy_http_get(*args, **kwargs):
    return http_get(*args, **kwargs)


def _spicy_resolve_track_id(*args, **kwargs):
    return resolve_spotify_track_id(*args, **kwargs)


BINILYRICS_PROVIDER = BiniLyricsProvider(http_get_fn=_spicy_http_get)
BETTER_LYRICS_PROVIDER = BetterLyricsProvider(http_get_fn=_spicy_http_get)
BETTER_LYRICS_PORTATO_PROVIDER = BetterLyricsPortatoProvider(http_get_fn=_spicy_http_get)
UNISON_PROVIDER = UnisonProvider(http_get_fn=_spicy_http_get)
AMLL_PROVIDER = AmllTtmlProvider(
    http_get_fn=_spicy_http_get,
    spotify_resolver=_spicy_resolve_track_id,
)
MUSIXMATCH_PROVIDER = MusixmatchProvider(http_get_fn=_spicy_http_get)
NETEASE_YRC_PROVIDER = NetEaseYrcProvider(http_get_fn=_spicy_http_get)
QRC_PROVIDER = QrcProvider()


def get_provider_prefs() -> dict:
    """Returns normalized provider toggles, priority order, and preferred override."""
    try:
        raw = CACHE.get_setting("provider_prefs")
    except Exception:
        raw = None
    return config.normalize_provider_prefs(raw)

_API_KEY_WARNED = False
_SPICY_COOLDOWN_LOCK = threading.Lock()
_SPICY_COOLDOWN_UNTIL = 0.0
_LAST_AUTH_REJECT: tuple[str, str] | None = None
_MAX_RETRY_AFTER_S = 300.0
_DEFAULT_RETRY_AFTER_S = 10.0

_SPICY_AUTH_CODE_MAP = {
    "sdk_only": (
        "key-sdk-only",
        "Client keys now require the browser SDK on /v1; desktop access requires developer approval (hi@spicylyrics.org).",
    ),
    "approved_only": (
        "key-not-approved",
        "This app or key is not approved under Spicy Lyrics' approved-apps policy.",
    ),
    "not_approved": (
        "key-not-approved",
        "This app or key is not yet approved on Spicy Lyrics.",
    ),
    "wrong_app_type": (
        "key-refused",
        "This key's application type cannot call /v1 directly.",
    ),
    "origin_not_allowed": (
        "key-refused",
        "This origin is not in the application's allowed sites list.",
    ),
    "endpoint_disabled": (
        "key-refused",
        "This endpoint is not enabled for your Spicy Lyrics account.",
    ),
    "missing_scope": (
        "key-refused",
        "This key does not have permission to read lyrics.",
    ),
}


def classify_spicy_auth_error(status_code: int, err_code: str = "", err_msg: str = "") -> tuple[str, str]:
    """Maps Spicy Lyrics 401/403 API error codes to (resolve_note, user_hint)."""
    code_norm = (err_code or "").strip().lower()
    if code_norm in _SPICY_AUTH_CODE_MAP:
        return _SPICY_AUTH_CODE_MAP[code_norm]
    return "key-refused", ""


def _set_last_auth_reject(api_key: str, resolve_note: str | None) -> None:
    global _LAST_AUTH_REJECT
    with _SPICY_COOLDOWN_LOCK:
        if api_key and resolve_note:
            _LAST_AUTH_REJECT = (api_key, resolve_note)
        else:
            _LAST_AUTH_REJECT = None


def _get_last_auth_reject(api_key: str) -> str:
    with _SPICY_COOLDOWN_LOCK:
        if _LAST_AUTH_REJECT and _LAST_AUTH_REJECT[0] == api_key:
            return _LAST_AUTH_REJECT[1]
        return ""


def _parse_retry_after(res) -> float:
    """Parses Retry-After header (seconds) with safe bounds for 429/503 responses."""
    try:
        headers = getattr(res, "headers", None) or {}
        raw = headers.get("Retry-After") or headers.get("retry-after")
        if raw is not None:
            secs = float(str(raw).strip())
            if secs > 0:
                return min(secs, _MAX_RETRY_AFTER_S)
    except (ValueError, TypeError):
        pass
    return _DEFAULT_RETRY_AFTER_S


def _extract_spicy_error(res) -> tuple[str, str]:
    """Extracts documented ErrorEnvelope (`Body.error`, `Body.message`) if present."""
    try:
        payload = res.json()
        if isinstance(payload, dict):
            body = payload.get("Body") or payload.get("body")
            if isinstance(body, dict):
                code = str(body.get("error") or "").strip()
                msg = str(body.get("message") or "").strip()
                return code, msg
    except Exception:
        pass
    return "", ""


def _warn_key_once():
    """Prints the missing-API-key notice at most once per process."""
    global _API_KEY_WARNED
    if not get_spicy_api_key() and not _API_KEY_WARNED:
        _API_KEY_WARNED = True
        warn_missing_api_key()


def _lyrics_cache_key(title: str, artist: str, duration_ms: float | None = None,
                      album: str | None = None) -> str:
    """
    Cache key folding in a coarse duration bucket and (when present) the album,
    so two different tracks sharing a title/artist (remasters, live vs studio,
    same-name singles) never collide. Omitting the album keeps the legacy key
    shape so existing cache entries remain reachable.

    The single implementation lives in `core.metadata`: the same identity keys
    the local-TTML bindings, and two sources of truth for "which recording is
    this" would drift apart exactly where it matters.
    """
    return track_cache_key(title, artist, duration_ms, album)


def fetch_lrclib(title: str, artist: str, duration_ms: float | None = None,
                 album: str | None = None) -> list[dict]:
    # Tier 1: exact LRCLIB lookup (unchanged — adding album here would miss
    # entries whose album metadata disagrees with ours).
    try:
        res = http_get(
            "https://lrclib.net/api/get",
            params={"track_name": title, "artist_name": artist},
        )
        if res and res.status_code == 200:
            data = res.json()
            if isinstance(data, dict) and data.get("syncedLyrics"):
                lines = parse_lrc(data["syncedLyrics"])
                if lines:
                    return lines
    except Exception as exc:
        debug_log("LRCLIB exact lookup failed:", exc)

    # Tier 2: fuzzy search. An album-scoped attempt first gives compilations
    # and same-name tracks the right recording; the plain search below is the
    # unchanged fallback that keeps today's hit rate.
    base_params = {"track_name": title, "artist_name": artist}
    if duration_ms and duration_ms > 0:
        base_params["duration"] = int(round(duration_ms / 1000.0))
    attempts = []
    if album:
        album_params = dict(base_params)
        album_params["album_name"] = album
        attempts.append(album_params)
    attempts.append(dict(base_params))

    for params in attempts:
        try:
            res = http_get("https://lrclib.net/api/search", params=params)
            if res and res.status_code == 200:
                results = res.json()
                if isinstance(results, list):
                    candidates = [r for r in results if isinstance(r, dict) and r.get("syncedLyrics")]
                    if duration_ms and duration_ms > 0:
                        target_s = duration_ms / 1000.0
                        def _dur_diff(rec: dict) -> float:
                            try:
                                val = float(rec.get("duration"))
                                return abs(val - target_s)
                            except (ValueError, TypeError):
                                return float("inf")
                        candidates.sort(key=_dur_diff)
                    for item in candidates:
                        lines = parse_lrc(item["syncedLyrics"])
                        if lines:
                            debug_log(f"LRCLIB search matched '{item.get('trackName')}'")
                            return lines
        except Exception as exc:
            debug_log("LRCLIB search failed:", exc)

    return []


def _clean_user_credit(user_obj):
    if not isinstance(user_obj, dict):
        return None
    uid = str(user_obj.get("id") or "").strip()
    uname = str(user_obj.get("username") or user_obj.get("name") or "").strip()
    avatar = str(user_obj.get("avatar") or "").strip()
    url = str(user_obj.get("url") or "").strip()
    if not url and uid:
        url = f"https://spicylyrics.org/uid/{uid}"
    elif url and not (url.startswith("http://") or url.startswith("https://")):
        url = f"https://spicylyrics.org{url if url.startswith('/') else '/' + url}"
    if not uname and not uid:
        return None
    return {
        "id": uid,
        "username": uname or uid,
        "avatar": avatar,
        "url": url,
        "hasProfileBanner": bool(user_obj.get("hasProfileBanner")),
    }


def _build_fallback_attribution(source: str | None = None, ttml: str = "") -> dict:
    s = (source or "").lower().strip()
    if not s or s in ("none", "unknown"):
        return {
            "provider": "unknown",
            "provider_label": "Unknown",
            "raw_source": "Unknown",
            "songwriters": [],
            "maker": None,
            "uploader": None,
        }
    if s.startswith("spicy (") and s.endswith(")"):
        inner = s[7:-1].strip()
        if not inner or inner in ("none", "unknown"):
            return {
                "provider": "unknown",
                "provider_label": "Unknown",
                "raw_source": "Unknown",
                "songwriters": [],
                "maker": None,
                "uploader": None,
            }
    if "lrclib" in s:
        return build_lrclib_attribution()
    if "unison" in s:
        return build_unison_attribution()
    if "amll" in s:
        return build_amll_attribution()
    if "musixmatch" in s or "mxm" in s:
        return build_musixmatch_attribution()
    if "netease" in s or "yrc" in s:
        return build_netease_attribution()
    if "qq" in s or "qrc" in s:
        return build_qrc_attribution()
    if "local" in s or ttml:
        return {
            "provider": "local",
            "provider_label": "Local TTML",
            "raw_source": "Local TTML",
            "songwriters": [],
            "maker": None,
            "uploader": None,
            "file": ttml or "",
        }
    if "apple" in s:
        return {
            "provider": "apple_music",
            "provider_label": "Apple Music",
            "raw_source": "Apple Music",
            "songwriters": [],
            "maker": None,
            "uploader": None,
        }
    if "spotify" in s:
        return {
            "provider": "spotify",
            "provider_label": "Spotify",
            "raw_source": "Spotify",
            "songwriters": [],
            "maker": None,
            "uploader": None,
        }
    if "spicy" in s or "community" in s:
        return {
            "provider": "community",
            "provider_label": "Spicy Lyrics",
            "raw_source": "spicy_lyrics",
            "songwriters": [],
            "maker": None,
            "uploader": None,
        }
    clean_src = str(source).strip() if source is not None else "Unknown"
    return {
        "provider": s.replace(" ", "_"),
        "provider_label": clean_src or "Unknown",
        "raw_source": clean_src or "Unknown",
        "songwriters": [],
        "maker": None,
        "uploader": None,
    }


def _body_needs_lrclib_ref(body: dict) -> bool:
    """
    True only when a Spicy body contains flat-syllable (Path 2) items without
    native `Words` AND without their own `Text`, which are the only items that
    use LRCLIB as a timing reference inside `parse_spicy_body()`.
    """
    if not isinstance(body, dict):
        return False
    body_type = str(body.get("Type") or body.get("type") or "").strip().lower()
    if body_type == "static":
        return False
    content = body.get("Content")
    if content is None:
        content = body.get("content")
    if not isinstance(content, list):
        return False
    for item in content:
        if not isinstance(item, dict):
            continue
        words = item.get("Words")
        if words is None:
            words = item.get("words")
        if isinstance(words, list) and words:
            continue
        syls = item.get("Syllables")
        if syls is None:
            syls = item.get("syllables")
        if not (isinstance(syls, list) and syls):
            continue
        own_text = item.get("Text")
        if own_text is None:
            own_text = item.get("text")
        if not (isinstance(own_text, str) and own_text.strip()):
            return True
    return False


def fetch_spicy_with_id(
    track_id: str,
    lrclib_lines: list[dict] | None = None,
    lrclib_getter: Callable[[], list[dict]] | None = None,
) -> tuple:
    global _SPICY_COOLDOWN_UNTIL
    api_key = get_spicy_api_key()
    if track_id and api_key:
        with _SPICY_COOLDOWN_LOCK:
            cooldown_remaining = _SPICY_COOLDOWN_UNTIL - time.monotonic()
        if cooldown_remaining > 0:
            debug_log(f"Spicy Lyrics rate-limit/service backoff active ({cooldown_remaining:.1f}s remaining).")
            return [], None, None

        url = f"{config.BASE_URL}/v1/lyrics/{track_id}"
        headers = {
            "Authorization": f"Bearer {api_key}",
            "User-Agent": f"PaprikaLyrics/{APP_VERSION}",
        }
        print(f"📡 Querying Spicy Lyrics: {url} ...")
        res = http_get(url, headers=headers, timeout=4.5)
        if res is not None and res.status_code == 200:
            try:
                data = res.json()
            except Exception as exc:
                debug_log("Spicy Lyrics returned non-JSON payload:", exc)
                data = None

            # The API may return either a dict envelope or a bare list of lines.
            if isinstance(data, list):
                body = {"Content": data}
            elif isinstance(data, dict):
                body = data.get("Body") or data.get("body")
                if not isinstance(body, dict):
                    body = data
            else:
                body = None

            if not isinstance(body, dict):
                debug_log("Spicy Lyrics returned an unexpected body type:", type(data).__name__)
                return [], None, None

            ref_lines = lrclib_lines
            if ref_lines is None and lrclib_getter is not None and _body_needs_lrclib_ref(body):
                try:
                    ref_lines = lrclib_getter() or []
                except Exception as exc:
                    debug_log("Lazy LRCLIB reference fetch failed:", exc)
                    ref_lines = []

            try:
                lines, syl_count = parse_spicy_body(body, lrclib_lines=ref_lines)
            except Exception as exc:
                # The parser is defensive, but a shape nobody anticipated must
                # degrade to the LRCLIB fallback rather than propagate. A raise
                # here previously aborted the whole track load.
                debug_log("Spicy payload failed to parse:", exc)
                return [], None, None
            if lines:
                _set_last_auth_reject(api_key, None)
                raw_src = body.get("source")
                if raw_src is None:
                    raw_src = body.get("Source")
                raw_src_clean = str(raw_src).strip() if raw_src is not None else ""
                raw_lower = raw_src_clean.lower()
                if not raw_src_clean or raw_lower in ("none", "unknown", "null"):
                    raw_src_clean = "Unknown"
                    provider_id = "unknown"
                    provider_label = "Unknown"
                elif raw_lower in ("spicy_lyrics", "spicylyrics", "community", "community sync", "spicy", "spicy lyrics"):
                    provider_id = "community"
                    provider_label = "Spicy Lyrics"
                elif "apple" in raw_lower:
                    provider_id = "apple_music"
                    provider_label = "Apple Music"
                elif "spotify" in raw_lower:
                    provider_id = "spotify"
                    provider_label = "Spotify"
                else:
                    provider_id = raw_lower.replace(" ", "_")
                    provider_label = raw_src_clean

                source_label = f"Spicy ({raw_src_clean})"

                songwriters_raw = (
                    body.get("SongWriters") or body.get("songWriters") or
                    body.get("songwriters") or body.get("Songwriters") or []
                )
                songwriters = [
                    str(w).strip() for w in songwriters_raw
                    if isinstance(w, (str, int, float)) and str(w).strip()
                ] if isinstance(songwriters_raw, list) else []

                # Section 6 & Sync Sources: UploadAttribution only applies to community
                # syncs (`spicy_lyrics`). Absent/ignored for commercial or unknown sources.
                maker = None
                uploader = None
                if provider_id == "community":
                    upload_attrib = (
                        body.get("UploadAttribution") or body.get("uploadAttribution") or
                        body.get("upload_attribution") or {}
                    )
                    if isinstance(upload_attrib, dict):
                        maker = _clean_user_credit(upload_attrib.get("Maker") or upload_attrib.get("maker"))
                        uploader = _clean_user_credit(upload_attrib.get("Uploader") or upload_attrib.get("uploader"))

                attribution = {
                    "provider": provider_id,
                    "provider_label": provider_label,
                    "raw_source": raw_src_clean,
                    "songwriters": songwriters,
                    "maker": maker,
                    "uploader": uploader,
                }

                print(f"   ✨ Loaded {len(lines)} lines with {syl_count} exact syllables! ({raw_src_clean})")
                return lines, source_label, attribution
        elif res is not None and res.status_code == 404:
            _set_last_auth_reject(api_key, None)
            print(f"   ℹ️ Spicy Lyrics has no synced syllables for Spotify ID {track_id} (HTTP 404).")
        elif res is not None and res.status_code in (429, 503):
            retry_s = _parse_retry_after(res)
            err_code, err_msg = _extract_spicy_error(res)
            with _SPICY_COOLDOWN_LOCK:
                _SPICY_COOLDOWN_UNTIL = max(_SPICY_COOLDOWN_UNTIL, time.monotonic() + retry_s)
            detail = f" ({err_code}: {err_msg})" if err_code else ""
            print(f"   ⚠️ Spicy Lyrics unavailable/rate-limited (HTTP {res.status_code}{detail}); backing off {retry_s:.0f}s.")
        elif res is not None and res.status_code in (401, 403):
            err_code, err_msg = _extract_spicy_error(res)
            resolve_note, hint = classify_spicy_auth_error(res.status_code, err_code, err_msg)
            _set_last_auth_reject(api_key, resolve_note)
            detail = f" ({err_code}: {err_msg})" if err_code and err_msg else (f" ({err_code or err_msg})" if (err_code or err_msg) else "")
            hint_suffix = f" {hint}" if hint else " Check SPICY_API_KEY."
            print(f"   ⚠️ Spicy Lyrics rejected request (HTTP {res.status_code}{detail}).{hint_suffix}")
        elif res is not None and res.status_code == 400:
            err_code, err_msg = _extract_spicy_error(res)
            detail = f" ({err_code}: {err_msg})" if err_code else ""
            print(f"   ⚠️ Spicy Lyrics bad request (HTTP 400{detail}).")
    return [], None, None


# A repeated chorus legitimately reappears many times, but never twice at the same
# millisecond. Three identical lead lines sharing one timestamp is therefore not a
# song structure — it is the fingerprint of several performances being collapsed
# onto a single line's clock.
_DUPLICATE_LINE_THRESHOLD = 3
_MIN_DUPLICATE_TEXT_CHARS = 2


def _lines_look_corrupt(lines: list[dict] | None) -> bool:
    """
    True when a payload repeats the same lead line at the same instant often
    enough that its timings cannot be real.

    PARSER_VERSION is a manual bump, so a payload written by a buggy build can
    still carry a version tag the current parser accepts. Validating the timings
    themselves is what makes a poisoned cache self-heal instead of requiring the
    user to notice the duplication and clear it by hand.
    """
    counts: dict[tuple[int, str], int] = {}
    for line in lines or []:
        if not isinstance(line, dict) or line.get("isBackground"):
            continue
        start_ms = line.get("startTimeMs")
        # Untimed payloads (line-only fallbacks, malformed entries) all sit at 0 and
        # would otherwise look like a pile-up. Only judge real, positive timings.
        if isinstance(start_ms, bool) or not isinstance(start_ms, (int, float)):
            continue
        if start_ms <= 0:
            continue
        text = " ".join(str(line.get("text") or "").split()).casefold()
        if len(text) < _MIN_DUPLICATE_TEXT_CHARS:
            continue
        key = (round(start_ms), text)
        counts[key] = counts.get(key, 0) + 1
        if counts[key] >= _DUPLICATE_LINE_THRESHOLD:
            return True
    return False


def _count_syllables(lines: list[dict]) -> int:
    """Counts timed syllables across a payload; 0 means line-level timing only."""
    return count_syllables(lines)


def _build_diagnostics(source: str, cache: str, lines: list[dict],
                       syllables: int | None = None, track_id: str | None = None,
                       album: str = "", metadata_source: str = "smtc",
                       ttml: str = "", ttml_match: str = "", resolve: str = "",
                       attribution: dict | None = None,
                       provider_chain: list[str] | None = None) -> dict:
    """
    Small, user-facing report of how this track's lyrics were obtained. Surfaced
    in the UI so a fallback to line-synced lyrics is explainable without stdout.
    `album` and `metadata_source` report what the player broadcast ("filename"
    means a local file whose tags needed repair). `resolve` names why the
    syllable-synced lookup was skipped, when it was (see `fetch_lyrics`).
    """
    syl = _count_syllables(lines) if syllables is None else syllables
    if not lines:
        timing = "None"
    elif all(isinstance(l, dict) and l.get("isStatic") for l in lines):
        timing = "Static"
    elif syl > 0:
        timing = "Syllable"
    else:
        timing = "Line"
    diag = {
        "source": source,
        "cache": cache,
        "timing": timing,
        "lines": len(lines or []),
        "syllables": syl,
        "track_id": track_id or "",
        "album": album,
        "metadata": metadata_source,
        # The build that produced this report, next to the version of the payload
        # format it speaks. A user pasting their resolve report has named both.
        "app_version": APP_VERSION,
        "parser_version": PARSER_VERSION,
        "api_key": bool(get_spicy_api_key()),
        # Which local file served this track, and whether the user bound it or
        # its own metadata matched. Empty when no local file was involved.
        "ttml": ttml,
        "ttml_match": ttml_match,
        # Empty whenever a syllable provider supplied the lyrics, so a healthy
        # report carries no extra row — the UI only renders this one when it is set.
        "resolve": resolve,
        "attribution": attribution or _build_fallback_attribution(source, ttml=ttml),
    }
    if provider_chain is not None:
        diag["provider_chain"] = list(provider_chain)
    return diag


def _local_ttml(title: str, artist: str, duration_ms: float | None, album: str | None):
    """
    The local TTML override for a track, if the library has one.

    Isolated (and defensive) because it sits in front of every other lyric
    source: a broken library folder must cost the user nothing more than the
    fallback to the online pipeline.
    """
    try:
        return TTML_LIBRARY.resolve(title, artist, album, duration_ms)
    except Exception as exc:
        debug_log("Local TTML lookup failed:", exc)
        return None


def fetch_lyrics(title: str, artist: str, duration_ms: float | None = None,
                 album: str | None = None,
                 metadata_source: str = "smtc",
                 isrc: str | None = None) -> tuple[list[dict], str, str | None, dict]:
    c_title, primary_artist, _ = extract_clean_metadata(title, artist)
    if not c_title and not primary_artist:
        return [], "None", None, _build_diagnostics("None", "miss", [], 0)
    lyrics_cache_key = _lyrics_cache_key(c_title, primary_artist, duration_ms, album)

    # A local file wins over BOTH the network and the disk cache. It is a
    # deliberate choice the user made about this song, so re-parsing it costs a
    # few milliseconds and returning anything else would ignore them. It is also
    # never written into the lyrics cache: the file stays the source of truth,
    # editable between plays.
    local = _local_ttml(c_title, primary_artist, duration_ms, album)
    if local and local.get("lines"):
        # `lines` is checked, not assumed: a bound file that has since gone
        # empty or unreadable must fall through to the online pipeline rather
        # than blank the lyric view.
        lines = local["lines"]
        syl = _count_syllables(lines)
        source = f"Local TTML ({local['name']})"
        local_attr = {
            "provider": "local",
            "provider_label": "Local TTML",
            "raw_source": "Local TTML",
            "songwriters": local.get("songwriters") or [],
            "maker": None,
            "uploader": None,
            "file": local.get("name"),
        }
        print(f"📁 [Local TTML] '{c_title}' <- {local['name']} "
              f"({len(lines)} lines, {syl} syllables, {local['kind']})")
        return lines, source, None, _build_diagnostics(
            source, "local", lines, syl, None, album=album or "",
            metadata_source=metadata_source,
            ttml=local["file"], ttml_match=local["kind"],
            attribution=local_attr)

    cached_payload = CACHE.get_lyrics(lyrics_cache_key, PARSER_VERSION)
    if cached_payload and _lines_look_corrupt(cached_payload.get("lines")):
        # Discard rather than serve: a stale payload is always cheaper to lose than
        # to show the user a chorus stamped on top of itself.
        print(f"⚠️ [Lyrics Cache] {c_title!r} had duplicated line timings; refetching.")
        CACHE.drop_lyrics(lyrics_cache_key)
        cached_payload = None

    if cached_payload and cached_payload.get("source") == "LRCLIB" and get_spicy_api_key():
        # A track cached while keyless must not stay line-synced forever: the
        # user adding a key afterwards should upgrade it to syllable timing on
        # the next play, not after a manual cache clear or the 3-day TTL.
        print(f"⚡ [Lyrics Cache] '{c_title}' was LRCLIB-only; retrying Spicy with API key.")
        CACHE.drop_lyrics(lyrics_cache_key)
        cached_payload = None

    if cached_payload:
        print(f"⚡ [Lyrics Disk Cache Hit] '{c_title}'")
        cached_lines = cached_payload.get("lines", [])
        cached_source = cached_payload.get("source", "Cached")
        cached_track_id = cached_payload.get("track_id")
        cached_attribution = cached_payload.get("attribution")
        diag = _build_diagnostics(
            cached_source, "hit", cached_lines,
            syllables=cached_payload.get("syllables"), track_id=cached_track_id,
            attribution=cached_attribution
        )
        return cached_lines, cached_source, cached_track_id, diag

    print(f"\n======================================")
    print(f"🎵 [Now Playing] '{c_title}' by '{primary_artist}'")

    _warn_key_once()

    prefs = get_provider_prefs()
    enabled_map = prefs["enabled"]
    effective_order = config.effective_provider_order(prefs)

    query = TrackQuery(
        title=title,
        artist=artist,
        clean_title=c_title,
        primary_artist=primary_artist,
        album=album,
        duration_ms=duration_ms,
        isrc=(str(isrc).strip() if isrc else None),
        metadata_source=metadata_source,
        cache_key=lyrics_cache_key,
    )
    provider_chain: list[str] = []

    spicy_enabled = bool(enabled_map.get("spicy", True))
    lrclib_enabled = bool(enabled_map.get("lrclib", True))

    lrclib_future = (
        ASYNC_EXECUTOR.submit(fetch_lrclib, c_title, primary_artist, duration_ms, album)
        if (lrclib_enabled or spicy_enabled)
        else None
    )

    def _get_lrclib_lines() -> list[dict]:
        return lrclib_future.result() if lrclib_future is not None else []

    track_id = None
    resolve_note = ""
    spicy_attempted = False

    def _run_spicy() -> tuple[list[dict] | None, str | None, dict | None]:
        nonlocal track_id, resolve_note, spicy_attempted
        spicy_attempted = True
        if not spicy_enabled:
            provider_chain.append("spicy:disabled")
            resolve_note = "disabled"
            return None, None, None
        if not get_spicy_api_key():
            provider_chain.append("spicy:no-key")
            resolve_note = "no-key"
            return None, None, None
        with _SPICY_COOLDOWN_LOCK:
            if _SPICY_COOLDOWN_UNTIL - time.monotonic() > 0:
                provider_chain.append("spicy:cooldown")
                resolve_note = "no-track-id"
                return None, None, None

        def _spicy_chain():
            tid = resolve_spotify_track_id(title, artist, album, duration_ms)
            if tid:
                query.spotify_track_id = str(tid)
            if not tid:
                provider_chain.append("spicy:no-track-id")
                return tid, None
            # Pass lazy getter so Spicy HTTP never blocks on slow LRCLIB.
            try:
                res = fetch_spicy_with_id(tid, lrclib_getter=_get_lrclib_lines)
            except TypeError:
                res = fetch_spicy_with_id(tid, lrclib_lines=None)
            return tid, res

        tid, spicy = ASYNC_EXECUTOR.submit(_spicy_chain).result()
        if tid:
            track_id = str(tid)
        lines = source = attribution = None
        if spicy:
            if len(spicy) >= 3:
                lines, source, attribution = spicy[0], spicy[1], spicy[2]
            elif len(spicy) == 2:
                lines, source = spicy[0], spicy[1]
                attribution = _build_fallback_attribution(source)
        if lines and not _shared_lines_look_corrupt(lines):
            provider_chain.append("spicy:hit")
            return lines, source, attribution
        if lines:
            provider_chain.append("spicy:corrupt")
        elif track_id:
            provider_chain.append("spicy:miss")
        active_key = get_spicy_api_key()
        if not active_key:
            resolve_note = "no-key"
        elif not track_id:
            resolve_note = "no-track-id"
        else:
            resolve_note = _get_last_auth_reject(active_key) or "no-lyrics"
        return None, None, None

    keyless_providers = {
        "binilyrics": BINILYRICS_PROVIDER,
        "better_lyrics": BETTER_LYRICS_PROVIDER,
        "unison": UNISON_PROVIDER,
        "better_lyrics_portato": BETTER_LYRICS_PORTATO_PROVIDER,
        "amll": AMLL_PROVIDER,
        "netease_yrc": NETEASE_YRC_PROVIDER,
        "qq_qrc": QRC_PROVIDER,
    }

    for pid in effective_order:
        if pid == "spicy":
            lines, source, attribution = _run_spicy()
            if lines:
                syl_count = _count_syllables(lines)
                CACHE.set_lyrics(lyrics_cache_key, {
                    "parser_version": PARSER_VERSION,
                    "source": source,
                    "lines": lines,
                    "track_id": track_id,
                    "syllables": syl_count,
                    "attribution": attribution,
                })
                return lines, source, track_id, _build_diagnostics(
                    source, "miss", lines, syl_count, track_id,
                    album=album, metadata_source=metadata_source,
                    attribution=attribution, provider_chain=provider_chain)
            continue

        if pid in keyless_providers:
            provider = keyless_providers[pid]
            if not enabled_map.get(pid, True):
                provider_chain.append(f"{provider.name}:disabled")
                continue
            if not provider.enabled():
                provider_chain.append(f"{provider.name}:disabled")
                continue
            if provider.in_cooldown():
                provider_chain.append(f"{provider.name}:cooldown")
                continue
            if _MISS_CACHE.is_miss(provider.name, lyrics_cache_key):
                provider_chain.append(f"{provider.name}:miss-cached")
                continue
            try:
                result = provider.fetch(query, lrclib_getter=_get_lrclib_lines)
            except Exception as exc:
                debug_log(f"Provider {provider.name} raised unexpectedly:", exc)
                result = None
            if query.spotify_track_id and not track_id:
                track_id = query.spotify_track_id
            if result and result.lines and not _shared_lines_look_corrupt(result.lines):
                provider_chain.append(f"{provider.name}:hit")
                syl_count = result.syllables or _count_syllables(result.lines)
                out_tid = result.track_id or track_id
                if result.cacheable:
                    cache_record = {
                        "parser_version": PARSER_VERSION,
                        "source": result.source,
                        "lines": result.lines,
                        "track_id": out_tid,
                        "syllables": syl_count,
                        "attribution": result.attribution,
                    }
                    etag = (
                        result.extra_diag.get("etag")
                        if isinstance(result.extra_diag, dict)
                        else None
                    )
                    if etag:
                        cache_record["etag"] = str(etag)
                    CACHE.set_lyrics(lyrics_cache_key, cache_record)
                return result.lines, result.source, out_tid, _build_diagnostics(
                    result.source, "miss", result.lines, syl_count, out_tid,
                    album=album, metadata_source=metadata_source, resolve="",
                    attribution=result.attribution, provider_chain=provider_chain)
            _MISS_CACHE.record_miss(provider.name, lyrics_cache_key)
            provider_chain.append(f"{provider.name}:miss")
            continue

        if pid == "lrclib":
            if not lrclib_enabled:
                provider_chain.append("lrclib:disabled")
                continue
            print("⚠️ Falling back to LRCLIB (Line-only timing)...")
            lrclib_lines = _get_lrclib_lines()
            if lrclib_lines:
                provider_chain.append("lrclib:hit")
                lrclib_attr = build_lrclib_attribution()
                CACHE.set_lyrics(lyrics_cache_key, {
                    "parser_version": PARSER_VERSION,
                    "source": "LRCLIB",
                    "lines": lrclib_lines,
                    "track_id": track_id,
                    "syllables": 0,
                    "attribution": lrclib_attr,
                })
                return lrclib_lines, "LRCLIB", track_id, _build_diagnostics(
                    "LRCLIB", "miss", lrclib_lines, 0, track_id,
                    album=album, metadata_source=metadata_source, resolve=resolve_note,
                    attribution=lrclib_attr, provider_chain=provider_chain)
            provider_chain.append("lrclib:miss")

    none_attr = _build_fallback_attribution("None")
    return [], "None", track_id, _build_diagnostics(
        "None", "miss", [], 0, track_id,
        album=album, metadata_source=metadata_source, resolve=resolve_note,
        attribution=none_attr, provider_chain=provider_chain)