"""Lightweight native Windows system tray icon via Win32 Shell_NotifyIconW.

Uses ctypes directly so the app gains zero extra dependencies (no pystray/Pillow).
Runs a hidden message-only window on a daemon thread, matching core/hotkeys.py.
"""

from __future__ import annotations

import ctypes
from ctypes import wintypes
import os
from pathlib import Path
import sys
import threading
from typing import Callable

# Menu command IDs (also used by dispatch_tray_action for unit testing)
ACTION_TOGGLE_VISIBLE = 1001
ACTION_TOGGLE_CLICK_THROUGH = 1002
ACTION_TOGGLE_MINI = 1003
ACTION_TOGGLE_ONTOP = 1004
ACTION_OPEN_SETTINGS = 1005
ACTION_CHECK_UPDATES = 1006
ACTION_QUIT = 1007

# Win32 constants
WM_NULL = 0x0000
WM_DESTROY = 0x0002
WM_CLOSE = 0x0010
WM_QUIT = 0x0012
WM_APP = 0x8000
WM_TRAYICON = WM_APP + 1

WM_LBUTTONUP = 0x0202
WM_LBUTTONDBLCLK = 0x0203
WM_RBUTTONUP = 0x0205

NIM_ADD = 0x00000000
NIM_MODIFY = 0x00000001
NIM_DELETE = 0x00000002

NIF_MESSAGE = 0x00000001
NIF_ICON = 0x00000002
NIF_TIP = 0x00000004

IMAGE_ICON = 1
LR_LOADFROMFILE = 0x00000010
LR_DEFAULTSIZE = 0x00000040
IDI_APPLICATION = 32512

MF_STRING = 0x00000000
MF_CHECKED = 0x00000008
MF_GRAYED = 0x00000001
MF_SEPARATOR = 0x00000800
TPM_RIGHTBUTTON = 0x0002
TPM_RETURNCMD = 0x0100
TPM_NONOTIFY = 0x0080

HWND_MESSAGE = wintypes.HWND(-3)

_ACTION_KEYS: dict[int, str] = {
    ACTION_TOGGLE_VISIBLE: "toggle_visible",
    ACTION_TOGGLE_CLICK_THROUGH: "toggle_click_through",
    ACTION_TOGGLE_MINI: "toggle_mini",
    ACTION_TOGGLE_ONTOP: "toggle_ontop",
    ACTION_OPEN_SETTINGS: "open_settings",
    ACTION_CHECK_UPDATES: "check_updates",
    ACTION_QUIT: "quit",
}


def dispatch_tray_action(action_id: int, callbacks: dict[str, Callable | None]) -> bool:
    """Dispatch a tray menu command ID to the matching callback safely.

    Returns True when a callback existed and ran without raising, False otherwise.
    Exceptions inside callbacks are caught so they can never terminate the tray
    message pump.
    """
    key = _ACTION_KEYS.get(action_id)
    if not key:
        return False
    callback = callbacks.get(key)
    if not callable(callback):
        return False
    try:
        callback()
        return True
    except Exception as exc:
        print(f"⚠️ [Tray] Action '{key}' failed: {exc}")
        return False


def _read_flag(state_getter: Callable | None, key: str, default: bool = False) -> bool:
    if not callable(state_getter):
        return default
    try:
        state = state_getter()
        if isinstance(state, dict):
            return bool(state.get(key, default))
    except Exception:
        pass
    return default


if sys.platform == "win32":
    WNDPROC = ctypes.WINFUNCTYPE(
        ctypes.c_ssize_t,
        wintypes.HWND,
        wintypes.UINT,
        wintypes.WPARAM,
        wintypes.LPARAM,
    )

    class _WNDCLASSEXW(ctypes.Structure):
        _fields_ = [
            ("cbSize", wintypes.UINT),
            ("style", wintypes.UINT),
            ("lpfnWndProc", WNDPROC),
            ("cbClsExtra", ctypes.c_int),
            ("cbWndExtra", ctypes.c_int),
            ("hInstance", wintypes.HINSTANCE),
            ("hIcon", wintypes.HICON),
            ("hCursor", wintypes.HANDLE),
            ("hbrBackground", wintypes.HBRUSH),
            ("lpszMenuName", wintypes.LPCWSTR),
            ("lpszClassName", wintypes.LPCWSTR),
            ("hIconSm", wintypes.HICON),
        ]

    class _GUID(ctypes.Structure):
        _fields_ = [
            ("Data1", wintypes.DWORD),
            ("Data2", wintypes.WORD),
            ("Data3", wintypes.WORD),
            ("Data4", ctypes.c_ubyte * 8),
        ]

    class _NOTIFYICONDATAW(ctypes.Structure):
        _fields_ = [
            ("cbSize", wintypes.DWORD),
            ("hWnd", wintypes.HWND),
            ("uID", wintypes.UINT),
            ("uFlags", wintypes.UINT),
            ("uCallbackMessage", wintypes.UINT),
            ("hIcon", wintypes.HICON),
            ("szTip", wintypes.WCHAR * 128),
            ("dwState", wintypes.DWORD),
            ("dwStateMask", wintypes.DWORD),
            ("szInfo", wintypes.WCHAR * 256),
            ("uVersion", wintypes.UINT),
            ("szInfoTitle", wintypes.WCHAR * 64),
            ("dwInfoFlags", wintypes.DWORD),
            ("guidItem", _GUID),
            ("hBalloonIcon", wintypes.HICON),
        ]


def _load_tray_icon(user32, icon_path: Path | None):
    """Load assets/icon.ico if available, falling back to the generic app icon."""
    if icon_path is not None and Path(icon_path).is_file():
        try:
            user32.LoadImageW.argtypes = [
                wintypes.HINSTANCE,
                wintypes.LPCWSTR,
                wintypes.UINT,
                ctypes.c_int,
                ctypes.c_int,
                wintypes.UINT,
            ]
            user32.LoadImageW.restype = wintypes.HANDLE
            hicon = user32.LoadImageW(
                None,
                str(icon_path),
                IMAGE_ICON,
                0,
                0,
                LR_LOADFROMFILE | LR_DEFAULTSIZE,
            )
            if hicon:
                return hicon
        except Exception:
            pass
    user32.LoadIconW.argtypes = [wintypes.HINSTANCE, wintypes.LPCWSTR]
    user32.LoadIconW.restype = wintypes.HICON
    return user32.LoadIconW(None, ctypes.cast(IDI_APPLICATION, wintypes.LPCWSTR))


class SystemTrayManager:
    """Manages the Windows notification-area icon and context menu."""

    def __init__(
        self,
        icon_path: Path | str | None = None,
        tooltip: str = "Paprika Lyrics",
        callbacks: dict[str, Callable | None] | None = None,
        get_state: Callable[[], dict] | None = None,
    ):
        self.icon_path = Path(icon_path) if icon_path else None
        self.tooltip = tooltip
        self.callbacks: dict[str, Callable | None] = dict(callbacks or {})
        self.get_state = get_state
        self.thread: threading.Thread | None = None
        self.thread_id: int | None = None
        self._hwnd = None
        self._nid = None
        self._icon_added = False
        self._stop_event = threading.Event()
        self._ready = threading.Event()
        self._wndproc_ref = None
        self._class_name = f"PaprikaLyricsTray_{os.getpid()}_{id(self)}"

    def start(self) -> bool:
        if sys.platform != "win32":
            return False
        if self.thread and self.thread.is_alive():
            return True
        self._stop_event.clear()
        self._ready.clear()
        self.thread = threading.Thread(
            target=self._message_pump,
            name="PaprikaTray",
            daemon=True,
        )
        self.thread.start()
        self._ready.wait(timeout=1.0)
        return self._icon_added

    def stop(self) -> None:
        """Signal the tray thread to remove its icon, destroy hwnd, and exit.

        DestroyWindow must run on the thread that created the window, so stop()
        posts WM_CLOSE to hwnd rather than calling DestroyWindow directly.
        """
        self._stop_event.set()
        if sys.platform != "win32":
            return
        user32 = ctypes.windll.user32
        hwnd = self._hwnd
        if hwnd:
            try:
                user32.PostMessageW(hwnd, WM_CLOSE, 0, 0)
            except Exception:
                pass
        elif self.thread_id:
            try:
                user32.PostThreadMessageW(self.thread_id, WM_QUIT, 0, 0)
            except Exception:
                pass
        if self.thread and self.thread.is_alive():
            self.thread.join(timeout=0.6)

    def _remove_icon(self, shell32) -> None:
        if self._icon_added and self._nid is not None:
            try:
                shell32.Shell_NotifyIconW(NIM_DELETE, ctypes.byref(self._nid))
            except Exception:
                pass
            self._icon_added = False

    def _show_context_menu(self, user32, hwnd) -> None:
        hmenu = user32.CreatePopupMenu()
        if not hmenu:
            return
        try:
            visible = _read_flag(self.get_state, "visible", True)
            click_through = _read_flag(self.get_state, "click_through", False)
            click_through_allowed = _read_flag(self.get_state, "click_through_allowed", True)
            mini = _read_flag(self.get_state, "mini", False)
            ontop = _read_flag(self.get_state, "ontop", False)

            user32.AppendMenuW(
                hmenu,
                MF_STRING,
                ACTION_TOGGLE_VISIBLE,
                "Hide Overlay" if visible else "Show Overlay",
            )
            ct_flags = MF_STRING | (MF_CHECKED if click_through else 0)
            if not click_through_allowed and not click_through:
                ct_flags |= MF_GRAYED
            user32.AppendMenuW(hmenu, ct_flags, ACTION_TOGGLE_CLICK_THROUGH, "Click-Through")
            user32.AppendMenuW(
                hmenu,
                MF_STRING | (MF_CHECKED if mini else 0),
                ACTION_TOGGLE_MINI,
                "Mini Player",
            )
            user32.AppendMenuW(
                hmenu,
                MF_STRING | (MF_CHECKED if ontop else 0),
                ACTION_TOGGLE_ONTOP,
                "Always on Top",
            )
            user32.AppendMenuW(hmenu, MF_SEPARATOR, 0, None)
            user32.AppendMenuW(hmenu, MF_STRING, ACTION_OPEN_SETTINGS, "Open Settings")
            user32.AppendMenuW(hmenu, MF_STRING, ACTION_CHECK_UPDATES, "Check for Updates")
            user32.AppendMenuW(hmenu, MF_SEPARATOR, 0, None)
            user32.AppendMenuW(hmenu, MF_STRING, ACTION_QUIT, "Quit")

            pt = wintypes.POINT()
            user32.GetCursorPos(ctypes.byref(pt))
            # Win32 requires SetForegroundWindow before TrackPopupMenu so clicking
            # outside dismisses the menu reliably.
            user32.SetForegroundWindow(hwnd)
            cmd = user32.TrackPopupMenu(
                hmenu,
                TPM_RIGHTBUTTON | TPM_RETURNCMD | TPM_NONOTIFY,
                pt.x,
                pt.y,
                0,
                hwnd,
                None,
            )
            user32.PostMessageW(hwnd, WM_NULL, 0, 0)
            if cmd:
                dispatch_tray_action(int(cmd), self.callbacks)
        finally:
            try:
                user32.DestroyMenu(hmenu)
            except Exception:
                pass

    def _message_pump(self) -> None:
        user32 = ctypes.windll.user32
        kernel32 = ctypes.windll.kernel32
        shell32 = ctypes.windll.shell32

        self.thread_id = kernel32.GetCurrentThreadId()
        hinstance = kernel32.GetModuleHandleW(None)

        user32.DefWindowProcW.argtypes = [
            wintypes.HWND,
            wintypes.UINT,
            wintypes.WPARAM,
            wintypes.LPARAM,
        ]
        user32.DefWindowProcW.restype = ctypes.c_ssize_t

        def _wndproc(hwnd, msg, wparam, lparam):
            try:
                if msg == WM_TRAYICON:
                    if lparam in (WM_LBUTTONUP, WM_LBUTTONDBLCLK):
                        dispatch_tray_action(ACTION_TOGGLE_VISIBLE, self.callbacks)
                    elif lparam == WM_RBUTTONUP:
                        self._show_context_menu(user32, hwnd)
                    return 0
                if msg == WM_CLOSE:
                    self._remove_icon(shell32)
                    user32.DestroyWindow(hwnd)
                    return 0
                if msg == WM_DESTROY:
                    self._remove_icon(shell32)
                    self._hwnd = None
                    user32.PostQuitMessage(0)
                    return 0
            except Exception as exc:
                print(f"⚠️ [Tray] Window proc error: {exc}")
                return 0
            return user32.DefWindowProcW(hwnd, msg, wparam, lparam)

        self._wndproc_ref = WNDPROC(_wndproc)

        wc = _WNDCLASSEXW()
        wc.cbSize = ctypes.sizeof(_WNDCLASSEXW)
        wc.lpfnWndProc = self._wndproc_ref
        wc.hInstance = hinstance
        wc.lpszClassName = self._class_name

        if not user32.RegisterClassExW(ctypes.byref(wc)):
            self._ready.set()
            return

        hwnd = None
        try:
            user32.CreateWindowExW.restype = wintypes.HWND
            hwnd = user32.CreateWindowExW(
                0,
                self._class_name,
                "PaprikaLyricsTray",
                0,
                0,
                0,
                0,
                0,
                HWND_MESSAGE,
                None,
                hinstance,
                None,
            )
            if not hwnd:
                return
            self._hwnd = hwnd

            hicon = _load_tray_icon(user32, self.icon_path)
            nid = _NOTIFYICONDATAW()
            nid.cbSize = ctypes.sizeof(_NOTIFYICONDATAW)
            nid.hWnd = hwnd
            nid.uID = 1
            nid.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP
            nid.uCallbackMessage = WM_TRAYICON
            nid.hIcon = hicon
            nid.szTip = self.tooltip[:127]
            self._nid = nid

            self._icon_added = bool(shell32.Shell_NotifyIconW(NIM_ADD, ctypes.byref(nid)))
            self._ready.set()

            msg = wintypes.MSG()
            while not self._stop_event.is_set():
                res = user32.GetMessageW(ctypes.byref(msg), None, 0, 0)
                if res == 0 or res == -1:
                    break
                user32.TranslateMessage(ctypes.byref(msg))
                user32.DispatchMessageW(ctypes.byref(msg))
        finally:
            self._remove_icon(shell32)
            if self._hwnd:
                try:
                    user32.DestroyWindow(self._hwnd)
                except Exception:
                    pass
                self._hwnd = None
            try:
                user32.UnregisterClassW(self._class_name, hinstance)
            except Exception:
                pass
            self._ready.set()
