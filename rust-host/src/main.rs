#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod audio;
mod fonts;
mod ipc;
mod lyrics;
mod media;
mod providers;
mod romanize;
mod storage;
mod updater;
mod win;

use std::borrow::Cow;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use global_hotkey::GlobalHotKeyEvent;
use muda::MenuEvent;
use serde_json::{json, Value};
use tao::dpi::LogicalSize;
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::platform::windows::{WindowBuilderExtWindows, WindowExtWindows};
use tao::window::WindowBuilder;
use tokio::task::JoinHandle;
use wry::http::{
    header::{CACHE_CONTROL, CONTENT_TYPE, X_CONTENT_TYPE_OPTIONS},
    Response, StatusCode,
};
use wry::{PageLoadEvent, WebContext, WebViewBuilder, WebViewBuilderExtWindows};

use crate::audio::loopback::AudioReactiveController;
use crate::fonts::FontLibrary;
use crate::ipc::{
    dispatch_rpc, js_adjust_latency, js_apply_audio_frame, js_apply_secondary_lines,
    js_apply_track_bundle, js_open_settings, js_resolve, js_set_always_on_top,
    js_set_click_through, js_set_cover_art, js_set_hover_fade_inside, js_set_mini_mode,
    js_set_playback_state, js_set_track_duration, js_set_transport_state, js_set_update_status,
    js_show_loading, js_sync_playhead, DispatchCtx, HostAction, RpcRequest, RuntimeView,
    PYWEBVIEW_SHIM_SCRIPT,
};
use crate::lyrics::ttml_library::TtmlLibrary;
use crate::lyrics::{extract_clean_metadata, percent_decode, track_cache_key, LyricLine};
use crate::media::smtc::{SmtcCommand, SmtcEvent, SmtcService, SmtcSnapshot};
use crate::media::source_detector::detect_source;
use crate::media::timeline::PositionClock;
use crate::providers::cache::LyricsCache;
use crate::providers::{LyricResult, ProviderPipeline, ProviderPrefs, TrackQuery};
use crate::romanize::{build_secondary_patches, needs_romanization, SecondaryPatch};
use crate::storage::{app_data_fallback_dir, resolve_data_dir, UserStateStore};
use crate::updater::{check_for_updates, UpdateStatus};
use crate::win::hotkeys::{HotkeyAction, HotkeyBindings, HotkeyController};
use crate::win::tray::{TrayAction, TrayController};
use crate::win::window as win32_win;

type CoverBuffer = Arc<RwLock<Option<(String, Vec<u8>)>>>;

const NORMAL_MIN_SIZE: (f64, f64) = (320.0, 380.0);
const MINI_MIN_SIZE: (f64, f64) = (200.0, 80.0);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WindowModeRequest {
    SetMini(bool),
    ToggleFullscreen,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TargetWindowSize {
    Mini,
    Normal,
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct WindowModePlan {
    exit_fullscreen: bool,
    enter_fullscreen: bool,
    next_mini: bool,
    notify_mini: Option<bool>,
    min_size_before_resize: Option<(f64, f64)>,
    target_inner_size: Option<TargetWindowSize>,
}

fn plan_window_mode_transition(
    fullscreen: bool,
    mini_mode: bool,
    req: WindowModeRequest,
) -> WindowModePlan {
    match req {
        WindowModeRequest::SetMini(true) => {
            if mini_mode && !fullscreen {
                WindowModePlan {
                    exit_fullscreen: false,
                    enter_fullscreen: false,
                    next_mini: true,
                    notify_mini: None,
                    min_size_before_resize: None,
                    target_inner_size: None,
                }
            } else {
                WindowModePlan {
                    exit_fullscreen: fullscreen,
                    enter_fullscreen: false,
                    next_mini: true,
                    notify_mini: Some(true),
                    min_size_before_resize: Some(MINI_MIN_SIZE),
                    target_inner_size: Some(TargetWindowSize::Mini),
                }
            }
        }
        WindowModeRequest::SetMini(false) => {
            if !mini_mode {
                WindowModePlan {
                    exit_fullscreen: false,
                    enter_fullscreen: false,
                    next_mini: false,
                    notify_mini: None,
                    min_size_before_resize: None,
                    target_inner_size: None,
                }
            } else {
                WindowModePlan {
                    exit_fullscreen: false,
                    enter_fullscreen: false,
                    next_mini: false,
                    notify_mini: Some(false),
                    min_size_before_resize: Some(NORMAL_MIN_SIZE),
                    target_inner_size: Some(TargetWindowSize::Normal),
                }
            }
        }
        WindowModeRequest::ToggleFullscreen => {
            if fullscreen {
                WindowModePlan {
                    exit_fullscreen: true,
                    enter_fullscreen: false,
                    next_mini: mini_mode,
                    notify_mini: None,
                    min_size_before_resize: None,
                    target_inner_size: None,
                }
            } else if mini_mode {
                WindowModePlan {
                    exit_fullscreen: false,
                    enter_fullscreen: true,
                    next_mini: false,
                    notify_mini: Some(false),
                    min_size_before_resize: Some(NORMAL_MIN_SIZE),
                    target_inner_size: Some(TargetWindowSize::Normal),
                }
            } else {
                WindowModePlan {
                    exit_fullscreen: false,
                    enter_fullscreen: true,
                    next_mini: false,
                    notify_mini: None,
                    min_size_before_resize: None,
                    target_inner_size: None,
                }
            }
        }
    }
}

fn build_transport_state(
    snap: Option<&SmtcSnapshot>,
    available_sources: &[Value],
    locked_source_key: Option<&str>,
) -> Value {
    let app_id = snap.map(|s| s.source_app_id.as_str()).unwrap_or("");
    let title = snap.map(|s| s.title.as_str()).unwrap_or("");
    let artist = snap.map(|s| s.artist.as_str()).unwrap_or("");
    let timeline = snap.map(|s| s.published).unwrap_or(false);
    let duration = snap
        .and_then(|s| s.duration_ms)
        .map(|d| d > 0.0)
        .unwrap_or(false);
    let source = detect_source(app_id, title, artist);
    json!({
        "app": app_id,
        "timeline": timeline,
        "duration": duration,
        "source": source,
        "available_sources": available_sources,
        "locked_source_key": locked_source_key,
        "is_source_locked": locked_source_key.is_some(),
    })
}

fn should_push_playhead(
    pos_ms: f64,
    last_pushed_pos_ms: Option<f64>,
    playing: bool,
    held: bool,
    discontinuity: bool,
) -> bool {
    if held {
        return false;
    }
    if !playing && !discontinuity {
        if let Some(prev) = last_pushed_pos_ms {
            if (pos_ms - prev).abs() < 1.0 {
                return false;
            }
        }
    }
    true
}

fn logical_normal_size(
    width: u32,
    height: u32,
    scale_factor: f64,
    fullscreen: bool,
    mini_mode: bool,
) -> Option<(i32, i32)> {
    if width == 0 || height == 0 || fullscreen || mini_mode {
        return None;
    }
    let scale = if scale_factor.is_finite() && scale_factor > 0.0 {
        scale_factor
    } else {
        1.0
    };
    let w = (width as f64 / scale).round() as i32;
    let h = (height as f64 / scale).round() as i32;
    if w > 0 && h > 0 {
        Some((w, h))
    } else {
        None
    }
}

#[derive(Debug)]
enum AppEvent {
    IpcMessage(String),
    Smtc(SmtcEvent),
    LyricsLoaded {
        gen: u64,
        track_key: String,
        title: String,
        artist: String,
        source_app_id: String,
        result: Box<Option<LyricResult>>,
        provider_chain: Vec<String>,
    },
    SecondaryLinesReady {
        gen: u64,
        track_key: String,
        patches: Vec<SecondaryPatch>,
    },
    AudioTick,
    UpdateChecked(UpdateStatus),
    TtmlIndexUpdated {
        valid_files: std::collections::HashSet<String>,
        updated_files: Option<serde_json::Map<String, Value>>,
    },
    AsyncRpcResolved {
        id: Value,
        ok: bool,
        payload: Value,
    },
    FlushStore {
        gen: u64,
    },
    ShowFromSecondInstance,
    PageReady,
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
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            if dir.join("ui").is_dir() {
                return dir.to_path_buf();
            }
        }
    }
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

fn is_allowed_app_origin(uri: &str) -> bool {
    uri == "https://paprika.localhost" || uri.starts_with("https://paprika.localhost/")
}

fn serve_ui_asset(
    ui_dir: &Path,
    cover_buf: &CoverBuffer,
    font_lib: &FontLibrary,
    uri_path: &str,
) -> Response<Cow<'static, [u8]>> {
    let trimmed = uri_path.trim_start_matches('/');
    if let Some(font_rel) = trimmed.strip_prefix("fonts/") {
        if let Some(decoded) = percent_decode(font_rel) {
            if let Some((mime, bytes)) = font_lib.read_bytes(&decoded) {
                return Response::builder()
                    .status(StatusCode::OK)
                    .header(CONTENT_TYPE, mime)
                    .header(X_CONTENT_TYPE_OPTIONS, "nosniff")
                    .body(Cow::Owned(bytes))
                    .unwrap();
            }
        }
        return Response::builder()
            .status(StatusCode::NOT_FOUND)
            .header(CONTENT_TYPE, "text/plain")
            .header(X_CONTENT_TYPE_OPTIONS, "nosniff")
            .body(Cow::Borrowed(b"Font not found" as &[u8]))
            .unwrap();
    }
    if trimmed == "cover" {
        if let Ok(guard) = cover_buf.try_read() {
            if let Some((ref mime, ref bytes)) = *guard {
                return Response::builder()
                    .status(StatusCode::OK)
                    .header(CONTENT_TYPE, mime.clone())
                    .header(CACHE_CONTROL, "no-store")
                    .header(X_CONTENT_TYPE_OPTIONS, "nosniff")
                    .body(Cow::Owned(bytes.clone()))
                    .unwrap();
            }
        }
        return Response::builder()
            .status(StatusCode::NOT_FOUND)
            .header(CACHE_CONTROL, "no-store")
            .header(CONTENT_TYPE, "text/plain")
            .header(X_CONTENT_TYPE_OPTIONS, "nosniff")
            .body(Cow::Borrowed(b"No cover" as &[u8]))
            .unwrap();
    }

    let rel = if trimmed.is_empty() { "index.html" } else { trimmed };
    let mut clean = PathBuf::new();
    for comp in Path::new(rel).components() {
        match comp {
            Component::Normal(seg) => clean.push(seg),
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Response::builder()
                    .status(StatusCode::FORBIDDEN)
                    .header(CONTENT_TYPE, "text/plain")
                    .header(X_CONTENT_TYPE_OPTIONS, "nosniff")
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
            .header(X_CONTENT_TYPE_OPTIONS, "nosniff")
            .body(Cow::Owned(bytes))
            .unwrap(),
        Err(_) => Response::builder()
            .status(StatusCode::NOT_FOUND)
            .header(CONTENT_TYPE, "text/plain")
            .header(X_CONTENT_TYPE_OPTIONS, "nosniff")
            .body(Cow::Borrowed(b"Not found" as &[u8]))
            .unwrap(),
    }
}

fn open_url_in_browser(url: &str) {
    let trimmed = url.trim();
    if !crate::ipc::is_safe_http_url(trimmed) {
        return;
    }
    #[cfg(windows)]
    {
        use windows::core::{w, HSTRING};
        use windows::Win32::UI::Shell::ShellExecuteW;
        use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

        let target = HSTRING::from(trimmed);
        unsafe {
            ShellExecuteW(None, w!("open"), &target, None, None, SW_SHOWNORMAL);
        }
    }
}

fn apply_anchored_resize(
    window: &tao::window::Window,
    new_w: i32,
    new_h: i32,
    anchor: &str,
) {
    win32_win::anchored_resize(window.hwnd(), new_w, new_h, anchor, window.scale_factor());
}

fn main() {
    let mut instance_guard = match win32_win::acquire_single_instance(
        "Local\\PaprikaLyricsSingleInstance",
        "Local\\PaprikaLyricsShowOverlayEvent",
        "Paprika Lyrics",
    ) {
        Some(guard) => guard,
        None => return,
    };

    let data_dir = resolve_data_dir(&resolve_repo_data_dir());
    let state_path = data_dir.join("user_state.json");
    let mut store = UserStateStore::load(state_path);
    let lyrics_cache = Arc::new(Mutex::new(LyricsCache::load(data_dir.join("lyrics_cache.json"))));
    let ttml_lib = Arc::new(Mutex::new(TtmlLibrary::new(data_dir.join("ttml"))));
    let font_lib = Arc::new(FontLibrary::new(data_dir.join("fonts")));
    let pipeline = ProviderPipeline::new(data_dir.clone());
    let mut audio = AudioReactiveController::new();
    let mut update_status = UpdateStatus::idle(env!("CARGO_PKG_VERSION"));
    let ui_dir = resolve_ui_dir();
    let webview_data_dir = app_data_fallback_dir().join("WebView2");
    let cover_buf: CoverBuffer = Arc::new(RwLock::new(None));

    let (mut normal_w, mut normal_h) = store.get_window_size().unwrap_or((860, 540));

    let event_loop = EventLoopBuilder::<AppEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();

    {
        let wake_proxy = proxy.clone();
        instance_guard.start_wake_listener(move || {
            let _ = wake_proxy.send_event(AppEvent::ShowFromSecondInstance);
        });
    }

    let window = match WindowBuilder::new()
        .with_title("Paprika Lyrics")
        .with_decorations(false)
        .with_undecorated_shadow(false)
        .with_always_on_top(false)
        .with_visible(false)
        .with_min_inner_size(LogicalSize::new(NORMAL_MIN_SIZE.0, NORMAL_MIN_SIZE.1))
        .with_inner_size(LogicalSize::new(normal_w as f64, normal_h as f64))
        .build(&event_loop)
    {
        Ok(w) => w,
        Err(err) => {
            win32_win::show_error_dialog(
                "Paprika Lyrics — Startup Error",
                &format!("Failed to create application window:\n\n{err}"),
            );
            return;
        }
    };

    let hwnd = window.hwnd();
    win32_win::apply_window_frame(hwnd, false);

    let mut web_context = WebContext::new(Some(webview_data_dir));
    let ui_dir_for_proto = ui_dir.clone();
    let cover_for_proto = cover_buf.clone();
    let fonts_for_proto = font_lib.clone();
    let ipc_proxy = proxy.clone();
    let page_proxy = proxy.clone();

    let webview = match WebViewBuilder::with_web_context(&mut web_context)
        .with_background_color((9, 9, 9, 255))
        .with_https_scheme(true)
        .with_custom_protocol("paprika".into(), move |_id, request| {
            let path = request.uri().path();
            serve_ui_asset(&ui_dir_for_proto, &cover_for_proto, &fonts_for_proto, path)
        })
        .with_on_page_load_handler(move |event, _url| {
            if matches!(event, PageLoadEvent::Finished) {
                let _ = page_proxy.send_event(AppEvent::PageReady);
            }
        })
        .with_navigation_handler(|uri| is_allowed_app_origin(&uri))
        .with_new_window_req_handler(|_| false)
        .with_initialization_script(PYWEBVIEW_SHIM_SCRIPT)
        .with_ipc_handler(move |req| {
            let origin = req.uri().to_string();
            if !is_allowed_app_origin(&origin) {
                return;
            }
            let _ = ipc_proxy.send_event(AppEvent::IpcMessage(req.body().to_string()));
        })
        .with_url("https://paprika.localhost/index.html")
        .build(&window)
    {
        Ok(wv) => wv,
        Err(err) => {
            win32_win::show_error_dialog(
                "Paprika Lyrics — WebView2 Error",
                &format!(
                    "Failed to initialize Microsoft Edge WebView2.\n\
                     Please ensure the Microsoft Edge WebView2 Runtime is installed and up to date.\n\n\
                     Details: {err}"
                ),
            );
            return;
        }
    };

    // Re-apply frameless style after WebView2 attaches, since wry/tao can
    // restore WS_CAPTION during window creation.
    win32_win::apply_window_frame(hwnd, false);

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

    let mut always_on_top = false;
    let mut click_through = false;
    let mut peeking = false;
    let mut current_alpha: f64 = 1.0;
    let mut hover_fade = false;
    let hover_fade_flag = Arc::new(AtomicBool::new(false));
    let hover_notify = Arc::new(tokio::sync::Notify::new());
    let mut last_hover_inside = false;
    let mut mini_mode = false;
    let mut fullscreen = false;
    let mut saved_fullscreen: Option<win32_win::FullscreenState> = None;
    let mut visible = true;
    let mut locked_source: Option<String> = None;
    let mut available_sources: Vec<Value> = Vec::new();
    let mut last_transport_sig = String::new();
    let mut page_ready = false;
    let mut pending_js: Vec<String> = Vec::new();
    let mut cover_gen: u64 = 0;
    let mut last_pushed_duration_ms: Option<f64> = None;
    let mut last_pushed_pos_ms: Option<f64> = None;
    let mut store_flush_gen: u64 = 0;
    let mut store_flush_task: Option<JoinHandle<()>> = None;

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

    let shutdown_flag = Arc::new(AtomicBool::new(false));
    let rt = match tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .thread_name("paprika-tokio")
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(err) => {
            win32_win::show_error_dialog(
                "Paprika Lyrics — Startup Error",
                &format!("Failed to initialize background runtime:\n\n{err}"),
            );
            return;
        }
    };

    // Pre-warm Windows system font registry cache off the UI thread so the
    // main event loop never blocks when the frontend queries font_system_list.
    rt.spawn_blocking(|| {
        let _ = crate::fonts::list_system_fonts();
    });

    // Safety fallback: show the window after 1.5s even if WebView2 delays PageReady.
    {
        let show_proxy = proxy.clone();
        rt.spawn(async move {
            tokio::time::sleep(Duration::from_millis(1500)).await;
            let _ = show_proxy.send_event(AppEvent::PageReady);
        });
    }

    {
        let flag = shutdown_flag.clone();
        let hf_flag = hover_fade_flag.clone();
        let hf_notify = hover_notify.clone();
        let hover_proxy = proxy.clone();
        rt.spawn(async move {
            while !flag.load(Ordering::Relaxed) {
                let notified = hf_notify.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                if flag.load(Ordering::Relaxed) {
                    break;
                }
                if !hf_flag.load(Ordering::Relaxed) {
                    notified.await;
                    continue;
                }
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_millis(120)) => {
                        if !flag.load(Ordering::Relaxed) && hf_flag.load(Ordering::Relaxed) {
                            let _ = hover_proxy.send_event(AppEvent::HoverTick);
                        }
                    }
                    _ = &mut notified => {}
                }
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
    let mut last_snapshot: Option<SmtcSnapshot> = None;
    let mut last_playing = false;
    let mut request_gen: u64 = 0;
    let mut fetch_task: Option<JoinHandle<()>> = None;

    let mut hotkeys_opt = hotkeys;
    let mut tray_opt = tray;
    let mut rt_opt = Some(rt);

    fn push_js(webview: &wry::WebView, ready: bool, queue: &mut Vec<String>, script: String) {
        if ready {
            let _ = webview.evaluate_script(&script);
        } else {
            if queue.len() > 64 {
                queue.remove(0);
            }
            queue.push(script);
        }
    }

    let trigger_lyrics_load = |snap: &SmtcSnapshot,
                               gen: u64,
                               fetch_task: &mut Option<JoinHandle<()>>,
                               ttml_lib: &Arc<Mutex<TtmlLibrary>>,
                               store: &UserStateStore,
                               lyrics_cache: &Arc<Mutex<LyricsCache>>,
                               pipeline: &ProviderPipeline,
                               locked_source: &Option<String>,
                               rt: &tokio::runtime::Runtime,
                               proxy: &tao::event_loop::EventLoopProxy<AppEvent>,
                               page_ready: bool,
                               pending_js: &mut Vec<String>,
                               webview: &wry::WebView| {
        if let Some(old) = fetch_task.take() {
            old.abort();
        }
        let (clean_title, primary_artist, _) = extract_clean_metadata(&snap.title, &snap.artist);
        let album_opt = if snap.album.trim().is_empty() {
            None
        } else {
            Some(snap.album.clone())
        };
        let key = track_cache_key(
            &clean_title,
            &primary_artist,
            snap.duration_ms,
            album_opt.as_deref(),
        );
        push_js(
            webview,
            page_ready,
            pending_js,
            js_show_loading(&snap.title, &snap.artist),
        );

        let prefs = ProviderPrefs::normalize(&store.get_provider_prefs());
        let api_key = store.get_spicy_api_key();
        let ttml_files_snap = store.get_ttml_files();
        let ttml_bindings_snap = store.get_ttml_bindings();
        let locked = locked_source.clone();
        let ttml_arc = ttml_lib.clone();
        let pipe = pipeline.clone();
        let lcache = lyrics_cache.clone();
        let p = proxy.clone();
        let title = snap.title.clone();
        let artist = snap.artist.clone();
        let source_app_id = snap.source_app_id.clone();
        let duration_ms = snap.duration_ms;

        *fetch_task = Some(rt.spawn(async move {
            // 1. Check local TTML library off the UI thread (read-only snapshot;
            // any index/binding changes are committed back on the UI thread).
            if locked.is_none() {
                let ttml_c = ttml_arc.clone();
                let t_c = title.clone();
                let a_c = artist.clone();
                let alb_c = album_opt.clone();
                let scan_res = tokio::task::spawn_blocking(move || {
                    ttml_c.lock().ok().map(|mut lib| {
                        lib.lookup_from_snapshot(
                            &ttml_files_snap,
                            &ttml_bindings_snap,
                            &t_c,
                            &a_c,
                            alb_c.as_deref(),
                            duration_ms,
                        )
                    })
                })
                .await
                .ok()
                .flatten();

                let local_hit = match scan_res {
                    Some((hit, valid_files, updated_files)) => {
                        let _ = p.send_event(AppEvent::TtmlIndexUpdated {
                            valid_files,
                            updated_files,
                        });
                        hit
                    }
                    None => None,
                };

                if let Some(local) = local_hit {
                    if local.kind != "off" && !local.lines.is_empty() {
                        let res = LyricResult {
                            syllables: crate::lyrics::count_syllables(&local.lines),
                            timing: "Syllable".to_string(),
                            lines: local.lines,
                            source: format!("Local TTML ({})", local.name),
                            provider_id: "local_ttml".to_string(),
                            attribution: json!({
                                "provider": "local_ttml",
                                "provider_label": "Local TTML",
                                "raw_source": local.file
                            }),
                            track_id: None,
                            extra_diag: json!({ "kind": local.kind }),
                        };
                        let _ = p.send_event(AppEvent::LyricsLoaded {
                            gen,
                            track_key: key,
                            title,
                            artist,
                            source_app_id,
                            result: Box::new(Some(res)),
                            provider_chain: vec![format!("local_ttml:{}", local.kind)],
                        });
                        return;
                    }
                }
            }

            // 2. Check disposable lyrics_cache.json
            let cached_entry = lcache.lock().ok().and_then(|mut c| c.get_lyrics(&key));
            if locked.is_none() {
                if let Some(ref entry) = cached_entry {
                    if let Some(lines_val) = entry.get("lines") {
                        if let Ok(lines) =
                            serde_json::from_value::<Vec<LyricLine>>(lines_val.clone())
                        {
                            if !lines.is_empty() {
                                let src = entry
                                    .get("source")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("Cache")
                                    .to_string();
                                let pid = entry
                                    .get("provider_id")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("cache")
                                    .to_string();
                                let timing = entry
                                    .get("timing")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("Line")
                                    .to_string();
                                let syls = entry
                                    .get("syllables")
                                    .and_then(|v| v.as_u64())
                                    .unwrap_or(0) as usize;
                                let attr = entry
                                    .get("attribution")
                                    .cloned()
                                    .unwrap_or_else(|| json!({}));
                                let res = LyricResult {
                                    lines,
                                    source: src,
                                    provider_id: pid,
                                    timing,
                                    syllables: syls,
                                    attribution: attr,
                                    track_id: None,
                                    extra_diag: json!({ "cache": "hit" }),
                                };
                                let _ = p.send_event(AppEvent::LyricsLoaded {
                                    gen,
                                    track_key: key,
                                    title,
                                    artist,
                                    source_app_id,
                                    result: Box::new(Some(res)),
                                    provider_chain: vec!["cache:hit".to_string()],
                                });
                                return;
                            }
                        }
                    }
                }
            }

            // 3. Fan out online providers asynchronously
            let query = TrackQuery {
                title: title.clone(),
                artist: artist.clone(),
                clean_title,
                primary_artist,
                album: album_opt,
                duration_ms,
                spotify_track_id: None,
                isrc: None,
                cache_key: key.clone(),
            };
            let (result, provider_chain) = pipe
                .fetch(query, prefs, api_key, cached_entry, locked, lcache)
                .await;
            let _ = p.send_event(AppEvent::LyricsLoaded {
                gen,
                track_key: key,
                title,
                artist,
                source_app_id,
                result: Box::new(result),
                provider_chain,
            });
        }));
    };

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;

        macro_rules! perform_shutdown {
            () => {{
                shutdown_flag.store(true, Ordering::SeqCst);
                hover_notify.notify_waiters();
                instance_guard.shutdown();
                audio.shutdown();
                if let Some(t) = fetch_task.take() {
                    t.abort();
                }
                if let Some(t) = store_flush_task.take() {
                    t.abort();
                }
                if let Some(mut s) = smtc.take() {
                    s.shutdown();
                }
                if let Some(runtime) = rt_opt.take() {
                    runtime.shutdown_timeout(Duration::from_secs(1));
                }
                hotkeys_opt.take();
                tray_opt.take();
                let _ = store.flush_sync_log();
                if let Ok(mut c) = lyrics_cache.lock() {
                    let _ = c.flush();
                }
                *control_flow = ControlFlow::Exit;
            }};
        }

        macro_rules! apply_window_mode {
            ($req:expr) => {{
                let plan = plan_window_mode_transition(fullscreen, mini_mode, $req);
                if plan.exit_fullscreen {
                    if let Some(state) = saved_fullscreen.take() {
                        win32_win::restore_windowed(hwnd, state);
                    }
                    window.set_resizable(true);
                    win32_win::apply_window_frame(hwnd, false);
                    fullscreen = false;
                    if current_alpha < 0.999 {
                        win32_win::set_window_alpha(hwnd, current_alpha);
                    }
                }
                mini_mode = plan.next_mini;
                if let Some((min_w, min_h)) = plan.min_size_before_resize {
                    window.set_min_inner_size(Some(LogicalSize::new(min_w, min_h)));
                }
                if let Some(target) = plan.target_inner_size {
                    let (w, h) = match target {
                        TargetWindowSize::Mini => store.get_mini_size(),
                        TargetWindowSize::Normal => (normal_w, normal_h),
                    };
                    window.set_inner_size(LogicalSize::new(w as f64, h as f64));
                }
                if let Some(notify_on) = plan.notify_mini {
                    let _ = webview.evaluate_script(&js_set_mini_mode(notify_on));
                }
                if plan.enter_fullscreen {
                    window.set_resizable(false);
                    if let Some(state) = win32_win::apply_fullscreen(hwnd) {
                        saved_fullscreen = Some(state);
                        fullscreen = true;
                    } else {
                        window.set_resizable(true);
                        win32_win::apply_window_frame(hwnd, false);
                    }
                    if current_alpha < 0.999 {
                        win32_win::set_window_alpha(hwnd, current_alpha);
                    }
                }
                if let Some(ref t) = tray_opt {
                    t.sync_state(visible, click_through, mini_mode, always_on_top);
                }
            }};
        }

        macro_rules! push_transport_if_changed {
            ($force:expr) => {{
                let state = build_transport_state(
                    last_snapshot.as_ref(),
                    &available_sources,
                    locked_source.as_deref(),
                );
                let sig = serde_json::to_string(&state).unwrap_or_default();
                if $force || sig != last_transport_sig {
                    last_transport_sig = sig;
                    push_js(
                        &webview,
                        page_ready,
                        &mut pending_js,
                        js_set_transport_state(&state),
                    );
                }
            }};
        }

        match event {
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                perform_shutdown!();
            }
            Event::WindowEvent {
                event: WindowEvent::Resized(phys_size),
                ..
            } => {
                if let Some((w, h)) = logical_normal_size(
                    phys_size.width,
                    phys_size.height,
                    window.scale_factor(),
                    fullscreen,
                    mini_mode,
                ) {
                    normal_w = w;
                    normal_h = h;
                }
            }
            Event::UserEvent(AppEvent::PageReady) => {
                if !page_ready {
                    page_ready = true;
                    if visible {
                        window.set_visible(true);
                    }
                    win32_win::apply_window_frame(hwnd, fullscreen);
                    for script in pending_js.drain(..) {
                        let _ = webview.evaluate_script(&script);
                    }
                    if last_snapshot.is_some() {
                        let _ = webview.evaluate_script(&js_set_playback_state(last_playing));
                    }
                    if last_snapshot.is_some() || !available_sources.is_empty() {
                        push_transport_if_changed!(true);
                    }
                }
            }
            Event::UserEvent(AppEvent::IpcMessage(raw)) => {
                if !page_ready {
                    page_ready = true;
                    if visible {
                        window.set_visible(true);
                    }
                    win32_win::apply_window_frame(hwnd, fullscreen);
                    for script in pending_js.drain(..) {
                        let _ = webview.evaluate_script(&script);
                    }
                }
                let Ok(req) = serde_json::from_str::<RpcRequest>(&raw) else {
                    return;
                };
                let bindings_ref = hotkeys_opt
                    .as_ref()
                    .map(|h| &h.bindings)
                    .unwrap_or(&hk_bindings);
                let locked_snap = locked_source.clone();
                let audio_st = audio.status();
                let view = RuntimeView {
                    always_on_top,
                    click_through,
                    mini_mode,
                    fullscreen,
                    visible,
                    locked_source: locked_snap.as_deref(),
                    available_sources: &available_sources,
                    audio_status: &audio_st,
                    update_status: &update_status,
                    bindings: bindings_ref,
                };
                let mut ctx = DispatchCtx {
                    store: &mut store,
                    ttml_lib: &ttml_lib,
                    font_lib: &font_lib,
                    lyrics_cache: &lyrics_cache,
                    locked_source: &mut locked_source,
                    view: &view,
                };
                let outcome = dispatch_rpc(&req, &mut ctx);
                for action in outcome.actions {
                    match action {
                        HostAction::Minimize => window.set_minimized(true),
                        HostAction::Close => {
                            perform_shutdown!();
                            return;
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
                            apply_window_mode!(WindowModeRequest::ToggleFullscreen);
                        }
                        HostAction::SetMiniMode(on) => {
                            apply_window_mode!(WindowModeRequest::SetMini(on));
                        }
                        HostAction::SetWindowAlpha(alpha) => {
                            current_alpha = alpha.clamp(0.05, 1.0);
                            win32_win::set_window_alpha(hwnd, current_alpha);
                        }
                        HostAction::SetHoverFade(on) => {
                            hover_fade = on;
                            hover_fade_flag.store(on, Ordering::Relaxed);
                            if on {
                                hover_notify.notify_waiters();
                            } else {
                                last_hover_inside = false;
                                let _ = webview.evaluate_script(&js_set_hover_fade_inside(false));
                            }
                        }
                        HostAction::SetClickThrough(on) => {
                            click_through = on;
                            peeking = false;
                            let _ = window.set_ignore_cursor_events(on);
                            win32_win::set_click_through(hwnd, on, current_alpha);
                            win32_win::apply_window_frame(hwnd, fullscreen);
                            let _ = webview.evaluate_script(&js_set_click_through(on));
                            if let Some(ref t) = tray_opt {
                                t.sync_state(visible, click_through, mini_mode, always_on_top);
                            }
                        }
                        HostAction::StartPeek => {
                            if click_through {
                                peeking = true;
                                let _ = window.set_ignore_cursor_events(false);
                                win32_win::set_click_through(hwnd, false, current_alpha);
                                win32_win::apply_window_frame(hwnd, fullscreen);
                            }
                        }
                        HostAction::EndPeek => {
                            if peeking {
                                peeking = false;
                                let _ = window.set_ignore_cursor_events(click_through);
                                win32_win::set_click_through(hwnd, click_through, current_alpha);
                                win32_win::apply_window_frame(hwnd, fullscreen);
                            }
                        }
                        HostAction::SetWindowHidden(hidden) => {
                            visible = !hidden;
                            audio.set_hidden(hidden);
                            window.set_visible(visible);
                            if visible {
                                win32_win::apply_window_frame(hwnd, fullscreen);
                            }
                            if let Some(ref t) = tray_opt {
                                t.sync_state(visible, click_through, mini_mode, always_on_top);
                            }
                        }
                        HostAction::ShowOverlay => {
                            visible = true;
                            audio.set_hidden(false);
                            window.set_visible(true);
                            win32_win::apply_window_frame(hwnd, fullscreen);
                            if let Some(ref t) = tray_opt {
                                t.sync_state(visible, click_through, mini_mode, always_on_top);
                            }
                        }
                        HostAction::HideOverlay => {
                            visible = false;
                            audio.set_hidden(true);
                            window.set_visible(false);
                            if let Some(ref t) = tray_opt {
                                t.sync_state(visible, click_through, mini_mode, always_on_top);
                            }
                        }
                        HostAction::ToggleOverlayVisible => {
                            visible = !visible;
                            audio.set_hidden(!visible);
                            window.set_visible(visible);
                            if visible {
                                win32_win::apply_window_frame(hwnd, fullscreen);
                            }
                            if let Some(ref t) = tray_opt {
                                t.sync_state(visible, click_through, mini_mode, always_on_top);
                            }
                        }
                        HostAction::SaveWindowSize(w, h) => {
                            if w > 0 && h > 0 && !mini_mode {
                                normal_w = w;
                                normal_h = h;
                            }
                        }
                        HostAction::FlushStoreDebounced => {
                            store_flush_gen = store_flush_gen.wrapping_add(1);
                            if let Some(old) = store_flush_task.take() {
                                old.abort();
                            }
                            if let Some(ref rt) = rt_opt {
                                let gen = store_flush_gen;
                                let fp = proxy.clone();
                                store_flush_task = Some(rt.spawn(async move {
                                    tokio::time::sleep(Duration::from_millis(500)).await;
                                    let _ = fp.send_event(AppEvent::FlushStore { gen });
                                }));
                            }
                        }
                        HostAction::ResizeWindow(w, h, anchor) => {
                            apply_anchored_resize(&window, w, h, &anchor);
                            if w > 0 && h > 0 && !mini_mode {
                                normal_w = w;
                                normal_h = h;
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
                            last_pushed_pos_ms = None;
                            clock.note_seek(ms as f64, start_instant.elapsed().as_secs_f64());
                            if let Some(ref s) = smtc {
                                s.send(SmtcCommand::SeekPositionMs(ms));
                            }
                        }
                        HostAction::ReloadLyrics => {
                            if let (Some(ref snap), Some(ref rt)) = (&last_snapshot, &rt_opt) {
                                request_gen += 1;
                                trigger_lyrics_load(
                                    snap,
                                    request_gen,
                                    &mut fetch_task,
                                    &ttml_lib,
                                    &store,
                                    &lyrics_cache,
                                    &pipeline,
                                    &None,
                                    rt,
                                    &proxy,
                                    page_ready,
                                    &mut pending_js,
                                    &webview,
                                );
                            }
                        }
                        HostAction::LockSource(key) => {
                            locked_source = key.clone();
                            if let Some(ref s) = smtc {
                                s.send(SmtcCommand::LockSource(key));
                            }
                            push_transport_if_changed!(true);
                        }
                        HostAction::SetAudioReactive(enabled) => {
                            let ap = proxy.clone();
                            audio.set_enabled(enabled, move || {
                                let _ = ap.send_event(AppEvent::AudioTick);
                            });
                        }
                        HostAction::CheckForUpdates => {
                            if let Some(ref rt) = rt_opt {
                                let up = proxy.clone();
                                rt.spawn(async move {
                                    let st = check_for_updates(env!("CARGO_PKG_VERSION")).await;
                                    let _ = up.send_event(AppEvent::UpdateChecked(st));
                                });
                            }
                        }
                        HostAction::ImportFonts => {
                            if let Some(ref rt) = rt_opt {
                                let fl = font_lib.clone();
                                let fp = proxy.clone();
                                let rpc_id = req.id.clone();
                                rt.spawn_blocking(move || {
                                    let payload = fl.import_via_dialog();
                                    let _ = fp.send_event(AppEvent::AsyncRpcResolved {
                                        id: rpc_id,
                                        ok: true,
                                        payload,
                                    });
                                });
                            } else {
                                let payload = font_lib.snapshot("Runtime unavailable");
                                let script = js_resolve(&req.id, true, &payload);
                                let _ = webview.evaluate_script(&script);
                            }
                        }
                        HostAction::ImportTtml {
                            title,
                            artist,
                            album,
                            duration_ms,
                        } => {
                            if let Some(ref rt) = rt_opt {
                                let tl = ttml_lib.clone();
                                let tp = proxy.clone();
                                let rpc_id = req.id.clone();
                                let files_snap = store.get_ttml_files();
                                let bindings_snap = store.get_ttml_bindings();
                                let tmp_state_path = store.path().to_path_buf();
                                rt.spawn_blocking(move || {
                                    let picked = TtmlLibrary::pick_files_via_dialog();
                                    let (report, valid_files, updated_files, snap) = tl
                                        .lock()
                                        .map(|mut lib| {
                                            let report = if picked.is_empty() {
                                                json!({ "added": [], "skipped": [], "failed": [] })
                                            } else {
                                                lib.add_files(&picked)
                                            };
                                            let (_, seen, updated) =
                                                lib.scan_from_snapshot(&files_snap, false);
                                            let mut snap_store = UserStateStore::load(tmp_state_path);
                                            snap_store.prune_ttml_bindings(&seen);
                                            if let Some(ref map) = updated {
                                                snap_store.set_ttml_files(map.clone());
                                            } else {
                                                snap_store.set_ttml_files(files_snap);
                                            }
                                            for (k, v) in bindings_snap {
                                                let file = v
                                                    .get("file")
                                                    .and_then(|x| x.as_str())
                                                    .unwrap_or("");
                                                let en = v
                                                    .get("enabled")
                                                    .and_then(|x| x.as_bool())
                                                    .unwrap_or(true);
                                                snap_store.set_ttml_binding(&k, file, en);
                                            }
                                            let snap = lib.snapshot(
                                                &mut snap_store,
                                                &title,
                                                &artist,
                                                album.as_deref(),
                                                duration_ms,
                                            );
                                            (report, seen, updated, snap)
                                        })
                                        .unwrap_or_else(|_| {
                                            (
                                                json!({ "added": [], "skipped": [], "failed": [] }),
                                                std::collections::HashSet::new(),
                                                None,
                                                json!({ "entries": [], "count": 0 }),
                                            )
                                        });
                                    let _ = tp.send_event(AppEvent::TtmlIndexUpdated {
                                        valid_files,
                                        updated_files,
                                    });
                                    let _ = tp.send_event(AppEvent::AsyncRpcResolved {
                                        id: rpc_id,
                                        ok: true,
                                        payload: json!({
                                            "ok": true,
                                            "snapshot": snap,
                                            "report": report
                                        }),
                                    });
                                });
                            } else {
                                let snap = ttml_lib
                                    .lock()
                                    .map(|mut lib| {
                                        lib.snapshot(
                                            &mut store,
                                            &title,
                                            &artist,
                                            album.as_deref(),
                                            duration_ms,
                                        )
                                    })
                                    .unwrap_or_else(|_| json!({ "entries": [], "count": 0 }));
                                let payload = json!({
                                    "ok": true,
                                    "snapshot": snap,
                                    "report": { "added": [], "skipped": [], "failed": [] }
                                });
                                let script = js_resolve(&req.id, true, &payload);
                                let _ = webview.evaluate_script(&script);
                            }
                        }
                    }
                }
                if !outcome.deferred {
                    let script = js_resolve(&req.id, outcome.ok, &outcome.payload);
                    let _ = webview.evaluate_script(&script);
                }
            }
            Event::UserEvent(AppEvent::TtmlIndexUpdated {
                valid_files,
                updated_files,
            }) => {
                store.prune_ttml_bindings(&valid_files);
                if let Some(files) = updated_files {
                    store.set_ttml_files(files);
                }
            }
            Event::UserEvent(AppEvent::AsyncRpcResolved { id, ok, payload }) => {
                let script = js_resolve(&id, ok, &payload);
                let _ = webview.evaluate_script(&script);
            }
            Event::UserEvent(AppEvent::FlushStore { gen }) => {
                if gen == store_flush_gen {
                    store_flush_task = None;
                    let _ = store.flush_sync_log();
                }
            }
            Event::UserEvent(AppEvent::ShowFromSecondInstance) => {
                visible = true;
                audio.set_hidden(false);
                window.set_visible(true);
                window.set_minimized(false);
                win32_win::apply_window_frame(hwnd, fullscreen);
                win32_win::focus_window(hwnd);
                if let Some(ref t) = tray_opt {
                    t.sync_state(visible, click_through, mini_mode, always_on_top);
                }
            }
            Event::UserEvent(AppEvent::Smtc(ev)) => match ev {
                SmtcEvent::SeekFailed => {
                    clock.cancel_seek();
                }
                SmtcEvent::SourcesUpdated {
                    sources,
                    locked_source_key,
                } => {
                    available_sources = sources
                        .into_iter()
                        .filter_map(|s| serde_json::to_value(s).ok())
                        .collect();
                    locked_source = locked_source_key;
                    push_transport_if_changed!(false);
                }
                SmtcEvent::CoverUpdated { sig, cover } => {
                    if sig == loaded_track_sig {
                        if let Ok(mut g) = cover_buf.write() {
                            *g = cover.clone();
                        }
                        if cover.is_some() {
                            cover_gen += 1;
                            let url = format!("https://paprika.localhost/cover?v={cover_gen}");
                            push_js(
                                &webview,
                                page_ready,
                                &mut pending_js,
                                js_set_cover_art(Some(&url), false),
                            );
                        } else {
                            push_js(
                                &webview,
                                page_ready,
                                &mut pending_js,
                                js_set_cover_art(None, false),
                            );
                        }
                    }
                }
                SmtcEvent::Cleared => {
                    if !loaded_track_sig.is_empty() {
                        loaded_track_sig.clear();
                        last_snapshot = None;
                        last_pushed_duration_ms = None;
                        last_pushed_pos_ms = None;
                        if let Some(t) = fetch_task.take() {
                            t.abort();
                        }
                        clock.reset();
                        audio.set_playing(false);
                        if let Ok(mut g) = cover_buf.write() {
                            *g = None;
                        }
                        push_js(&webview, page_ready, &mut pending_js, js_set_cover_art(None, false));
                        push_js(&webview, page_ready, &mut pending_js, js_set_playback_state(false));
                        push_js(&webview, page_ready, &mut pending_js, js_set_track_duration(None));
                        push_transport_if_changed!(false);
                    }
                }
                SmtcEvent::Snapshot(snap) => {
                    let now = start_instant.elapsed().as_secs_f64();
                    let sig = format!("{}|{}|{}", snap.title, snap.artist, snap.album);
                    let raw_ms = if snap.published { snap.position_ms } else { None };
                    if sig != loaded_track_sig {
                        loaded_track_sig = sig;
                        last_snapshot = Some(snap.clone());
                        last_pushed_duration_ms = None;
                        last_pushed_pos_ms = None;
                        clock.reset();
                        request_gen += 1;
                        let gen = request_gen;

                        if let Ok(mut g) = cover_buf.write() {
                            *g = None;
                        }
                        push_js(&webview, page_ready, &mut pending_js, js_set_cover_art(None, false));
                        if let Some(dur) = snap.duration_ms.filter(|&d| d > 0.0) {
                            last_pushed_duration_ms = Some(dur);
                            push_js(&webview, page_ready, &mut pending_js, js_set_track_duration(Some(dur)));
                        }
                        let reading = clock.observe(
                            raw_ms,
                            now,
                            snap.playing,
                            snap.rate,
                            snap.duration_ms,
                            snap.sample_age_ms,
                            0.0,
                        );
                        last_playing = snap.playing;
                        audio.set_playing(snap.playing);
                        push_js(
                            &webview,
                            page_ready,
                            &mut pending_js,
                            js_set_playback_state(snap.playing),
                        );
                        if let Some(pos) = reading.position_ms {
                            last_pushed_pos_ms = Some(pos);
                            push_js(
                                &webview,
                                page_ready,
                                &mut pending_js,
                                js_sync_playhead(pos, "snap"),
                            );
                        }
                        push_transport_if_changed!(false);
                        if let Some(ref rt) = rt_opt {
                            trigger_lyrics_load(
                                &snap,
                                gen,
                                &mut fetch_task,
                                &ttml_lib,
                                &store,
                                &lyrics_cache,
                                &pipeline,
                                &None,
                                rt,
                                &proxy,
                                page_ready,
                                &mut pending_js,
                                &webview,
                            );
                        }
                    } else {
                        last_snapshot = Some(snap.clone());
                        // Push late-arriving or updated track durations
                        if let Some(dur) = snap.duration_ms.filter(|&d| d > 0.0) {
                            let changed = last_pushed_duration_ms
                                .map(|prev| (prev - dur).abs() > 1500.0)
                                .unwrap_or(true);
                            if changed {
                                last_pushed_duration_ms = Some(dur);
                                push_js(&webview, page_ready, &mut pending_js, js_set_track_duration(Some(dur)));
                            }
                        }
                        if !snap.published {
                            clock.note_playing(snap.playing, now);
                        }
                        let reading = clock.observe(
                            raw_ms,
                            now,
                            snap.playing,
                            snap.rate,
                            snap.duration_ms,
                            snap.sample_age_ms,
                            0.0,
                        );
                        let playing_changed = snap.playing != last_playing;
                        if playing_changed {
                            last_playing = snap.playing;
                            audio.set_playing(snap.playing);
                            push_js(
                                &webview,
                                page_ready,
                                &mut pending_js,
                                js_set_playback_state(snap.playing),
                            );
                            push_transport_if_changed!(true);
                        } else {
                            push_transport_if_changed!(false);
                        }
                        if let Some(pos) = reading.position_ms {
                            if playing_changed {
                                last_pushed_pos_ms = Some(pos);
                                push_js(
                                    &webview,
                                    page_ready,
                                    &mut pending_js,
                                    js_sync_playhead(pos, "snap"),
                                );
                            } else if should_push_playhead(
                                pos,
                                last_pushed_pos_ms,
                                snap.playing,
                                reading.held,
                                reading.discontinuity,
                            ) {
                                let mode = if reading.discontinuity { "snap" } else { "soft" };
                                last_pushed_pos_ms = Some(pos);
                                push_js(
                                    &webview,
                                    page_ready,
                                    &mut pending_js,
                                    js_sync_playhead(pos, mode),
                                );
                            }
                        }
                    }
                }
            },
            Event::UserEvent(AppEvent::LyricsLoaded {
                gen,
                track_key,
                title,
                artist,
                source_app_id,
                result,
                provider_chain,
            }) => {
                if gen != request_gen {
                    return;
                }
                let now = start_instant.elapsed().as_secs_f64();
                let elapsed = clock.position_now(now).unwrap_or(0.0);
                let stored_offset = store.get_latency(&track_key);
                let saved_offset = stored_offset.unwrap_or(0);
                let result = *result;
                let fallback_dur = match (&last_pushed_duration_ms, &result) {
                    (None, Some(hit)) => hit
                        .lines
                        .iter()
                        .map(|l| l.end_time_ms)
                        .filter(|d| d.is_finite() && *d > 0.0)
                        .reduce(f64::max),
                    _ => None,
                };
                let (lines, source, attribution, diag, rom_lines) = match result {
                    Some(hit) => {
                        let rom_opt = if needs_romanization(&hit.lines, &hit.source) {
                            Some((hit.lines.clone(), hit.source.clone()))
                        } else {
                            None
                        };
                        (
                            serde_json::to_value(&hit.lines).unwrap_or_else(|_| json!([])),
                            hit.source,
                            hit.attribution,
                            json!({
                                "provider_id": hit.provider_id,
                                "track_id": hit.track_id,
                                "source_app_id": source_app_id,
                                "timing": hit.timing,
                                "syllables": hit.syllables,
                                "provider_chain": provider_chain,
                                "extra": hit.extra_diag
                            }),
                            rom_opt,
                        )
                    }
                    None => (
                        json!([]),
                        "None".to_string(),
                        json!({}),
                        json!({ "source_app_id": source_app_id, "provider_chain": provider_chain }),
                        None,
                    ),
                };
                let bundle = json!({
                    "lines": lines,
                    "title": title,
                    "artist": artist,
                    "source": source,
                    "elapsedMs": elapsed,
                    "trackKey": track_key,
                    "savedOffset": saved_offset,
                    "beatPlan": Value::Null,
                    "offsetIsDefault": stored_offset.is_none(),
                    "attribution": attribution,
                    "diagnostics": diag,
                    "playing": last_playing
                });
                if let Some(fd) = fallback_dur {
                    last_pushed_duration_ms = Some(fd);
                    push_js(
                        &webview,
                        page_ready,
                        &mut pending_js,
                        js_set_track_duration(Some(fd)),
                    );
                }
                push_js(
                    &webview,
                    page_ready,
                    &mut pending_js,
                    js_apply_track_bundle(&bundle),
                );
                if let (Some((lines_for_rom, src_for_rom)), Some(ref rt)) = (rom_lines, &rt_opt) {
                    let rp = proxy.clone();
                    let tk = track_key;
                    rt.spawn_blocking(move || {
                        let patches = build_secondary_patches(&lines_for_rom, &src_for_rom);
                        if !patches.is_empty() {
                            let _ = rp.send_event(AppEvent::SecondaryLinesReady {
                                gen,
                                track_key: tk,
                                patches,
                            });
                        }
                    });
                }
            }
            Event::UserEvent(AppEvent::SecondaryLinesReady {
                gen,
                track_key,
                patches,
            }) => {
                if gen == request_gen && !patches.is_empty() {
                    let _ = webview.evaluate_script(&js_apply_secondary_lines(&track_key, &patches));
                }
            }
            Event::UserEvent(AppEvent::AudioTick) => {
                // Drain to the latest frame so stalled ticks never pile up and
                // flood WebView2's ExecuteScript queue.
                let mut latest = None;
                while let Some(frame) = audio.try_pop_frame() {
                    latest = Some(frame);
                }
                if let Some(frame) = latest {
                    if visible && (last_playing || !frame.active) {
                        let _ = webview.evaluate_script(&js_apply_audio_frame(&frame));
                    }
                }
            }
            Event::UserEvent(AppEvent::UpdateChecked(st)) => {
                update_status = st.clone();
                let _ = webview.evaluate_script(&js_set_update_status(&st));
            }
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
                            let _ = window.set_ignore_cursor_events(click_through);
                            win32_win::set_click_through(hwnd, click_through, current_alpha);
                            win32_win::apply_window_frame(hwnd, fullscreen);
                            let _ = webview.evaluate_script(&js_set_click_through(click_through));
                            if let Some(ref t) = tray_opt {
                                t.sync_state(visible, click_through, mini_mode, always_on_top);
                            }
                        }
                        HotkeyAction::TogglePeek => {
                            if click_through {
                                peeking = !peeking;
                                let _ = window.set_ignore_cursor_events(!peeking);
                                win32_win::set_click_through(hwnd, !peeking, current_alpha);
                                win32_win::apply_window_frame(hwnd, fullscreen);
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
                            audio.set_hidden(!visible);
                            window.set_visible(visible);
                            if visible {
                                win32_win::apply_window_frame(hwnd, fullscreen);
                            }
                        }
                        TrayAction::ToggleClickThrough => {
                            if hk_bindings.click_through_bound || click_through {
                                click_through = !click_through;
                                peeking = false;
                                let _ = window.set_ignore_cursor_events(click_through);
                                win32_win::set_click_through(hwnd, click_through, current_alpha);
                                win32_win::apply_window_frame(hwnd, fullscreen);
                                let _ = webview.evaluate_script(&js_set_click_through(click_through));
                            }
                        }
                        TrayAction::ToggleMini => {
                            apply_window_mode!(WindowModeRequest::SetMini(!mini_mode));
                        }
                        TrayAction::ToggleOnTop => {
                            always_on_top = !always_on_top;
                            window.set_always_on_top(always_on_top);
                            let _ = webview.evaluate_script(&js_set_always_on_top(always_on_top));
                        }
                        TrayAction::OpenSettings => {
                            visible = true;
                            audio.set_hidden(false);
                            window.set_visible(true);
                            win32_win::apply_window_frame(hwnd, fullscreen);
                            let _ = webview.evaluate_script(&js_open_settings());
                        }
                        TrayAction::Quit => {
                            perform_shutdown!();
                        }
                    }
                    if let Some(ref t) = tray_opt {
                        t.sync_state(visible, click_through, mini_mode, always_on_top);
                    }
                }
            }
            Event::UserEvent(AppEvent::HoverTick) if hover_fade && visible => {
                let inside = win32_win::is_cursor_inside_window(hwnd);
                if inside != last_hover_inside {
                    last_hover_inside = inside;
                    let _ = webview.evaluate_script(&js_set_hover_fade_inside(inside));
                }
            }
            _ => {}
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn is_safe_http_url_accepts_only_clean_http_urls() {
        assert!(crate::ipc::is_safe_http_url("https://spicylyrics.org/u/alice"));
        assert!(crate::ipc::is_safe_http_url("http://example.com:8080/path?q=1"));
        assert!(!crate::ipc::is_safe_http_url("javascript:alert(1)"));
        assert!(!crate::ipc::is_safe_http_url("data:text/html,<script>"));
        assert!(!crate::ipc::is_safe_http_url("file:///C:/Windows/cmd.exe"));
        assert!(!crate::ipc::is_safe_http_url("https://example.com/a b"));
        assert!(!crate::ipc::is_safe_http_url("https://example.com/a\r\n&calc"));
        assert!(!crate::ipc::is_safe_http_url("https://example.com/\"&calc"));
        assert!(!crate::ipc::is_safe_http_url("https://"));
        assert!(!crate::ipc::is_safe_http_url("https://:8080/path"));
    }

    #[test]
    fn serve_ui_asset_decodes_font_urls_and_blocks_traversal() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("paprika_main_fonts_{}_{nanos}", std::process::id()));
        let ui_dir = dir.join("ui");
        let font_dir = dir.join("fonts");
        fs::create_dir_all(&ui_dir).unwrap();
        fs::create_dir_all(&font_dir).unwrap();
        fs::write(font_dir.join("My Font, Bold.ttf"), b"fontdata").unwrap();
        fs::write(dir.join("secret.ttf"), b"secret").unwrap();

        let cover_buf: CoverBuffer = Arc::new(RwLock::new(None));
        let font_lib = FontLibrary::new(font_dir);

        let ok_resp = serve_ui_asset(&ui_dir, &cover_buf, &font_lib, "/fonts/My%20Font%2C%20Bold.ttf");
        assert_eq!(ok_resp.status(), StatusCode::OK);
        assert_eq!(ok_resp.body().as_ref(), b"fontdata");

        let trav_resp = serve_ui_asset(&ui_dir, &cover_buf, &font_lib, "/fonts/%2e%2e%2fsecret.ttf");
        assert_eq!(trav_resp.status(), StatusCode::NOT_FOUND);

        let nested_resp = serve_ui_asset(&ui_dir, &cover_buf, &font_lib, "/fonts/sub%2Ffont.ttf");
        assert_eq!(nested_resp.status(), StatusCode::NOT_FOUND);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn is_allowed_app_origin_enforces_exact_host() {
        assert!(is_allowed_app_origin("https://paprika.localhost"));
        assert!(is_allowed_app_origin("https://paprika.localhost/"));
        assert!(is_allowed_app_origin("https://paprika.localhost/index.html"));
        assert!(!is_allowed_app_origin("https://paprika.localhost.evil.com/"));
        assert!(!is_allowed_app_origin("http://paprika.localhost/index.html"));
        assert!(!is_allowed_app_origin("https://evil.example/"));
        assert!(!is_allowed_app_origin("file:///C:/Windows/System32/cmd.exe"));
    }

    #[test]
    fn serve_ui_asset_sets_nosniff_and_drops_wildcard_cors_on_cover() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("paprika_main_sec_{}_{nanos}", std::process::id()));
        let ui_dir = dir.join("ui");
        let font_dir = dir.join("fonts");
        fs::create_dir_all(&ui_dir).unwrap();
        fs::create_dir_all(&font_dir).unwrap();
        fs::write(ui_dir.join("index.html"), b"<html></html>").unwrap();

        let cover_buf: CoverBuffer = Arc::new(RwLock::new(None));
        let font_lib = FontLibrary::new(font_dir);

        let cover_404 = serve_ui_asset(&ui_dir, &cover_buf, &font_lib, "/cover");
        assert_eq!(cover_404.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            cover_404.headers().get(X_CONTENT_TYPE_OPTIONS).and_then(|v| v.to_str().ok()),
            Some("nosniff")
        );
        assert!(cover_404.headers().get("access-control-allow-origin").is_none());

        *cover_buf.write().unwrap() = Some(("image/png".to_string(), vec![1, 2, 3]));
        let cover_200 = serve_ui_asset(&ui_dir, &cover_buf, &font_lib, "/cover");
        assert_eq!(cover_200.status(), StatusCode::OK);
        assert_eq!(
            cover_200.headers().get(X_CONTENT_TYPE_OPTIONS).and_then(|v| v.to_str().ok()),
            Some("nosniff")
        );
        assert!(cover_200.headers().get("access-control-allow-origin").is_none());

        let html_200 = serve_ui_asset(&ui_dir, &cover_buf, &font_lib, "/index.html");
        assert_eq!(
            html_200.headers().get(X_CONTENT_TYPE_OPTIONS).and_then(|v| v.to_str().ok()),
            Some("nosniff")
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn should_push_playhead_suppresses_held_and_stationary_paused_ticks() {
        // Always skip held ticks, even on first push or discontinuity.
        assert!(!should_push_playhead(1000.0, None, true, true, false));
        assert!(!should_push_playhead(1000.0, Some(500.0), false, true, true));

        // First push allowed when not held.
        assert!(should_push_playhead(1234.5, None, false, false, false));
        assert!(should_push_playhead(1234.5, None, true, false, false));

        // Paused with < 1.0 ms change and no discontinuity is suppressed.
        assert!(!should_push_playhead(1000.4, Some(1000.0), false, false, false));
        assert!(!should_push_playhead(999.2, Some(1000.0), false, false, false));

        // Paused with >= 1.0 ms change or discontinuity is pushed.
        assert!(should_push_playhead(1001.0, Some(1000.0), false, false, false));
        assert!(should_push_playhead(1000.0, Some(1000.0), false, false, true));

        // Playing ticks always push when not held.
        assert!(should_push_playhead(1000.0, Some(1000.0), true, false, false));
    }

    #[test]
    fn plan_window_mode_transition_handles_mini_and_fullscreen_without_collision() {
        // Normal -> Mini lowers min size before resizing.
        let p = plan_window_mode_transition(false, false, WindowModeRequest::SetMini(true));
        assert!(!p.exit_fullscreen);
        assert!(!p.enter_fullscreen);
        assert!(p.next_mini);
        assert_eq!(p.notify_mini, Some(true));
        assert_eq!(p.min_size_before_resize, Some(MINI_MIN_SIZE));
        assert_eq!(p.target_inner_size, Some(TargetWindowSize::Mini));

        // Fullscreen -> Mini exits fullscreen first, then lowers min size.
        let p = plan_window_mode_transition(true, false, WindowModeRequest::SetMini(true));
        assert!(p.exit_fullscreen);
        assert!(!p.enter_fullscreen);
        assert!(p.next_mini);
        assert_eq!(p.notify_mini, Some(true));
        assert_eq!(p.min_size_before_resize, Some(MINI_MIN_SIZE));
        assert_eq!(p.target_inner_size, Some(TargetWindowSize::Mini));

        // Mini -> Mini is a no-op.
        let p = plan_window_mode_transition(false, true, WindowModeRequest::SetMini(true));
        assert!(!p.exit_fullscreen && !p.enter_fullscreen && p.next_mini);
        assert_eq!(p.notify_mini, None);
        assert_eq!(p.min_size_before_resize, None);
        assert_eq!(p.target_inner_size, None);

        // Mini -> Normal restores min size before restoring normal size.
        let p = plan_window_mode_transition(false, true, WindowModeRequest::SetMini(false));
        assert!(!p.exit_fullscreen && !p.enter_fullscreen && !p.next_mini);
        assert_eq!(p.notify_mini, Some(false));
        assert_eq!(p.min_size_before_resize, Some(NORMAL_MIN_SIZE));
        assert_eq!(p.target_inner_size, Some(TargetWindowSize::Normal));

        // Normal -> Normal is a no-op.
        let p = plan_window_mode_transition(false, false, WindowModeRequest::SetMini(false));
        assert_eq!(p.notify_mini, None);
        assert_eq!(p.min_size_before_resize, None);
        assert_eq!(p.target_inner_size, None);

        // Mini -> Fullscreen exits mini mode first, restores normal size, notifies frontend.
        let p = plan_window_mode_transition(false, true, WindowModeRequest::ToggleFullscreen);
        assert!(!p.exit_fullscreen);
        assert!(p.enter_fullscreen);
        assert!(!p.next_mini);
        assert_eq!(p.notify_mini, Some(false));
        assert_eq!(p.min_size_before_resize, Some(NORMAL_MIN_SIZE));
        assert_eq!(p.target_inner_size, Some(TargetWindowSize::Normal));

        // Normal -> Fullscreen enters fullscreen directly.
        let p = plan_window_mode_transition(false, false, WindowModeRequest::ToggleFullscreen);
        assert!(!p.exit_fullscreen && p.enter_fullscreen && !p.next_mini);
        assert_eq!(p.notify_mini, None);
        assert_eq!(p.min_size_before_resize, None);

        // Fullscreen -> Normal exits fullscreen directly.
        let p = plan_window_mode_transition(true, false, WindowModeRequest::ToggleFullscreen);
        assert!(p.exit_fullscreen && !p.enter_fullscreen && !p.next_mini);
        assert_eq!(p.notify_mini, None);
    }

    #[test]
    fn logical_normal_size_converts_hidpi_and_ignores_special_modes() {
        assert_eq!(logical_normal_size(0, 600, 1.0, false, false), None);
        assert_eq!(logical_normal_size(800, 0, 1.0, false, false), None);
        assert_eq!(logical_normal_size(1200, 800, 1.5, true, false), None);
        assert_eq!(logical_normal_size(420, 130, 1.0, false, true), None);
        assert_eq!(logical_normal_size(1290, 810, 1.5, false, false), Some((860, 540)));
        assert_eq!(logical_normal_size(1075, 675, 1.25, false, false), Some((860, 540)));
        assert_eq!(logical_normal_size(900, 600, 0.0, false, false), Some((900, 600)));
    }
}
