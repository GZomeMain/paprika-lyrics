#![windows_subsystem = "windows"]

mod ipc;
mod media;
mod storage;
mod win;

use std::borrow::Cow;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use global_hotkey::GlobalHotKeyEvent;
use muda::MenuEvent;
use serde_json::json;
use tao::dpi::LogicalSize;
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::platform::windows::WindowExtWindows;
use tao::window::{Fullscreen, WindowBuilder};
use wry::http::{header::CONTENT_TYPE, Response, StatusCode};
use wry::{WebContext, WebViewBuilder, WebViewBuilderExtWindows};

use crate::ipc::{
    dispatch_rpc, js_adjust_latency, js_apply_track_bundle, js_open_settings,
    js_set_always_on_top, js_set_click_through, js_set_hover_fade_inside,
    js_set_playback_state, js_set_track_duration, js_sync_playhead, js_resolve, HostAction,
    RpcRequest, RuntimeView, PYWEBVIEW_SHIM_SCRIPT,
};
use crate::media::smtc::{SmtcCommand, SmtcEvent, SmtcService};
use crate::media::timeline::PositionClock;
use crate::storage::{app_data_fallback_dir, resolve_user_state_path, UserStateStore};
use crate::win::hotkeys::{HotkeyAction, HotkeyBindings, HotkeyController};
use crate::win::tray::{TrayAction, TrayController};
use crate::win::window as win32_win;

#[derive(Debug)]
enum AppEvent {
    IpcMessage(String),
    Smtc(SmtcEvent),
    Hotkey(u32),
    TrayMenu(muda::MenuId),
    HoverTick,
}

fn resolve_ui_dir() -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let beside = dir.join("ui");
            if beside.is_dir() {
                return beside;
            }
        }
    }
    let manifest_ui = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../ui");
    if manifest_ui.is_dir() {
        return manifest_ui;
    }
    PathBuf::from("ui")
}

fn resolve_repo_data_dir() -> PathBuf {
    let manifest_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."));
    if manifest_root.join("ui").is_dir() {
        return manifest_root;
    }
    std::env::current_exe()
        .ok()
        .and_then(|e| e.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| PathBuf::from("."))
}

fn mime_for_path(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("html") | Some("htm") => "text/html; charset=utf-8",
        Some("js") | Some("mjs") => "application/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("ttf") => "font/ttf",
        _ => "application/octet-stream",
    }
}

fn serve_ui_asset(ui_dir: &Path, uri_path: &str) -> Response<Cow<'static, [u8]>> {
    let trimmed = uri_path.trim_start_matches('/');
    let rel = if trimmed.is_empty() { "index.html" } else { trimmed };

    let mut clean = PathBuf::new();
    for comp in Path::new(rel).components() {
        match comp {
            Component::Normal(seg) => clean.push(seg),
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Response::builder()
                    .status(StatusCode::FORBIDDEN)
                    .header(CONTENT_TYPE, "text/plain")
                    .body(Cow::Borrowed(b"Forbidden" as &[u8]))
                    .unwrap();
            }
            Component::CurDir => {}
        }
    }

    let full = ui_dir.join(&clean);
    match fs::read(&full) {
        Ok(bytes) => Response::builder()
            .status(StatusCode::OK)
            .header(CONTENT_TYPE, mime_for_path(&full))
            .body(Cow::Owned(bytes))
            .unwrap(),
        Err(_) => Response::builder()
            .status(StatusCode::NOT_FOUND)
            .header(CONTENT_TYPE, "text/plain")
            .body(Cow::Borrowed(b"Not found" as &[u8]))
            .unwrap(),
    }
}

fn open_url_in_browser(url: &str) {
    let _ = std::process::Command::new("cmd")
        .args(["/C", "start", "", url])
        .spawn();
}

fn main() {
    let data_dir = resolve_repo_data_dir();
    let state_path = resolve_user_state_path(&data_dir);
    let mut store = UserStateStore::load(state_path);
    let ui_dir = resolve_ui_dir();
    let webview_data_dir = app_data_fallback_dir().join("WebView2");

    let (init_w, init_h) = store.get_window_size().unwrap_or((860, 540));

    let event_loop = EventLoopBuilder::<AppEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();

    let window = WindowBuilder::new()
        .with_title("Paprika Lyrics")
        .with_decorations(false)
        .with_transparent(true)
        .with_always_on_top(true)
        .with_inner_size(LogicalSize::new(init_w as f64, init_h as f64))
        .build(&event_loop)
        .expect("create tao window");

    let hwnd = window.hwnd();
    win32_win::extend_frame_transparent(hwnd);

    let mut web_context = WebContext::new(Some(webview_data_dir));
    let ui_dir_for_proto = ui_dir.clone();
    let ipc_proxy = proxy.clone();

    let webview = WebViewBuilder::with_web_context(&mut web_context)
        .with_transparent(true)
        .with_background_color((0, 0, 0, 0))
        .with_https_scheme(true)
        .with_custom_protocol("paprika".into(), move |_id, request| {
            let path = request.uri().path();
            serve_ui_asset(&ui_dir_for_proto, path)
        })
        .with_initialization_script(PYWEBVIEW_SHIM_SCRIPT)
        .with_ipc_handler(move |req| {
            let _ = ipc_proxy.send_event(AppEvent::IpcMessage(req.body().to_string()));
        })
        .with_url("https://paprika.localhost/index.html")
        .build(&window)
        .expect("create WebView2 instance");

    let hotkeys = HotkeyController::new().ok();
    let default_bindings = HotkeyBindings {
        sync_bound: false,
        click_through_bound: false,
        peek_bound: false,
    };
    let hk_bindings = hotkeys
        .as_ref()
        .map(|h| h.bindings.clone())
        .unwrap_or(default_bindings);

    let mut always_on_top = true;
    let mut click_through = false;
    let mut peeking = false;
    let mut hover_fade = false;
    let mut last_hover_inside = false;
    let mut mini_mode = false;
    let mut fullscreen = false;
    let mut visible = true;

    let tray = TrayController::new(
        hk_bindings.click_through_bound,
        visible,
        click_through,
        mini_mode,
        always_on_top,
    )
    .ok();

    let hk_proxy = proxy.clone();
    GlobalHotKeyEvent::set_event_handler(Some(move |ev: GlobalHotKeyEvent| {
        if ev.state == global_hotkey::HotKeyState::Pressed {
            let _ = hk_proxy.send_event(AppEvent::Hotkey(ev.id));
        }
    }));

    let tray_proxy = proxy.clone();
    MenuEvent::set_event_handler(Some(move |ev: MenuEvent| {
        let _ = tray_proxy.send_event(AppEvent::TrayMenu(ev.id));
    }));

    // 2-worker Tokio runtime for background hover-fade polling and async tasks
    let shutdown_flag = Arc::new(AtomicBool::new(false));
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .thread_name("paprika-tokio")
        .enable_time()
        .build()
        .expect("create tokio runtime");

    {
        let flag = shutdown_flag.clone();
        let hover_proxy = proxy.clone();
        rt.spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_millis(120));
            while !flag.load(Ordering::Relaxed) {
                interval.tick().await;
                if flag.load(Ordering::Relaxed) {
                    break;
                }
                let _ = hover_proxy.send_event(AppEvent::HoverTick);
            }
        });
    }

    let smtc_proxy = proxy.clone();
    let mut smtc = Some(SmtcService::start(move |ev| {
        let _ = smtc_proxy.send_event(AppEvent::Smtc(ev));
    }));

    let mut clock = PositionClock::new();
    let start_instant = Instant::now();
    let mut loaded_track_sig = String::new();
    let mut last_playing = false;

    let mut hotkeys_opt = hotkeys;
    let mut tray_opt = tray;
    let mut rt_opt = Some(rt);

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;

        match event {
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                shutdown_flag.store(true, Ordering::SeqCst);
                if let Some(mut s) = smtc.take() {
                    s.shutdown();
                }
                if let Some(runtime) = rt_opt.take() {
                    runtime.shutdown_timeout(Duration::from_secs(1));
                }
                hotkeys_opt.take();
                tray_opt.take();
                let _ = store.flush_sync_log();
                *control_flow = ControlFlow::Exit;
            }
            Event::UserEvent(AppEvent::IpcMessage(raw)) => {
                let Ok(req) = serde_json::from_str::<RpcRequest>(&raw) else {
                    return;
                };
                let bindings_ref = hotkeys_opt
                    .as_ref()
                    .map(|h| &h.bindings)
                    .unwrap_or(&hk_bindings);
                let view = RuntimeView {
                    always_on_top,
                    click_through,
                    mini_mode,
                    fullscreen,
                    visible,
                    bindings: bindings_ref,
                };
                let outcome = dispatch_rpc(&req, &mut store, &view);
                for action in outcome.actions {
                    match action {
                        HostAction::Minimize => window.set_minimized(true),
                        HostAction::Close => {
                            shutdown_flag.store(true, Ordering::SeqCst);
                            if let Some(mut s) = smtc.take() {
                                s.shutdown();
                            }
                            if let Some(runtime) = rt_opt.take() {
                                runtime.shutdown_timeout(Duration::from_secs(1));
                            }
                            hotkeys_opt.take();
                            tray_opt.take();
                            let _ = store.flush_sync_log();
                            *control_flow = ControlFlow::Exit;
                        }
                        HostAction::BeginDrag => win32_win::begin_drag(hwnd),
                        HostAction::SetAlwaysOnTop(on) => {
                            always_on_top = on;
                            window.set_always_on_top(on);
                            let _ = webview.evaluate_script(&js_set_always_on_top(on));
                            if let Some(ref t) = tray_opt {
                                t.sync_state(visible, click_through, mini_mode, always_on_top);
                            }
                        }
                        HostAction::ToggleFullscreen => {
                            fullscreen = !fullscreen;
                            window.set_fullscreen(if fullscreen {
                                Some(Fullscreen::Borderless(None))
                            } else {
                                None
                            });
                        }
                        HostAction::SetMiniMode(on) => {
                            mini_mode = on;
                            if let Some(ref t) = tray_opt {
                                t.sync_state(visible, click_through, mini_mode, always_on_top);
                            }
                        }
                        HostAction::SetWindowAlpha(alpha) => win32_win::set_window_alpha(hwnd, alpha),
                        HostAction::SetHoverFade(on) => hover_fade = on,
                        HostAction::SetClickThrough(on) => {
                            click_through = on;
                            peeking = false;
                            win32_win::set_click_through(hwnd, on);
                            let _ = webview.evaluate_script(&js_set_click_through(on));
                            if let Some(ref t) = tray_opt {
                                t.sync_state(visible, click_through, mini_mode, always_on_top);
                            }
                        }
                        HostAction::StartPeek => {
                            if click_through {
                                peeking = true;
                                win32_win::set_click_through(hwnd, false);
                            }
                        }
                        HostAction::EndPeek => {
                            if peeking {
                                peeking = false;
                                win32_win::set_click_through(hwnd, click_through);
                            }
                        }
                        HostAction::SetWindowHidden(hidden) => {
                            visible = !hidden;
                            window.set_visible(visible);
                            if let Some(ref t) = tray_opt {
                                t.sync_state(visible, click_through, mini_mode, always_on_top);
                            }
                        }
                        HostAction::ShowOverlay => {
                            visible = true;
                            window.set_visible(true);
                            if let Some(ref t) = tray_opt {
                                t.sync_state(visible, click_through, mini_mode, always_on_top);
                            }
                        }
                        HostAction::HideOverlay => {
                            visible = false;
                            window.set_visible(false);
                            if let Some(ref t) = tray_opt {
                                t.sync_state(visible, click_through, mini_mode, always_on_top);
                            }
                        }
                        HostAction::ToggleOverlayVisible => {
                            visible = !visible;
                            window.set_visible(visible);
                            if let Some(ref t) = tray_opt {
                                t.sync_state(visible, click_through, mini_mode, always_on_top);
                            }
                        }
                        HostAction::SaveWindowSize(_, _) => {}
                        HostAction::ResizeWindow(w, h, _) => {
                            if w > 0 && h > 0 {
                                window.set_inner_size(LogicalSize::new(w as f64, h as f64));
                            }
                        }
                        HostAction::OpenExternalUrl(url) => open_url_in_browser(&url),
                        HostAction::TogglePlayback => {
                            if let Some(ref s) = smtc {
                                s.send(SmtcCommand::TogglePlayback);
                            }
                        }
                        HostAction::SkipNext => {
                            if let Some(ref s) = smtc {
                                s.send(SmtcCommand::SkipNext);
                            }
                        }
                        HostAction::SkipPrevious => {
                            if let Some(ref s) = smtc {
                                s.send(SmtcCommand::SkipPrevious);
                            }
                        }
                        HostAction::SeekPositionMs(ms) => {
                            clock.note_seek(ms as f64, start_instant.elapsed().as_secs_f64());
                            if let Some(ref s) = smtc {
                                s.send(SmtcCommand::SeekPositionMs(ms));
                            }
                        }
                        HostAction::AdjustLatency(delta) => {
                            let _ = webview.evaluate_script(&js_adjust_latency(delta));
                        }
                    }
                }
                let script = js_resolve(&req.id, outcome.ok, &outcome.payload);
                let _ = webview.evaluate_script(&script);
            }
            Event::UserEvent(AppEvent::Smtc(ev)) => match ev {
                SmtcEvent::Cleared => {
                    if !loaded_track_sig.is_empty() {
                        loaded_track_sig.clear();
                        clock.reset();
                        let _ = webview.evaluate_script(&js_set_playback_state(false));
                    }
                }
                SmtcEvent::Snapshot(snap) => {
                    let now = start_instant.elapsed().as_secs_f64();
                    let sig = format!("{}|{}|{}", snap.title, snap.artist, snap.album);
                    let raw_ms = if snap.published { snap.position_ms } else { None };
                    if sig != loaded_track_sig {
                        loaded_track_sig = sig.clone();
                        clock.reset();
                        let reading = clock.observe(
                            raw_ms,
                            now,
                            snap.playing,
                            snap.rate,
                            snap.duration_ms,
                            snap.sample_age_ms,
                            0.0,
                        );
                        let saved_offset = store.get_latency(&sig).unwrap_or(0);
                        let bundle = json!({
                            "lines": [],
                            "title": snap.title,
                            "artist": snap.artist,
                            "source": "None",
                            "elapsedMs": reading.position_ms.unwrap_or(0.0),
                            "trackKey": sig,
                            "savedOffset": saved_offset,
                            "beatPlan": serde_json::Value::Null,
                            "offsetIsDefault": store.get_latency(&sig).is_none(),
                            "attribution": {},
                            "diagnostics": { "source_app_id": snap.source_app_id },
                            "playing": snap.playing
                        });
                        let _ = webview.evaluate_script(&js_apply_track_bundle(&bundle));
                        let _ = webview.evaluate_script(&js_set_track_duration(snap.duration_ms));
                        last_playing = snap.playing;
                    } else {
                        let reading = clock.observe(
                            raw_ms,
                            now,
                            snap.playing,
                            snap.rate,
                            snap.duration_ms,
                            snap.sample_age_ms,
                            0.0,
                        );
                        if snap.playing != last_playing {
                            last_playing = snap.playing;
                            let _ = webview.evaluate_script(&js_set_playback_state(snap.playing));
                        }
                        if let Some(pos) = reading.position_ms {
                            let mode = if reading.discontinuity {
                                "snap"
                            } else if reading.held {
                                "hold"
                            } else {
                                "soft"
                            };
                            let _ = webview.evaluate_script(&js_sync_playhead(pos, mode));
                        }
                    }
                }
            },
            Event::UserEvent(AppEvent::Hotkey(id)) => {
                if let Some(action) = hotkeys_opt.as_ref().and_then(|h| h.map_id(id)) {
                    match action {
                        HotkeyAction::LatencyDec => {
                            let _ = webview.evaluate_script(&js_adjust_latency(-50));
                        }
                        HotkeyAction::LatencyInc => {
                            let _ = webview.evaluate_script(&js_adjust_latency(50));
                        }
                        HotkeyAction::ToggleClickThrough => {
                            click_through = !click_through;
                            peeking = false;
                            win32_win::set_click_through(hwnd, click_through);
                            let _ = webview.evaluate_script(&js_set_click_through(click_through));
                            if let Some(ref t) = tray_opt {
                                t.sync_state(visible, click_through, mini_mode, always_on_top);
                            }
                        }
                        HotkeyAction::TogglePeek => {
                            if click_through {
                                peeking = !peeking;
                                win32_win::set_click_through(hwnd, !peeking);
                            }
                        }
                    }
                }
            }
            Event::UserEvent(AppEvent::TrayMenu(id)) => {
                if let Some(action) = tray_opt.as_ref().and_then(|t| t.map_menu_id(&id)) {
                    match action {
                        TrayAction::ToggleVisible => {
                            visible = !visible;
                            window.set_visible(visible);
                        }
                        TrayAction::ToggleClickThrough => {
                            if hk_bindings.click_through_bound || click_through {
                                click_through = !click_through;
                                peeking = false;
                                win32_win::set_click_through(hwnd, click_through);
                                let _ = webview.evaluate_script(&js_set_click_through(click_through));
                            }
                        }
                        TrayAction::ToggleMini => {
                            mini_mode = !mini_mode;
                        }
                        TrayAction::ToggleOnTop => {
                            always_on_top = !always_on_top;
                            window.set_always_on_top(always_on_top);
                            let _ = webview.evaluate_script(&js_set_always_on_top(always_on_top));
                        }
                        TrayAction::OpenSettings => {
                            visible = true;
                            window.set_visible(true);
                            let _ = webview.evaluate_script(&js_open_settings());
                        }
                        TrayAction::Quit => {
                            shutdown_flag.store(true, Ordering::SeqCst);
                            if let Some(mut s) = smtc.take() {
                                s.shutdown();
                            }
                            if let Some(runtime) = rt_opt.take() {
                                runtime.shutdown_timeout(Duration::from_secs(1));
                            }
                            hotkeys_opt.take();
                            tray_opt.take();
                            let _ = store.flush_sync_log();
                            *control_flow = ControlFlow::Exit;
                        }
                    }
                    if let Some(ref t) = tray_opt {
                        t.sync_state(visible, click_through, mini_mode, always_on_top);
                    }
                }
            }
            Event::UserEvent(AppEvent::HoverTick) => {
                if hover_fade && visible {
                    let inside = win32_win::is_cursor_inside_window(hwnd);
                    if inside != last_hover_inside {
                        last_hover_inside = inside;
                        let _ = webview.evaluate_script(&js_set_hover_fade_inside(inside));
                    }
                }
            }
            _ => {}
        }
    });
}
