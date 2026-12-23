//! Win32 helpers for frameless transparent click-through WebView2 windows.
//!
//! * Extends the DWM frame into the client area for per-pixel alpha.
//! * Composes `WS_EX_TRANSPARENT` with `WS_EX_LAYERED` so click-through and
//!   window opacity work together without dropping either flag.
//! * Propagates `WS_EX_TRANSPARENT` to WebView2 child HWNDs via
//!   `EnumChildWindows` when toggled.

use windows::core::BOOL;
use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Dwm::DwmExtendFrameIntoClientArea;
use windows::Win32::UI::Controls::MARGINS;
use windows::Win32::UI::Input::KeyboardAndMouse::ReleaseCapture;
use windows::Win32::UI::WindowsAndMessaging::{
    EnumChildWindows, GetCursorPos, GetWindowLongPtrW, GetWindowRect, SendMessageW,
    SetLayeredWindowAttributes, SetWindowLongPtrW, GWL_EXSTYLE, HTCAPTION, LWA_ALPHA,
    WM_NCLBUTTONDOWN, WS_EX_LAYERED, WS_EX_TRANSPARENT,
};

#[inline]
fn to_hwnd(raw: isize) -> HWND {
    HWND(raw as *mut core::ffi::c_void)
}

pub fn extend_frame_transparent(raw_hwnd: isize) {
    let hwnd = to_hwnd(raw_hwnd);
    let margins = MARGINS {
        cxLeftWidth: -1,
        cxRightWidth: -1,
        cyTopHeight: -1,
        cyBottomHeight: -1,
    };
    unsafe {
        let _ = DwmExtendFrameIntoClientArea(hwnd, &margins);
    }
}

fn apply_click_through_single(hwnd: HWND, enabled: bool) {
    unsafe {
        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as usize;
        let layered = WS_EX_LAYERED.0 as usize;
        let transparent = WS_EX_TRANSPARENT.0 as usize;
        let new_ex = if enabled {
            ex | layered | transparent
        } else {
            ex & !transparent
        };
        if new_ex != ex {
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, new_ex as isize);
        }
    }
}

unsafe extern "system" fn enum_child_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let enabled = lparam.0 != 0;
    apply_click_through_single(hwnd, enabled);
    BOOL(1)
}

/// Applies or clears `WS_EX_TRANSPARENT` on the top-level HWND and all
/// WebView2 child HWNDs while keeping `WS_EX_LAYERED` intact.
pub fn set_click_through(raw_hwnd: isize, enabled: bool) {
    let hwnd = to_hwnd(raw_hwnd);
    apply_click_through_single(hwnd, enabled);
    unsafe {
        let _ = EnumChildWindows(Some(hwnd), Some(enum_child_proc), LPARAM(enabled as isize));
    }
}

/// Sets global window opacity (`0.05..=1.0`), ensuring `WS_EX_LAYERED` is set.
pub fn set_window_alpha(raw_hwnd: isize, alpha: f64) {
    let hwnd = to_hwnd(raw_hwnd);
    let clamped = alpha.clamp(0.05, 1.0);
    let byte = (clamped * 255.0).round() as u8;
    unsafe {
        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as usize;
        let layered = WS_EX_LAYERED.0 as usize;
        if (ex & layered) == 0 {
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, (ex | layered) as isize);
        }
        let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), byte, LWA_ALPHA);
    }
}

/// Starts a native window drag via `WM_NCLBUTTONDOWN` + `HTCAPTION`.
pub fn begin_drag(raw_hwnd: isize) {
    let hwnd = to_hwnd(raw_hwnd);
    unsafe {
        let _ = ReleaseCapture();
        let _ = SendMessageW(hwnd, WM_NCLBUTTONDOWN, Some(WPARAM(HTCAPTION as usize)), Some(LPARAM(0)));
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
