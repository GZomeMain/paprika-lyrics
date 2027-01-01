//! JSON-RPC IPC boundary between the WebView2 frontend and the Rust host.
//!
//! * Outbound JS -> Rust: `{ id, method, args }` via `window.ipc.postMessage`.
//! * Settlement Rust -> JS: `window.__paprikaIpcResolve(id, ok, payload)`.
//! * Includes the `with_initialization_script` `window.pywebview.api` `Proxy`
//!   shim so existing `legacy-app.js` / `ui/customization.js` / `ui/index.html`
//!   call sites work with zero edits during Phase 1.

use crate::audio::loopback::AudioFrame;
use crate::fonts::FontLibrary;
use crate::lyrics::ttml_library::TtmlLibrary;
use crate::providers::cache::LyricsCache;
use crate::providers::{available_sources_meta, ProviderPrefs};
use crate::romanize::SecondaryPatch;
use crate::storage::UserStateStore;
use crate::updater::UpdateStatus;
use crate::win::hotkeys::HotkeyBindings;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

pub const PYWEBVIEW_SHIM_SCRIPT: &str = r#"(function () {
  if (typeof window === 'undefined' || window.pywebview && window.pywebview.__paprikaShim) return;
  let nextShimId = 1;
  const pendingShim = new Map();
  const baseResolve = window.__paprikaIpcResolve;
  window.__paprikaIpcResolve = function (id, ok, payload) {
    if (typeof baseResolve === 'function' && typeof id === 'number') {
      baseResolve(id, ok, payload);
    }
    const entry = pendingShim.get(id);
    if (!entry) return;
    pendingShim.delete(id);
    clearTimeout(entry.timer);
    if (ok) entry.resolve(payload);
    else entry.reject(payload instanceof Error ? payload : new Error(String(payload ?? 'IPC error')));
  };
  function postToHost(method, args) {
    if (!window.ipc || typeof window.ipc.postMessage !== 'function') {
      return Promise.resolve(undefined);
    }
    const id = 'shim-' + (nextShimId++);
    return new Promise(function (resolve, reject) {
      const m = String(method);
      const timeoutMs = (m === 'font_import' || m === 'ttml_import') ? 300000 : 10000;
      const timer = setTimeout(function () {
        if (pendingShim.delete(id)) reject(new Error('IPC timeout for ' + m));
      }, timeoutMs);
      pendingShim.set(id, { resolve, reject, timer });
      try {
        window.ipc.postMessage(JSON.stringify({ id, method: m, args }));
      } catch (err) {
        if (pendingShim.delete(id)) {
          clearTimeout(timer);
          reject(err);
        }
      }
    });
  }
  const apiProxy = new Proxy({}, {
    get: function (_target, prop) {
      if (typeof prop !== 'string') return undefined;
      if (prop === 'then' || prop === 'toJSON') return undefined;
      return function () {
        return postToHost(prop, Array.prototype.slice.call(arguments));
      };
    },
  });
  window.pywebview = { api: apiProxy, __paprikaShim: true };
  function fireReady() {
    try { window.dispatchEvent(new Event('pywebviewready')); } catch (_) {}
  }
  document.addEventListener('contextmenu', function (e) {
    e.preventDefault();
  }, true);
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', fireReady, { once: true });
  } else {
    queueMicrotask(fireReady);
  }
})();"#;

#[derive(Debug, Clone, Deserialize)]
pub struct RpcRequest {
    pub id: Value,
    pub method: String,
    #[serde(default)]
    pub args: Vec<Value>,
}

#[derive(Debug, Clone)]
pub enum HostAction {
    Minimize,
    Close,
    BeginDrag,
    SetAlwaysOnTop(bool),
    ToggleFullscreen,
    SetMiniMode(bool),
    SetWindowAlpha(f64),
    SetHoverFade(bool),
    SetClickThrough(bool),
    StartPeek,
    EndPeek,
    SetWindowHidden(bool),
    ShowOverlay,
    HideOverlay,
    ToggleOverlayVisible,
    SaveWindowSize(i32, i32),
    FlushStoreDebounced,
    ResizeWindow(i32, i32, String),
    OpenExternalUrl(String),
    TogglePlayback,
    SkipNext,
    SkipPrevious,
    SeekPositionMs(i64),
    ReloadLyrics,
    LockSource(Option<String>),
    SetAudioReactive(bool),
    CheckForUpdates,
    ImportFonts,
    ImportTtml {
        title: String,
        artist: String,
        album: Option<String>,
        duration_ms: Option<f64>,
    },
}

#[derive(Debug)]
pub struct RpcOutcome {
    pub ok: bool,
    pub payload: Value,
    pub actions: Vec<HostAction>,
    pub deferred: bool,
}

impl RpcOutcome {
    fn ok(payload: Value) -> Self {
        Self {
            ok: true,
            payload,
            actions: Vec::new(),
            deferred: false,
        }
    }

    fn ok_with(payload: Value, action: HostAction) -> Self {
        Self {
            ok: true,
            payload,
            actions: vec![action],
            deferred: false,
        }
    }

    fn deferred(action: HostAction) -> Self {
        Self {
            ok: true,
            payload: Value::Null,
            actions: vec![action],
            deferred: true,
        }
    }

    fn err(msg: impl Into<String>) -> Self {
        Self {
            ok: false,
            payload: json!(msg.into()),
            actions: Vec::new(),
            deferred: false,
        }
    }
}

pub struct RuntimeView<'a> {
    pub always_on_top: bool,
    pub click_through: bool,
    pub mini_mode: bool,
    pub fullscreen: bool,
    pub visible: bool,
    pub locked_source: Option<&'a str>,
    pub available_sources: &'a [Value],
    pub audio_status: &'a str,
    pub update_status: &'a UpdateStatus,
    pub bindings: &'a HotkeyBindings,
}

fn arg_bool(args: &[Value], idx: usize, default: bool) -> bool {
    args.get(idx).and_then(|v| v.as_bool()).unwrap_or(default)
}

fn arg_f64(args: &[Value], idx: usize, default: f64) -> f64 {
    args.get(idx).and_then(|v| v.as_f64()).unwrap_or(default)
}

fn arg_i64(args: &[Value], idx: usize, default: i64) -> i64 {
    args.get(idx)
        .and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f.round() as i64)))
        .unwrap_or(default)
}

pub fn is_safe_http_url(url: &str) -> bool {
    let trimmed = url.trim();
    if trimmed.is_empty()
        || trimmed
            .bytes()
            .any(|b| b <= 0x20 || b == 0x7f || matches!(b, b'"' | b'\'' | b'\\' | b'<' | b'>'))
    {
        return false;
    }
    let rest = if let Some(r) = trimmed.strip_prefix("https://") {
        r
    } else if let Some(r) = trimmed.strip_prefix("http://") {
        r
    } else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = authority.split('@').next_back().unwrap_or("");
    !host.is_empty() && !host.starts_with(':')
}

fn arg_str(args: &[Value], idx: usize) -> &str {
    args.get(idx).and_then(|v| v.as_str()).unwrap_or("")
}

pub struct DispatchCtx<'a> {
    pub store: &'a mut UserStateStore,
    pub ttml_lib: &'a Arc<Mutex<TtmlLibrary>>,
    pub font_lib: &'a Arc<FontLibrary>,
    pub lyrics_cache: &'a Arc<Mutex<LyricsCache>>,
    pub locked_source: &'a mut Option<String>,
    pub view: &'a RuntimeView<'a>,
}

pub fn dispatch_rpc(req: &RpcRequest, ctx: &mut DispatchCtx<'_>) -> RpcOutcome {
    let args = &req.args;
    let store = &mut *ctx.store;
    let view = ctx.view;
    match req.method.as_str() {
        // ---- Window & chrome ----
        "minimize" => RpcOutcome::ok_with(Value::Null, HostAction::Minimize),
        "close" => RpcOutcome::ok_with(Value::Null, HostAction::Close),
        "begin_drag" => RpcOutcome::ok_with(Value::Null, HostAction::BeginDrag),
        "set_always_on_top" => {
            let on = arg_bool(args, 0, true);
            RpcOutcome::ok_with(json!(on), HostAction::SetAlwaysOnTop(on))
        }
        "toggle_fullscreen" => {
            RpcOutcome::ok_with(json!(!view.fullscreen), HostAction::ToggleFullscreen)
        }
        "set_mini_mode" => {
            let on = arg_bool(args, 0, false);
            RpcOutcome::ok_with(json!(on), HostAction::SetMiniMode(on))
        }
        "set_window_alpha" => {
            let alpha = arg_f64(args, 0, 1.0);
            RpcOutcome::ok_with(Value::Null, HostAction::SetWindowAlpha(alpha))
        }
        "set_hover_fade" => {
            let on = arg_bool(args, 0, false);
            RpcOutcome::ok_with(Value::Null, HostAction::SetHoverFade(on))
        }
        "set_click_through" => {
            let requested = arg_bool(args, 0, false);
            let effective = if requested && !view.bindings.click_through_bound {
                false
            } else {
                requested
            };
            RpcOutcome::ok_with(json!(effective), HostAction::SetClickThrough(effective))
        }
        "start_peek" => RpcOutcome::ok_with(json!(true), HostAction::StartPeek),
        "end_peek" => RpcOutcome::ok_with(json!(false), HostAction::EndPeek),
        "set_window_hidden" => {
            let hidden = arg_bool(args, 0, false);
            RpcOutcome::ok_with(Value::Null, HostAction::SetWindowHidden(hidden))
        }
        "show_overlay" => RpcOutcome::ok_with(json!(true), HostAction::ShowOverlay),
        "hide_overlay" => RpcOutcome::ok_with(json!(false), HostAction::HideOverlay),
        "is_overlay_visible" => RpcOutcome::ok(json!(view.visible)),
        "get_window_state" => RpcOutcome::ok(json!({
            "always_on_top": view.always_on_top,
            "click_through": view.click_through,
            "mini_mode": view.mini_mode,
            "fullscreen": view.fullscreen,
            "visible": view.visible,
            "locked_source": view.locked_source,
            "state_path": store.path().to_string_lossy()
        })),
        "toggle_overlay_visible" => {
            RpcOutcome::ok_with(json!(!view.visible), HostAction::ToggleOverlayVisible)
        }
        "save_window_size" => {
            let w = arg_i64(args, 0, 0) as i32;
            let h = arg_i64(args, 1, 0) as i32;
            let mut actions = vec![HostAction::SaveWindowSize(w, h)];
            if w > 0 && h > 0 {
                store.save_window_size(w, h);
                actions.push(HostAction::FlushStoreDebounced);
            }
            RpcOutcome {
                ok: true,
                payload: Value::Null,
                actions,
                deferred: false,
            }
        }
        "resize_window" => {
            let w = arg_i64(args, 0, 0) as i32;
            let h = arg_i64(args, 1, 0) as i32;
            let anchor = arg_str(args, 2).to_string();
            RpcOutcome::ok_with(Value::Null, HostAction::ResizeWindow(w, h, anchor))
        }

        // ---- Hotkeys & system ----
        "get_hotkey_binding" => RpcOutcome::ok(json!({
            "bound": view.bindings.click_through_bound,
            "click_through_bound": view.bindings.click_through_bound,
            "peek_bound": view.bindings.peek_bound,
            "sync_bound": view.bindings.sync_bound,
            "label": "Ctrl+Shift+T",
            "peek_label": "Ctrl+Shift+M"
        })),
        "open_external_url" => {
            let url = arg_str(args, 0).trim().to_string();
            if is_safe_http_url(&url) {
                RpcOutcome::ok_with(json!(true), HostAction::OpenExternalUrl(url))
            } else {
                RpcOutcome::ok(json!(false))
            }
        }

        // ---- Transport & latency ----
        "toggle_playback" => RpcOutcome::ok_with(Value::Null, HostAction::TogglePlayback),
        "skip_next" => RpcOutcome::ok_with(Value::Null, HostAction::SkipNext),
        "skip_previous" => RpcOutcome::ok_with(Value::Null, HostAction::SkipPrevious),
        "seek_position" => {
            let target_ms = arg_i64(args, 0, 0);
            RpcOutcome::ok_with(Value::Null, HostAction::SeekPositionMs(target_ms))
        }
        "save_latency" => {
            let track_key = arg_str(args, 0);
            let offset_ms = arg_i64(args, 1, 0);
            let payload = json!({ "ok": true, "offset_ms": offset_ms.clamp(-3000, 3000) });
            if !track_key.is_empty() {
                store.set_latency(track_key, offset_ms);
                RpcOutcome::ok_with(payload, HostAction::FlushStoreDebounced)
            } else {
                RpcOutcome::ok(payload)
            }
        }

        // ---- Profiles & customization (user_state.json) ----
        "get_profiles" => RpcOutcome::ok(store.get_profiles()),
        "save_profiles" => {
            let data = args.first().cloned().unwrap_or_else(|| json!({}));
            store.save_profiles(data);
            let _ = store.flush();
            RpcOutcome::ok(json!({ "ok": true }))
        }
        "customization_get_state" => RpcOutcome::ok(json!({
            "state": store.get_customization_state(),
            "active_preset_id": store.get_customization_active_preset()
        })),
        "customization_save_state" => {
            let state = args.first().cloned().unwrap_or_else(|| json!({}));
            store.save_customization_state(state, None);
            RpcOutcome::ok_with(json!({ "ok": true }), HostAction::FlushStoreDebounced)
        }
        "customization_list_presets" => RpcOutcome::ok(json!({
            "presets": Value::Object(store.get_custom_presets()),
            "active_preset_id": store.get_customization_active_preset()
        })),
        "customization_apply_preset" => {
            let pid = arg_str(args, 0);
            store.set_customization_active_preset(pid);
            let _ = store.flush();
            RpcOutcome::ok(json!({ "ok": true, "active_preset_id": pid }))
        }
        "customization_save_preset" => {
            let name = arg_str(args, 0).to_string();
            let state = args.get(1).cloned().unwrap_or_else(|| json!({}));
            let id = format!("user_{}", name.to_lowercase().replace(' ', "_"));
            store.save_custom_preset(&id, json!({ "id": id, "name": name, "state": state }));
            let _ = store.flush();
            RpcOutcome::ok(json!({ "ok": true, "id": id }))
        }
        "customization_update_preset" => {
            let id = arg_str(args, 0).to_string();
            let name = args.get(1).and_then(|v| v.as_str()).unwrap_or("").to_string();
            let state = args.get(2).cloned().unwrap_or_else(|| json!({}));
            store.save_custom_preset(&id, json!({ "id": id, "name": name, "state": state }));
            let _ = store.flush();
            RpcOutcome::ok(json!({ "ok": true, "id": id }))
        }
        "customization_delete_preset" => {
            let id = arg_str(args, 0);
            let deleted = store.delete_custom_preset(id);
            let _ = store.flush();
            RpcOutcome::ok(json!({ "ok": deleted }))
        }
        "customization_export_preset" => {
            let id = arg_str(args, 0);
            let presets = store.get_custom_presets();
            let preset = presets.get(id).cloned().unwrap_or_else(|| json!({}));
            RpcOutcome::ok(json!({ "ok": true, "json": serde_json::to_string(&preset).unwrap_or_default() }))
        }
        "customization_import_preset" => {
            let raw = arg_str(args, 0);
            match serde_json::from_str::<Value>(raw) {
                Ok(val) => {
                    let id = val
                        .get("id")
                        .and_then(|v| v.as_str())
                        .unwrap_or("imported")
                        .to_string();
                    store.save_custom_preset(&id, val);
                    let _ = store.flush();
                    RpcOutcome::ok(json!({ "ok": true, "id": id }))
                }
                Err(e) => RpcOutcome::ok(json!({ "ok": false, "error": e.to_string() })),
            }
        }

        // ---- Local TTML library ----
        "ttml_list" | "ttml_rescan" => {
            let title = arg_str(args, 0);
            let artist = arg_str(args, 1);
            let album = args.get(2).and_then(|v| v.as_str()).filter(|s| !s.is_empty());
            let dur = args.get(3).and_then(|v| v.as_f64());
            let snap = ctx
                .ttml_lib
                .lock()
                .map(|mut lib| lib.snapshot(store, title, artist, album, dur))
                .unwrap_or_else(|_| json!({ "entries": [], "count": 0 }));
            RpcOutcome::ok(snap)
        }
        "ttml_import" => {
            let title = arg_str(args, 0).to_string();
            let artist = arg_str(args, 1).to_string();
            let album = args
                .get(2)
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let duration_ms = args.get(3).and_then(|v| v.as_f64());
            RpcOutcome::deferred(HostAction::ImportTtml {
                title,
                artist,
                album,
                duration_ms,
            })
        }
        "ttml_reveal" => {
            let file = arg_str(args, 0);
            let ok = ctx
                .ttml_lib
                .lock()
                .map(|lib| lib.reveal(file))
                .unwrap_or(false);
            RpcOutcome::ok(json!(ok))
        }
        "ttml_bind" => {
            let file = arg_str(args, 0);
            let title = arg_str(args, 1);
            let artist = arg_str(args, 2);
            let album = args.get(3).and_then(|v| v.as_str()).filter(|s| !s.is_empty());
            let dur = args.get(4).and_then(|v| v.as_f64());
            let res = ctx
                .ttml_lib
                .lock()
                .map(|mut lib| lib.bind(store, file, title, artist, album, dur))
                .unwrap_or_else(|_| json!({ "ok": false }));
            RpcOutcome::ok_with(res, HostAction::ReloadLyrics)
        }
        "ttml_set_enabled" => {
            let enabled = arg_bool(args, 0, true);
            let title = arg_str(args, 1);
            let artist = arg_str(args, 2);
            let album = args.get(3).and_then(|v| v.as_str()).filter(|s| !s.is_empty());
            let dur = args.get(4).and_then(|v| v.as_f64());
            let res = ctx
                .ttml_lib
                .lock()
                .map(|lib| lib.set_enabled(store, title, artist, album, dur, enabled))
                .unwrap_or_else(|_| json!({ "ok": false }));
            RpcOutcome::ok_with(res, HostAction::ReloadLyrics)
        }
        "ttml_remove" => {
            let file = arg_str(args, 0);
            let res = ctx
                .ttml_lib
                .lock()
                .map(|mut lib| lib.remove_file(store, file))
                .unwrap_or_else(|_| json!({ "ok": false }));
            RpcOutcome::ok_with(res, HostAction::ReloadLyrics)
        }

        // ---- Spicy key, lyrics cache, providers & source lock ----
        "get_spicy_api_key" => {
            let key = store.get_spicy_api_key();
            let has_key = !key.trim().is_empty();
            let masked = if key.len() > 10 {
                format!("{}…{}", &key[..6], &key[key.len() - 4..])
            } else if has_key {
                "***".to_string()
            } else {
                String::new()
            };
            RpcOutcome::ok(json!({ "has_key": has_key, "masked": masked }))
        }
        "set_spicy_api_key" => {
            let key = arg_str(args, 0).trim();
            if !key.is_empty() && !key.starts_with("sl_pk_") {
                return RpcOutcome::ok(json!({
                    "ok": false,
                    "error": "Only publishable keys starting with 'sl_pk_' are accepted."
                }));
            }
            store.set_spicy_api_key(key);
            let _ = store.flush();
            RpcOutcome::ok_with(json!({ "ok": true, "has_key": !key.is_empty() }), HostAction::ReloadLyrics)
        }
        "clear_lyrics_cache" => {
            let (ct, cl) = ctx
                .lyrics_cache
                .lock()
                .map(|mut c| c.clear())
                .unwrap_or((0, 0));
            RpcOutcome::ok(json!({ "ok": true, "cleared_tracks": ct, "cleared_lyrics": cl }))
        }
        "get_provider_settings" => {
            let prefs = ProviderPrefs::normalize(&store.get_provider_prefs());
            RpcOutcome::ok(json!({
                "ok": true,
                "prefs": prefs,
                "order": prefs.order,
                "enabled": prefs.enabled,
                "preferred": prefs.preferred,
                "providers": available_sources_meta()
            }))
        }
        "set_provider_settings" => {
            let raw = args.first().cloned().unwrap_or_else(|| json!({}));
            let clear = arg_bool(args, 1, false);
            let prefs = ProviderPrefs::normalize(&raw);
            if let Ok(val) = serde_json::to_value(&prefs) {
                store.set_provider_prefs(val);
                let _ = store.flush();
            }
            if clear {
                if let Ok(mut c) = ctx.lyrics_cache.lock() {
                    let _ = c.clear();
                }
            }
            RpcOutcome::ok_with(
                json!({ "ok": true, "prefs": prefs, "order": prefs.order, "enabled": prefs.enabled, "preferred": prefs.preferred }),
                HostAction::ReloadLyrics,
            )
        }
        "reset_provider_settings" => {
            let prefs = ProviderPrefs::default();
            if let Ok(val) = serde_json::to_value(&prefs) {
                store.set_provider_prefs(val);
                let _ = store.flush();
            }
            RpcOutcome::ok_with(
                json!({ "ok": true, "prefs": prefs, "order": prefs.order, "enabled": prefs.enabled, "preferred": prefs.preferred }),
                HostAction::ReloadLyrics,
            )
        }
        "lock_source" => {
            let src = arg_str(args, 0).trim().to_string();
            let next = if src.is_empty() { None } else { Some(src) };
            *ctx.locked_source = next.clone();
            RpcOutcome::ok_with(
                json!({ "ok": true, "locked_source_key": *ctx.locked_source }),
                HostAction::LockSource(next),
            )
        }
        "unlock_source" => {
            *ctx.locked_source = None;
            RpcOutcome::ok_with(
                json!({ "ok": true, "locked_source_key": Value::Null }),
                HostAction::LockSource(None),
            )
        }
        "get_available_sources" => RpcOutcome::ok(Value::Array(view.available_sources.to_vec())),

        // ---- Custom & system fonts ----
        "font_list" => RpcOutcome::ok(ctx.font_lib.snapshot("")),
        "font_system_list" => RpcOutcome::ok(crate::fonts::system_fonts_snapshot()),
        "font_import" => RpcOutcome::deferred(HostAction::ImportFonts),
        "font_adopt" => RpcOutcome::ok(ctx.font_lib.snapshot("Ready")),
        "font_remove" => {
            let file = arg_str(args, 0);
            RpcOutcome::ok(ctx.font_lib.remove_file(file))
        }
        "font_data" => {
            let file = arg_str(args, 0);
            RpcOutcome::ok(json!(ctx.font_lib.data_url(file)))
        }
        "font_reveal" => {
            let file = arg_str(args, 0);
            RpcOutcome::ok(json!(ctx.font_lib.reveal(file)))
        }

        // ---- Audio reactivity (WASAPI loopback) ----
        "set_audio_reactive" => {
            let enabled = arg_bool(args, 0, false);
            RpcOutcome::ok_with(
                json!({ "ok": true, "enabled": enabled, "status": if enabled { "starting" } else { "off" } }),
                HostAction::SetAudioReactive(enabled),
            )
        }
        "get_audio_reactive_status" => RpcOutcome::ok(json!({ "status": view.audio_status })),

        // ---- Windows autostart (explicitly excluded) ----
        "get_start_with_windows" => RpcOutcome::ok(json!(false)),
        "set_start_with_windows" => RpcOutcome::ok(json!({
            "ok": false,
            "supported": false,
            "enabled": false,
            "error": "autostart excluded in rust-host"
        })),

        // ---- GitHub Releases auto-updater ----
        "get_update_status" => {
            RpcOutcome::ok(serde_json::to_value(view.update_status).unwrap_or_else(|_| json!({})))
        }
        "check_for_updates" => RpcOutcome::ok_with(
            json!({
                "status": "checking",
                "current_version": env!("CARGO_PKG_VERSION"),
                "latest_version": Value::Null,
                "update_available": false
            }),
            HostAction::CheckForUpdates,
        ),

        other => RpcOutcome::err(format!("Unknown IPC method: {other}")),
    }
}

pub fn js_resolve(id: &Value, ok: bool, payload: &Value) -> String {
    let id_js = serde_json::to_string(id).unwrap_or_else(|_| "null".to_string());
    let payload_js = serde_json::to_string(payload).unwrap_or_else(|_| "null".to_string());
    format!("window.__paprikaIpcResolve && window.__paprikaIpcResolve({id_js}, {ok}, {payload_js});")
}

pub fn js_apply_track_bundle(bundle: &Value) -> String {
    let json_str = serde_json::to_string(bundle).unwrap_or_else(|_| "{}".to_string());
    format!("window.applyTrackBundle && window.applyTrackBundle({json_str});")
}

pub fn js_sync_playhead(pos_ms: f64, mode: &str) -> String {
    let mode_js = serde_json::to_string(mode).unwrap_or_else(|_| "\"soft\"".to_string());
    format!("window.syncPlayhead && window.syncPlayhead({pos_ms:.1}, {mode_js});")
}

pub fn js_set_playback_state(playing: bool) -> String {
    format!("window.setPlaybackState && window.setPlaybackState({playing});")
}

pub fn js_set_track_duration(duration_ms: Option<f64>) -> String {
    let val = duration_ms
        .map(|d| format!("{d:.1}"))
        .unwrap_or_else(|| "null".to_string());
    format!("window.setTrackDuration && window.setTrackDuration({val});")
}

pub fn js_set_click_through(enabled: bool) -> String {
    format!("window.setClickThrough && window.setClickThrough({enabled});")
}

pub fn js_set_always_on_top(enabled: bool) -> String {
    format!("window.setAlwaysOnTop && window.setAlwaysOnTop({enabled});")
}

pub fn js_set_hover_fade_inside(inside: bool) -> String {
    format!("window.setHoverFadeInside && window.setHoverFadeInside({inside});")
}

pub fn js_adjust_latency(delta_ms: i64) -> String {
    format!("window.adjustLatency && window.adjustLatency({delta_ms});")
}

pub fn js_open_settings() -> String {
    "window.openSettings && window.openSettings(true);".to_string()
}

pub fn js_show_loading(title: &str, artist: &str) -> String {
    let t = serde_json::to_string(title).unwrap_or_else(|_| "\"\"".to_string());
    let a = serde_json::to_string(artist).unwrap_or_else(|_| "\"\"".to_string());
    format!("window.showLoading && window.showLoading({t}, {a});")
}

pub fn js_set_cover_art(url: Option<&str>, is_hi_res: bool) -> String {
    match url {
        Some(u) => {
            let u_js = serde_json::to_string(u).unwrap_or_else(|_| "null".to_string());
            format!("window.setCoverArt && window.setCoverArt({u_js}, {is_hi_res});")
        }
        None => "window.setCoverArt && window.setCoverArt(null);".to_string(),
    }
}

pub fn js_set_mini_mode(on: bool) -> String {
    format!("window.setMiniMode && window.setMiniMode({on});")
}

pub fn js_apply_audio_frame(frame: &AudioFrame) -> String {
    let payload = serde_json::to_string(frame).unwrap_or_else(|_| "{}".to_string());
    format!("window.applyAudioFrame && window.applyAudioFrame({payload});")
}

pub fn js_apply_secondary_lines(track_key: &str, patches: &[SecondaryPatch]) -> String {
    let tk = serde_json::to_string(track_key).unwrap_or_else(|_| "\"\"".to_string());
    let ps = serde_json::to_string(patches).unwrap_or_else(|_| "[]".to_string());
    format!("window.applySecondaryLines && window.applySecondaryLines({tk}, {ps});")
}

pub fn js_set_update_status(status: &UpdateStatus) -> String {
    let payload = serde_json::to_string(status).unwrap_or_else(|_| "{}".to_string());
    format!("window.setUpdateStatus && window.setUpdateStatus({payload});")
}

pub fn js_set_transport_state(state: &Value) -> String {
    let payload = serde_json::to_string(state).unwrap_or_else(|_| "{}".to_string());
    format!("window.setTransportState && window.setTransportState({payload});")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    type TempCtx = (
        UserStateStore,
        Arc<Mutex<TtmlLibrary>>,
        Arc<FontLibrary>,
        Arc<Mutex<LyricsCache>>,
    );

    fn temp_ctx_paths(label: &str) -> TempCtx {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir()
            .join(format!("paprika_ipc_{label}_{}_{nanos}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let store = UserStateStore::load(dir.join("user_state.json"));
        let ttml = Arc::new(Mutex::new(TtmlLibrary::new(dir.join("ttml"))));
        let fonts = Arc::new(FontLibrary::new(dir.join("fonts")));
        let lcache = Arc::new(Mutex::new(LyricsCache::load(dir.join("lyrics_cache.json"))));
        (store, ttml, fonts, lcache)
    }

    fn bindings() -> HotkeyBindings {
        HotkeyBindings {
            sync_bound: true,
            click_through_bound: true,
            peek_bound: false,
        }
    }

    #[test]
    fn dispatch_save_latency_and_hotkey_binding() {
        let (mut store, ttml, fonts, lcache) = temp_ctx_paths("latency");
        let mut locked = None;
        let b = bindings();
        let upd = UpdateStatus::idle("0.1.0");
        let view = RuntimeView {
            always_on_top: true,
            click_through: false,
            mini_mode: false,
            fullscreen: false,
            visible: true,
            locked_source: None,
            available_sources: &[],
            audio_status: "off",
            update_status: &upd,
            bindings: &b,
        };
        let mut ctx = DispatchCtx {
            store: &mut store,
            ttml_lib: &ttml,
            font_lib: &fonts,
            lyrics_cache: &lcache,
            locked_source: &mut locked,
            view: &view,
        };

        let req = RpcRequest {
            id: json!(1),
            method: "save_latency".to_string(),
            args: vec![json!("track-abc"), json!(-120)],
        };
        let out = dispatch_rpc(&req, &mut ctx);
        assert!(out.ok);
        assert_eq!(ctx.store.get_latency("track-abc"), Some(-120));

        let hk_req = RpcRequest {
            id: json!(2),
            method: "get_hotkey_binding".to_string(),
            args: vec![],
        };
        let hk_out = dispatch_rpc(&hk_req, &mut ctx);
        assert!(hk_out.ok);
        assert_eq!(hk_out.payload["click_through_bound"], json!(true));
        assert_eq!(hk_out.payload["peek_bound"], json!(false));

        let _ = std::fs::remove_dir_all(store.path().parent().unwrap());
    }

    #[test]
    fn dispatch_phase3_ipc_and_unknown_method() {
        let (mut store, ttml, fonts, lcache) = temp_ctx_paths("stub");
        let mut locked = None;
        let b = bindings();
        let upd = UpdateStatus::idle("0.1.0");
        let view = RuntimeView {
            always_on_top: false,
            click_through: false,
            mini_mode: false,
            fullscreen: false,
            visible: true,
            locked_source: None,
            available_sources: &[],
            audio_status: "off",
            update_status: &upd,
            bindings: &b,
        };
        let mut ctx = DispatchCtx {
            store: &mut store,
            ttml_lib: &ttml,
            font_lib: &fonts,
            lyrics_cache: &lcache,
            locked_source: &mut locked,
            view: &view,
        };

        let upd_req = RpcRequest {
            id: json!("shim-1"),
            method: "get_update_status".to_string(),
            args: vec![],
        };
        let upd_out = dispatch_rpc(&upd_req, &mut ctx);
        assert!(upd_out.ok);
        assert_eq!(upd_out.payload["update_available"], json!(false));

        let auto_req = RpcRequest {
            id: json!("shim-2"),
            method: "set_start_with_windows".to_string(),
            args: vec![json!(true)],
        };
        let auto_out = dispatch_rpc(&auto_req, &mut ctx);
        assert!(auto_out.ok);
        assert_eq!(auto_out.payload["supported"], json!(false));
        assert_eq!(auto_out.payload["enabled"], json!(false));

        let font_req = RpcRequest {
            id: json!("shim-3"),
            method: "font_list".to_string(),
            args: vec![],
        };
        let font_out = dispatch_rpc(&font_req, &mut ctx);
        assert!(font_out.ok);
        assert_eq!(font_out.payload["count"], json!(0));

        let bad_req = RpcRequest {
            id: json!(99),
            method: "does_not_exist".to_string(),
            args: vec![],
        };
        let bad_out = dispatch_rpc(&bad_req, &mut ctx);
        assert!(!bad_out.ok);
        assert!(bad_out.payload.as_str().unwrap().contains("does_not_exist"));

        let _ = std::fs::remove_dir_all(store.path().parent().unwrap());
    }

    #[test]
    fn click_through_refused_when_escape_hotkey_unbound() {
        let (mut store, ttml, fonts, lcache) = temp_ctx_paths("ct");
        let mut locked = None;
        let b = HotkeyBindings {
            sync_bound: true,
            click_through_bound: false,
            peek_bound: false,
        };
        let upd = UpdateStatus::idle("0.1.0");
        let view = RuntimeView {
            always_on_top: false,
            click_through: false,
            mini_mode: false,
            fullscreen: false,
            visible: true,
            locked_source: None,
            available_sources: &[],
            audio_status: "off",
            update_status: &upd,
            bindings: &b,
        };
        let mut ctx = DispatchCtx {
            store: &mut store,
            ttml_lib: &ttml,
            font_lib: &fonts,
            lyrics_cache: &lcache,
            locked_source: &mut locked,
            view: &view,
        };
        let req = RpcRequest {
            id: json!(3),
            method: "set_click_through".to_string(),
            args: vec![json!(true)],
        };
        let out = dispatch_rpc(&req, &mut ctx);
        assert!(out.ok);
        assert_eq!(out.payload, json!(false));

        let _ = std::fs::remove_dir_all(store.path().parent().unwrap());
    }

    #[test]
    fn high_frequency_mutations_request_debounced_flush() {
        let (mut store, ttml, fonts, lcache) = temp_ctx_paths("debounce");
        let mut locked = None;
        let b = bindings();
        let upd = UpdateStatus::idle("0.1.0");
        let view = RuntimeView {
            always_on_top: false,
            click_through: false,
            mini_mode: false,
            fullscreen: false,
            visible: true,
            locked_source: None,
            available_sources: &[],
            audio_status: "off",
            update_status: &upd,
            bindings: &b,
        };
        let mut ctx = DispatchCtx {
            store: &mut store,
            ttml_lib: &ttml,
            font_lib: &fonts,
            lyrics_cache: &lcache,
            locked_source: &mut locked,
            view: &view,
        };

        let out_lat = dispatch_rpc(
            &RpcRequest {
                id: json!(1),
                method: "save_latency".to_string(),
                args: vec![json!("trk"), json!(100)],
            },
            &mut ctx,
        );
        assert!(out_lat.ok);
        assert!(matches!(out_lat.actions.as_slice(), [HostAction::FlushStoreDebounced]));

        let out_size = dispatch_rpc(
            &RpcRequest {
                id: json!(2),
                method: "save_window_size".to_string(),
                args: vec![json!(900), json!(600)],
            },
            &mut ctx,
        );
        assert!(out_size.ok);
        assert!(matches!(
            out_size.actions.as_slice(),
            [HostAction::SaveWindowSize(900, 600), HostAction::FlushStoreDebounced]
        ));

        let out_cust = dispatch_rpc(
            &RpcRequest {
                id: json!(3),
                method: "customization_save_state".to_string(),
                args: vec![json!({ "fontScale": 1.1 })],
            },
            &mut ctx,
        );
        assert!(out_cust.ok);
        assert!(matches!(out_cust.actions.as_slice(), [HostAction::FlushStoreDebounced]));

        // None of the debounced calls should have flushed synchronously yet.
        assert!(!store.path().exists());
        let _ = std::fs::remove_dir_all(store.path().parent().unwrap());
    }

    #[test]
    fn transport_state_js_and_player_source_lock_contract() {
        let state = json!({
            "app": "Spotify.exe",
            "timeline": true,
            "duration": true,
            "source": { "id": "spotify", "name": "Spotify" },
            "available_sources": [],
            "locked_source_key": null,
            "is_source_locked": false
        });
        let js = js_set_transport_state(&state);
        assert!(js.starts_with("window.setTransportState && window.setTransportState("));
        assert!(js.contains("\"app\":\"Spotify.exe\""));

        let (mut store, ttml, fonts, lcache) = temp_ctx_paths("lock_player");
        let mut locked = None;
        let b = bindings();
        let upd = UpdateStatus::idle("0.1.0");
        let avail = vec![json!({
            "key": "Spotify.exe",
            "app_id": "Spotify.exe",
            "title": "Song",
            "artist": "Artist",
            "playing": true,
            "is_current": true,
            "is_locked": false
        })];
        let view = RuntimeView {
            always_on_top: false,
            click_through: false,
            mini_mode: false,
            fullscreen: false,
            visible: true,
            locked_source: None,
            available_sources: &avail,
            audio_status: "off",
            update_status: &upd,
            bindings: &b,
        };
        let mut ctx = DispatchCtx {
            store: &mut store,
            ttml_lib: &ttml,
            font_lib: &fonts,
            lyrics_cache: &lcache,
            locked_source: &mut locked,
            view: &view,
        };

        let get_out = dispatch_rpc(
            &RpcRequest {
                id: json!(1),
                method: "get_available_sources".to_string(),
                args: vec![],
            },
            &mut ctx,
        );
        assert!(get_out.ok);
        assert_eq!(get_out.payload.as_array().map(|a| a.len()), Some(1));
        assert_eq!(get_out.payload[0]["key"], json!("Spotify.exe"));

        let lock_out = dispatch_rpc(
            &RpcRequest {
                id: json!(2),
                method: "lock_source".to_string(),
                args: vec![json!("Spotify.exe")],
            },
            &mut ctx,
        );
        assert!(lock_out.ok);
        assert_eq!(lock_out.payload["locked_source_key"], json!("Spotify.exe"));
        assert!(matches!(
            lock_out.actions.as_slice(),
            [HostAction::LockSource(Some(ref k))] if k == "Spotify.exe"
        ));
        assert_eq!(ctx.locked_source.as_deref(), Some("Spotify.exe"));

        let unlock_out = dispatch_rpc(
            &RpcRequest {
                id: json!(3),
                method: "unlock_source".to_string(),
                args: vec![],
            },
            &mut ctx,
        );
        assert!(unlock_out.ok);
        assert_eq!(unlock_out.payload["locked_source_key"], Value::Null);
        assert!(matches!(
            unlock_out.actions.as_slice(),
            [HostAction::LockSource(None)]
        ));
        assert!(ctx.locked_source.is_none());

        let _ = std::fs::remove_dir_all(store.path().parent().unwrap());
    }
}
