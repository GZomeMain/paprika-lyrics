import ctypes
import json
import sys
import threading
import time

# A redirected stdout on Windows keeps the ANSI codepage (cp1252 on most
# installs), where every emoji this app prints raises UnicodeEncodeError and
# takes the process down mid-log. The console itself handles UTF-8 fine, so pin
# both streams to UTF-8 with replacement as the first act. Guarded: a windowed
# (pythonw / frozen) process has stdout = None, and a closed stream raises.
for _stream in (sys.stdout, sys.stderr):
    if _stream is not None and hasattr(_stream, "reconfigure"):
        try:
            _stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass

DEPENDENCY_HINT = (
    "Missing a required dependency. Install everything with:\n"
    "    pip install -r requirements.txt"
)

# A windowed build has no console to print to (`pythonw`, or a frozen
# `console=False` exe), so a fatal startup error used to be silent: no WebView2
# runtime meant a double-click that appeared to do nothing at all. `_fatal`
# routes those messages somewhere the user can see them and somewhere a bug
# report can quote them.
_HAS_CONSOLE = sys.stdout is not None and sys.stderr is not None


def _fatal(message: str, title: str = "Paprika Lyrics") -> None:
    """
    Reports a startup failure that would otherwise vanish.

    Prints when there is a console, always appends to the on-disk log, and shows
    a native message box when there is not. Every channel is best-effort: this
    runs on the way out of a failed launch, so it must not raise in turn.
    """
    print(f"[{title}] {message}")
    try:
        from config import log_to_file
        log_to_file("FATAL: " + message)
    except Exception:
        pass
    if _HAS_CONSOLE:
        return
    try:
        # MB_ICONERROR | MB_TOPMOST: the overlay has no parent window yet, and a
        # dialog that opened behind other windows would be as invisible as the
        # silence it replaces.
        ctypes.windll.user32.MessageBoxW(None, message, title, 0x00000010 | 0x00040000)
    except Exception:
        pass


try:
    import webview
except ImportError:
    _fatal("Could not import 'pywebview'.\n" + DEPENDENCY_HINT)
    sys.exit(1)

try:
    from webview.window import FixPoint
except ImportError:  # pragma: no cover - pre-5.x pywebview
    FixPoint = None

# pywebview's own resize default: keep the top-left corner. Used when a resize
# is not driven by a handle (mini-player entry, geometry restore).
_DEFAULT_FIX_POINT = (FixPoint.NORTH | FixPoint.WEST) if FixPoint is not None else None

try:
    from config import (
        APP_VERSION,
        DATA_DIR,
        DATA_DIR_IS_FALLBACK,
        DEFAULT_WIDTH,
        DEFAULT_HEIGHT,
        INDEX_HTML_PATH,
        PARSER_VERSION,
        RESOURCE_DIR,
        WEBVIEW_PROFILE_DIR,
        log_to_file,
    )
    from storage import CACHE
    from core.lyrics import ASYNC_EXECUTOR
    from core.smtc import SmtcBridge
    from core.hotkeys import GlobalHotkeyManager
    from core.ttml_library import TTML_LIBRARY
    from core.font_library import FONT_LIBRARY
    from core import autostart, native_window, updater
    from core.tray import SystemTrayManager
    from core.simpmusic_bridge import SimpMusicBridge
    from core.audio_reactive import AudioReactiveEngine
    from core.customization import CUSTOMIZATION_REGISTRY
except ImportError as exc:
    _fatal(f"Failed to load a core module: {exc}\n" + DEPENDENCY_HINT)
    sys.exit(1)

SHUTDOWN_SIGNAL = threading.Event()
SMTC_BRIDGE = SmtcBridge(SHUTDOWN_SIGNAL)
SIMPMUSIC_BRIDGE = SimpMusicBridge(SHUTDOWN_SIGNAL)


def _push_audio_frame(frame: dict):
    if not WINDOW_REF or SHUTDOWN_SIGNAL.is_set():
        return
    try:
        payload = json.dumps(frame)
        WINDOW_REF.evaluate_js(f"window.applyAudioFrame && window.applyAudioFrame({payload});")
    except Exception:
        pass


AUDIO_ENGINE = AudioReactiveEngine(on_frame=_push_audio_frame)
HOTKEY_MANAGER = None
TRAY_MANAGER = None
WINDOW_REF = None
WINDOW_API_REF = None
CLICK_THROUGH_ENABLED = False

# Window size bounds. The normal range is the windowed overlay; the mini range
# is the lyrics-only mini player. Both are mirrored in ui/app.js (the resize
# handles clamp against them before they ever reach this side) and enforced
# here as well, because the UI is not the only thing that can ask for a size.
NORMAL_MIN = (320, 380)
NORMAL_MAX = (1400, 1600)
MINI_MIN = (320, 380)
MINI_MAX = (900, 1200)
MINI_SIZE = (460, 560)

# Hover transparency. The alpha the UI asks for while the pointer is over the
# overlay, the floor it is clamped to, and how long a fade takes — short enough
# to feel immediate, long enough not to flash when the pointer crosses the edge.
HOVER_FADE_FLOOR = 0.35
FADE_STEP = 0.11
FADE_STEP_SECONDS = 0.015

# How long a click-through "peek" hands the mouse back for. Long enough to drag
# the overlay where you want it, short enough that forgetting about it does not
# leave a window that keeps swallowing clicks.
PEEK_SECONDS = 8

# How often the pointer is read on behalf of a click-through window: fast enough
# that the hover dip tracks the pointer, slow enough that one GetCursorPos per
# tick is nothing next to the window's own painting.
HOVER_PROBE_SECONDS = 0.18

# How long Windows' own move loop is given to take a posted drag gesture before
# the host drives the move instead. Long enough for the posted message to be
# processed, short enough that the window is never visibly stuck under the
# pointer. See WindowApi.begin_drag.
DRAG_HANDOFF_SECONDS = 0.12


def apply_native_window_frame(window):
    """
    Gives the window its finished frame: DWM rounded corners and no border.

    Windows 11 draws a 1px border around every window, and DWM's rounded corners
    are the only edge an overlay wants — see core.native_window.apply_window_frame.
    """
    native_window.apply_window_frame(window)

def on_hotkey_adjust(delta_ms: int):
    """Dispatches latency adjustments to the webview UI."""
    global WINDOW_REF
    if WINDOW_REF:
        try:
            WINDOW_REF.evaluate_js(f"window.adjustLatency({delta_ms});")
        except Exception:
            pass

def on_hotkey_click_through():
    """
    Global escape hatch for click-through mode. It has to be global because once
    the overlay ignores the mouse, nothing inside the window can be clicked.
    """
    api = WINDOW_API_REF
    if api is None:
        return
    with api._click_lock:
        applied = api.set_click_through(not CLICK_THROUGH_ENABLED)
    if WINDOW_REF and not SHUTDOWN_SIGNAL.is_set():
        try:
            # setClickThrough(false) closes any settings panel left stranded
            # under click-through, so the UI comes back clean.
            WINDOW_REF.evaluate_js(f"window.setClickThrough({str(bool(applied)).lower()});")
        except Exception:
            pass

def on_hotkey_peek():
    """
    Ctrl+Shift+M. Pressing it again while a peek is up ends it early, so the
    shortcut reads as a toggle rather than a timer you have to wait out.
    """
    api = WINDOW_API_REF
    if api is None:
        return
    with api._click_lock:
        timer = getattr(api, '_peek_timer', None)
        is_alive = timer is not None and timer.is_alive()
    if is_alive:
        api.end_peek()
    else:
        api.start_peek()

HOTKEY_MANAGER = GlobalHotkeyManager(on_hotkey_adjust, on_hotkey_click_through, on_hotkey_peek)

class WindowApi:
    def __init__(self, window):
        self.window = window
        # Native state this class owns and has to be able to restore. The UI is
        # the source of truth for the user's *preference*; these mirror what is
        # actually applied right now.
        self._ontop = False
        self._pre_mini_ontop = None
        self._fullscreen = False
        self._mini = False
        self._alpha_current = 1.0
        self._alpha_target = 1.0
        self._alpha_lock = threading.Lock()
        self._fs_style = None          # GWL_STYLE captured at fullscreen entry
        self._saved_geometry = None    # the windowed rect fullscreen comes back to
        self._peek_timer = None        # click-through peek timer, see start_peek
        self._click_lock = threading.RLock()
        self._hover_fade = False       # the UI's setting: is the hover dip switched on
        self._hover_probe_thread = None
        self._hover_probe_stop = threading.Event()
        self._hover_probe_inside = None
        self._hidden = False
        self._update_lock = threading.Lock()
        self._update_status = {
            "status": "idle",
            "current_version": APP_VERSION,
            "latest_version": None,
            "update_available": False,
            "release_url": updater.RELEASES_PAGE_URL,
        }

    def open_external_url(self, url: str) -> bool:
        """Opens an external URL in the default web browser."""
        import webbrowser
        if not url or not isinstance(url, str):
            return False
        clean_url = url.strip()
        if not clean_url.startswith(("http://", "https://", "mailto:")):
            return False
        try:
            webbrowser.open(clean_url)
            return True
        except Exception as exc:
            print(f"[Paprika Lyrics] Failed to open external URL {clean_url}: {exc}")
            return False

    def close(self):
        self._record_window_geometry()
        SHUTDOWN_SIGNAL.set()
        self.window.destroy()

    def minimize(self):
        self.window.minimize()

    def resize_window(self, width: int, height: int, anchor: str = 'e'):
        """
        Resizes the window, holding the edge opposite `anchor` still.

        `anchor` is the direction of the resize handle the user grabbed ('e',
        'w', 'n', 's', 'ne', 'nw', 'se', 'sw'), which determines the anchor:
        dragging the west edge must keep the east edge where it is, or the
        window appears to resize from the wrong side. pywebview's resize takes
        the fix point and the winforms backend applies position and size in one
        SetWindowPos, so the anchor is exact and atomic — no move/resize pair to
        land in different frames.
        """
        try:
            min_w, min_h = MINI_MIN if getattr(self, '_mini', False) else NORMAL_MIN
            max_w, max_h = MINI_MAX if getattr(self, '_mini', False) else NORMAL_MAX
            w = max(min_w, min(max_w, int(width)))
            h = max(min_h, min(max_h, int(height)))
            fix_point = native_window.fix_point_for(anchor, FixPoint) if FixPoint is not None else None
            if fix_point is None:
                self.window.resize(w, h)
            else:
                self.window.resize(w, h, fix_point)
            # A resize while fullscreen would shrink the window out of monitor
            # coverage; put the monitor bounds back (no-op while windowed).
            if getattr(self, '_fullscreen', False):
                native_window.reassert_fullscreen(self.window)
        except Exception:
            pass

    def begin_drag(self) -> bool:
        """
        Starts the window's native move gesture for a mousedown the UI accepted.

        The UI is the authority on *where* the window can be grabbed (its
        [data-drag] surfaces, minus anything marked [data-no-drag]), because only
        the page knows which of those pixels belong to a control. The gesture
        itself is the operating system's (see core.native_window.begin_drag) —
        which is also why this returns a bool instead of nothing: a refused grab
        is worth saying out loud once, not silently dropping the pointer.

        Windows' modal move loop is still not the whole story, though: it needs
        the mouse capture, and while the page has the button down that capture
        belongs to WebView2's child window. So this does not report "started" and
        walk away — a detached thread checks whether the loop took over and moves
        the window itself when it did not. That check sleeps for as long as the
        user holds the button, which is why it is off the bridge thread.
        """
        started = native_window.begin_drag(self.window)
        if not started:
            print("[Paprika Lyrics] Could not start a window move (no window handle yet).")
            return False
        self._spawn_detached(self._ensure_drag_moves)
        return True

    def _ensure_drag_moves(self):
        """
        Hands the gesture to the host's own move loop when Windows did not take it.

        The wait is what makes the two paths exclusive: DefWindowProc captures the
        mouse as it enters its modal move loop, so a capture that is still not ours
        shortly after the post means nothing is moving the window. Both paths
        compute the position from the same grab point, so a handover mid-gesture
        continues the same drag rather than doubling or jumping it.
        """
        time.sleep(DRAG_HANDOFF_SECONDS)
        if native_window.drag_handed_off(self.window):
            return
        native_window.follow_drag(self.window)

    def _spawn_detached(self, target):
        """Runs `target` off the bridge thread; tests override it to run inline."""
        thread = threading.Thread(target=target, daemon=True)
        thread.start()
        return thread

    def save_window_size(self, width: int, height: int):
        try:
            if getattr(self, '_mini', False):
                min_w, min_h = MINI_MIN
                max_w, max_h = MINI_MAX
                CACHE.save_mini_size(
                    max(min_w, min(max_w, int(width))),
                    max(min_h, min(max_h, int(height))),
                )
                return
            w = max(NORMAL_MIN[0], min(NORMAL_MAX[0], int(width)))
            h = max(NORMAL_MIN[1], min(NORMAL_MAX[1], int(height)))
            CACHE.save_window_size(w, h)
        except Exception:
            pass

    def set_mini_mode(self, enabled: bool) -> bool:
        """
        Shrinks the window to the lyrics-only mini player, or restores the
        windowed geometry the user had before it. Returns the state applied,
        which the UI mirrors back.

        This is the same window, not a second one: the overlay exists to show
        one audio source's lyrics, and a separate window would need a second
        copy of the whole sync pipeline (SMTC pushes, playhead, latency) for no
        gain. Mini is a mode of the surface, so it is a resize plus a layout
        class, and the lyrics keep playing seamlessly through it.

        Mini also PINS the window on top. A lyrics-only strip is meant to float
        over whatever the user is actually working in, and being buried behind a
        browser made it useless the moment they clicked away from it. The user's
        own always-on-top preference is restored on the way out — unless they
        changed it while mini, which is respected as their new preference.
        """
        enabled = bool(enabled)
        if enabled == getattr(self, '_mini', False):
            return enabled
        try:
            if enabled:
                # Fullscreen owns the whole monitor: a mini window inside it is
                # meaningless, so leave fullscreen first.
                if getattr(self, '_fullscreen', False):
                    self.toggle_fullscreen()
                self._pre_mini_geometry = self._current_geometry()
                self._pre_mini_ontop = self._ontop
                saved = CACHE.get_mini_size()
                w = int(saved.get('width') or MINI_SIZE[0])
                h = int(saved.get('height') or MINI_SIZE[1])
                w = max(MINI_MIN[0], min(MINI_MAX[0], w))
                h = max(MINI_MIN[1], min(MINI_MAX[1], h))
                self._mini = True
                self.window.resize(w, h, _DEFAULT_FIX_POINT)
                self._apply_topmost(True)
            else:
                self._mini = False
                geometry = getattr(self, '_pre_mini_geometry', None)
                restore_ontop = getattr(self, '_pre_mini_ontop', None)
                self._pre_mini_geometry = None
                self._pre_mini_ontop = None
                if geometry:
                    x, y, w, h = geometry
                    self.window.move(x, y)
                    self.window.resize(
                        max(NORMAL_MIN[0], min(NORMAL_MAX[0], w)),
                        max(NORMAL_MIN[1], min(NORMAL_MAX[1], h)),
                        _DEFAULT_FIX_POINT,
                    )
                if restore_ontop is not None:
                    self._apply_topmost(restore_ontop)
        except Exception as exc:
            print(f"[Paprika Lyrics] Mini player toggle failed: {exc}")
            return getattr(self, '_mini', False)
        return self._mini

    def _current_geometry(self):
        try:
            return (self.window.x, self.window.y, self.window.width, self.window.height)
        except Exception:
            return None

    def toggle_fullscreen(self) -> bool:
        """
        Toggles fullscreen by covering this window's monitor, at normal window
        state. Returns the applied state, which the UI mirrors for its layout.

        pywebview's own toggle_fullscreen is deliberately not used: it enters
        fullscreen as a borderless *maximized* window, and Windows re-applies a
        maximized window's derived bounds from the work area whenever anything
        later touches the window — an always-on-top SetWindowPos, an ex-style
        change from click-through — so the overlay silently shrank to
        taskbar-cut size while the UI still believed it was fullscreen. The
        native cover (core.native_window.apply_fullscreen) keeps WindowState
        Normal throughout, swaps the frame bits for a popup, drops DWM's rounded
        corners and border for the duration, and hands back the exact style to
        restore. The windowed rect is saved before any native call can move the
        window, so leaving fullscreen is exact, and the alpha is re-asserted
        because the style change is one more thing that can drop a layered
        window's attributes.

        The alpha policy itself is the UI's: fullscreen is opaque because it
        pushes 1.0 right after this returns, not because the host forces it.
        """
        try:
            if not getattr(self, '_fullscreen', False):
                # Save first: SW_RESTORE inside apply_fullscreen may move the
                # window (it leaves the maximized state) before we could read it.
                self._saved_geometry = self._current_geometry()
                style = native_window.apply_fullscreen(self.window)
                if style is None:
                    self._saved_geometry = None
                    print("[Paprika Lyrics] Could not enter fullscreen (no window handle).")
                    return False
                self._fs_style = style
                self._fullscreen = True
            else:
                geometry = getattr(self, '_saved_geometry', None)
                style = getattr(self, '_fs_style', None)
                self._fullscreen = False
                self._saved_geometry = None
                self._fs_style = None
                native_window.restore_windowed(self.window, geometry, style)
            self._reapply_alpha()
            return self._fullscreen
        except Exception as exc:
            print(f"[Paprika Lyrics] Fullscreen toggle failed: {exc}")
            return getattr(self, '_fullscreen', False)

    def _record_window_geometry(self):
        # Closing while fullscreen records the windowed rect the user left, not
        # the monitor the overlay happens to be covering: reopening at 1920x1080
        # would read as the app having forgotten what kind of window it is.
        if getattr(self, '_fullscreen', False) and getattr(self, '_saved_geometry', None):
            x, y, w, h = self._saved_geometry
            try:
                CACHE.save_window_position(x, y)
                CACHE.save_window_size(w, h)
            except Exception:
                pass
            return
        # Closing while mini records the geometry the user left behind, not the
        # stub the mini player happens to be: the next launch should open at the
        # size they were actually working in.
        if getattr(self, '_mini', False) and getattr(self, '_pre_mini_geometry', None):
            x, y, w, h = self._pre_mini_geometry
            try:
                CACHE.save_window_position(x, y)
                CACHE.save_window_size(w, h)
            except Exception:
                pass
            return
        try:
            CACHE.save_window_position(getattr(self.window, "x", None), getattr(self.window, "y", None))
        except Exception:
            pass

    def save_latency(self, track_key: str, offset_ms: int):
        CACHE.set_latency(track_key, offset_ms)

    def set_click_through(self, enabled: bool, _keep_peek: bool = False) -> bool:
        """
        Makes the overlay ignore mouse input so it can sit over a game or browser.
        Returns the state actually applied, which the UI mirrors back.

        Refused when the Ctrl+Shift+T escape hatch failed to register: enabling it
        then would leave no way to hand the mouse back to the window.
        """
        global CLICK_THROUGH_ENABLED
        enabled = bool(enabled)
        with self._click_lock:
            if not _keep_peek:
                self._cancel_peek_timer()
            if enabled and not HOTKEY_MANAGER.click_through_bound:
                print(
                    "[Paprika Lyrics] Click-through refused: Ctrl+Shift+T is not registered by "
                    "this app, so it would be impossible to turn the mouse back on."
                )
                return False

            CLICK_THROUGH_ENABLED = enabled
            self._apply_click_through(enabled)
            return CLICK_THROUGH_ENABLED

    def _apply_click_through(self, enabled: bool):
        if native_window.set_click_through(self.window, enabled):
            # The ex-style write above can drop the layered attributes the
            # transparency lives in: put the alpha back before anything repaints.
            self._reapply_alpha()
            # Click-through is exactly what hides the pointer from the page, so
            # the hover probe starts and stops with it.
            self._sync_hover_probe()
            # A style mutation can nudge a maximized/borderless window's derived
            # bounds back to the work area; if we were fullscreen, put the
            # monitor coverage back immediately.
            if getattr(self, '_fullscreen', False):
                native_window.reassert_fullscreen(self.window)
        else:
            print("[Paprika Lyrics] Could not change click-through state.")

    # =====================================================================
    # Click-through peek
    #
    # Click-through is mouse-proof by definition, so with it on there is no way
    # to move or resize the overlay at all — the only route was to leave the
    # mode, fix the position and turn it back on. A peek hands the mouse back for
    # a few seconds while keeping the window where it is and at the opacity the
    # user chose: it flips the same switch click-through uses, so a refused
    # click-through (no escape hotkey bound) can never be peeked into an
    # unrecoverable state.
    # =====================================================================
    def start_peek(self) -> bool:
        """Ctrl+Shift+M: make a click-through overlay mouse-reachable for a while."""
        with self._click_lock:
            if not CLICK_THROUGH_ENABLED:
                return False
            self._cancel_peek_timer()
            self.set_click_through(False, _keep_peek=True)
            self._push_js("window.setClickThrough(false);")
            self._peek_timer = threading.Timer(PEEK_SECONDS, self.end_peek)
            self._peek_timer.daemon = True
            self._peek_timer.start()
            return True

    def end_peek(self) -> bool:
        """Puts click-through back when the peek is over (or is dismissed)."""
        with self._click_lock:
            self._cancel_peek_timer()
            if not self.set_click_through(True, _keep_peek=True):
                return False
            self._push_js("window.setClickThrough(true);")
            return True

    def _cancel_peek_timer(self):
        with self._click_lock:
            timer = getattr(self, '_peek_timer', None)
            if timer is not None:
                timer.cancel()
                self._peek_timer = None

    def set_hover_fade(self, enabled: bool) -> bool:
        """The UI reports whether the hover dip is switched on. Returns it back."""
        with self._click_lock:
            self._hover_fade = bool(enabled)
            self._sync_hover_probe()
            return self._hover_fade

    def _sync_hover_probe(self):
        """Runs the pointer probe exactly while click-through hides the pointer."""
        with self._click_lock:
            wants = self._hover_fade and CLICK_THROUGH_ENABLED
            if wants and self._hover_probe_thread is None:
                self._hover_probe_stop.clear()
                self._hover_probe_thread = self._spawn_detached(self._hover_probe)
            elif not wants:
                self._stop_hover_probe()

    def _stop_hover_probe(self):
        """
        Ends the probe and hands the pointer state back to the page.

        The push matters: the last thing the UI was told may have been "inside",
        and leaving that cached would hold a dip that nothing is hovering over.
        """
        with self._click_lock:
            if self._hover_probe_thread is None:
                return
            self._hover_probe_stop.set()
            self._hover_probe_thread = None
            self._hover_probe_inside = None
        if not SHUTDOWN_SIGNAL.is_set():
            self._push_js("window.setHoverFadeInside(false);")

    def _hover_probe(self):
        """Polls the pointer until the probe is stopped; one pass is _hover_probe_tick."""
        while not self._hover_probe_stop.is_set():
            minimized_or_hidden = False
            try:
                is_hidden_fn = getattr(native_window, "is_window_minimized_or_hidden", None)
                if callable(is_hidden_fn) and is_hidden_fn(self.window):
                    minimized_or_hidden = True
            except Exception:
                minimized_or_hidden = False
            if minimized_or_hidden:
                if self._hover_probe_inside:
                    self._hover_probe_inside = False
                    self._push_js("window.setHoverFadeInside(false);")
                self._hover_probe_stop.wait(max(HOVER_PROBE_SECONDS, 0.5))
                continue
            self._hover_probe_tick()
            self._hover_probe_stop.wait(HOVER_PROBE_SECONDS)

    def _hover_probe_tick(self) -> bool:
        """Pushes the pointer's state to the UI when it changed. Returns it."""
        try:
            is_hidden_fn = getattr(native_window, "is_window_minimized_or_hidden", None)
            if callable(is_hidden_fn) and is_hidden_fn(self.window):
                if self._hover_probe_inside:
                    self._hover_probe_inside = False
                    self._push_js("window.setHoverFadeInside(false);")
                return False
        except Exception:
            pass
        inside = native_window.cursor_over_window(self.window)
        if inside == self._hover_probe_inside:
            return inside
        self._hover_probe_inside = inside
        self._push_js(f"window.setHoverFadeInside({str(bool(inside)).lower()});")
        return inside

    def set_always_on_top(self, enabled: bool):
        """
        Toggles always-on-top via Win32. pywebview exposes no runtime setter for
        on_top (assigning window.on_top is a no-op at best, and touching the
        events object here crashes), so go straight to SetWindowPos.

        A SetWindowPos against a maximized fullscreen window makes Windows
        re-derive its bounds from the work area — the fullscreen-breaking bug —
        so the monitor bounds are reasserted right after when fullscreen is on.
        """
        enabled = bool(enabled)
        # Remembered, not just applied: the mini player pins the window on top and
        # has to know what to restore afterwards.
        self._ontop = enabled
        if getattr(self, '_mini', False):
            # Changed while mini: that is the preference to come back to.
            self._pre_mini_ontop = enabled
        self._apply_topmost(enabled)

    def _apply_topmost(self, enabled: bool):
        """Applies always-on-top and mirrors the result into the UI."""
        enabled = bool(enabled)
        self._ontop = enabled
        if native_window.set_topmost(self.window, enabled):
            if getattr(self, '_fullscreen', False):
                native_window.reassert_fullscreen(self.window)
        else:
            print("[Paprika Lyrics] Could not change always-on-top.")
        self._push_js(f"window.setAlwaysOnTop({str(enabled).lower()});")

    # =====================================================================
    # Hover transparency
    #
    # The UI decides when the window should be see-through (pointer over the
    # overlay, Ctrl not held) and this side owns the native alpha. The fade is
    # stepped here rather than snapped because the bridge call already runs on
    # its own thread: ~7 steps of 15ms is a smooth 100ms fade that costs the UI
    # nothing, and a request that lands mid-fade simply retargets the loop
    # instead of starting a second one.
    # =====================================================================
    def set_window_alpha(self, alpha: float) -> float:
        """Fades the whole window to `alpha` (1.0 = opaque). Returns the target."""
        try:
            target = max(HOVER_FADE_FLOOR, min(1.0, float(alpha)))
        except (TypeError, ValueError):
            return self._alpha_target
        self._alpha_target = target
        while True:
            if not self._alpha_lock.acquire(blocking=False):
                return target   # active fade loop will pick up the latest target
            try:
                while True:
                    current = self._alpha_current
                    goal = self._alpha_target
                    if abs(goal - current) < 0.008:
                        break
                    step = FADE_STEP if goal > current else -FADE_STEP
                    if abs(goal - current) < FADE_STEP:
                        step = goal - current
                    current += step
                    self._alpha_current = current
                    if not native_window.set_window_alpha(self.window, current):
                        self._alpha_current = goal
                        break
                    time.sleep(FADE_STEP_SECONDS)
            finally:
                self._alpha_lock.release()
            # Re-check in case another thread updated _alpha_target right as we broke
            if abs(self._alpha_target - self._alpha_current) < 0.008:
                break
        return self._alpha_target

    def _reapply_alpha(self):
        """
        Re-assert the alpha the UI last asked for, without animating.

        Every path that rewrites GWL_EXSTYLE — click-through, a fullscreen style
        change — can drop a layered window's attributes, and the transparency is
        exactly those attributes. Re-applying them keeps the two features
        composing instead of one silently cancelling the other. When the window
        is meant to be opaque there is nothing to re-assert, and leaving it
        unlayered also keeps DWM's rounded corners on their normal path.
        """
        if self._alpha_current >= 1.0:
            return
        native_window.set_window_alpha(self.window, self._alpha_current)

    def _push_js(self, script: str):
        """Best-effort state push to the UI (used when the host changes state)."""
        if not WINDOW_REF or SHUTDOWN_SIGNAL.is_set():
            return
        try:
            WINDOW_REF.evaluate_js(script)
        except Exception:
            pass

    def get_hotkey_binding(self) -> dict:
        """
        Reports which system-wide shortcuts actually bound. The UI uses this to
        decide whether it should also handle Ctrl+[ / Ctrl+] itself: while the
        global hotkey is live, in-window handling would apply every nudge twice.
        Click-through and peek are reported so the settings hint can say when a
        shortcut is unavailable rather than leaving it a silent no-op.
        """
        return {
            "sync": bool(HOTKEY_MANAGER.sync_bound),
            "click_through": bool(HOTKEY_MANAGER.click_through_bound),
            "peek": bool(HOTKEY_MANAGER.peek_bound),
        }

    # =====================================================================
    # Local TTML library (the settings panel's whole API)
    #
    # Every method returns the full panel snapshot, so the UI renders from one
    # source of truth and never has to guess what a mutation did. Whenever a
    # change can alter the lyrics on screen, the track is reloaded right away.
    # =====================================================================
    def ttml_list(self, title: str = "", artist: str = "", album: str = "",
                  duration_ms: float = 0) -> dict:
        """Library contents plus this track's state (bound / matched / off)."""
        return self._ttml_snapshot(title, artist, album, duration_ms, "")

    def ttml_import(self, title: str = "", artist: str = "", album: str = "",
                    duration_ms: float = 0) -> dict:
        """
        Opens a native file picker and copies the chosen .ttml files in.

        The dialog is the one part of this feature that cannot be unit-tested or
        driven from the UI, so its failure is reported in the same `status`
        string the panel already renders rather than raising into the bridge.
        """
        try:
            files = self.window.create_file_dialog(
                webview.FileDialog.OPEN,
                directory=str(TTML_LIBRARY.ensure_dir()),
                allow_multiple=True,
                file_types=('TTML lyrics (*.ttml;*.xml)', 'All files (*.*)'),
            )
        except Exception as exc:
            return self._ttml_snapshot(
                title, artist, album, duration_ms,
                f"File picker unavailable ({exc}). Use “Open folder” instead.")

        if not files:
            return self._ttml_snapshot(title, artist, album, duration_ms, "")

        report = TTML_LIBRARY.add_files(files)
        added = report.get("added", [])
        failed = report.get("failed", [])
        skipped = report.get("skipped", [])
        parts = []
        if added:
            parts.append(f"Added {len(added)} file{'s' if len(added) != 1 else ''}")
        if skipped:
            parts.append(f"{len(skipped)} already in the library")
        for item in failed:
            parts.append(f"{item.get('name')}: {item.get('reason')}")
        return self._ttml_snapshot(
            title, artist, album, duration_ms,
            " · ".join(parts) if parts else "Nothing imported.")

    def ttml_rescan(self, title: str = "", artist: str = "", album: str = "",
                    duration_ms: float = 0) -> dict:
        """
        Re-reads the folder from scratch.

        Forced, unlike the implicit scan on every track load: a Rescan is a user
        saying "look again" (they just edited or replaced a file), and the cheap
        size/mtime shortcut is exactly what would make it look broken.
        """
        try:
            TTML_LIBRARY.scan(force=True)
        except Exception as exc:
            print(f"[Paprika Lyrics] TTML rescan failed: {exc}")
        snapshot = self._ttml_snapshot(title, artist, album, duration_ms, "")
        count = snapshot.get("count", 0)
        snapshot["status"] = f"Rescanned — {count} file{'s' if count != 1 else ''} in the library"
        return snapshot

    def ttml_reveal(self, file: str = "") -> bool:
        """Opens the library folder (or selects one file in it) in Explorer."""
        return TTML_LIBRARY.reveal(file or "")

    def ttml_bind(self, file: str, title: str, artist: str, album: str = "",
                  duration_ms: float = 0) -> dict:
        """Binds a library file to the track that is playing right now."""
        result = TTML_LIBRARY.set_binding(file, title, artist, album or None,
                                          duration_ms or None, enabled=True)
        status = (f"Using {file} for “{title}”" if result.get("ok")
                  else str(result.get("reason")))
        if result.get("ok"):
            SMTC_BRIDGE.request_reload()
            if SIMPMUSIC_BRIDGE is not None:
                SIMPMUSIC_BRIDGE.request_reload()
        return self._ttml_snapshot(title, artist, album, duration_ms, status)

    def ttml_set_enabled(self, enabled: bool, title: str, artist: str, album: str = "",
                         duration_ms: float = 0) -> dict:
        """
        Turns local lyrics for the current track on or off.

        Turning them OFF is sticky: without the explicit marker, the next
        auto-match would silently take the song back and the user's choice would
        look broken.
        """
        result = TTML_LIBRARY.set_enabled(title, artist, album or None,
                                          duration_ms or None, enabled=bool(enabled))
        status = ("Using local lyrics for this song" if enabled
                  else "Using online lyrics for this song")
        if result.get("ok"):
            SMTC_BRIDGE.request_reload()
            if SIMPMUSIC_BRIDGE is not None:
                SIMPMUSIC_BRIDGE.request_reload()
        return self._ttml_snapshot(
            title, artist, album, duration_ms,
            status if result.get("ok") else str(result.get("reason")))

    def ttml_remove(self, file: str, title: str = "", artist: str = "",
                    album: str = "", duration_ms: float = 0) -> dict:
        """Moves a library file to its .trash folder and forgets it."""
        result = TTML_LIBRARY.remove_file(file)
        if result.get("ok"):
            status = f"Removed {result.get('name')} (moved to .trash)"
            SMTC_BRIDGE.request_reload()
            if SIMPMUSIC_BRIDGE is not None:
                SIMPMUSIC_BRIDGE.request_reload()
        else:
            status = str(result.get("reason"))
        return self._ttml_snapshot(title, artist, album, duration_ms, status)

    def _ttml_snapshot(self, title, artist, album, duration_ms, status: str) -> dict:
        """
        One panel payload, current track included.

        The UI passes the track it is displaying into every call, so every
        mutation comes back with the per-track state already resolved — the
        panel never renders a stale "using X" line after a change.
        """
        try:
            snapshot = TTML_LIBRARY.snapshot(title or "", artist or "",
                                             album or None, duration_ms or None)
        except Exception as exc:
            print(f"[Paprika Lyrics] Could not read the TTML library: {exc}")
            snapshot = {"dir": str(TTML_LIBRARY.directory), "count": 0,
                        "entries": [], "current": None, "trash": 0}
        snapshot["status"] = status
        return snapshot

    # =====================================================================
    # Local font library (the Fonts group's whole API)
    #
    # Same contract as the lyric library: every call returns the whole snapshot,
    # so the sheet renders from one source of truth and a mutation cannot leave
    # the list describing a folder that is no longer there. The one difference is
    # `font_data` — the bytes travel on demand, one face at a time, because a
    # folder of fonts is megabytes and the list is sent on every panel sync.
    # =====================================================================
    def font_list(self) -> dict:
        """The folder, as the settings list shows it."""
        return self._font_snapshot("")

    def font_import(self) -> dict:
        """
        Opens a native file picker and copies the chosen fonts in.

        Multi-select on purpose: importing faces is a curation step, not a
        one-at-a-time one, and there is no cap to count against. The dialog is
        the part that cannot be unit-tested or driven from the UI, so its failure
        is reported in the same `status` string the panel renders.
        """
        try:
            files = self.window.create_file_dialog(
                webview.FileDialog.OPEN,
                directory=str(FONT_LIBRARY.ensure_dir()),
                allow_multiple=True,
                file_types=('Fonts (*.ttf;*.otf;*.woff;*.woff2)', 'All files (*.*)'),
            )
        except Exception as exc:
            return self._font_snapshot(
                f"File picker unavailable ({exc}). Use “Open folder” instead.")

        if not files:
            return self._font_snapshot("")

        report = FONT_LIBRARY.add_files(files)
        added = report.get("added", [])
        failed = report.get("failed", [])
        skipped = report.get("skipped", [])
        parts = []
        if added:
            parts.append(f"Added {len(added)} font{'s' if len(added) != 1 else ''}")
        if skipped:
            parts.append(f"{len(skipped)} already in the library")
        for item in failed:
            parts.append(f"{item.get('name')}: {item.get('reason')}")
        return self._font_snapshot(" · ".join(parts) if parts else "Nothing imported.")

    def font_adopt(self, entries=None) -> dict:
        """
        Takes over fonts the older, store-based importer kept inside the UI.

        The overlay finds them in its settings once and hands them over; this is
        what stops "my imported font is gone" for anyone who used the previous
        version before it cleared that key.
        """
        report = FONT_LIBRARY.adopt(entries or [])
        added = report.get("added", [])
        status = (f"Moved {len(added)} font{'s' if len(added) != 1 else ''} into the library"
                  if added else "")
        return self._font_snapshot(status)

    def font_remove(self, file: str = "") -> dict:
        """Moves a font to the folder's .trash and forgets it."""
        result = FONT_LIBRARY.remove_file(file or "")
        status = (f"Removed {result.get('name')} (moved to .trash)" if result.get("ok")
                  else str(result.get("reason")))
        return self._font_snapshot(status)

    def font_data(self, file: str = "") -> str:
        """One font's bytes as a data URL, or '' when it cannot be read."""
        try:
            return FONT_LIBRARY.data(file or "")
        except Exception as exc:
            print(f"[Paprika Lyrics] Could not read a font: {exc}")
            return ""

    def font_reveal(self, file: str = "") -> bool:
        """Opens the font folder (or selects one font in it) in Explorer."""
        return FONT_LIBRARY.reveal(file or "")

    def _font_snapshot(self, status: str) -> dict:
        try:
            snapshot = FONT_LIBRARY.snapshot()
        except Exception as exc:
            print(f"[Paprika Lyrics] Could not read the font library: {exc}")
            snapshot = {"dir": str(FONT_LIBRARY.directory), "count": 0,
                        "entries": [], "trash": 0}
        snapshot["status"] = status
        return snapshot

    def _simpmusic_owns_transport(self) -> bool:
        if not SIMPMUSIC_BRIDGE:
            return False
        other_playing = SMTC_BRIDGE.has_other_playing_session() if SMTC_BRIDGE else False
        return SIMPMUSIC_BRIDGE.is_active_owner(other_smtc_playing=other_playing)

    def toggle_playback(self):
        if self._simpmusic_owns_transport():
            if SIMPMUSIC_BRIDGE.send_command("toggle_playback"):
                return
        SMTC_BRIDGE.toggle_playback()

    def skip_next(self):
        if self._simpmusic_owns_transport():
            if SIMPMUSIC_BRIDGE.send_command("next"):
                return
        SMTC_BRIDGE.skip_next()

    def skip_previous(self):
        if self._simpmusic_owns_transport():
            if SIMPMUSIC_BRIDGE.send_command("previous"):
                return
        SMTC_BRIDGE.skip_previous()

    def seek_position(self, target_ms: float):
        if self._simpmusic_owns_transport():
            if SIMPMUSIC_BRIDGE.send_command("seek", positionMs=target_ms):
                return
        SMTC_BRIDGE.seek_position(target_ms)

    def get_profiles(self) -> dict:
        """Reads user profiles and source mappings from persistent cache."""
        from storage import CACHE
        return CACHE.get_profiles() or {}

    def save_profiles(self, data: dict) -> bool:
        """Persists user profiles and source mappings to disk."""
        from storage import CACHE
        CACHE.save_profiles(data or {})
        return True

    # =========================================================================
    # Opt-in WASAPI Loopback Audio Reactivity (default OFF / zero capture)
    # =========================================================================
    def set_audio_reactive(self, enabled: bool) -> dict:
        status = AUDIO_ENGINE.set_enabled(bool(enabled))
        return {"ok": True, "enabled": bool(enabled), "status": status}

    def get_audio_reactive_status(self) -> dict:
        return {"status": AUDIO_ENGINE.status}

    def set_window_hidden(self, hidden: bool) -> None:
        AUDIO_ENGINE.set_hidden(bool(hidden))

    # =========================================================================
    # Advanced Customization API Bridge
    # =========================================================================
    def customization_get_state(self) -> dict:
        """
        Returns the active customization state merged with full schema defaults,
        along with the active preset ID.
        """
        import json
        from storage import CACHE
        raw_state = CACHE.get_customization_state()
        active_preset_id = CACHE.get_customization_active_preset()
        merged = CUSTOMIZATION_REGISTRY.merge_with_defaults(raw_state)
        res = {
            "success": True,
            "active_preset_id": active_preset_id,
            "state": merged,
        }
        res.update(merged)
        return res

    def customization_save_state(self, state: dict) -> bool:
        """
        Validates and persists customization state updates to cache.
        Supports full or partial updates across domains.
        """
        if not isinstance(state, dict):
            return False
        from storage import CACHE

        input_state = state.get("state") if isinstance(state.get("state"), dict) else state
        active_preset_id = state.get("active_preset_id")

        current = CACHE.get_customization_state()
        merged = CUSTOMIZATION_REGISTRY.merge_with_defaults(current)

        for domain in CUSTOMIZATION_REGISTRY.get_domains():
            if domain in input_state and isinstance(input_state[domain], dict):
                for opt_name, opt_val in input_state[domain].items():
                    spec = CUSTOMIZATION_REGISTRY.get_option(domain, opt_name)
                    if spec is not None:
                        valid, coerced, _ = CUSTOMIZATION_REGISTRY.validate_value(spec, opt_val, clamp_bounds=True)
                        merged[domain][opt_name] = coerced

        CACHE.save_customization_state(merged, active_preset_id=active_preset_id)
        return True

    def customization_list_presets(self) -> dict:
        """
        Returns all registered built-in and user-saved presets.
        """
        from storage import CACHE
        user_presets = CACHE.get_custom_presets()
        info = CUSTOMIZATION_REGISTRY.list_presets(user_presets)
        info["active_preset_id"] = CACHE.get_customization_active_preset()
        info["success"] = True
        return info

    def customization_apply_preset(self, preset_id: str) -> dict:
        """
        Applies a preset by ID, merging with defaults and saving active state.
        """
        if not preset_id or not isinstance(preset_id, str):
            return {"success": False, "error": "Invalid preset ID"}

        from storage import CACHE
        pid = preset_id.strip()
        builtin = CUSTOMIZATION_REGISTRY.get_builtin_preset(pid)
        target_state = None
        preset_meta = None

        if builtin:
            target_state = builtin.state
            preset_meta = builtin.to_dict()
        else:
            user_preset = CACHE.get_custom_preset(pid)
            if user_preset:
                target_state = user_preset.get("state", {})
                preset_meta = user_preset

        if target_state is None:
            return {"success": False, "error": f"Preset '{pid}' not found"}

        merged = CUSTOMIZATION_REGISTRY.merge_with_defaults(target_state)
        CACHE.save_customization_state(merged, active_preset_id=pid)

        res = {
            "success": True,
            "preset_id": pid,
            "preset": preset_meta,
            "state": merged,
        }
        res.update(merged)
        return res

    def customization_save_preset(self, name: str, state: dict) -> bool:
        """
        Saves a new user preset from the given name and state.
        """
        if not name or not isinstance(name, str) or not name.strip():
            return False
        if not isinstance(state, dict):
            return False

        from storage import CACHE
        try:
            preset = CUSTOMIZATION_REGISTRY.create_preset(name=name.strip(), state=state)
            CACHE.save_custom_preset(preset.id, preset.to_dict())
            return True
        except Exception as exc:
            print(f"⚠️ [Customization] Failed to save preset '{name}': {exc}")
            return False

    def customization_update_preset(self, preset_id: str, name=None, state=None) -> bool:
        """
        Updates an existing user-saved preset in place. Built-in presets are protected.
        """
        if not preset_id or not isinstance(preset_id, str):
            return False
        pid = preset_id.strip()
        if not pid or CUSTOMIZATION_REGISTRY.get_builtin_preset(pid):
            return False

        from storage import CACHE
        existing = CACHE.get_custom_preset(pid)
        if not isinstance(existing, dict):
            return False

        try:
            import time
            updated = dict(existing)
            if isinstance(name, str) and name.strip():
                updated["name"] = name.strip()
            if isinstance(state, dict):
                updated["state"] = CUSTOMIZATION_REGISTRY.merge_with_defaults(state)
            updated["updated_at"] = time.time()
            CACHE.save_custom_preset(pid, updated)
            return True
        except Exception as exc:
            print(f"⚠️ [Customization] Failed to update preset '{pid}': {exc}")
            return False

    def customization_delete_preset(self, preset_id: str) -> bool:
        """
        Deletes a user-saved preset by ID. Built-in presets are protected.
        """
        if not preset_id or not isinstance(preset_id, str):
            return False

        from storage import CACHE
        pid = preset_id.strip()
        if CUSTOMIZATION_REGISTRY.get_builtin_preset(pid):
            return False

        deleted = CACHE.delete_custom_preset(pid)
        if deleted and CACHE.get_customization_active_preset() == pid:
            CACHE.set_customization_active_preset("default")
        return deleted

    def customization_export_preset(self, preset_id: str) -> str:
        """
        Exports a preset by ID as a portable JSON string envelope.
        """
        import json
        if not preset_id or not isinstance(preset_id, str):
            return json.dumps({"error": "Invalid preset ID"})

        from storage import CACHE
        pid = preset_id.strip()
        builtin = CUSTOMIZATION_REGISTRY.get_builtin_preset(pid)
        if builtin:
            return CUSTOMIZATION_REGISTRY.export_preset(builtin)

        user_preset = CACHE.get_custom_preset(pid)
        if user_preset:
            return CUSTOMIZATION_REGISTRY.export_preset(user_preset)

        return json.dumps({"error": f"Preset '{pid}' not found"})

    def customization_import_preset(self, json_str: str) -> dict:
        """
        Validates and imports a preset from JSON string, saving it to user presets.
        """
        if not json_str or not isinstance(json_str, str):
            return {"success": False, "error": "Empty or invalid JSON string"}

        from storage import CACHE
        try:
            preset_dict = CUSTOMIZATION_REGISTRY.import_preset(json_str)
            CACHE.save_custom_preset(preset_dict["id"], preset_dict)
            return {
                "success": True,
                "preset_id": preset_dict["id"],
                "preset": preset_dict,
            }
        except Exception as exc:
            return {"success": False, "error": str(exc)}

    def lock_source(self, key_or_id: str) -> bool:
        """Locks playback to a specific media session or source app."""
        SMTC_BRIDGE.lock_source(key_or_id)
        return True

    def unlock_source(self) -> bool:
        """Unlocks manual source lock and returns to automatic player selection."""
        SMTC_BRIDGE.unlock_source()
        return True

    def get_available_sources(self) -> list:
        """Returns the list of currently detected active media sessions."""
        return SMTC_BRIDGE.get_available_sources()

    def get_spicy_api_key(self) -> dict:
        """Returns the current Spicy Lyrics API key configuration."""
        import config
        key = config.get_spicy_api_key()
        masked = ""
        if key:
            if len(key) > 8:
                prefix = key[:6] if key.startswith("sl_pk_") else key[:3]
                suffix = key[-4:]
                masked = f"{prefix}••••••••{suffix}"
            else:
                masked = "••••••••"
        return {
            "set": bool(key),
            "key": key,
            "masked": masked,
        }

    def set_spicy_api_key(self, key: str) -> dict:
        """
        Saves the user's Spicy Lyrics publishable key, tests connectivity,
        and requests a reload so current lyrics re-resolve immediately.
        Secret keys ('sl_sk_...') are strictly rejected.
        """
        import config
        try:
            res = config.set_spicy_api_key(key)
        except ValueError as exc:
            return {
                "success": False,
                "verified": False,
                "error": str(exc),
                "message": str(exc),
                "status": f"Key rejected: {exc}",
            }
        status_msg = "Key removed. Using LRCLIB line fallback."
        verified = False

        clean_key = config.get_spicy_api_key()
        if clean_key:
            # Quick validation check against the Spicy Lyrics API. The probe asks
            # for a real track, because the API has no health route: the old
            # `/v1/lyrics/test` is a malformed track id, so it answered 400 for
            # every key — a working one included, which read as a suspected key.
            try:
                from core.resolver import http_get
                test_url = f"{config.BASE_URL}/v1/lyrics/{config.SPICY_PROBE_TRACK_ID}"
                resp = http_get(
                    test_url,
                    headers={
                        "Authorization": f"Bearer {clean_key}",
                        "User-Agent": f"PaprikaLyrics/{APP_VERSION}",
                    },
                    timeout=3.0,
                )
                if resp is not None:
                    if resp.status_code in (401, 403):
                        err_code, err_msg = "", ""
                        try:
                            err_body = (resp.json() or {}).get("Body") or {}
                            if isinstance(err_body, dict):
                                err_code = str(err_body.get("error") or "").strip()
                                err_msg = str(err_body.get("message") or "").strip()
                        except Exception:
                            pass
                        try:
                            config.set_spicy_api_key("")
                        except Exception:
                            pass
                        from core.lyrics import classify_spicy_auth_error
                        _, hint = classify_spicy_auth_error(resp.status_code, err_code, err_msg)
                        detail = f" ({err_code}: {err_msg})" if err_code and err_msg else (f" ({err_msg or err_code})" if (err_msg or err_code) else "")
                        msg = f"Key rejected by Spicy Lyrics (HTTP {resp.status_code}){detail}."
                        if hint:
                            msg = f"{msg} {hint}"
                        return {
                            "ok": False,
                            "success": False,
                            "key_set": False,
                            "verified": False,
                            "masked": "",
                            "error": msg,
                            "status": msg,
                        }
                    elif resp.status_code in (200, 404):
                        status_msg = "Key saved & verified! Syllable-sync enabled."
                        verified = True
                    elif resp.status_code in (429, 500, 502, 503):
                        status_msg = f"Key saved, but could not be verified right now (HTTP {resp.status_code})."
                        verified = False
                    else:
                        status_msg = f"Key saved! (Spicy Lyrics responded with HTTP {resp.status_code})"
                        verified = False
                else:
                    status_msg = "Key saved, but Spicy Lyrics could not be reached to verify it."
                    verified = False
            except Exception:
                status_msg = "Key saved, but verification could not complete right now."
                verified = False

            # If playback is active, trigger an immediate lyric reload so the song upgrades
            try:
                SMTC_BRIDGE.request_reload()
                if SIMPMUSIC_BRIDGE is not None:
                    SIMPMUSIC_BRIDGE.request_reload()
            except Exception:
                pass
        else:
            try:
                SMTC_BRIDGE.request_reload()
                if SIMPMUSIC_BRIDGE is not None:
                    SIMPMUSIC_BRIDGE.request_reload()
            except Exception:
                pass

        res["status"] = status_msg
        res["verified"] = verified
        return res

    def clear_lyrics_cache(self) -> dict:
        """
        Clears only the disposable network cache (`tracks`, `lyrics` in
        `lyrics_cache.json`). Durable user state (`user_state.json`) — latency
        offsets, TTML bindings, window geometry, settings, profiles, and
        customization presets — is preserved untouched.
        """
        try:
            counts = CACHE.clear_lyrics_cache()
            return {"ok": True, **counts}
        except Exception as exc:
            return {"ok": False, "error": str(exc)}

    def _provider_settings_snapshot(self) -> dict:
        import config
        raw = CACHE.get_setting("provider_prefs")
        prefs = config.normalize_provider_prefs(raw)
        return {
            "ok": True,
            "providers": [dict(p) for p in config.PROVIDER_META],
            "order": list(prefs["order"]),
            "enabled": dict(prefs["enabled"]),
            "preferred": prefs["preferred"],
            "effective_order": config.effective_provider_order(prefs),
        }

    def get_provider_settings(self) -> dict:
        """Returns persisted lyric provider toggles, priority order, and preferred override."""
        try:
            return self._provider_settings_snapshot()
        except Exception as exc:
            return {"ok": False, "error": str(exc)}

    def set_provider_settings(self, prefs: dict, clear_cache: bool = False) -> dict:
        """Saves lyric provider toggles, priority order, and preferred override."""
        try:
            import config
            normalized = config.normalize_provider_prefs(prefs)
            CACHE.set_setting("provider_prefs", normalized)
            try:
                import core.lyrics as L
                L._MISS_CACHE.clear()
            except Exception:
                pass
            if clear_cache:
                try:
                    CACHE.clear_lyrics_cache()
                except Exception:
                    pass
            try:
                SMTC_BRIDGE.request_reload()
                if SIMPMUSIC_BRIDGE is not None:
                    SIMPMUSIC_BRIDGE.request_reload()
            except Exception:
                pass
            snap = self._provider_settings_snapshot()
            snap["cleared_cache"] = bool(clear_cache)
            return snap
        except Exception as exc:
            return {"ok": False, "error": str(exc)}

    def reset_provider_settings(self) -> dict:
        """Resets lyric provider preferences to defaults and reloads the active track."""
        try:
            CACHE.set_setting("provider_prefs", None)
            try:
                import core.lyrics as L
                L._MISS_CACHE.clear()
            except Exception:
                pass
            try:
                SMTC_BRIDGE.request_reload()
                if SIMPMUSIC_BRIDGE is not None:
                    SIMPMUSIC_BRIDGE.request_reload()
            except Exception:
                pass
            return self._provider_settings_snapshot()
        except Exception as exc:
            return {"ok": False, "error": str(exc)}

    def show_overlay(self) -> bool:
        """Show/restore the overlay window (used by the system tray icon)."""
        ok = native_window.show_window(self.window)
        if not ok and hasattr(self.window, "show"):
            try:
                self.window.show()
                ok = True
            except Exception:
                ok = False
        if ok:
            self._hidden = False
        return ok

    def hide_overlay(self) -> bool:
        """Hide the overlay window without exiting (used by the system tray icon)."""
        ok = native_window.hide_window(self.window)
        if not ok and hasattr(self.window, "hide"):
            try:
                self.window.hide()
                ok = True
            except Exception:
                ok = False
        if ok:
            self._hidden = True
        return ok

    def is_overlay_visible(self) -> bool:
        if self._hidden:
            return False
        return native_window.is_window_visible(self.window)

    def toggle_overlay_visible(self) -> bool:
        if self.is_overlay_visible():
            self.hide_overlay()
            return False
        self.show_overlay()
        return True

    def get_start_with_windows(self) -> bool:
        """Return live HKCU Run state and sync user_state.json if needed."""
        enabled = autostart.is_startup_enabled()
        try:
            if bool(CACHE.get_setting("start_with_windows", False)) != enabled:
                CACHE.set_setting("start_with_windows", enabled)
        except Exception:
            pass
        return enabled

    def set_start_with_windows(self, enabled: bool) -> dict:
        """Toggle Start with Windows via HKCU\\...\\Run and persist in user_state.json."""
        desired = bool(enabled)
        ok, error = autostart.set_startup_enabled(desired)
        if ok:
            try:
                CACHE.set_setting("start_with_windows", desired)
            except Exception:
                pass
            return {"ok": True, "enabled": desired}
        return {"ok": False, "enabled": autostart.is_startup_enabled(), "error": error or "Unknown error"}

    def get_update_status(self) -> dict:
        """Return cached GitHub Releases update status without network I/O."""
        with self._update_lock:
            return dict(self._update_status)

    def check_for_updates(self) -> dict:
        """Check GitHub Releases for a newer version and notify the UI."""
        result = updater.check_for_updates(APP_VERSION)
        with self._update_lock:
            self._update_status = dict(result)
        self._push_js(f"window.setUpdateStatus && window.setUpdateStatus({json.dumps(result)});")
        return result

    def _check_updates_async(self) -> None:
        def _worker():
            if SHUTDOWN_SIGNAL.is_set():
                return
            self.check_for_updates()
        self._spawn_detached(_worker)


def _report_shutdown_failure(step: str, exc: BaseException) -> None:
    """Says out loud that one shutdown step failed, without raising."""
    message = f"Shutdown step '{step}' failed: {exc}"
    print(f"[Paprika Lyrics] {message}")
    try:
        log_to_file(message)
    except Exception:
        pass


def shutdown_app(api, hotkey_manager, cache, executor, shutdown_signal, tray_manager=None):
    """
    Tears the launch down one step at a time; no step may skip another.

    This runs from `window.events.closed`, which is the last code the process
    executes. An unguarded exception here used to take the rest of the teardown
    with it: `HOTKEY_MANAGER.stop()` raising would skip the window-geometry write
    and the cache flush behind it, silently costing the user their window
    position and any local-TTML binding they had just made — and in a windowed
    build nothing would have been printed either. Each step is therefore
    isolated, and every failure is both reported and returned.

    The pieces are arguments rather than module globals so the path is testable
    without a window: see `tests/test_window_api.py`.
    """
    def flush_cache():
        # flush_sync, not flush: the writes are debounced behind a timer, and a
        # timer that has not fired is gone with the process — which is how a
        # just-made local-TTML binding could be forgotten. It reports its own
        # failure, so a cache that cannot be written is said out loud instead of
        # costing the user their settings silently.
        if not cache.flush_sync():
            print("[Paprika Lyrics] Warning: the cache could not be saved on exit.")

    steps = (
        ("shutdown signal", lambda: shutdown_signal.set()),
        ("tray", lambda: tray_manager.stop() if tray_manager is not None else None),
        # `is not None`, not truthiness, and defensive on purpose: a manager that
        # was never constructed (or a future build without hotkeys) must not
        # cost the user the two writes below it.
        ("hotkeys", lambda: hotkey_manager.stop() if hotkey_manager is not None else None),
        ("peek timer", lambda: api._cancel_peek_timer() if api is not None else None),
        ("hover probe", lambda: api._stop_hover_probe() if api is not None else None),
        ("simpmusic bridge", lambda: SIMPMUSIC_BRIDGE.stop()),
        ("window geometry", lambda: api._record_window_geometry() if api is not None else None),
        ("cache flush", flush_cache),
        ("async executor", lambda: executor.shutdown(wait=False)),
    )
    failures = []
    for name, step in steps:
        try:
            step()
        except Exception as exc:
            failures.append((name, exc))
            _report_shutdown_failure(name, exc)
    return failures


# =====================================================================
# APPLICATION RUNTIME ENTRY
# =====================================================================
if __name__ == '__main__':
    # First act: record which build this is and where it may write. A frozen
    # build that had to move its data folder (see config._writable_data_dir)
    # says so here, so a "my settings vanish" report can be answered from the log
    # instead of guessed at.
    log_to_file(
        "startup: version=%s data_dir=%s fallback=%s frozen=%s"
        % (APP_VERSION, DATA_DIR, DATA_DIR_IS_FALLBACK,
           bool(getattr(sys, "frozen", False)))
    )

    # Purge cached lyrics from older parser versions (and anything past its TTL)
    # before the UI can ever be handed one. Reading still re-validates each
    # payload, so this only stops dead weight accumulating on disk.
    purged = CACHE.scrub_lyrics(PARSER_VERSION)
    if purged:
        print(f"[Paprika Lyrics] Purged {purged} outdated cached lyric payload(s).")

    import argparse
    parser = argparse.ArgumentParser(description="Paprika Lyrics")
    parser.add_argument("--docked", type=str, default=None, help="Parent Win32 HWND to dock into")
    parser.add_argument("--width", type=int, default=None, help="Initial docked width")
    parser.add_argument("--height", type=int, default=None, help="Initial docked height")
    parser.add_argument("--x", type=int, default=0, help="Initial docked X coordinate")
    parser.add_argument("--y", type=int, default=0, help="Initial docked Y coordinate")
    args, _unknown = parser.parse_known_args()

    target_parent_hwnd = None
    if args.docked:
        try:
            target_parent_hwnd = int(args.docked, 0)
        except (ValueError, TypeError):
            target_parent_hwnd = None

    is_docked_launch = bool(target_parent_hwnd and target_parent_hwnd > 0)

    saved_win = CACHE.get_window_geometry()
    init_x = args.x if is_docked_launch else saved_win.get("x")
    init_y = args.y if is_docked_launch else saved_win.get("y")

    if is_docked_launch and args.width and args.width > 0:
        init_w = args.width
    else:
        init_w = max(320, min(1400, int(saved_win.get("width") or DEFAULT_WIDTH)))

    if is_docked_launch and args.height and args.height > 0:
        init_h = args.height
    else:
        init_h = max(380, min(1600, int(saved_win.get("height") or DEFAULT_HEIGHT)))

    if not is_docked_launch and init_x is not None and init_y is not None:
        try:
            u32 = ctypes.windll.user32
            min_x = u32.GetSystemMetrics(76)   # SM_XVIRTUALSCREEN
            min_y = u32.GetSystemMetrics(77)   # SM_YVIRTUALSCREEN
            virt_w = u32.GetSystemMetrics(78)  # SM_CXVIRTUALSCREEN
            virt_h = u32.GetSystemMetrics(79)  # SM_CYVIRTUALSCREEN
            if virt_w > 0 and virt_h > 0:
                if not (min_x <= init_x < min_x + virt_w and min_y <= init_y < min_y + virt_h):
                    init_x, init_y = None, None
        except Exception:
            init_x, init_y = None, None

    window = webview.create_window(
        title='Paprika Lyrics',
        url=INDEX_HTML_PATH.resolve().as_uri(),
        width=init_w,
        height=init_h,
        x=init_x if not is_docked_launch else 0,
        y=init_y if not is_docked_launch else 0,
        frameless=True,
        resizable=True,
        min_size=(320, 380) if not is_docked_launch else (50, 50),
        easy_drag=False,
        # Not topmost at creation: the saved setting (off by default) is applied
        # by the UI once the bridge is ready.
        on_top=False,
        hidden=is_docked_launch,
        background_color='#090909'
    )
    WINDOW_REF = window

    api = WindowApi(window)
    WINDOW_API_REF = api
    window.expose(
        api.close,
        api.minimize,
        api.resize_window,
        api.begin_drag,
        api.save_window_size,
        api.set_mini_mode,
        api.toggle_playback,
        api.seek_position,
        api.skip_next,
        api.skip_previous,
        api.save_latency,
        api.set_click_through,
        api.toggle_fullscreen,
        api.set_always_on_top,
        api.get_hotkey_binding,
        api.set_window_alpha,
        api.set_hover_fade,
        api.ttml_list,
        api.ttml_import,
        api.ttml_rescan,
        api.ttml_reveal,
        api.ttml_bind,
        api.ttml_set_enabled,
        api.ttml_remove,
        api.font_list,
        api.font_import,
        api.font_adopt,
        api.font_remove,
        api.font_reveal,
        api.font_data,
        api.get_spicy_api_key,
        api.set_spicy_api_key,
        api.get_provider_settings,
        api.set_provider_settings,
        api.reset_provider_settings,
        api.open_external_url,
        api.get_profiles,
        api.save_profiles,
        api.lock_source,
        api.unlock_source,
        api.get_available_sources,
        api.customization_get_state,
        api.customization_save_state,
        api.customization_list_presets,
        api.customization_apply_preset,
        api.customization_save_preset,
        api.customization_update_preset,
        api.customization_delete_preset,
        api.customization_export_preset,
        api.customization_import_preset,
        api.get_start_with_windows,
        api.set_start_with_windows,
        api.get_update_status,
        api.check_for_updates,
        api.clear_lyrics_cache,
        api.set_audio_reactive,
        api.get_audio_reactive_status,
        api.set_window_hidden,
    )

    docked_applied = threading.Event()

    def do_initial_dock():
        if is_docked_launch and not docked_applied.is_set():
            ok = native_window.dock_to_parent(
                window,
                target_parent_hwnd,
                x=args.x,
                y=args.y,
                width=init_w,
                height=init_h,
            )
            if ok:
                docked_applied.set()
                SIMPMUSIC_BRIDGE.is_docked = True
                SIMPMUSIC_BRIDGE.parent_hwnd = target_parent_hwnd
                SIMPMUSIC_BRIDGE.is_connected = True
                print(f"[Paprika Lyrics] Docked into parent HWND {target_parent_hwnd} on launch.")

    def on_before_show():
        do_initial_dock()

    def on_shown():
        if is_docked_launch:
            do_initial_dock()
        else:
            apply_native_window_frame(window)

    def _tray_toggle_click_through():
        with api._click_lock:
            target = not CLICK_THROUGH_ENABLED
        applied = api.set_click_through(target)
        api._push_js(f"window.setClickThrough && window.setClickThrough({'true' if applied else 'false'});")

    def _tray_toggle_mini():
        api.show_overlay()
        new_state = api.set_mini_mode(not api._mini)
        api._push_js(
            f"typeof window.setMiniMode === 'function' && window.setMiniMode({'true' if new_state else 'false'});"
        )

    def _tray_toggle_ontop():
        api.set_always_on_top(not api._ontop)

    def _tray_open_settings():
        api.show_overlay()
        api._push_js("window.openSettings && window.openSettings(true);")

    def _tray_check_updates():
        api.show_overlay()
        api._push_js("window.openSettings && window.openSettings(true, 'diag');")
        api._check_updates_async()

    def _tray_get_state():
        return {
            "visible": api.is_overlay_visible(),
            "click_through": bool(CLICK_THROUGH_ENABLED),
            "click_through_allowed": bool(HOTKEY_MANAGER.click_through_bound) if HOTKEY_MANAGER else False,
            "mini": bool(api._mini),
            "ontop": bool(api._ontop),
        }

    TRAY_MANAGER = SystemTrayManager(
        icon_path=RESOURCE_DIR / "assets" / "icon.ico",
        tooltip="Paprika Lyrics",
        callbacks={
            "toggle_visible": api.toggle_overlay_visible,
            "toggle_click_through": _tray_toggle_click_through,
            "toggle_mini": _tray_toggle_mini,
            "toggle_ontop": _tray_toggle_ontop,
            "open_settings": _tray_open_settings,
            "check_updates": _tray_check_updates,
            "quit": api.close,
        },
        get_state=_tray_get_state,
    )

    def on_closed():
        AUDIO_ENGINE.stop()
        shutdown_app(api, HOTKEY_MANAGER, CACHE, ASYNC_EXECUTOR, SHUTDOWN_SIGNAL, TRAY_MANAGER)

    def on_app_started(*args, **kwargs):
        win = args[0] if args else window
        SMTC_BRIDGE.start(win)
        if is_docked_launch:
            do_initial_dock()
        else:
            TRAY_MANAGER.start()
        try:
            autostart.reconcile_startup_setting()
        except Exception:
            pass
        api._check_updates_async()

    window.events.before_show += on_before_show
    window.events.shown += on_shown
    window.events.closed += on_closed
    HOTKEY_MANAGER.start()
    SMTC_BRIDGE.set_simpmusic_bridge(SIMPMUSIC_BRIDGE)
    SMTC_BRIDGE.set_audio_engine(AUDIO_ENGINE)
    SIMPMUSIC_BRIDGE.set_window(window, api)
    SIMPMUSIC_BRIDGE.start()
    try:
        # private_mode=False gives WebView2 a durable profile, and storage_path
        # pins it to this app's own folder. Both are required: private_mode alone
        # falls back to a shared ~/AppData/pywebview profile, and storage_path
        # alone still runs the profile in memory. Together they are what makes
        # ui/app.js's Settings survive a relaunch. The UI is loaded from
        # file://, so every page on the machine shares one origin — the folder
        # has to be ours or another app's keys could mix with ours.
        webview.start(
            on_app_started,
            window,
            private_mode=False,
            storage_path=str(WEBVIEW_PROFILE_DIR),
        )
    except Exception as exc:
        _fatal(
            "The window failed to start. This usually means the "
            "Microsoft Edge WebView2 Runtime is missing.\n"
            "Download it from https://developer.microsoft.com/en-us/microsoft-edge/webview2/\n"
            f"Details: {exc}"
        )
        sys.exit(1)