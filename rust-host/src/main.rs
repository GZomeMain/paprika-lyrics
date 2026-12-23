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
use tao::dpi::{LogicalPosition, LogicalSize};
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::platform::windows::WindowExtWindows;
use tao::window::{Fullscreen, WindowBuilder};
use tokio::task::JoinHandle;
use wry::http::{
    header::{CACHE_CONTROL, CONTENT_TYPE},
    Response, StatusCode,
};
use wry::{WebContext, WebViewBuilder, WebViewBuilderExtWindows};

use crate::audio::loopback::AudioReactiveController;
use crate::fonts::FontLibrary;
use crate::ipc::{
    dispatch_rpc, js_adjust_latency, js_apply_audio_frame, js_apply_secondary_lines,
    js_apply_track_bundle, js_open_settings, js_resolve, js_set_always_on_top,
    js_set_click_through, js_set_cover_art, js_set_hover_fade_inside, js_set_mini_mode,
    js_set_playback_state, js_set_track_duration, js_set_update_status, js_show_loading,
    js_sync_playhead, DispatchCtx, HostAction, RpcRequest, RuntimeView, PYWEBVIEW_SHIM_SCRIPT,
};
use crate::lyrics::ttml_library::TtmlLibrary;
use crate::lyrics::{extract_clean_metadata, track_cache_key, LyricLine};
use crate::media::smtc::{SmtcCommand, SmtcEvent, SmtcService, SmtcSnapshot};
use crate::media::timeline::PositionClock;
use crate::providers::cache::{resolve_lyrics_cache_path, LyricsCache};
use crate::providers::{LyricResult, ProviderPipeline, ProviderPrefs, TrackQuery};
use crate::romanize::{build_secondary_patches, needs_romanization, SecondaryPatch};
use crate::storage::{app_data_fallback_dir, resolve_user_state_path, UserStateStore};
use crate::updater::{check_for_updates, UpdateStatus};
use crate::win::hotkeys::{HotkeyAction, HotkeyBindings, HotkeyController};
use crate::win::tray::{TrayAction, TrayController};
use crate::win::window as win32_win;

type CoverBuffer = Arc<RwLock<Option<(String, Vec<u8>)>>>;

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
        playing: bool,
        result: Option<LyricResult>,
        provider_chain: Vec<String>,
    },
    SecondaryLinesReady {
        gen: u64,
        track_key: String,
        patches: Vec<SecondaryPatch>,
    },
    AudioTick,
    UpdateChecked(UpdateStatus),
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

fn serve_ui_asset(
    ui_dir: &Path,
    cover_buf: &CoverBuffer,
    font_lib: &FontLibrary,
    uri_path: &str,
) -> Response<Cow<'static, [u8]>> {
    let trimmed = uri_path.trim_start_matches('/');
    if let Some(font_rel) = trimmed.strip_prefix("fonts/") {
        if let Some((mime, bytes)) = font_lib.read_bytes(font_rel) {
            return Response::builder()
                .status(StatusCode::OK)
                .header(CONTENT_TYPE, mime)
                .body(Cow::Owned(bytes))
                .unwrap();
        }
        return Response::builder()
            .status(StatusCode::NOT_FOUND)
            .header(CONTENT_TYPE, "text/plain")
            .body(Cow::Borrowed(b"Font not found" as &[u8]))
            .unwrap();
    }
    if trimmed == "cover" {
        if let Ok(guard) = cover_buf.read() {
            if let Some((ref mime, ref bytes)) = *guard {
                return Response::builder()
                    .status(StatusCode::OK)
                    .header(CONTENT_TYPE, mime.clone())
                    .header(CACHE_CONTROL, "no-store")
                    .body(Cow::Owned(bytes.clone()))
                    .unwrap();
            }
        }
        return Response::builder()
            .status(StatusCode::NOT_FOUND)
            .header(CACHE_CONTROL, "no-store")
            .header(CONTENT_TYPE, "text/plain")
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

fn apply_anchored_resize(
    window: &tao::window::Window,
    new_w: i32,
    new_h: i32,
    anchor: &str,
) {
    if new_w <= 0 || new_h <= 0 {
        return;
    }
    let scale = window.scale_factor();
    let old_size = window.inner_size().to_logical::<f64>(scale);
    let old_pos = window
        .outer_position()
        .map(|p| p.to_logical::<f64>(scale))
        .unwrap_or(LogicalPosition::new(0.0, 0.0));
    let dw = new_w as f64 - old_size.width;
    let dh = new_h as f64 - old_size.height;

    let (dx, dy) = match anchor.to_ascii_lowercase().as_str() {
        "n" => (0.0, -dh),
        "w" => (-dw, 0.0),
        "nw" => (-dw, -dh),
        "ne" => (0.0, -dh),
        "sw" => (-dw, 0.0),
        "center" => (-dw / 2.0, -dh / 2.0),
        _ => (0.0, 0.0),
    };

    window.set_inner_size(LogicalSize::new(new_w as f64, new_h as f64));
    if dx.abs() > 0.5 || dy.abs() > 0.5 {
        window.set_outer_position(LogicalPosition::new(old_pos.x + dx, old_pos.y + dy));
    }
}

fn main() {
    let data_dir = resolve_repo_data_dir();
    let state_path = resolve_user_state_path(&data_dir);
    let mut store = UserStateStore::load(state_path);
    let lyrics_cache = Arc::new(Mutex::new(LyricsCache::load(resolve_lyrics_cache_path(&data_dir))));
    let mut ttml_lib = TtmlLibrary::new(data_dir.join("ttml"));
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

    let window = WindowBuilder::new()
        .with_title("Paprika Lyrics")
        .with_decorations(false)
        .with_transparent(true)
        .with_always_on_top(true)
        .with_inner_size(LogicalSize::new(normal_w as f64, normal_h as f64))
        .build(&event_loop)
        .expect("create tao window");

    let hwnd = window.hwnd();
    win32_win::extend_frame_transparent(hwnd);

    let mut web_context = WebContext::new(Some(webview_data_dir));
    let ui_dir_for_proto = ui_dir.clone();
    let cover_for_proto = cover_buf.clone();
    let fonts_for_proto = font_lib.clone();
    let ipc_proxy = proxy.clone();

    let webview = WebViewBuilder::with_web_context(&mut web_context)
        .with_transparent(true)
        .with_background_color((0, 0, 0, 0))
        .with_https_scheme(true)
        .with_custom_protocol("paprika".into(), move |_id, request| {
            let path = request.uri().path();
            serve_ui_asset(&ui_dir_for_proto, &cover_for_proto, &fonts_for_proto, path)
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
    let mut locked_source: Option<String> = None;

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
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .thread_name("paprika-tokio")
        .enable_all()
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
    let mut last_snapshot: Option<SmtcSnapshot> = None;
    let mut last_playing = false;
    let mut request_gen: u64 = 0;
    let mut fetch_task: Option<JoinHandle<()>> = None;

    let mut hotkeys_opt = hotkeys;
    let mut tray_opt = tray;
    let mut rt_opt = Some(rt);

    let trigger_lyrics_load = |snap: &SmtcSnapshot,
                               gen: u64,
                               fetch_task: &mut Option<JoinHandle<()>>,
                               ttml_lib: &mut TtmlLibrary,
                               store: &mut UserStateStore,
                               lyrics_cache: &Arc<Mutex<LyricsCache>>,
                               pipeline: &ProviderPipeline,
                               locked_source: &Option<String>,
                               rt: &tokio::runtime::Runtime,
                               proxy: &tao::event_loop::EventLoopProxy<AppEvent>,
                               webview: &wry::WebView| {
        if let Some(old) = fetch_task.take() {
            old.abort();
        }
        let (clean_title, primary_artist, _) = extract_clean_metadata(&snap.title, &snap.artist);
        let album_opt = if snap.album.trim().is_empty() {
            None
        } else {
            Some(snap.album.as_str())
        };
        let key = track_cache_key(&clean_title, &primary_artist, snap.duration_ms, album_opt);
        let _ = webview.evaluate_script(&js_show_loading(&snap.title, &snap.artist));

        // 1. Check local TTML library first
        if locked_source.is_none() {
            if let Some(local) =
                ttml_lib.lookup(store, &snap.title, &snap.artist, album_opt, snap.duration_ms)
            {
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
                    let _ = proxy.send_event(AppEvent::LyricsLoaded {
                        gen,
                        track_key: key,
                        title: snap.title.clone(),
                        artist: snap.artist.clone(),
                        source_app_id: snap.source_app_id.clone(),
                        playing: snap.playing,
                        result: Some(res),
                        provider_chain: vec![format!("local_ttml:{}", local.kind)],
                    });
                    return;
                }
            }
        }

        // 2. Check disposable lyrics_cache.json
        let cached_entry = lyrics_cache
            .lock()
            .ok()
            .and_then(|mut c| c.get_lyrics(&key));
        if locked_source.is_none() {
            if let Some(ref entry) = cached_entry {
                if let Some(lines_val) = entry.get("lines") {
                    if let Ok(lines) = serde_json::from_value::<Vec<LyricLine>>(lines_val.clone()) {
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
                            let _ = proxy.send_event(AppEvent::LyricsLoaded {
                                gen,
                                track_key: key,
                                title: snap.title.clone(),
                                artist: snap.artist.clone(),
                                source_app_id: snap.source_app_id.clone(),
                                playing: snap.playing,
                                result: Some(res),
                                provider_chain: vec!["cache:hit".to_string()],
                            });
                            return;
                        }
                    }
                }
            }
        }

        // 3. Fan out online providers asynchronously on Tokio
        let query = TrackQuery {
            title: snap.title.clone(),
            artist: snap.artist.clone(),
            clean_title,
            primary_artist,
            album: album_opt.map(str::to_string),
            duration_ms: snap.duration_ms,
            spotify_track_id: None,
            isrc: None,
            cache_key: key.clone(),
        };
        let prefs = ProviderPrefs::normalize(&store.get_provider_prefs());
        let api_key = store.get_spicy_api_key();
        let locked = locked_source.clone();
        let pipe = pipeline.clone();
        let lcache = lyrics_cache.clone();
        let p = proxy.clone();
        let title = snap.title.clone();
        let artist = snap.artist.clone();
        let source_app_id = snap.source_app_id.clone();
        let playing = snap.playing;

        *fetch_task = Some(rt.spawn(async move {
            let (result, provider_chain) = pipe
                .fetch(query, prefs, api_key, cached_entry, locked, lcache)
                .await;
            let _ = p.send_event(AppEvent::LyricsLoaded {
                gen,
                track_key: key,
                title,
                artist,
                source_app_id,
                playing,
                result,
                provider_chain,
            });
        }));
    };

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;

        match event {
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                shutdown_flag.store(true, Ordering::SeqCst);
                audio.shutdown();
                if let Some(t) = fetch_task.take() {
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
            }
            Event::UserEvent(AppEvent::IpcMessage(raw)) => {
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
                    audio_status: &audio_st,
                    update_status: &update_status,
                    bindings: bindings_ref,
                };
                let mut ctx = DispatchCtx {
                    store: &mut store,
                    ttml_lib: &mut ttml_lib,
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
                            shutdown_flag.store(true, Ordering::SeqCst);
                            audio.shutdown();
                            if let Some(t) = fetch_task.take() {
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
                            if on {
                                let (mw, mh) = store.get_mini_size();
                                window.set_inner_size(LogicalSize::new(mw as f64, mh as f64));
                            } else {
                                window.set_inner_size(LogicalSize::new(normal_w as f64, normal_h as f64));
                            }
                            let _ = webview.evaluate_script(&js_set_mini_mode(on));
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
                            audio.set_hidden(hidden);
                            window.set_visible(visible);
                            if let Some(ref t) = tray_opt {
                                t.sync_state(visible, click_through, mini_mode, always_on_top);
                            }
                        }
                        HostAction::ShowOverlay => {
                            visible = true;
                            audio.set_hidden(false);
                            window.set_visible(true);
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
                                    &mut ttml_lib,
                                    &mut store,
                                    &lyrics_cache,
                                    &pipeline,
                                    &locked_source,
                                    rt,
                                    &proxy,
                                    &webview,
                                );
                            }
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
                    }
                }
                let script = js_resolve(&req.id, outcome.ok, &outcome.payload);
                let _ = webview.evaluate_script(&script);
            }
            Event::UserEvent(AppEvent::Smtc(ev)) => match ev {
                SmtcEvent::SeekFailed => {
                    clock.cancel_seek();
                }
                SmtcEvent::Cleared => {
                    if !loaded_track_sig.is_empty() {
                        loaded_track_sig.clear();
                        last_snapshot = None;
                        if let Some(t) = fetch_task.take() {
                            t.abort();
                        }
                        clock.reset();
                        audio.set_playing(false);
                        if let Ok(mut g) = cover_buf.write() {
                            *g = None;
                        }
                        let _ = webview.evaluate_script(&js_set_cover_art(None, false));
                        let _ = webview.evaluate_script(&js_set_playback_state(false));
                    }
                }
                SmtcEvent::Snapshot(snap) => {
                    let now = start_instant.elapsed().as_secs_f64();
                    let sig = format!("{}|{}|{}", snap.title, snap.artist, snap.album);
                    let raw_ms = if snap.published { snap.position_ms } else { None };
                    if sig != loaded_track_sig {
                        loaded_track_sig = sig;
                        last_snapshot = Some(snap.clone());
                        clock.reset();
                        request_gen += 1;
                        let gen = request_gen;

                        if let Ok(mut g) = cover_buf.write() {
                            *g = snap.cover.clone();
                        }
                        if snap.cover.is_some() {
                            let url = format!("https://paprika.localhost/cover?v={gen}");
                            let _ = webview.evaluate_script(&js_set_cover_art(Some(&url), false));
                        } else {
                            let _ = webview.evaluate_script(&js_set_cover_art(None, false));
                        }
                        let _ = webview.evaluate_script(&js_set_track_duration(snap.duration_ms));
                        clock.observe(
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
                        if let Some(ref rt) = rt_opt {
                            trigger_lyrics_load(
                                &snap,
                                gen,
                                &mut fetch_task,
                                &mut ttml_lib,
                                &mut store,
                                &lyrics_cache,
                                &pipeline,
                                &locked_source,
                                rt,
                                &proxy,
                                &webview,
                            );
                        }
                    } else {
                        last_snapshot = Some(snap.clone());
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
                        if snap.playing != last_playing {
                            last_playing = snap.playing;
                            audio.set_playing(snap.playing);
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
            Event::UserEvent(AppEvent::LyricsLoaded {
                gen,
                track_key,
                title,
                artist,
                source_app_id,
                playing,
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
                    "playing": playing
                });
                let _ = webview.evaluate_script(&js_apply_track_bundle(&bundle));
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
                if let Some(frame) = audio.try_pop_frame() {
                    let _ = webview.evaluate_script(&js_apply_audio_frame(&frame));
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
                            if mini_mode {
                                let (mw, mh) = store.get_mini_size();
                                window.set_inner_size(LogicalSize::new(mw as f64, mh as f64));
                            } else {
                                window.set_inner_size(LogicalSize::new(normal_w as f64, normal_h as f64));
                            }
                            let _ = webview.evaluate_script(&js_set_mini_mode(mini_mode));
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
                            audio.shutdown();
                            if let Some(t) = fetch_task.take() {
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
