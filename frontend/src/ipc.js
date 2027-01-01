// @ts-check
/**
 * Single typed IPC boundary between the WebView2 frontend and the desktop host:
 * - Rust (`wry`) host via `window.ipc.postMessage` + `window.__paprikaIpcResolve`
 * - Python (`pywebview`) host via `window.pywebview.api[method](...args)`
 *
 * Every outbound call goes through `callHost(method, ...args)` and every inbound
 * Host -> JS entrypoint name is declared verbatim in `HOST_IPC_ENTRYPOINTS`.
 */

/** @type {readonly (keyof Window)[]} */
export const HOST_IPC_ENTRYPOINTS = Object.freeze([
  'setAlwaysOnTop',
  'setHoverFadeInside',
  'setClickThrough',
  'setCoverArt',
  'setTrackDuration',
  'setTransportState',
  'transportResult',
  'showLoading',
  'applyTrackBundle',
  'applySecondaryLines',
  'applyAudioFrame',
  'setPlaybackState',
  'syncPlayhead',
  'adjustLatency',
  'toggleSettings',
  'openSettings',
  'setUpdateStatus',
]);

/** Default per-call timeout (ms) for Rust `wry` IPC promises. */
export const DEFAULT_IPC_TIMEOUT_MS = 10_000;

/** Extended timeout (ms) for interactive native file-picker dialogs. */
export const INTERACTIVE_IPC_TIMEOUT_MS = 300_000;

/** IPC methods that open blocking OS dialogs and must not fail after 10s. */
export const INTERACTIVE_IPC_METHODS = new Set(['font_import', 'ttml_import']);

let _nextIpcId = 1;
let _ipcTimeoutMs = DEFAULT_IPC_TIMEOUT_MS;
/**
 * @type {Map<number | string, {
 *   resolve: (value: unknown) => void,
 *   reject: (reason?: unknown) => void,
 *   timer: ReturnType<typeof setTimeout>
 * }>}
 */
const _pendingIpc = new Map();

/**
 * Detects which desktop host transport is currently active.
 * @returns {'rust' | 'pywebview' | 'none'}
 */
export function getHostBackend() {
  if (typeof window === 'undefined') return 'none';
  if (window.ipc && typeof window.ipc.postMessage === 'function') {
    return 'rust';
  }
  const api = window.pywebview && window.pywebview.api;
  if (api && typeof api === 'object') {
    return 'pywebview';
  }
  return 'none';
}

/**
 * Returns the live pywebview API bridge if available.
 * @returns {PyWebViewApi | null}
 */
export function getHostApi() {
  if (typeof window === 'undefined') return null;
  const api = window.pywebview && window.pywebview.api;
  return api && typeof api === 'object' ? api : null;
}

/**
 * Settles a pending Rust `wry` IPC call by request ID.
 * Safe to call with an unknown or already-settled ID.
 *
 * @param {number | string} id
 * @param {boolean} ok
 * @param {unknown} [payload]
 */
function resolveRustIpc(id, ok, payload) {
  const entry = _pendingIpc.get(id);
  if (!entry) return;
  _pendingIpc.delete(id);
  clearTimeout(entry.timer);
  if (ok) {
    entry.resolve(payload);
  } else {
    const err =
      payload instanceof Error
        ? payload
        : new Error(typeof payload === 'string' ? payload : JSON.stringify(payload ?? 'IPC error'));
    entry.reject(err);
  }
}

/**
 * Installs `window.__paprikaIpcResolve` on the target window object.
 * @param {Window} targetWindow
 */
export function installRustIpcResolver(targetWindow) {
  if (!targetWindow || typeof targetWindow !== 'object') return;
  /** @type {((id: string | number, ok: boolean, payload?: unknown) => void) & { __paprikaChained?: boolean } | undefined} */
  const existing = targetWindow.__paprikaIpcResolve;
  if (typeof existing === 'function' && existing.__paprikaChained) {
    return;
  }
  const previous = typeof existing === 'function' ? existing : null;
  /** @type {((id: string | number, ok: boolean, payload?: unknown) => void) & { __paprikaChained?: boolean }} */
  const chainedResolver = function (id, ok, payload) {
    if (_pendingIpc.has(id)) {
      resolveRustIpc(id, ok, payload);
      return;
    }
    if (previous) {
      previous(id, ok, payload);
      return;
    }
    resolveRustIpc(id, ok, payload);
  };
  chainedResolver.__paprikaChained = true;
  targetWindow.__paprikaIpcResolve = chainedResolver;
}

/**
 * Configures the per-call timeout for Rust `wry` IPC calls (ms).
 * Passing a non-positive or non-finite value resets to `DEFAULT_IPC_TIMEOUT_MS`.
 * @param {number} ms
 */
export function setIpcTimeoutMs(ms) {
  _ipcTimeoutMs = Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_IPC_TIMEOUT_MS;
}

/**
 * Returns the number of currently in-flight Rust `wry` IPC requests.
 * @returns {number}
 */
export function getPendingIpcCount() {
  return _pendingIpc.size;
}

if (typeof window !== 'undefined') {
  installRustIpcResolver(window);
}

/**
 * Safely invokes a host API method on either the Rust (`wry`) or Python
 * (`pywebview`) backend. Returns `undefined` when running with no host
 * (e.g. headless browser regression tests or Node tests).
 *
 * @template {keyof PyWebViewApi} K
 * @param {K} method
 * @param {...unknown} args
 * @returns {Promise<unknown> | unknown}
 */
export function callHost(method, ...args) {
  const backend = getHostBackend();
  if (backend === 'rust') {
    installRustIpcResolver(window);
    const id = _nextIpcId++;
    const timeoutMs = INTERACTIVE_IPC_METHODS.has(String(method))
      ? INTERACTIVE_IPC_TIMEOUT_MS
      : _ipcTimeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (_pendingIpc.delete(id)) {
          reject(new Error(`IPC timeout for "${String(method)}" after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      _pendingIpc.set(id, { resolve, reject, timer });
      try {
        window.ipc.postMessage(JSON.stringify({ id, method, args }));
      } catch (err) {
        if (_pendingIpc.delete(id)) {
          clearTimeout(timer);
          reject(err);
        }
      }
    });
  }
  if (backend === 'pywebview') {
    const api = getHostApi();
    const fn = api && api[method];
    if (typeof fn !== 'function') return undefined;
    return fn.apply(api, args);
  }
  return undefined;
}

/**
 * Verifies that every Python -> JS entrypoint expected by the desktop host is
 * registered on `window`. Useful for startup diagnostics and contract tests.
 *
 * @param {Record<string, unknown>} targetWindow
 * @returns {{ ok: boolean, missing: string[] }}
 */
export function verifyInboundContracts(targetWindow) {
  /** @type {string[]} */
  const missing = [];
  for (const name of HOST_IPC_ENTRYPOINTS) {
    if (typeof targetWindow[name] !== 'function') {
      missing.push(String(name));
    }
  }
  return { ok: missing.length === 0, missing };
}

/** Domain-grouped typed wrappers for outbound Python calls. */
export const ipc = {
  window: {
    minimize: () => callHost('minimize'),
    close: () => callHost('close'),
    beginDrag: () => callHost('begin_drag'),
    /** @param {boolean} enabled */
    setAlwaysOnTop: (enabled) => callHost('set_always_on_top', enabled),
    toggleFullscreen: () => callHost('toggle_fullscreen'),
    /** @param {boolean} enabled */
    setMiniMode: (enabled) => callHost('set_mini_mode', enabled),
    /** @param {number} alpha */
    setWindowAlpha: (alpha) => callHost('set_window_alpha', alpha),
    /** @param {boolean} enabled */
    setHoverFade: (enabled) => callHost('set_hover_fade', enabled),
    /** @param {boolean} enabled */
    setClickThrough: (enabled) => callHost('set_click_through', enabled),
    /** @param {number} w @param {number} h @param {string} dir */
    resizeWindow: (w, h, dir) => callHost('resize_window', w, h, dir),
    /** @param {number} w @param {number} h */
    saveWindowSize: (w, h) => callHost('save_window_size', w, h),
  },
  system: {
    getHotkeyBinding: () => callHost('get_hotkey_binding'),
    /** @param {string} url */
    openExternalUrl: (url) => callHost('open_external_url', url),
    clearLyricsCache: () => callHost('clear_lyrics_cache'),
    getStartWithWindows: () => callHost('get_start_with_windows'),
    /** @param {boolean} enabled */
    setStartWithWindows: (enabled) => callHost('set_start_with_windows', enabled),
    getUpdateStatus: () => callHost('get_update_status'),
    checkForUpdates: () => callHost('check_for_updates'),
  },
  transport: {
    togglePlayback: () => callHost('toggle_playback'),
    skipNext: () => callHost('skip_next'),
    skipPrevious: () => callHost('skip_previous'),
    /** @param {number} targetMs */
    seekPosition: (targetMs) => callHost('seek_position', targetMs),
    /** @param {string} trackKey @param {number} offsetMs */
    saveLatency: (trackKey, offsetMs) => callHost('save_latency', trackKey, offsetMs),
  },
  fonts: {
    list: () => callHost('font_list'),
    /** @param {string} file */
    data: (file) => callHost('font_data', file),
    /** @param {unknown} entries */
    adopt: (entries) => callHost('font_adopt', entries),
    import: () => callHost('font_import'),
    /** @param {string} file */
    remove: (file) => callHost('font_remove', file),
    /** @param {string} file */
    reveal: (file) => callHost('font_reveal', file),
  },
  ttml: {
    /** @param {...unknown} args */
    list: (...args) => callHost('ttml_list', ...args),
    import: () => callHost('ttml_import'),
    rescan: () => callHost('ttml_rescan'),
    /** @param {string} file */
    reveal: (file) => callHost('ttml_reveal', file),
    /** @param {...unknown} args */
    bind: (...args) => callHost('ttml_bind', ...args),
    /** @param {...unknown} args */
    setEnabled: (...args) => callHost('ttml_set_enabled', ...args),
    /** @param {...unknown} args */
    remove: (...args) => callHost('ttml_remove', ...args),
  },
  spicyKey: {
    get: () => callHost('get_spicy_api_key'),
    /** @param {string} key */
    set: (key) => callHost('set_spicy_api_key', key),
  },
  providers: {
    get: () => callHost('get_provider_settings'),
    /** @param {unknown} prefs @param {boolean} [clearCache] */
    set: (prefs, clearCache) => callHost('set_provider_settings', prefs, Boolean(clearCache)),
    reset: () => callHost('reset_provider_settings'),
  },
  profiles: {
    get: () => callHost('get_profiles'),
    /** @param {unknown} data */
    save: (data) => callHost('save_profiles', data),
    /** @param {string} sourceKey */
    lockSource: (sourceKey) => callHost('lock_source', sourceKey),
    unlockSource: () => callHost('unlock_source'),
  },
  audio: {
    /** @param {boolean} enabled */
    setReactive: (enabled) => callHost('set_audio_reactive', enabled),
    getStatus: () => callHost('get_audio_reactive_status'),
    /** @param {boolean} hidden */
    setWindowHidden: (hidden) => callHost('set_window_hidden', hidden),
  },
  customization: {
    getState: () => callHost('customization_get_state'),
    /** @param {unknown} state */
    saveState: (state) => callHost('customization_save_state', state),
    listPresets: () => callHost('customization_list_presets'),
    /** @param {string} presetId */
    applyPreset: (presetId) => callHost('customization_apply_preset', presetId),
    /** @param {string} name @param {unknown} state */
    savePreset: (name, state) => callHost('customization_save_preset', name, state),
    /** @param {string} presetId @param {string | undefined} name @param {unknown} state */
    updatePreset: (presetId, name, state) => callHost('customization_update_preset', presetId, name, state),
    /** @param {string} presetId */
    deletePreset: (presetId) => callHost('customization_delete_preset', presetId),
    /** @param {string} presetId */
    exportPreset: (presetId) => callHost('customization_export_preset', presetId),
    /** @param {string} jsonStr */
    importPreset: (jsonStr) => callHost('customization_import_preset', jsonStr),
  },
};
