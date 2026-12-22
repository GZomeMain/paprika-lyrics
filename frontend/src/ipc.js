// @ts-check
/**
 * Single typed IPC boundary between the WebView2 frontend and the Python host
 * (`paprika_app.py`, `core/smtc.py`, `core/simpmusic_bridge.py`).
 *
 * Every outbound call goes through `callHost(method, ...args)` and every inbound
 * Python -> JS entrypoint name is declared verbatim in `HOST_IPC_ENTRYPOINTS`.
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
 * Safely invokes a host Python API method. Returns `undefined` when running
 * outside pywebview (e.g. headless browser regression tests or Node tests).
 *
 * @template {keyof PyWebViewApi} K
 * @param {K} method
 * @param {...unknown} args
 * @returns {Promise<unknown> | unknown}
 */
export function callHost(method, ...args) {
  const api = getHostApi();
  const fn = api && api[method];
  if (typeof fn !== 'function') return undefined;
  return fn.apply(api, args);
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
