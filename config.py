import os
import sys
import threading
import time
from pathlib import Path

# Base Paths
BASE_DIR = Path(__file__).resolve().parent


def _resolve_dirs(frozen: bool, meipass, module_dir: Path,
                  executable: str | None = None) -> tuple[Path, Path]:
    """
    `(resource_dir, data_dir)` for this launch.

    Two folders, because a frozen build has two: PyInstaller unpacks the bundled
    files into a temporary directory that is deleted when the app exits, so
    anything read-only and bundled (the UI) belongs there, while anything the
    app WRITES — the `.env`, the cache, the WebView2 profile, the local TTML
    library — has to live beside the executable or it would be lost on every
    launch — a profile that re-creates itself each run is exactly the bug the
    persistent WebView2 folder exists to fix, and a cache in `%TEMP%` is not a
    cache.

    Running from source both point at the project folder, so nothing about the
    development layout changes.
    """
    if frozen and meipass:
        exe_dir = Path(executable).resolve().parent if executable else module_dir
        return Path(meipass), exe_dir
    return module_dir, module_dir


def _fallback_data_dir() -> Path:
    """
    Per-user write target for a build that cannot write beside its executable.

    `%LOCALAPPDATA%` (then `%APPDATA%`, then the home directory) is where Windows
    wants a program's own mutable state, and it is writable by whoever launched
    the app. The folder is app-specific so the cache, the `.env` and the WebView2
    profile cannot collide with another program's data.
    """
    root = os.getenv("LOCALAPPDATA") or os.getenv("APPDATA")
    if root:
        return Path(root) / "PaprikaLyrics"
    return Path.home() / ".paprika-lyrics"


def _is_writable(directory: Path) -> bool:
    """
    Whether a file can ACTUALLY be created in `directory`.

    A write, not `os.access`: on Windows a folder's read-only attribute does not
    stop a program writing into it, and `os.access(W_OK)` reports that attribute
    rather than the ACL — so it answers "writable" for `C:\\Program Files` to a
    standard user. Creating and deleting a probe file is the only check that
    matches what the cache, the `.env` and the WebView2 profile are about to do.
    """
    probe = directory / f".write-probe-{os.getpid()}-{time.monotonic_ns()}"
    try:
        directory.mkdir(parents=True, exist_ok=True)
        with open(probe, "w", encoding="utf-8") as f:
            f.write("")
        return True
    except Exception:
        return False
    finally:
        try:
            probe.unlink()
        except Exception:
            pass


def _writable_data_dir(preferred: Path, probe=_is_writable) -> tuple[Path, bool]:
    """
    `(data_dir, fell_back)`: where this launch may write, and whether the folder
    the app would prefer had to be abandoned.

    A frozen onedir build writes its cache, `.env`, WebView2 profile and TTML
    library beside the executable. That is the right answer for the portable zip
    and the wrong one for `C:\\Program Files`, where a standard user cannot create
    a file: the cache flush, the settings save and the persistent profile would
    all fail, and the portable build's whole promise is that settings survive a
    relaunch. When the preferred folder is not writable the per-user directory
    takes over, so the app degrades to "settings live in AppData" instead of
    "settings are silently lost on exit".

    `probe` is injected so the fallback is testable without a read-only volume.
    """
    try:
        if probe(preferred):
            return preferred, False
    except Exception:
        pass
    fallback = _fallback_data_dir()
    try:
        if probe(fallback):
            return fallback, True
    except Exception:
        pass
    # Nothing is writable (or the fallback could not even be checked). Keep the
    # preferred folder: the storage layer reports its own write failures, and a
    # silent relocation to a folder the user did not choose would be worse than
    # an error they can act on.
    return preferred, False


_IS_FROZEN = bool(getattr(sys, "frozen", False))
RESOURCE_DIR, _PREFERRED_DATA_DIR = _resolve_dirs(
    _IS_FROZEN, getattr(sys, "_MEIPASS", None), BASE_DIR,
    getattr(sys, "executable", None),
)
# The folder this launch actually writes to, and whether it had to move. Every
# write target below derives from DATA_DIR, so this single decision covers the
# cache, the `.env`, the log and the WebView2 profile.
DATA_DIR, DATA_DIR_IS_FALLBACK = _writable_data_dir(_PREFERRED_DATA_DIR)


def _unquote(value: str) -> str:
    """
    Removes ONE pair of matching wrapping quotes, and only one pair.

    ``strip('"').strip("'")`` removed every leading and trailing quote character
    of either kind, which mangled any value that legitimately contained one: a
    path like ``'C:/Users/O'Brien/lyrics'`` lost its apostrophe (and a value such
    as ``"it's"`` lost both). The quote that matters is the one pair the writer
    used to wrap the value, so that pair — and only that pair — is dropped.
    """
    if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
        return value[1:-1]
    return value


# Environment Loader (.env fallback)
#
# Called BEFORE any setting below reads os.environ: the settings that come from
# the environment include the paths directly under this block (SPICY_TTML_DIR,
# SPICY_FONT_DIR, SPICY_WEBVIEW_DIR), so loading the file afterwards silently
# ignored them there while honouring them everywhere else.
def _load_env():
    env_file = DATA_DIR / ".env"
    if not env_file.exists():
        return
    try:
        with open(env_file, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if line and not line.startswith("#") and "=" in line:
                    k, v = line.split("=", 1)
                    # setdefault, not assignment: a real environment variable
                    # (exported in the shell, or set by the launcher) outranks
                    # the file.
                    os.environ.setdefault(k.strip(), _unquote(v.strip()))
    except Exception:
        pass


_load_env()


def _as_bool(value: str | None) -> bool:
    return (value or "").strip().lower() in ("1", "true", "yes", "on")


# Verbose resolver/lyrics diagnostics toggle. Defined early because
# get_spicy_api_key() calls debug_log() during module initialization.
DEBUG = _as_bool(os.getenv("SPICY_DEBUG"))


def debug_log(*args):
    """Prints only when SPICY_DEBUG is enabled, keeping normal runs quiet."""
    if DEBUG:
        print("[debug]", *args)

# The cache holds the user's listening history, so it is data, not a bundled
# resource. `.gitignore` names the file, not the folder, so the default beside
# the app is still the one the README documents.
# Durable user state (latency offsets, TTML index/bindings, window geometry,
# settings, profiles, customization) is stored separately from disposable
# network caches (`tracks`, `lyrics`). `CACHE_FILE` is retained as the legacy
# pre-split path for automatic one-time zero-data-loss migration.
USER_STATE_FILE = DATA_DIR / "user_state.json"
LYRICS_CACHE_FILE = DATA_DIR / "lyrics_cache.json"
CACHE_FILE = DATA_DIR / "spotify_cache.json"
UI_DIR = RESOURCE_DIR / "ui"
INDEX_HTML_PATH = UI_DIR / "index.html"
# The local TTML library: Apple-Music-style .ttml lyric files the user adds for
# songs the online lookup gets wrong. Kept beside the cache by default (the
# folder is git-ignored) and movable with SPICY_TTML_DIR for a shared or
# hand-curated collection.
TTML_DIR = Path(os.getenv("SPICY_TTML_DIR") or (DATA_DIR / "ttml"))
# The local font library: the .ttf/.otf/.woff/.woff2 faces the user imported for
# the lyrics or the interface. Files on disk, not blobs in the WebView's settings
# store — that store is quotad per origin and a font is megabytes, so storing
# them there is what forced a hard 8-font cap and could lose a large import
# silently. Beside the cache like the TTML library (git-ignored) and movable with
# SPICY_FONT_DIR for a hand-curated collection.
FONT_DIR = Path(os.getenv("SPICY_FONT_DIR") or (DATA_DIR / "fonts"))
# The Edge WebView2 user-data folder, which is what makes the UI's settings
# (localStorage) survive a relaunch. pywebview's private_mode default is True,
# which hands WebView2 a throwaway temp profile, so every preference the user
# set was gone by the next launch. It lives beside the cache, the way the TTML
# library does, and is git-ignored: a WebView2 profile is tens of MB of cache,
# and deleting the folder is the honest "reset all my settings" button.
WEBVIEW_PROFILE_DIR = Path(os.getenv("SPICY_WEBVIEW_DIR") or (DATA_DIR / ".webview"))

# API Configuration
# NOTE: no default key is baked in. Supply one via in-app Settings, .env, or the env var.
SPICY_API_KEY = ""


def validate_spicy_api_key(key: str | None) -> str:
    """
    Validates a Spicy Lyrics API key for the desktop client:
    - Empty or None is accepted (returns "") when no key is configured.
    - Secret keys starting with 'sl_sk_' are strictly rejected per Developer Terms.
    - Only publishable keys starting with 'sl_pk_' are accepted by the desktop client.
    """
    if not key:
        return ""
    clean = key.strip()
    if not clean:
        return ""
    if clean.startswith("sl_sk_"):
        raise ValueError(
            "Secret keys ('sl_sk_...') cannot be used in the desktop client. "
            "Only publishable keys ('sl_pk_...') are allowed per SpicyLyrics Developer Terms."
        )
    if not clean.startswith("sl_pk_"):
        raise ValueError(
            f"Invalid API key '{clean[:10]}...'. The desktop client only accepts "
            "publishable keys starting with 'sl_pk_'."
        )
    return clean


def get_spicy_api_key(raise_on_invalid: bool = False, check_cache: bool = True) -> str:
    """
    Returns the current Spicy Lyrics API key.
    Reads from os.environ first, then the SPICY_API_KEY module variable,
    and falls back to persistent storage (CACHE.get_setting).
    Desktop client only accepts publishable keys ('sl_pk_...').
    Secret keys ('sl_sk_...') and non-publishable keys are strictly rejected.
    """
    global SPICY_API_KEY
    candidates = [
        ("environment", os.getenv("SPICY_API_KEY", "").strip()),
        ("variable", SPICY_API_KEY.strip() if SPICY_API_KEY else ""),
    ]
    if check_cache:
        try:
            from storage import CACHE
            cached = CACHE.get_setting("spicy_api_key")
            if cached and isinstance(cached, str):
                candidates.append(("cache", cached.strip()))
        except Exception:
            pass

    for source, k in candidates:
        if not k:
            continue
        try:
            return validate_spicy_api_key(k)
        except ValueError as exc:
            debug_log(f"Rejected API key from {source}: {exc}")
            if source == "cache":
                try:
                    from storage import CACHE
                    CACHE.set_setting("spicy_api_key", None)
                except Exception:
                    pass
            elif source == "variable":
                SPICY_API_KEY = ""
            print(f"[WARN] [Config] {exc}")
            if raise_on_invalid:
                raise
            return ""

    return ""


def set_spicy_api_key(key: str) -> dict:
    """
    Sets and persists the Spicy Lyrics API key.
    Updates in-memory state, environment variable, the .env file in DATA_DIR,
    and the persistent settings cache in CACHE.
    Desktop client only accepts publishable keys ('sl_pk_...').
    Secret keys ('sl_sk_...') and non-publishable keys are strictly rejected.
    """
    global SPICY_API_KEY
    import re
    clean_key = re.sub(r'[\r\n"]', '', (key or "").strip())
    if clean_key:
        validate_spicy_api_key(clean_key)
        SPICY_API_KEY = clean_key
        os.environ["SPICY_API_KEY"] = clean_key
    else:
        clean_key = ""
        SPICY_API_KEY = ""
        os.environ.pop("SPICY_API_KEY", None)

    # Persist in storage cache
    try:
        from storage import CACHE
        CACHE.set_setting("spicy_api_key", clean_key if clean_key else None)
    except Exception as exc:
        debug_log("Failed to save API key to cache:", exc)

    # Persist in DATA_DIR / ".env"
    env_file = DATA_DIR / ".env"
    try:
        lines = []
        key_found = False
        if env_file.exists():
            with open(env_file, "r", encoding="utf-8") as f:
                for line in f:
                    stripped = line.strip()
                    if stripped.startswith("SPICY_API_KEY=") or stripped.startswith("SPICY_API_KEY ="):
                        key_found = True
                        if clean_key:
                            lines.append(f'SPICY_API_KEY="{clean_key}"\n')
                        else:
                            lines.append('SPICY_API_KEY=\n')
                    else:
                        lines.append(line)
        if not key_found:
            if lines and not lines[-1].endswith("\n"):
                lines.append("\n")
            if clean_key:
                lines.append(f'SPICY_API_KEY="{clean_key}"\n')
            else:
                lines.append('SPICY_API_KEY=\n')
            if not any("SPICY_BASE_URL" in l for l in lines):
                lines.append('SPICY_BASE_URL="https://api.spicylyrics.org"\n')

        tmp_file = env_file.with_suffix(".tmp")
        with open(tmp_file, "w", encoding="utf-8") as f:
            f.writelines(lines)
        os.replace(tmp_file, env_file)
    except Exception as exc:
        debug_log("Failed to write API key to .env:", exc)

    masked = ""
    if clean_key:
        if len(clean_key) > 8:
            prefix = clean_key[:6] if clean_key.startswith("sl_pk_") else clean_key[:3]
            suffix = clean_key[-4:]
            masked = f"{prefix}••••••••{suffix}"
        else:
            masked = "••••••••"

    return {
        "ok": True,
        "key_set": bool(clean_key),
        "masked": masked,
    }


try:
    SPICY_API_KEY = get_spicy_api_key(check_cache=False)
except ValueError as exc:
    SPICY_API_KEY = ""
    print(f"[WARN] [Config] Rejected API key from environment: {exc}")
BASE_URL = os.getenv("SPICY_BASE_URL", "https://api.spicylyrics.org")

# A real, long-lived public Spotify track id, used by Settings to prove a saved
# key works. The lyrics endpoint is the only check this API has — there is no
# health route — and `/v1/lyrics/test` is not one: "test" is a malformed track
# id, so it answers `400 invalid_track_id` for every key, valid or not, which
# made a working key look broken.
SPICY_PROBE_TRACK_ID = "0VjIjW4GlUZAMYd2vXMi3b"

# The application version — the single source of truth for it. It is reported in
# the in-app resolve report (Settings → Resolve report), so a bug report can name
# the build it came from, and it is what a release tag should match. Bump it when
# a user-visible behaviour changes.
#
# Not to be confused with PARSER_VERSION below: that one versions the CACHED
# PAYLOAD FORMAT and exists to invalidate caches, not to describe the release.
APP_VERSION = "0.4.0"

# Operational Constants
# Bumped to 10: LRCLIB fallback lines now carry musical word timing (BPM/
# density/stress model) and text-anchored reference alignment with offset
# re-anchoring. Old cached payloads only had line-level timing.
# Bumped to 11: repeated sections are matched to their OWN occurrence via
# track-wide offset consensus, so cached payloads that stacked duplicate
# chorus lines at one instant are no longer trustworthy.
# Bumped to 12: Cached payloads now store creator & provider attribution (Section 6).
# Bumped to 13: Invalidate pre-compliance cached payloads (unknown-source "Apple Music"
# fallback / old "Community lyrics" labels) and support Type="Static", TransliteratedText,
# and OppositeAligned per Spicy Lyrics API docs.
PARSER_VERSION = 13
# Unified single source of truth for the per-track sync offset. A track whose
# lyrics came from the on-disk cache opens at DEFAULT_LATENCY_MS; a fresh fetch
# (a cache miss, so the pipeline is doing network work the cached path never
# does) opens at UNCACHED_LATENCY_MS instead. Both are only the starting value —
# the user's own nudge is stored per track and always wins.
DEFAULT_LATENCY_MS = 800
UNCACHED_LATENCY_MS = 1500


def default_latency_for(cache_state: str | None) -> int:
    """
    Starting sync offset for a track, from how its lyrics were obtained.

    Only a network cache miss opens at the wide default: those are the fetches
    whose timing the user tends to nudge. A cached payload and a local TTML file
    both land instantly and open at the tuned baseline.
    """
    return DEFAULT_LATENCY_MS if cache_state in ("hit", "local") else UNCACHED_LATENCY_MS


DEFAULT_CACHE_TTL_SECONDS = 3 * 24 * 60 * 60   # 259,200s (3 days)
MAX_CACHE_TTL_SECONDS = 30 * 24 * 60 * 60      # 2,592,000s (30 days hard cap per Terms Section 7)


def clamp_cache_ttl(val: int | float | str | None) -> int:
    """
    Clamps cache TTL per SpicyLyrics Developer Terms Section 7:
    - If <= 0, None, or invalid: defaults to 3 days (259,200s).
    - If > 30 days (2,592,000s): clamped to 30 days maximum (2,592,000s).
    - No caching can be unbounded or set to 0 (never expire).
    """
    if val is None:
        return DEFAULT_CACHE_TTL_SECONDS
    try:
        parsed = int(val)
        if parsed <= 0:
            return DEFAULT_CACHE_TTL_SECONDS
        return min(parsed, MAX_CACHE_TTL_SECONDS)
    except (ValueError, TypeError):
        return DEFAULT_CACHE_TTL_SECONDS


# Lyric cache freshness. Hard cap at 30 days per Developer Terms Section 7.
CACHE_TTL_SECONDS = clamp_cache_ttl(os.getenv("SPICY_CACHE_TTL_SECONDS"))


def _env_bool(name: str, default: bool = False) -> bool:
    raw = os.getenv(name)
    if raw is None:
        return default
    return raw.strip().lower() in ("1", "true", "yes", "on")


# Multi-provider syllable-synced lyric pipeline settings (keyless fallbacks).
BINILYRICS_BASE_URL = os.getenv(
    "BINILYRICS_BASE_URL",
    "https://lyricsplus.binimum.org",
).rstrip("/")
BETTER_LYRICS_BASE_URL = os.getenv(
    "BETTER_LYRICS_BASE_URL",
    "https://api.betterlyrics.org",
).rstrip("/")
BETTER_LYRICS_PORTATO_BASE_URL = os.getenv(
    "BETTER_LYRICS_PORTATO_BASE_URL",
    "https://lyrics-api.boidu.dev",
).rstrip("/")
BETTER_LYRICS_API_KEY = os.getenv("BETTER_LYRICS_API_KEY", "").strip()
AMLL_BASE_URL = os.getenv(
    "AMLL_BASE_URL",
    "https://cdn.jsdelivr.net/gh/amll-dev/amll-ttml-db@main",
).rstrip("/")
UNISON_BASE_URL = os.getenv(
    "UNISON_BASE_URL",
    "https://unison.betterlyrics.org",
).rstrip("/")
ENABLE_BINILYRICS = _env_bool("ENABLE_BINILYRICS", True)
ENABLE_BETTER_LYRICS = _env_bool("ENABLE_BETTER_LYRICS", True)
ENABLE_BETTER_LYRICS_PORTATO = _env_bool("ENABLE_BETTER_LYRICS_PORTATO", True)
ENABLE_UNISON = _env_bool("ENABLE_UNISON", True)
ENABLE_AMLL_PROVIDER = _env_bool("ENABLE_AMLL_PROVIDER", True)
ENABLE_MUSIXMATCH = _env_bool("ENABLE_MUSIXMATCH", False)
ENABLE_NETEASE_YRC = _env_bool("ENABLE_NETEASE_YRC", True)
ENABLE_QQ_QRC_LIVE = _env_bool("ENABLE_QQ_QRC_LIVE", False)
PROVIDER_MISS_TTL_SECONDS = 3600
PROVIDER_MISS_MAX_ENTRIES = 500

DEFAULT_PROVIDER_ORDER = (
    "spicy",
    "binilyrics",
    "better_lyrics",
    "unison",
    "better_lyrics_portato",
    "amll",
    "netease_yrc",
    "qq_qrc",
    "lrclib",
)
PROVIDER_META = (
    {
        "id": "spicy",
        "label": "Spicy Lyrics",
        "detail": "Syllable sync · requires sl_pk_ key",
        "requires_key": True,
    },
    {
        "id": "binilyrics",
        "label": "BiniLyrics",
        "detail": "Syllable sync · keyless LyricsPlus / ISRC lookup",
        "requires_key": False,
    },
    {
        "id": "better_lyrics",
        "label": "Better Lyrics",
        "detail": "Syllable sync · keyless cached TTML",
        "requires_key": False,
    },
    {
        "id": "unison",
        "label": "Unison",
        "detail": "Syllable sync · keyless Better Lyrics community DB",
        "requires_key": False,
    },
    {
        "id": "better_lyrics_portato",
        "label": "Better Lyrics Portato",
        "detail": "Word sync · keyless QQ QRC bridge",
        "requires_key": False,
    },
    {
        "id": "amll",
        "label": "AMLL TTML DB",
        "detail": "Syllable sync · keyless CC0 CDN",
        "requires_key": False,
    },
    {
        "id": "netease_yrc",
        "label": "NetEase YRC",
        "detail": "Word sync · keyless best-effort",
        "requires_key": False,
    },
    {
        "id": "qq_qrc",
        "label": "QQ Music QRC",
        "detail": "Word sync · plaintext hook (off by default)",
        "requires_key": False,
    },
    {
        "id": "lrclib",
        "label": "LRCLIB",
        "detail": "Line sync · keyless open fallback",
        "requires_key": False,
    },
)


def default_provider_prefs() -> dict:
    """Default online provider toggles, priority order, and preferred override."""
    return {
        "order": list(DEFAULT_PROVIDER_ORDER),
        "enabled": {
            "spicy": True,
            "binilyrics": bool(ENABLE_BINILYRICS),
            "better_lyrics": bool(ENABLE_BETTER_LYRICS),
            "unison": bool(ENABLE_UNISON),
            "better_lyrics_portato": bool(ENABLE_BETTER_LYRICS_PORTATO),
            "amll": bool(ENABLE_AMLL_PROVIDER),
            "netease_yrc": bool(ENABLE_NETEASE_YRC),
            "qq_qrc": bool(ENABLE_QQ_QRC_LIVE),
            "lrclib": True,
        },
        "preferred": "",
    }


def normalize_provider_prefs(raw: dict | None) -> dict:
    """Validates and normalizes persisted provider preferences against known IDs."""
    defaults = default_provider_prefs()
    if not isinstance(raw, dict):
        return defaults

    valid_ids = set(DEFAULT_PROVIDER_ORDER)
    order: list[str] = []
    raw_order = raw.get("order")
    if isinstance(raw_order, list):
        for item in raw_order:
            pid = str(item or "").strip().lower()
            if pid in valid_ids and pid not in order:
                order.append(pid)
    for pid in DEFAULT_PROVIDER_ORDER:
        if pid not in order:
            order.append(pid)

    enabled = dict(defaults["enabled"])
    raw_enabled = raw.get("enabled")
    if isinstance(raw_enabled, dict):
        for pid in DEFAULT_PROVIDER_ORDER:
            if pid in raw_enabled:
                enabled[pid] = bool(raw_enabled[pid])

    raw_pref = str(raw.get("preferred") or "").strip().lower()
    preferred = raw_pref if raw_pref in valid_ids else ""

    return {
        "order": order,
        "enabled": enabled,
        "preferred": preferred,
    }


def effective_provider_order(prefs: dict | None) -> list[str]:
    """Returns effective waterfall order, hoisting `preferred` to the front when set."""
    norm = normalize_provider_prefs(prefs)
    order = list(norm["order"])
    pref = norm["preferred"]
    if pref and pref in order:
        order.remove(pref)
        order.insert(0, pref)
    return order


DEFAULT_WIDTH = 430
DEFAULT_HEIGHT = 680


# The on-disk log. A windowed build — `pythonw`, or a frozen `console=False`
# exe — has no stdout, so everything the app would have printed is gone. That is
# how a machine without the WebView2 runtime got a double-click that did nothing
# and no explanation. The fatal-startup path writes here, where a user can find
# it and a bug report can quote it.
LOG_FILE = DATA_DIR / "logs" / "paprika.log"
_LOG_LOCK = threading.Lock()


def log_to_file(message: str) -> bool:
    """
    Appends one timestamped, version-stamped line to LOG_FILE. Never raises.

    Returns whether the line was written. Callers treat a log that cannot be
    written as a fact to report rather than an error to raise: this is the last
    line of defence when the app is already failing to start.
    """
    try:
        stamp = time.strftime("%Y-%m-%d %H:%M:%S")
        with _LOG_LOCK:
            LOG_FILE.parent.mkdir(parents=True, exist_ok=True)
            with open(LOG_FILE, "a", encoding="utf-8") as f:
                f.write(f"{stamp} [{APP_VERSION}] {message}\n")
        return True
    except Exception:
        return False


def warn_missing_api_key():
    """Human-readable warning when the Spicy API publishable key is absent."""
    try:
        has_key = bool(get_spicy_api_key())
    except ValueError:
        has_key = False
    if not has_key:
        print(
            "[Config] SPICY_API_KEY is not set. Syllable-level lyrics from the Spicy "
            "Lyrics API will be unavailable and the app will fall back to LRCLIB.\n"
            "         If you have an approved publishable key (sl_pk_...), set it in "
            "Settings (Ctrl + ,) or .env (see https://developers.spicylyrics.org)."
        )