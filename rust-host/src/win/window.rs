//! Win32 helpers for frameless transparent click-through WebView2 windows.
//!
//! IMPORTANT: Never apply `WS_EX_LAYERED` or `WS_EX_TRANSPARENT` to WebView2
//! child HWNDs (`Chrome_WidgetWin_*` / D3D surfaces) — doing so destroys
//! DirectComposition alpha blending and turns the window solid black.
//! Click-through is applied ONLY to the top-level HWND (composed with
//! `tao::window::Window::set_ignore_cursor_events`), and `WS_EX_LAYERED`
//! always initializes `SetLayeredWindowAttributes` immediately.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::{self, JoinHandle};

use windows::core::HSTRING;
use windows::Win32::Foundation::{
    CloseHandle, COLORREF, ERROR_ALREADY_EXISTS, GetLastError, HANDLE, HWND, LPARAM, POINT, RECT,
    WAIT_OBJECT_0, WPARAM,
};
use windows::Win32::Graphics::Dwm::{
    DwmSetWindowAttribute, DWMWINDOWATTRIBUTE, DWMWA_BORDER_COLOR, DWMWA_COLOR_NONE,
    DWMWA_WINDOW_CORNER_PREFERENCE,
};
use windows::Win32::Graphics::Gdi::{
    GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
};
use windows::Win32::System::Threading::{
    CreateEventW, CreateMutexW, OpenEventW, SetEvent, WaitForSingleObject, EVENT_MODIFY_STATE,
    INFINITE,
};
use windows::Win32::UI::Input::KeyboardAndMouse::ReleaseCapture;
use windows::Win32::UI::WindowsAndMessaging::{
    FindWindowW, GetCursorPos, GetWindowLongPtrW, GetWindowRect, MessageBoxW, PostMessageW,
    SetForegroundWindow, SetLayeredWindowAttributes, SetWindowLongPtrW, SetWindowPos, ShowWindow,
    GWL_EXSTYLE, GWL_STYLE, HTCAPTION, LWA_ALPHA, MB_ICONERROR, MB_OK, SWP_FRAMECHANGED,
    SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SW_RESTORE, WM_NCLBUTTONDOWN, WS_BORDER,
    WS_CAPTION, WS_DLGFRAME, WS_EX_CLIENTEDGE, WS_EX_DLGMODALFRAME, WS_EX_LAYERED,
    WS_EX_TRANSPARENT, WS_EX_WINDOWEDGE, WS_MAXIMIZEBOX, WS_MINIMIZEBOX, WS_POPUP, WS_SYSMENU,
    WS_THICKFRAME,
};

const DWMWCP_DONOTROUND: u32 = 1;
const DWMWCP_ROUND: u32 = 2;

#[derive(Debug, Clone, Copy)]
pub struct FullscreenState {
    prev_style: isize,
    prev_ex_style: isize,
    prev_rect: (i32, i32, i32, i32),
}

#[inline]
fn to_hwnd(raw: isize) -> HWND {
    HWND(raw as *mut core::ffi::c_void)
}

#[inline]
fn alpha_byte(alpha: f64) -> u8 {
    (alpha.clamp(0.05, 1.0) * 255.0).round() as u8
}

/// Strips classic caption/edge bits from `GWL_STYLE` / `GWL_EXSTYLE` so
/// Windows never draws a phantom non-client titlebar strip on frameless
/// windows or after `SWP_FRAMECHANGED`. Keeps `WS_THICKFRAME` only when
/// windowed (so resize still works if needed); strips it in fullscreen.
fn strip_caption_style(hwnd: HWND, fullscreen: bool) -> bool {
    unsafe {
        let style = GetWindowLongPtrW(hwnd, GWL_STYLE);
        let mut clear = (WS_CAPTION.0 | WS_BORDER.0 | WS_DLGFRAME.0 | WS_SYSMENU.0) as isize;
        if fullscreen {
            clear |= (WS_THICKFRAME.0 | WS_MINIMIZEBOX.0 | WS_MAXIMIZEBOX.0) as isize;
        }
        let new_style = (style | WS_POPUP.0 as isize) & !clear;
        let mut changed = false;
        if new_style != style {
            SetWindowLongPtrW(hwnd, GWL_STYLE, new_style);
            changed = true;
        }

        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let clear_ex = (WS_EX_WINDOWEDGE.0 | WS_EX_CLIENTEDGE.0 | WS_EX_DLGMODALFRAME.0) as isize;
        let new_ex = ex & !clear_ex;
        if new_ex != ex {
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, new_ex);
            changed = true;
        }
        changed
    }
}

/// Applies DWM corner preference, suppresses the 1px window border, and ensures
/// `WS_CAPTION` / classic edge styles are stripped so no phantom titlebar strip
/// appears at the top edge. In fullscreen, corners are forced square
/// (`DWMWCP_DONOTROUND`) so nothing behind the monitor corners can peek through.
pub fn apply_window_frame(raw_hwnd: isize, fullscreen: bool) {
    let hwnd = to_hwnd(raw_hwnd);
    let style_changed = strip_caption_style(hwnd, fullscreen);
    let corner_pref: u32 = if fullscreen {
        DWMWCP_DONOTROUND
    } else {
        DWMWCP_ROUND
    };
    let border_none: u32 = DWMWA_COLOR_NONE;
    unsafe {
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE as DWMWINDOWATTRIBUTE,
            &corner_pref as *const u32 as *const core::ffi::c_void,
            core::mem::size_of::<u32>() as u32,
        );
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_BORDER_COLOR as DWMWINDOWATTRIBUTE,
            &border_none as *const u32 as *const core::ffi::c_void,
            core::mem::size_of::<u32>() as u32,
        );
        if style_changed {
            let _ = SetWindowPos(
                hwnd,
                None,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
        }
    }
}

/// Covers the window's monitor using `WS_POPUP` at normal window state
/// (mirroring `core/native_window.py::apply_fullscreen`) so edges and corners
/// fully cover the screen with no frame, rounding, or work-area shrinking.
pub fn apply_fullscreen(raw_hwnd: isize) -> Option<FullscreenState> {
    let hwnd = to_hwnd(raw_hwnd);
    unsafe {
        let prev_style = GetWindowLongPtrW(hwnd, GWL_STYLE);
        let prev_ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let mut rect = RECT::default();
        if GetWindowRect(hwnd, &mut rect).is_err() {
            return None;
        }
        let prev_rect = (rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top);

        let _ = ShowWindow(hwnd, SW_RESTORE);
        let hmon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        if hmon.is_invalid() {
            return None;
        }
        let mut mi = MONITORINFO {
            cbSize: core::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if !GetMonitorInfoW(hmon, &mut mi).as_bool() {
            return None;
        }
        let rc = mi.rcMonitor;
        let clear = (WS_CAPTION.0
            | WS_BORDER.0
            | WS_DLGFRAME.0
            | WS_SYSMENU.0
            | WS_THICKFRAME.0
            | WS_MINIMIZEBOX.0
            | WS_MAXIMIZEBOX.0) as isize;
        let new_style = (prev_style | WS_POPUP.0 as isize) & !clear;
        let clear_ex = (WS_EX_WINDOWEDGE.0 | WS_EX_CLIENTEDGE.0 | WS_EX_DLGMODALFRAME.0) as isize;
        let new_ex_style = prev_ex_style & !clear_ex;
        SetWindowLongPtrW(hwnd, GWL_STYLE, new_style);
        SetWindowLongPtrW(hwnd, GWL_EXSTYLE, new_ex_style);
        apply_window_frame(raw_hwnd, true);
        let _ = SetWindowPos(
            hwnd,
            None,
            rc.left,
            rc.top,
            rc.right - rc.left,
            rc.bottom - rc.top,
            SWP_FRAMECHANGED | SWP_NOZORDER | SWP_NOACTIVATE,
        );
        apply_window_frame(raw_hwnd, true);
        Some(FullscreenState {
            prev_style,
            prev_ex_style,
            prev_rect,
        })
    }
}

/// Restores the saved window style (always keeping `WS_CAPTION` stripped), rect,
/// and rounded DWM corners after fullscreen.
pub fn restore_windowed(raw_hwnd: isize, state: FullscreenState) {
    let hwnd = to_hwnd(raw_hwnd);
    let (x, y, w, h) = state.prev_rect;
    let clear = (WS_CAPTION.0 | WS_BORDER.0 | WS_DLGFRAME.0 | WS_SYSMENU.0) as isize;
    let clear_ex = (WS_EX_WINDOWEDGE.0 | WS_EX_CLIENTEDGE.0 | WS_EX_DLGMODALFRAME.0) as isize;
    unsafe {
        SetWindowLongPtrW(
            hwnd,
            GWL_STYLE,
            (state.prev_style | WS_POPUP.0 as isize) & !clear,
        );
        SetWindowLongPtrW(hwnd, GWL_EXSTYLE, state.prev_ex_style & !clear_ex);
        let _ = SetWindowPos(
            hwnd,
            None,
            x,
            y,
            w,
            h,
            SWP_FRAMECHANGED | SWP_NOZORDER | SWP_NOACTIVATE,
        );
        apply_window_frame(raw_hwnd, false);
    }
}

/// Applies or clears `WS_EX_TRANSPARENT` ONLY on the top-level HWND while
/// ensuring `WS_EX_LAYERED` always has a valid `LWA_ALPHA` attribute set.
/// Deliberately avoids `SWP_FRAMECHANGED` so toggling click-through never
/// triggers a non-client frame redraw or re-exposes a classic titlebar.
pub fn set_click_through(raw_hwnd: isize, enabled: bool, current_alpha: f64) {
    let hwnd = to_hwnd(raw_hwnd);
    unsafe {
        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as usize;
        let layered = WS_EX_LAYERED.0 as usize;
        let transparent = WS_EX_TRANSPARENT.0 as usize;
        let was_layered = (ex & layered) != 0;
        let new_ex = if enabled {
            ex | layered | transparent
        } else {
            ex & !transparent
        };
        if new_ex != ex {
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, new_ex as isize);
            if enabled && !was_layered {
                let _ = SetLayeredWindowAttributes(
                    hwnd,
                    COLORREF(0),
                    alpha_byte(current_alpha),
                    LWA_ALPHA,
                );
            }
        }
    }
}

/// Sets global window opacity (`0.05..=1.0`) on the top-level HWND only,
/// ensuring `WS_EX_LAYERED` is set before calling `SetLayeredWindowAttributes`.
pub fn set_window_alpha(raw_hwnd: isize, alpha: f64) {
    let hwnd = to_hwnd(raw_hwnd);
    let byte = alpha_byte(alpha);
    unsafe {
        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as usize;
        let layered = WS_EX_LAYERED.0 as usize;
        if (ex & layered) == 0 {
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, (ex | layered) as isize);
        }
        let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), byte, LWA_ALPHA);
    }
}

/// Starts a native window drag via `WM_NCLBUTTONDOWN` + `HTCAPTION` using
/// `PostMessageW` (not `SendMessageW`) so the modal move loop never blocks the
/// host event loop, IPC settlement, or audio/SMTC updates.
pub fn begin_drag(raw_hwnd: isize) {
    let hwnd = to_hwnd(raw_hwnd);
    unsafe {
        let _ = ReleaseCapture();
        let _ = PostMessageW(
            Some(hwnd),
            WM_NCLBUTTONDOWN,
            WPARAM(HTCAPTION as usize),
            LPARAM(0),
        );
    }
}

/// Performs an atomic anchored resize in a single `SetWindowPos` call so the
/// opposite edge/corner stays pinned with zero two-step move/resize jitter.
pub fn anchored_resize(raw_hwnd: isize, new_w: i32, new_h: i32, anchor: &str, scale: f64) {
    if new_w <= 0 || new_h <= 0 {
        return;
    }
    let hwnd = to_hwnd(raw_hwnd);
    let mut rect = RECT::default();
    unsafe {
        if GetWindowRect(hwnd, &mut rect).is_err() {
            return;
        }
        let s = if scale.is_finite() && scale > 0.0 { scale } else { 1.0 };
        let pw = (new_w as f64 * s).round() as i32;
        let ph = (new_h as f64 * s).round() as i32;
        let old_w = rect.right - rect.left;
        let old_h = rect.bottom - rect.top;
        let dw = pw - old_w;
        let dh = ph - old_h;

        let (dx, dy) = match anchor.to_ascii_lowercase().as_str() {
            "n" => (0, -dh),
            "w" => (-dw, 0),
            "nw" => (-dw, -dh),
            "ne" => (0, -dh),
            "sw" => (-dw, 0),
            "center" => (-dw / 2, -dh / 2),
            _ => (0, 0),
        };
        let _ = SetWindowPos(
            hwnd,
            None,
            rect.left + dx,
            rect.top + dy,
            pw,
            ph,
            SWP_NOZORDER | SWP_NOACTIVATE,
        );
    }
}

/// Returns whether the cursor is currently inside the window's screen rect.
pub fn is_cursor_inside_window(raw_hwnd: isize) -> bool {
    let hwnd = to_hwnd(raw_hwnd);
    let mut pt = POINT::default();
    let mut rect = RECT::default();
    unsafe {
        if GetCursorPos(&mut pt).is_err() {
            return false;
        }
        if GetWindowRect(hwnd, &mut rect).is_err() {
            return false;
        }
    }
    pt.x >= rect.left && pt.x < rect.right && pt.y >= rect.top && pt.y < rect.bottom
}

/// Restores (if minimized) and foregrounds the top-level window.
pub fn focus_window(raw_hwnd: isize) {
    let hwnd = to_hwnd(raw_hwnd);
    unsafe {
        let _ = ShowWindow(hwnd, SW_RESTORE);
        let _ = SetForegroundWindow(hwnd);
    }
}

/// Holds a named Win32 mutex and wake event alive for the lifetime of the process.
pub struct SingleInstanceGuard {
    mutex: HANDLE,
    wake_event: HANDLE,
    shutdown: Arc<AtomicBool>,
    waiter: Option<JoinHandle<()>>,
}

impl SingleInstanceGuard {
    /// Spawns a zero-CPU blocking waiter on the named wake event so a second
    /// launch routes through the primary instance's event loop (keeping tray,
    /// visibility, and audio state in sync).
    pub fn start_wake_listener<F>(&mut self, on_wake: F)
    where
        F: Fn() + Send + 'static,
    {
        if self.wake_event.is_invalid() || self.waiter.is_some() {
            return;
        }
        let raw_ev = self.wake_event.0 as isize;
        let shutdown = self.shutdown.clone();
        self.waiter = thread::Builder::new()
            .name("paprika-single-instance".to_string())
            .spawn(move || {
                let ev = HANDLE(raw_ev as *mut core::ffi::c_void);
                while !shutdown.load(Ordering::Relaxed) {
                    let res = unsafe { WaitForSingleObject(ev, INFINITE) };
                    if shutdown.load(Ordering::Relaxed) || res != WAIT_OBJECT_0 {
                        break;
                    }
                    on_wake();
                }
            })
            .ok();
    }

    /// Signals and joins the wake listener thread before handles are closed.
    pub fn shutdown(&mut self) {
        self.shutdown.store(true, Ordering::SeqCst);
        if !self.wake_event.is_invalid() {
            unsafe {
                let _ = SetEvent(self.wake_event);
            }
        }
        if let Some(handle) = self.waiter.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for SingleInstanceGuard {
    fn drop(&mut self) {
        self.shutdown();
        if !self.wake_event.is_invalid() {
            unsafe {
                let _ = CloseHandle(self.wake_event);
            }
        }
        if !self.mutex.is_invalid() {
            unsafe {
                let _ = CloseHandle(self.mutex);
            }
        }
    }
}

/// Acquires a named Win32 mutex and auto-reset wake event to enforce a single
/// running instance. Returns `None` if an instance is already running after
/// signaling the existing instance (falling back to `FindWindowW` if needed).
pub fn acquire_single_instance(
    mutex_name: &str,
    event_name: &str,
    window_title: &str,
) -> Option<SingleInstanceGuard> {
    let name = HSTRING::from(mutex_name);
    let ev_name = HSTRING::from(event_name);
    let handle = match unsafe { CreateMutexW(None, false, &name) } {
        Ok(h) => h,
        // If mutex creation unexpectedly fails, avoid blocking app startup.
        Err(_) => {
            return Some(SingleInstanceGuard {
                mutex: HANDLE::default(),
                wake_event: HANDLE::default(),
                shutdown: Arc::new(AtomicBool::new(false)),
                waiter: None,
            });
        }
    };
    let already_exists = unsafe { GetLastError() } == ERROR_ALREADY_EXISTS;
    if already_exists {
        unsafe {
            let _ = CloseHandle(handle);
            let signaled = match OpenEventW(EVENT_MODIFY_STATE, false, &ev_name) {
                Ok(ev) if !ev.is_invalid() => {
                    let ok = SetEvent(ev).is_ok();
                    let _ = CloseHandle(ev);
                    ok
                }
                _ => false,
            };
            if !signaled {
                let title = HSTRING::from(window_title);
                if let Ok(hwnd) = FindWindowW(None, &title) {
                    if !hwnd.0.is_null() {
                        let _ = ShowWindow(hwnd, SW_RESTORE);
                        let _ = SetForegroundWindow(hwnd);
                    }
                }
            }
        }
        return None;
    }
    let wake_event = unsafe { CreateEventW(None, false, false, &ev_name) }.unwrap_or_default();
    Some(SingleInstanceGuard {
        mutex: handle,
        wake_event,
        shutdown: Arc::new(AtomicBool::new(false)),
        waiter: None,
    })
}

/// Displays a modal Win32 error dialog so startup failures remain visible when
/// running under `windows_subsystem = "windows"`.
pub fn show_error_dialog(title: &str, message: &str) {
    let title_w = HSTRING::from(title);
    let message_w = HSTRING::from(message);
    unsafe {
        let _ = MessageBoxW(None, &message_w, &title_w, MB_OK | MB_ICONERROR);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    #[test]
    fn second_instance_signals_primary_wake_listener() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let mutex_name = format!("Local\\PaprikaTestMutex_{}_{nanos}", std::process::id());
        let event_name = format!("Local\\PaprikaTestEvent_{}_{nanos}", std::process::id());

        let mut primary = acquire_single_instance(&mutex_name, &event_name, "NonExistentTitle")
            .expect("first instance acquires guard");
        let (tx, rx) = mpsc::channel();
        primary.start_wake_listener(move || {
            let _ = tx.send(());
        });

        assert!(acquire_single_instance(&mutex_name, &event_name, "NonExistentTitle").is_none());
        assert!(
            rx.recv_timeout(Duration::from_secs(2)).is_ok(),
            "primary wake listener should fire when second instance launches"
        );

        primary.shutdown();
    }
}
