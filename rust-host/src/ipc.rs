//! JSON-RPC IPC boundary between the WebView2 frontend and the Rust host.
//!
//! * Outbound JS -> Rust: `{ id, method, args }` via `window.ipc.postMessage`.
//! * Settlement Rust -> JS: `window.__paprikaIpcResolve(id, ok, payload)`.
//! * Includes the `with_initialization_script` `window.pywebview.api` `Proxy`
//!   shim so existing `legacy-app.js` / `ui/customization.js` / `ui/index.html`
//!   call sites work with zero edits during Phase 1.

use crate::storage::UserStateStore;
use crate::win::hotkeys::HotkeyBindings;
use serde::Deserialize;
use serde_json::{json, Value};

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
      const timer = setTimeout(function () {
        if (pendingShim.delete(id)) reject(new Error('IPC timeout for ' + method));
      }, 10000);
      pendingShim.set(id, { resolve, reject, timer });
      try {
        window.ipc.postMessage(JSON.stringify({ id, method: String(method), args }));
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
    ResizeWindow(i32, i32, String),
    OpenExternalUrl(String),
    TogglePlayback,
    SkipNext,
    SkipPrevious,
    SeekPositionMs(i64),
    AdjustLatency(i64),
}

#[derive(Debug)]
pub struct RpcOutcome {
    pub ok: bool,
    pub payload: Value,
    pub actions: Vec<HostAction>,
}

impl RpcOutcome {
    fn ok(payload: Value) -> Self {
        Self {
            ok: true,
            payload,
            actions: Vec::new(),
        }
    }

    fn ok_with(payload: Value, action: HostAction) -> Self {
        Self {
            ok: true,
            payload,
            actions: vec![action],
        }
    }

    fn err(msg: impl Into<String>) -> Self {
        Self {
            ok: false,
            payload: json!(msg.into()),
            actions: Vec::new(),
        }
    }
}

pub struct RuntimeView<'a> {
    pub always_on_top: bool,
    pub click_through: bool,
    pub mini_mode: bool,
    pub fullscreen: bool,
    pub visible: bool,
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

fn arg_str<'a>(args: &'a [Value], idx: usize) -> &'a str {
    args.get(idx).and_then(|v| v.as_str()).unwrap_or("")
}

pub fn dispatch_rpc(
    req: &RpcRequest,
    store: &mut UserStateStore,
    view: &RuntimeView<'_>,
) -> RpcOutcome {
    let args = &req.args;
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
        "toggle_overlay_visible" => {
            RpcOutcome::ok_with(json!(!view.visible), HostAction::ToggleOverlayVisible)
        }
        "save_window_size" => {
            let w = arg_i64(args, 0, 0) as i32;
            let h = arg_i64(args, 1, 0) as i32;
            if w > 0 && h > 0 {
                store.save_window_size(w, h);
                let _ = store.flush();
            }
            RpcOutcome::ok_with(Value::Null, HostAction::SaveWindowSize(w, h))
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
            let url = arg_str(args, 0).to_string();
            if url.starts_with("https://") || url.starts_with("http://") {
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
            if !track_key.is_empty() {
                store.set_latency(track_key, offset_ms);
                let _ = store.flush();
            }
            RpcOutcome::ok(json!({ "ok": true, "offset_ms": offset_ms.clamp(-3000, 3000) }))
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
            let _ = store.flush();
            RpcOutcome::ok(json!({ "ok": true }))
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

        // ---- Phase 2–3 clean no-op stubs (zero UI errors) ----
        "ttml_list" | "ttml_import" | "ttml_rescan" | "ttml_reveal" | "ttml_bind"
        | "ttml_set_enabled" | "ttml_remove" => {
            RpcOutcome::ok(json!({ "ok": true, "files": [], "stub": true }))
        }
        "font_list" | "font_import" | "font_adopt" | "font_remove" | "font_data" | "font_reveal" => {
            RpcOutcome::ok(json!({ "ok": true, "fonts": [], "stub": true }))
        }
        "get_spicy_api_key" => RpcOutcome::ok(json!({ "has_key": false, "masked": "", "stub": true })),
        "set_spicy_api_key" => RpcOutcome::ok(json!({ "ok": true, "stub": true })),
        "clear_lyrics_cache" => RpcOutcome::ok(json!({ "ok": true, "cleared_tracks": 0, "cleared_lyrics": 0, "stub": true })),
        "get_provider_settings" | "set_provider_settings" | "reset_provider_settings" => {
            RpcOutcome::ok(json!({ "ok": true, "order": [], "enabled": {}, "preferred": "", "stub": true }))
        }
        "lock_source" | "unlock_source" => RpcOutcome::ok(json!({ "ok": true, "stub": true })),
        "get_available_sources" => RpcOutcome::ok(json!({ "sources": [], "stub": true })),
        "set_audio_reactive" => RpcOutcome::ok(json!({ "ok": false, "enabled": false, "status": "unavailable" })),
        "get_audio_reactive_status" => RpcOutcome::ok(json!({ "status": "unavailable" })),
        "get_start_with_windows" => RpcOutcome::ok(json!(false)),
        "set_start_with_windows" => RpcOutcome::ok(json!({ "ok": false, "enabled": false, "error": "excluded in rust-host Phase 1" })),
        "get_update_status" | "check_for_updates" => RpcOutcome::ok(json!({
            "status": "disabled",
            "current_version": env!("CARGO_PKG_VERSION"),
            "latest_version": Value::Null,
            "update_available": false
        })),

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

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_store(label: &str) -> UserStateStore {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir()
            .join(format!("paprika_ipc_{label}_{}_{nanos}.json", std::process::id()));
        UserStateStore::load(path)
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
        let mut store = temp_store("latency");
        let b = bindings();
        let view = RuntimeView {
            always_on_top: true,
            click_through: false,
            mini_mode: false,
            fullscreen: false,
            visible: true,
            bindings: &b,
        };

        let req = RpcRequest {
            id: json!(1),
            method: "save_latency".to_string(),
            args: vec![json!("track-abc"), json!(-120)],
        };
        let out = dispatch_rpc(&req, &mut store, &view);
        assert!(out.ok);
        assert_eq!(store.get_latency("track-abc"), Some(-120));

        let hk_req = RpcRequest {
            id: json!(2),
            method: "get_hotkey_binding".to_string(),
            args: vec![],
        };
        let hk_out = dispatch_rpc(&hk_req, &mut store, &view);
        assert!(hk_out.ok);
        assert_eq!(hk_out.payload["click_through_bound"], json!(true));
        assert_eq!(hk_out.payload["peek_bound"], json!(false));

        let _ = std::fs::remove_file(store.path());
    }

    #[test]
    fn dispatch_stub_and_unknown_method() {
        let mut store = temp_store("stub");
        let b = bindings();
        let view = RuntimeView {
            always_on_top: false,
            click_through: false,
            mini_mode: false,
            fullscreen: false,
            visible: true,
            bindings: &b,
        };

        let stub_req = RpcRequest {
            id: json!("shim-1"),
            method: "get_update_status".to_string(),
            args: vec![],
        };
        let stub_out = dispatch_rpc(&stub_req, &mut store, &view);
        assert!(stub_out.ok);
        assert_eq!(stub_out.payload["update_available"], json!(false));

        let bad_req = RpcRequest {
            id: json!(99),
            method: "does_not_exist".to_string(),
            args: vec![],
        };
        let bad_out = dispatch_rpc(&bad_req, &mut store, &view);
        assert!(!bad_out.ok);
        assert!(bad_out.payload.as_str().unwrap().contains("does_not_exist"));

        let _ = std::fs::remove_file(store.path());
    }

    #[test]
    fn click_through_refused_when_escape_hotkey_unbound() {
        let mut store = temp_store("ct");
        let b = HotkeyBindings {
            sync_bound: true,
            click_through_bound: false,
            peek_bound: false,
        };
        let view = RuntimeView {
            always_on_top: false,
            click_through: false,
            mini_mode: false,
            fullscreen: false,
            visible: true,
            bindings: &b,
        };
        let req = RpcRequest {
            id: json!(3),
            method: "set_click_through".to_string(),
            args: vec![json!(true)],
        };
        let out = dispatch_rpc(&req, &mut store, &view);
        assert!(out.ok);
        assert_eq!(out.payload, json!(false));

        let _ = std::fs::remove_file(store.path());
    }
}
