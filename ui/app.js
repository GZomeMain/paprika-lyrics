(() => {
  // frontend/src/ipc.js
  var HOST_IPC_ENTRYPOINTS = Object.freeze([
    "setAlwaysOnTop",
    "setHoverFadeInside",
    "setClickThrough",
    "setCoverArt",
    "setTrackDuration",
    "setTransportState",
    "transportResult",
    "showLoading",
    "applyTrackBundle",
    "applySecondaryLines",
    "applyAudioFrame",
    "setPlaybackState",
    "syncPlayhead",
    "adjustLatency",
    "toggleSettings",
    "openSettings",
    "setUpdateStatus"
  ]);
  var DEFAULT_IPC_TIMEOUT_MS = 1e4;
  var INTERACTIVE_IPC_TIMEOUT_MS = 3e5;
  var INTERACTIVE_IPC_METHODS = /* @__PURE__ */ new Set(["font_import", "ttml_import"]);
  var _nextIpcId = 1;
  var _ipcTimeoutMs = DEFAULT_IPC_TIMEOUT_MS;
  var _pendingIpc = /* @__PURE__ */ new Map();
  function getHostBackend() {
    if (typeof window === "undefined") return "none";
    if (window.ipc && typeof window.ipc.postMessage === "function") {
      return "rust";
    }
    const api = window.pywebview && window.pywebview.api;
    if (api && typeof api === "object") {
      return "pywebview";
    }
    return "none";
  }
  function getHostApi() {
    if (typeof window === "undefined") return null;
    const api = window.pywebview && window.pywebview.api;
    return api && typeof api === "object" ? api : null;
  }
  function resolveRustIpc(id, ok, payload) {
    const entry = _pendingIpc.get(id);
    if (!entry) return;
    _pendingIpc.delete(id);
    clearTimeout(entry.timer);
    if (ok) {
      entry.resolve(payload);
    } else {
      const err = payload instanceof Error ? payload : new Error(typeof payload === "string" ? payload : JSON.stringify(payload ?? "IPC error"));
      entry.reject(err);
    }
  }
  function installRustIpcResolver(targetWindow) {
    if (!targetWindow || typeof targetWindow !== "object") return;
    const existing = targetWindow.__paprikaIpcResolve;
    if (typeof existing === "function" && existing.__paprikaChained) {
      return;
    }
    const previous = typeof existing === "function" ? existing : null;
    const chainedResolver = function(id, ok, payload) {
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
  if (typeof window !== "undefined") {
    installRustIpcResolver(window);
  }
  function callHost(method, ...args) {
    const backend = getHostBackend();
    if (backend === "rust") {
      installRustIpcResolver(window);
      const id = _nextIpcId++;
      const timeoutMs = INTERACTIVE_IPC_METHODS.has(String(method)) ? INTERACTIVE_IPC_TIMEOUT_MS : _ipcTimeoutMs;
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
    if (backend === "pywebview") {
      const api = getHostApi();
      const fn = api && api[method];
      if (typeof fn !== "function") return void 0;
      return fn.apply(api, args);
    }
    return void 0;
  }
  function verifyInboundContracts(targetWindow) {
    const missing = [];
    for (const name of HOST_IPC_ENTRYPOINTS) {
      if (typeof targetWindow[name] !== "function") {
        missing.push(String(name));
      }
    }
    return { ok: missing.length === 0, missing };
  }
  var ipc = {
    window: {
      minimize: () => callHost("minimize"),
      close: () => callHost("close"),
      beginDrag: () => callHost("begin_drag"),
      /** @param {boolean} enabled */
      setAlwaysOnTop: (enabled) => callHost("set_always_on_top", enabled),
      toggleFullscreen: () => callHost("toggle_fullscreen"),
      /** @param {boolean} enabled */
      setMiniMode: (enabled) => callHost("set_mini_mode", enabled),
      /** @param {number} alpha */
      setWindowAlpha: (alpha) => callHost("set_window_alpha", alpha),
      /** @param {boolean} enabled */
      setHoverFade: (enabled) => callHost("set_hover_fade", enabled),
      /** @param {boolean} enabled */
      setClickThrough: (enabled) => callHost("set_click_through", enabled),
      /** @param {number} w @param {number} h @param {string} dir */
      resizeWindow: (w, h, dir) => callHost("resize_window", w, h, dir),
      /** @param {number} w @param {number} h */
      saveWindowSize: (w, h) => callHost("save_window_size", w, h)
    },
    system: {
      getHotkeyBinding: () => callHost("get_hotkey_binding"),
      /** @param {string} url */
      openExternalUrl: (url) => callHost("open_external_url", url),
      clearLyricsCache: () => callHost("clear_lyrics_cache"),
      getStartWithWindows: () => callHost("get_start_with_windows"),
      /** @param {boolean} enabled */
      setStartWithWindows: (enabled) => callHost("set_start_with_windows", enabled),
      getUpdateStatus: () => callHost("get_update_status"),
      checkForUpdates: () => callHost("check_for_updates")
    },
    transport: {
      togglePlayback: () => callHost("toggle_playback"),
      skipNext: () => callHost("skip_next"),
      skipPrevious: () => callHost("skip_previous"),
      /** @param {number} targetMs */
      seekPosition: (targetMs) => callHost("seek_position", targetMs),
      /** @param {string} trackKey @param {number} offsetMs */
      saveLatency: (trackKey, offsetMs) => callHost("save_latency", trackKey, offsetMs)
    },
    fonts: {
      list: () => callHost("font_list"),
      /** @param {string} file */
      data: (file) => callHost("font_data", file),
      /** @param {unknown} entries */
      adopt: (entries) => callHost("font_adopt", entries),
      import: () => callHost("font_import"),
      /** @param {string} file */
      remove: (file) => callHost("font_remove", file),
      /** @param {string} file */
      reveal: (file) => callHost("font_reveal", file)
    },
    ttml: {
      /** @param {...unknown} args */
      list: (...args) => callHost("ttml_list", ...args),
      import: () => callHost("ttml_import"),
      rescan: () => callHost("ttml_rescan"),
      /** @param {string} file */
      reveal: (file) => callHost("ttml_reveal", file),
      /** @param {...unknown} args */
      bind: (...args) => callHost("ttml_bind", ...args),
      /** @param {...unknown} args */
      setEnabled: (...args) => callHost("ttml_set_enabled", ...args),
      /** @param {...unknown} args */
      remove: (...args) => callHost("ttml_remove", ...args)
    },
    spicyKey: {
      get: () => callHost("get_spicy_api_key"),
      /** @param {string} key */
      set: (key) => callHost("set_spicy_api_key", key)
    },
    providers: {
      get: () => callHost("get_provider_settings"),
      /** @param {unknown} prefs @param {boolean} [clearCache] */
      set: (prefs, clearCache) => callHost("set_provider_settings", prefs, Boolean(clearCache)),
      reset: () => callHost("reset_provider_settings")
    },
    profiles: {
      get: () => callHost("get_profiles"),
      /** @param {unknown} data */
      save: (data) => callHost("save_profiles", data),
      /** @param {string} sourceKey */
      lockSource: (sourceKey) => callHost("lock_source", sourceKey),
      unlockSource: () => callHost("unlock_source")
    },
    audio: {
      /** @param {boolean} enabled */
      setReactive: (enabled) => callHost("set_audio_reactive", enabled),
      getStatus: () => callHost("get_audio_reactive_status"),
      /** @param {boolean} hidden */
      setWindowHidden: (hidden) => callHost("set_window_hidden", hidden)
    },
    customization: {
      getState: () => callHost("customization_get_state"),
      /** @param {unknown} state */
      saveState: (state) => callHost("customization_save_state", state),
      listPresets: () => callHost("customization_list_presets"),
      /** @param {string} presetId */
      applyPreset: (presetId) => callHost("customization_apply_preset", presetId),
      /** @param {string} name @param {unknown} state */
      savePreset: (name, state) => callHost("customization_save_preset", name, state),
      /** @param {string} presetId @param {string | undefined} name @param {unknown} state */
      updatePreset: (presetId, name, state) => callHost("customization_update_preset", presetId, name, state),
      /** @param {string} presetId */
      deletePreset: (presetId) => callHost("customization_delete_preset", presetId),
      /** @param {string} presetId */
      exportPreset: (presetId) => callHost("customization_export_preset", presetId),
      /** @param {string} jsonStr */
      importPreset: (jsonStr) => callHost("customization_import_preset", jsonStr)
    }
  };

  // frontend/src/settings-store.js
  var LEGACY_SETTINGS_PREFIX = "sl_";
  var UNIFIED_SCHEMA_VERSION = 2;
  var SettingsStore = {
    /**
     * @param {string} key
     * @param {string} fallback
     * @returns {string}
     */
    get(key, fallback) {
      try {
        const v = localStorage.getItem(LEGACY_SETTINGS_PREFIX + key);
        return v === null ? fallback : v;
      } catch (_) {
        return fallback;
      }
    },
    /**
     * @param {string} key
     * @param {string | number | boolean} value
     */
    set(key, value) {
      try {
        localStorage.setItem(LEGACY_SETTINGS_PREFIX + key, String(value));
      } catch (_) {
      }
    },
    /**
     * @param {string} key
     */
    remove(key) {
      try {
        localStorage.removeItem(LEGACY_SETTINGS_PREFIX + key);
      } catch (_) {
      }
    }
  };
  function resolveEffectiveBgBlur(legacyBlurPx, customBlurPx, hasExplicitCustomOverride) {
    if (hasExplicitCustomOverride && typeof customBlurPx === "number" && Number.isFinite(customBlurPx)) {
      return Math.max(0, Math.min(100, customBlurPx));
    }
    return Math.max(0, Math.min(60, Number.isFinite(legacyBlurPx) ? legacyBlurPx : 14));
  }
  function scrimDimToBrightness(customScrimDim) {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(customScrimDim) ? customScrimDim : 0));
    return Math.max(0.2, Math.min(1, 1 - clamped));
  }
  function repairDoubleScaledFontSize(legacyFontSizePx, customFontScale) {
    const px = Number.isFinite(legacyFontSizePx) ? Math.max(18, Math.min(60, legacyFontSizePx)) : 30;
    const scale = Number.isFinite(customFontScale) ? customFontScale : 1;
    if (px !== 30 && Math.abs(scale - px / 30) < 0.01) {
      return { legacyFontSizePx: px, customFontScale: 1, repaired: true };
    }
    return { legacyFontSizePx: px, customFontScale: scale, repaired: false };
  }
  function resolveLyricAlignment(legacyAlign, customAlign, hasExplicitCustomOverride) {
    const valid = (v) => v === "left" || v === "center" || v === "right";
    if (hasExplicitCustomOverride && valid(customAlign)) return (
      /** @type {'left' | 'center' | 'right'} */
      customAlign
    );
    if (valid(legacyAlign)) return (
      /** @type {'left' | 'center' | 'right'} */
      legacyAlign
    );
    return "left";
  }

  // frontend/src/ui-motion.js
  function prefersReducedMotion() {
    if (typeof document !== "undefined") {
      if (document.body && document.body.classList && document.body.classList.contains("reduce-motion")) return true;
      if (document.documentElement && document.documentElement.classList && document.documentElement.classList.contains("reduce-motion")) return true;
    }
    try {
      return !!(typeof window !== "undefined" && window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
    } catch (_) {
      return false;
    }
  }
  function createSpring(initial, stiffness, damping, epsilon = 2e-3) {
    return {
      x: initial,
      v: 0,
      target: initial,
      k: stiffness,
      c: damping,
      eps: epsilon
    };
  }
  function stepSpring(s, dt) {
    const steps = dt > 0.014 ? 2 : 1;
    const h = dt / steps;
    for (let i = 0; i < steps; i++) {
      const acc = -s.k * (s.x - s.target) - s.c * s.v;
      s.v += acc * h;
      s.x += s.v * h;
    }
    if (Math.abs(s.x - s.target) < s.eps && Math.abs(s.v) < s.eps * 12) {
      s.x = s.target;
      s.v = 0;
      return false;
    }
    return true;
  }
  var UIMotion = {
    createSpring,
    stepSpring,
    prefersReducedMotion
  };

  // frontend/src/backdrop-mesh.js
  var MESH_SIZE = 128;
  var FRAME_INTERVAL_MS = 41;
  var CROSSFADE_DURATION_MS = 1200;
  var DEFAULT_BASE = [14, 15, 22];
  var DEFAULT_BLOBS = [
    [36, 42, 68],
    [54, 34, 62],
    [28, 52, 66],
    [44, 38, 54]
  ];
  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }
  function rgbToHsl(r, g, b) {
    const rn = r / 255;
    const gn = g / 255;
    const bn = b / 255;
    const max = Math.max(rn, gn, bn);
    const min = Math.min(rn, gn, bn);
    const l = (max + min) * 0.5;
    const d = max - min;
    if (d < 1e-6) return [0, 0, l];
    const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    let h = 0;
    if (max === rn) {
      h = (gn - bn) / d + (gn < bn ? 6 : 0);
    } else if (max === gn) {
      h = (bn - rn) / d + 2;
    } else {
      h = (rn - gn) / d + 4;
    }
    return [h / 6, s, l];
  }
  function hslToRgb(h, s, l) {
    if (s <= 1e-6) {
      const v = Math.round(clamp(l, 0, 1) * 255);
      return [v, v, v];
    }
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    const hue2rgb = (t) => {
      let tt = t;
      if (tt < 0) tt += 1;
      if (tt > 1) tt -= 1;
      if (tt < 1 / 6) return p + (q - p) * 6 * tt;
      if (tt < 1 / 2) return q;
      if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
      return p;
    };
    return [
      Math.round(clamp(hue2rgb(h + 1 / 3), 0, 1) * 255),
      Math.round(clamp(hue2rgb(h), 0, 1) * 255),
      Math.round(clamp(hue2rgb(h - 1 / 3), 0, 1) * 255)
    ];
  }
  function extractMeshPalette(pixelData, width, height) {
    if (!pixelData || pixelData.length < 4 || width <= 0 || height <= 0) {
      return {
        base: [DEFAULT_BASE[0], DEFAULT_BASE[1], DEFAULT_BASE[2]],
        blobs: [
          [DEFAULT_BLOBS[0][0], DEFAULT_BLOBS[0][1], DEFAULT_BLOBS[0][2]],
          [DEFAULT_BLOBS[1][0], DEFAULT_BLOBS[1][1], DEFAULT_BLOBS[1][2]],
          [DEFAULT_BLOBS[2][0], DEFAULT_BLOBS[2][1], DEFAULT_BLOBS[2][2]],
          [DEFAULT_BLOBS[3][0], DEFAULT_BLOBS[3][1], DEFAULT_BLOBS[3][2]]
        ],
        accent: [DEFAULT_BLOBS[0][0], DEFAULT_BLOBS[0][1], DEFAULT_BLOBS[0][2]]
      };
    }
    const w = width | 0;
    const h = height | 0;
    const halfW = w * 0.5;
    const halfH = h * 0.5;
    const qSumR = [0, 0, 0, 0];
    const qSumG = [0, 0, 0, 0];
    const qSumB = [0, 0, 0, 0];
    const qWeight = [0, 0, 0, 0];
    const qFallbackR = [0, 0, 0, 0];
    const qFallbackG = [0, 0, 0, 0];
    const qFallbackB = [0, 0, 0, 0];
    const qFallbackCount = [0, 0, 0, 0];
    let totalR = 0;
    let totalG = 0;
    let totalB = 0;
    let totalSat = 0;
    let totalCount = 0;
    const totalPixels = w * h;
    const stride = totalPixels > 2048 ? Math.max(1, Math.floor(Math.sqrt(totalPixels / 1024))) : 1;
    for (let y = 0; y < h; y += stride) {
      const qy = y < halfH ? 0 : 2;
      for (let x = 0; x < w; x += stride) {
        const idx = (y * w + x) * 4;
        if (idx + 3 >= pixelData.length) continue;
        const a = pixelData[idx + 3];
        if (a < 100) continue;
        const r = pixelData[idx];
        const g = pixelData[idx + 1];
        const b = pixelData[idx + 2];
        const max = r > g ? r > b ? r : b : g > b ? g : b;
        const min = r < g ? r < b ? r : b : g < b ? g : b;
        const chroma = (max - min) / 255;
        const lum = (max + min) / 510;
        const sat = max > 0 ? (max - min) / max : 0;
        const q = qy + (x < halfW ? 0 : 1);
        qFallbackR[q] += r;
        qFallbackG[q] += g;
        qFallbackB[q] += b;
        qFallbackCount[q]++;
        const lumWeight = lum > 0.9 ? 0.18 : lum < 0.08 ? 0.22 : 1;
        const weight = (0.12 + chroma * 3.2 + sat * 1.4) * lumWeight;
        qSumR[q] += r * weight;
        qSumG[q] += g * weight;
        qSumB[q] += b * weight;
        qWeight[q] += weight;
        totalR += r;
        totalG += g;
        totalB += b;
        totalSat += chroma;
        totalCount++;
      }
    }
    if (totalCount === 0) {
      return {
        base: [DEFAULT_BASE[0], DEFAULT_BASE[1], DEFAULT_BASE[2]],
        blobs: [
          [DEFAULT_BLOBS[0][0], DEFAULT_BLOBS[0][1], DEFAULT_BLOBS[0][2]],
          [DEFAULT_BLOBS[1][0], DEFAULT_BLOBS[1][1], DEFAULT_BLOBS[1][2]],
          [DEFAULT_BLOBS[2][0], DEFAULT_BLOBS[2][1], DEFAULT_BLOBS[2][2]],
          [DEFAULT_BLOBS[3][0], DEFAULT_BLOBS[3][1], DEFAULT_BLOBS[3][2]]
        ],
        accent: [DEFAULT_BLOBS[0][0], DEFAULT_BLOBS[0][1], DEFAULT_BLOBS[0][2]]
      };
    }
    const avgR = totalR / totalCount;
    const avgG = totalG / totalCount;
    const avgB = totalB / totalCount;
    const avgChroma = totalSat / totalCount;
    const isMonochrome = avgChroma < 0.09;
    const [baseH, baseS, baseL] = rgbToHsl(avgR, avgG, avgB);
    const clampedBaseS = isMonochrome ? Math.min(baseS, 0.08) : clamp(baseS * 0.85, 0.18, 0.55);
    const clampedBaseL = clamp(baseL * 0.24 + 0.05, 0.06, 0.13);
    const base = hslToRgb(baseH, clampedBaseS, clampedBaseL);
    const blobs = [
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0]
    ];
    const monoOffsets = [0, 0.05, -0.04, 0.03];
    for (let q = 0; q < 4; q++) {
      let rawR = avgR;
      let rawG = avgG;
      let rawB = avgB;
      if (qWeight[q] > 0) {
        rawR = qSumR[q] / qWeight[q];
        rawG = qSumG[q] / qWeight[q];
        rawB = qSumB[q] / qWeight[q];
      } else if (qFallbackCount[q] > 0) {
        rawR = qFallbackR[q] / qFallbackCount[q];
        rawG = qFallbackG[q] / qFallbackCount[q];
        rawB = qFallbackB[q] / qFallbackCount[q];
      }
      const [hVal, sVal, lVal] = rgbToHsl(rawR, rawG, rawB);
      let outS = sVal;
      let outL = lVal;
      if (isMonochrome) {
        outS = clamp(sVal * 0.5, 0, 0.1);
        outL = clamp(lVal * 0.3 + 0.16 + monoOffsets[q], 0.18, 0.44);
      } else {
        outS = clamp(sVal * 1.35, 0.28, 0.9);
        outL = clamp(lVal * 0.56 + 0.14, 0.2, 0.58);
      }
      blobs[q] = hslToRgb(hVal, outS, outL);
    }
    return { base, blobs, accent: pickAccentColor(blobs) };
  }
  function pickAccentColor(blobs) {
    if (!blobs || !blobs.length) return [185, 205, 255];
    let best = blobs[0];
    let bestScore = -1;
    for (let i = 0; i < blobs.length; i++) {
      const c = blobs[i];
      if (!c) continue;
      const [, s, l] = rgbToHsl(c[0], c[1], c[2]);
      const score = s * 1.4 + l * 0.65;
      if (score > bestScore) {
        bestScore = score;
        best = c;
      }
    }
    return [best[0], best[1], best[2]];
  }
  function createBackdropMeshRenderer(canvas) {
    if (canvas) {
      if (canvas.width !== MESH_SIZE) canvas.width = MESH_SIZE;
      if (canvas.height !== MESH_SIZE) canvas.height = MESH_SIZE;
    }
    const ctx = canvas && typeof canvas.getContext === "function" ? canvas.getContext("2d", { alpha: false }) : null;
    const startRgb = new Float32Array(15);
    const currentRgb = new Float32Array(15);
    const targetRgb = new Float32Array(15);
    const writePaletteInto = (arr, palette) => {
      const b = palette && palette.base || DEFAULT_BASE;
      arr[0] = b[0];
      arr[1] = b[1];
      arr[2] = b[2];
      const bl = palette && palette.blobs || DEFAULT_BLOBS;
      for (let i = 0; i < 4; i++) {
        const c = bl[i] || DEFAULT_BLOBS[i];
        const o = 3 + i * 3;
        arr[o] = c[0];
        arr[o + 1] = c[1];
        arr[o + 2] = c[2];
      }
    };
    writePaletteInto(startRgb, { base: DEFAULT_BASE, blobs: DEFAULT_BLOBS });
    writePaletteInto(currentRgb, { base: DEFAULT_BASE, blobs: DEFAULT_BLOBS });
    writePaletteInto(targetRgb, { base: DEFAULT_BASE, blobs: DEFAULT_BLOBS });
    const cachedIntRgb = new Int16Array(15);
    cachedIntRgb.fill(-1);
    const cachedSolid = new Array(5).fill("");
    const cachedFadeIn = new Array(5).fill("");
    const cachedFadeMid = new Array(5).fill("");
    const cachedFadeOut = new Array(5).fill("");
    let lastContrastKey = -1;
    const blobConfigs = [
      { colorIdx: 1, baseX: 0.24, baseY: 0.26, ampX: 0.22, ampY: 0.18, fx: 0.27, fy: 0.19, px: 0, py: 0.8, radius: 0.78, alpha: 0.86 },
      { colorIdx: 2, baseX: 0.76, baseY: 0.24, ampX: 0.2, ampY: 0.22, fx: 0.21, fy: 0.31, px: 1.7, py: 0.2, radius: 0.74, alpha: 0.8 },
      { colorIdx: 3, baseX: 0.26, baseY: 0.78, ampX: 0.24, ampY: 0.16, fx: 0.18, fy: 0.29, px: 3.1, py: 2, radius: 0.8, alpha: 0.78 },
      { colorIdx: 4, baseX: 0.76, baseY: 0.76, ampX: 0.22, ampY: 0.2, fx: 0.25, fy: 0.17, px: 4.5, py: 1.3, radius: 0.76, alpha: 0.82 },
      { colorIdx: 2, baseX: 0.5, baseY: 0.5, ampX: 0.2, ampY: 0.16, fx: 0.15, fy: 0.23, px: 2.3, py: 3.8, radius: 0.64, alpha: 0.42 }
    ];
    let phase = 0;
    let fadeElapsedMs = CROSSFADE_DURATION_MS;
    let accumMs = FRAME_INTERVAL_MS;
    let needsStaticDraw = true;
    let disposed = false;
    const lastRenderState = {
      phase: 0,
      baseColor: "",
      radiusScale: 1,
      warpActive: false,
      posterizeBands: 0,
      stopCount: 3,
      contrast: 1,
      blur: 14
    };
    const computePosterizeBands = (posterizePct, posterizeStyle2) => {
      const p = clamp(posterizePct || 0, 0, 100);
      if (p <= 0) return 0;
      const t = p / 100;
      if (posterizeStyle2 === "graphic") {
        return Math.max(3, Math.round(5 - t * 2));
      }
      if (posterizeStyle2 === "pop") {
        return Math.max(3, Math.round(6 - t * 2.5));
      }
      return Math.max(3, Math.round(8 - t * 4));
    };
    const refreshColorCache = (contrast) => {
      const c = clamp(contrast === void 0 ? 1 : contrast, 0.5, 2);
      const contrastKey = Math.round(c * 100);
      const contrastChanged = contrastKey !== lastContrastKey;
      if (contrastChanged) lastContrastKey = contrastKey;
      for (let slot = 0; slot < 5; slot++) {
        const o = slot * 3;
        const r = Math.round(clamp(128 + (currentRgb[o] - 128) * c, 0, 255));
        const g = Math.round(clamp(128 + (currentRgb[o + 1] - 128) * c, 0, 255));
        const b = Math.round(clamp(128 + (currentRgb[o + 2] - 128) * c, 0, 255));
        if (contrastChanged || cachedIntRgb[o] !== r || cachedIntRgb[o + 1] !== g || cachedIntRgb[o + 2] !== b) {
          cachedIntRgb[o] = r;
          cachedIntRgb[o + 1] = g;
          cachedIntRgb[o + 2] = b;
          cachedSolid[slot] = `rgb(${r},${g},${b})`;
          cachedFadeIn[slot] = `rgba(${r},${g},${b},1)`;
          cachedFadeMid[slot] = `rgba(${r},${g},${b},0.46)`;
          cachedFadeOut[slot] = `rgba(${r},${g},${b},0)`;
        }
      }
    };
    const renderFrame = (beatEnergy, beatWarp, blurPx, contrast, posterizePct, posterizeStyle2) => {
      if (!ctx || disposed) return;
      const cVal = clamp(contrast === void 0 ? 1 : contrast, 0.5, 2);
      const blurVal = clamp(blurPx === void 0 ? 14 : blurPx, 0, 60);
      const warpAmt = clamp(beatWarp || 0, 0, 1);
      const beatBoost = clamp(beatEnergy || 0, 0, 1);
      refreshColorCache(cVal);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
      ctx.fillStyle = cachedSolid[0];
      ctx.fillRect(0, 0, MESH_SIZE, MESH_SIZE);
      const softness = 0.55 + blurVal / 60 * 0.75;
      const radiusScale = softness * (1 + beatBoost * 0.18);
      const alphaBoost = 1 + beatBoost * 0.14;
      const bands = computePosterizeBands(posterizePct || 0, posterizeStyle2 || "off");
      const isGraphic = posterizeStyle2 === "graphic";
      const isPop = posterizeStyle2 === "pop";
      const useWarp = warpAmt > 5e-3 && typeof ctx.save === "function" && typeof ctx.restore === "function";
      const midStop = 0.45 - warpAmt * 0.11;
      const beatKickAmp = beatBoost * 0.09 * MESH_SIZE;
      let lastStops = 3;
      for (let i = 0; i < blobConfigs.length; i++) {
        const cfg = blobConfigs[i];
        const kickAng = phase * 0.9 + i * 1.57;
        const cx = (cfg.baseX + Math.sin(phase * cfg.fx + cfg.px) * cfg.ampX) * MESH_SIZE + Math.cos(kickAng) * beatKickAmp;
        const cy = (cfg.baseY + Math.cos(phase * cfg.fy + cfg.py) * cfg.ampY) * MESH_SIZE + Math.sin(kickAng) * beatKickAmp;
        const rad = cfg.radius * radiusScale * MESH_SIZE;
        if (useWarp) {
          const wWave = Math.sin(phase * 1.85 + i * 1.35) * 0.28 + beatBoost * 0.42;
          const w = clamp(wWave * warpAmt, -0.55, 0.75);
          const sx = 1 + w;
          const sy = Math.max(0.45, 1 - w * 0.65);
          const rot = (Math.cos(phase * 1.35 + i * 1.1) * 0.35 + beatBoost * 0.25 * (i % 2 === 0 ? 1 : -1)) * warpAmt;
          ctx.save();
          if (typeof ctx.translate === "function") ctx.translate(cx, cy);
          if (typeof ctx.rotate === "function") ctx.rotate(rot);
          if (typeof ctx.scale === "function") ctx.scale(sx, sy);
          if (typeof ctx.translate === "function") ctx.translate(-cx, -cy);
        }
        const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, rad);
        if (bands > 0) {
          const inv = 1 / bands;
          const edgeTight = isGraphic ? 0.012 : isPop ? 0.025 : 0.045;
          let stopCount = 0;
          for (let bIdx = 0; bIdx < bands; bIdx++) {
            const inner = bIdx * inv;
            const outer = Math.min(1, (bIdx + 1) * inv - edgeTight);
            const col = bIdx === 0 ? cachedFadeIn[cfg.colorIdx] : bIdx === bands - 1 ? cachedFadeOut[cfg.colorIdx] : cachedFadeMid[cfg.colorIdx];
            grad.addColorStop(inner, col);
            stopCount++;
            if (outer > inner) {
              grad.addColorStop(outer, col);
              stopCount++;
            }
          }
          grad.addColorStop(1, cachedFadeOut[cfg.colorIdx]);
          lastStops = stopCount + 1;
        } else {
          grad.addColorStop(0, cachedFadeIn[cfg.colorIdx]);
          grad.addColorStop(midStop, cachedFadeMid[cfg.colorIdx]);
          grad.addColorStop(1, cachedFadeOut[cfg.colorIdx]);
          lastStops = 3;
        }
        ctx.globalAlpha = Math.min(1, cfg.alpha * alphaBoost);
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, MESH_SIZE, MESH_SIZE);
        if (useWarp) {
          ctx.restore();
        }
      }
      ctx.globalAlpha = 1;
      lastRenderState.phase = phase;
      lastRenderState.baseColor = cachedSolid[0];
      lastRenderState.radiusScale = radiusScale;
      lastRenderState.warpActive = useWarp;
      lastRenderState.posterizeBands = bands;
      lastRenderState.stopCount = lastStops;
      lastRenderState.contrast = cVal;
      lastRenderState.blur = blurVal;
    };
    const advanceCrossfade = (dtMs) => {
      if (fadeElapsedMs >= CROSSFADE_DURATION_MS) return true;
      fadeElapsedMs += Math.max(0, dtMs);
      if (fadeElapsedMs >= CROSSFADE_DURATION_MS) {
        fadeElapsedMs = CROSSFADE_DURATION_MS;
        for (let i = 0; i < 15; i++) currentRgb[i] = targetRgb[i];
        return true;
      }
      const u = fadeElapsedMs / CROSSFADE_DURATION_MS;
      const t = u * u * (3 - 2 * u);
      for (let i = 0; i < 15; i++) {
        currentRgb[i] = startRgb[i] + (targetRgb[i] - startRgb[i]) * t;
      }
      return false;
    };
    return {
      /**
       * Smoothly transitions toward a new 5-color mesh palette in place (1.2s).
       * @param {{ base: [number, number, number], blobs: [number, number, number][] }} palette
       * @param {{ immediate?: boolean }} [opts]
       */
      setPalette(palette, opts) {
        if (disposed || !palette) return;
        for (let i = 0; i < 15; i++) startRgb[i] = currentRgb[i];
        writePaletteInto(targetRgb, palette);
        if (opts && opts.immediate) {
          for (let i = 0; i < 15; i++) currentRgb[i] = targetRgb[i];
          fadeElapsedMs = CROSSFADE_DURATION_MS;
        } else {
          fadeElapsedMs = 0;
        }
        accumMs = FRAME_INTERVAL_MS;
        needsStaticDraw = true;
      },
      /**
       * Marks the mesh dirty so the next `step()` redraws immediately even while
       * paused or under `reducedMotion`, then parks again.
       */
      markDirty() {
        if (disposed) return;
        needsStaticDraw = true;
        accumMs = FRAME_INTERVAL_MS;
      },
      /**
       * Resets palette back to the dark neutral fallback.
       */
      reset() {
        this.setPalette({ base: DEFAULT_BASE, blobs: DEFAULT_BLOBS });
      },
      /**
       * Advances simulation & redraws at most every FRAME_INTERVAL_MS (41ms ≈ 24fps).
       * Returns `{ drew, settled }` so callers can idle-park cleanly.
       *
       * @param {number} deltaMs
       * @param {{
       *   isPlaying?: boolean,
       *   reducedMotion?: boolean,
       *   hidden?: boolean,
       *   enabled?: boolean,
       *   beatEnergy?: number,
       *   bgSpeed?: number,
       *   beatWarp?: number,
       *   blur?: number,
       *   contrast?: number,
       *   posterize?: number,
       *   posterizeStyle?: string,
       * }} [opts]
       * @returns {{ drew: boolean, settled: boolean }}
       */
      step(deltaMs, opts) {
        if (disposed) return { drew: false, settled: true };
        const o = opts || {};
        const enabled = o.enabled !== false;
        const hidden = Boolean(o.hidden);
        if (!enabled || hidden) {
          return { drew: false, settled: true };
        }
        const reduced = Boolean(o.reducedMotion);
        if (reduced) {
          if (!needsStaticDraw) {
            return { drew: false, settled: true };
          }
          for (let i = 0; i < 15; i++) currentRgb[i] = targetRgb[i];
          fadeElapsedMs = CROSSFADE_DURATION_MS;
          needsStaticDraw = false;
          accumMs = 0;
          renderFrame(0, 0, o.blur, o.contrast, o.posterize, o.posterizeStyle);
          return { drew: true, settled: true };
        }
        const isPlaying2 = Boolean(o.isPlaying);
        const dt = Math.max(0, Math.min(250, deltaMs || 0));
        const wasFading = fadeElapsedMs < CROSSFADE_DURATION_MS;
        if (!isPlaying2 && !wasFading && !needsStaticDraw) {
          return { drew: false, settled: true };
        }
        accumMs += dt;
        if (accumMs < FRAME_INTERVAL_MS && !needsStaticDraw) {
          const stillActive = isPlaying2 || wasFading;
          return { drew: false, settled: !stillActive };
        }
        const stepMs = accumMs > 0 ? Math.min(250, accumMs) : FRAME_INTERVAL_MS;
        accumMs = 0;
        needsStaticDraw = false;
        const speedMult = o.bgSpeed === void 0 ? 1 : clamp(o.bgSpeed, 0, 2);
        const beatBoost = isPlaying2 ? clamp(o.beatEnergy || 0, 0, 1) : 0;
        const warpAmt = isPlaying2 ? clamp(o.beatWarp || 0, 0, 1) : 0;
        const effectiveSpeed = speedMult + beatBoost * 2.4 + warpAmt * 0.85;
        if (isPlaying2 && effectiveSpeed > 0) {
          phase += stepMs * 1e-3 * effectiveSpeed;
        }
        const fadeDone = advanceCrossfade(stepMs);
        renderFrame(
          beatBoost,
          warpAmt,
          o.blur,
          o.contrast,
          o.posterize,
          o.posterizeStyle
        );
        const settled = !isPlaying2 && fadeDone;
        return { drew: true, settled };
      },
      /**
       * Clears the canvas backing store.
       */
      clear() {
        if (!ctx || disposed) return;
        ctx.globalAlpha = 1;
        ctx.fillStyle = `rgb(${DEFAULT_BASE[0]},${DEFAULT_BASE[1]},${DEFAULT_BASE[2]})`;
        ctx.fillRect(0, 0, MESH_SIZE, MESH_SIZE);
      },
      /**
       * Releases resources when permanently tearing down.
       */
      dispose() {
        disposed = true;
        if (canvas) {
          canvas.width = 0;
          canvas.height = 0;
        }
      },
      /** Exposed for tests / diagnostics. */
      getPhase() {
        return phase;
      },
      getFadeProgress() {
        return Math.min(1, fadeElapsedMs / CROSSFADE_DURATION_MS);
      },
      getLastRenderState() {
        return lastRenderState;
      }
    };
  }
  var BackdropMesh = {
    MESH_SIZE,
    FRAME_INTERVAL_MS,
    CROSSFADE_DURATION_MS,
    extractMeshPalette,
    createBackdropMeshRenderer
  };

  // frontend/src/playback-clock.js
  var SEEK_GUARD_MS = 900;
  var SYNC_IGNORE_MS = 50;
  var SYNC_SNAP_MS = 1200;
  var SYNC_GLIDE_MS = 320;
  var SYNC_GLIDE_TAU_MS = 90;
  var SYNC_SOFT_TAU_MS = 250;
  var SYNC_JUMP_THRESHOLD_MS = 600;
  function createPlaybackClock(opts = {}) {
    const nowFn = typeof opts.now === "function" ? opts.now : () => typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
    let anchorPosMs2 = 0;
    let anchorWallMs2 = 0;
    let targetDriftMs2 = 0;
    let glideUntilMs2 = 0;
    let lastUserSeekAt2 = -Infinity;
    let playbackRate = 1;
    function predictedPlayhead2(now) {
      const ts = typeof now === "number" ? now : nowFn();
      return anchorPosMs2 + (ts - anchorWallMs2) * playbackRate + targetDriftMs2;
    }
    function isGlideInFlight(now) {
      const ts = typeof now === "number" ? now : nowFn();
      return glideUntilMs2 > 0 && ts < glideUntilMs2;
    }
    function anchor(ms, now) {
      const ts = typeof now === "number" ? now : nowFn();
      anchorPosMs2 = Number.isFinite(ms) ? ms : 0;
      anchorWallMs2 = ts;
      targetDriftMs2 = 0;
      glideUntilMs2 = 0;
    }
    function markUserSeek(ms, now) {
      const ts = typeof now === "number" ? now : nowFn();
      lastUserSeekAt2 = ts;
      anchor(ms, ts);
    }
    function setPlaybackRate(rate, now) {
      const nextRate = Number.isFinite(rate) && rate > 0 ? rate : 1;
      const ts = typeof now === "number" ? now : nowFn();
      const cur = predictedPlayhead2(ts);
      anchorPosMs2 = cur;
      anchorWallMs2 = ts;
      targetDriftMs2 = 0;
      glideUntilMs2 = 0;
      playbackRate = nextRate;
    }
    function advanceFrame(deltaMs, now) {
      const ts = typeof now === "number" ? now : nowFn();
      const gliding = isGlideInFlight(ts);
      let landingGlide = false;
      if (glideUntilMs2 > 0 && !gliding) {
        anchorPosMs2 += targetDriftMs2;
        targetDriftMs2 = 0;
        glideUntilMs2 = 0;
        landingGlide = true;
      }
      if (Math.abs(targetDriftMs2) > 1) {
        const tau = gliding ? SYNC_GLIDE_TAU_MS : SYNC_SOFT_TAU_MS;
        const dt = Number.isFinite(deltaMs) && deltaMs > 0 ? deltaMs : 0;
        targetDriftMs2 -= targetDriftMs2 * Math.min(1, dt / tau);
      } else {
        targetDriftMs2 = 0;
      }
      return {
        playheadMs: predictedPlayhead2(ts),
        gliding,
        landingGlide
      };
    }
    function sync(ms, mode, ctx = {}) {
      if (typeof ms !== "number" || Number.isNaN(ms)) {
        return { action: "ignore", ms: 0, movedBackward: false };
      }
      if (mode === "hold") {
        return { action: "ignore", ms, movedBackward: false };
      }
      const ts = typeof ctx.now === "number" ? ctx.now : nowFn();
      if (ts - lastUserSeekAt2 < SEEK_GUARD_MS) {
        return { action: "ignore", ms, movedBackward: false };
      }
      const isPlaying2 = Boolean(ctx.isPlaying);
      const currentPlayhead = typeof ctx.playheadMs === "number" ? ctx.playheadMs : 0;
      const currentRender = typeof ctx.renderMs === "number" ? ctx.renderMs : currentPlayhead;
      const predicted = isPlaying2 ? predictedPlayhead2(ts) : currentPlayhead;
      const diff = ms - predicted;
      if (!isPlaying2 && diff < 0 && Math.abs(diff) < SYNC_SNAP_MS) {
        return { action: "ignore", ms, movedBackward: false };
      }
      const isProgression = mode === "snap" || mode !== "glide" && Math.abs(diff) > SYNC_JUMP_THRESHOLD_MS;
      if (isProgression) {
        const movedBackward = ms < currentRender;
        anchor(ms, ts);
        return { action: "snap", ms, movedBackward };
      }
      const glide = mode === "glide";
      if (!glide && Math.abs(diff) < SYNC_IGNORE_MS) {
        return { action: "ignore", ms, movedBackward: false };
      }
      if (isPlaying2) {
        const cur = predictedPlayhead2(ts);
        anchorPosMs2 = ms;
        anchorWallMs2 = ts;
        targetDriftMs2 = cur - ms;
        if (glide) glideUntilMs2 = ts + SYNC_GLIDE_MS;
        return { action: "drift", ms, movedBackward: false };
      }
      glideUntilMs2 = 0;
      targetDriftMs2 = 0;
      return { action: "paused-set", ms, movedBackward: false };
    }
    function reset(now) {
      anchor(0, now);
      lastUserSeekAt2 = -Infinity;
      playbackRate = 1;
    }
    return {
      predictedPlayhead: predictedPlayhead2,
      isGlideInFlight,
      anchor,
      markUserSeek,
      setPlaybackRate,
      advanceFrame,
      sync,
      reset,
      get anchorPosMs() {
        return anchorPosMs2;
      },
      set anchorPosMs(v) {
        anchorPosMs2 = v;
      },
      get anchorWallMs() {
        return anchorWallMs2;
      },
      set anchorWallMs(v) {
        anchorWallMs2 = v;
      },
      get targetDriftMs() {
        return targetDriftMs2;
      },
      set targetDriftMs(v) {
        targetDriftMs2 = v;
      },
      get glideUntilMs() {
        return glideUntilMs2;
      },
      set glideUntilMs(v) {
        glideUntilMs2 = v;
      },
      get lastUserSeekAt() {
        return lastUserSeekAt2;
      },
      set lastUserSeekAt(v) {
        lastUserSeekAt2 = v;
      },
      get playbackRate() {
        return playbackRate;
      },
      set playbackRate(v) {
        playbackRate = Number.isFinite(v) && v > 0 ? v : 1;
      }
    };
  }

  // frontend/src/backdrop-renderer.js
  var COVER_BAKE_SIZE = 256;
  var COVER_BAKE_PAD = 32;
  var MESH_SAMPLE_SIZE = 32;
  var BACKDROP_MODES = ["cover_aurora", "aurora_mesh", "cover_art"];
  function createBackdropRenderer(deps = {}) {
    const getDoc = () => typeof deps.doc === "function" ? deps.doc() : deps.doc || (typeof document !== "undefined" ? document : null);
    const getCustomization = () => typeof deps.getCustomization === "function" ? deps.getCustomization() : null;
    const getAirPipeline = () => typeof deps.getAirPipeline === "function" ? deps.getAirPipeline() : null;
    const getMeshModule = () => typeof deps.getMeshModule === "function" ? deps.getMeshModule() : deps.meshModule || null;
    const wakeRenderLoop2 = () => {
      if (typeof deps.wakeRenderLoop === "function") deps.wakeRenderLoop();
    };
    const raf = (cb) => typeof deps.requestFrame === "function" ? deps.requestFrame(cb) : requestAnimationFrame(cb);
    const caf = (id) => typeof deps.cancelFrame === "function" ? deps.cancelFrame(id) : cancelAnimationFrame(id);
    const defer = (cb, ms) => typeof deps.setTimeoutFn === "function" ? deps.setTimeoutFn(cb, ms) : setTimeout(cb, ms);
    const populateMeshStepOpts = typeof deps.populateMeshStepOpts === "function" ? deps.populateMeshStepOpts : null;
    const populateBakeSettings = typeof deps.populateBakeSettings === "function" ? deps.populateBakeSettings : null;
    let currentCoverLayer = null;
    let lastBakedCoverImage2 = null;
    let coverBakeScratch = null;
    let coverBakeScratchCtx = null;
    let coverBakeSmooth = null;
    let coverBakeSmoothCtx = null;
    let coverRebakeRaf = null;
    let backdropMeshCanvas = null;
    let backdropMeshRenderer = null;
    let meshSampleCanvas = null;
    let meshSampleCtx = null;
    const _meshStepOpts = {
      isPlaying: false,
      reducedMotion: false,
      hidden: false,
      enabled: true,
      beatEnergy: 0,
      bgSpeed: 1,
      beatWarp: 0,
      blur: 14,
      contrast: 1.28,
      posterize: 0,
      posterizeStyle: "off"
    };
    const _bakeOpts = {
      effectiveBgBlurPx: 14,
      sliderBgDim: 74,
      sliderBgContrast: 128,
      sliderBgPosterize: 0,
      bgJitter: false
    };
    function getBackdropMode2() {
      const cust = getCustomization();
      if (cust && typeof cust.get === "function") {
        const mode = cust.get("visuals.backdrop_mode");
        if (mode === "cover_aurora" || mode === "aurora_mesh" || mode === "cover_art") {
          return mode;
        }
        if (cust.get("visuals.aurora_mesh_enabled") === false) return "cover_art";
      }
      const doc = getDoc();
      if (doc && doc.documentElement && typeof doc.documentElement.getAttribute === "function") {
        const attrMode = doc.documentElement.getAttribute("data-backdrop-mode");
        if (attrMode === "cover_aurora" || attrMode === "aurora_mesh" || attrMode === "cover_art") {
          return attrMode;
        }
        if (doc.documentElement.getAttribute("data-aurora-mesh") === "false") return "cover_art";
      }
      return "cover_aurora";
    }
    function isMeshActive2() {
      return getBackdropMode2() !== "cover_art";
    }
    function isCoverBlurActive2() {
      return getBackdropMode2() !== "aurora_mesh";
    }
    function isAuroraMeshEnabled() {
      return isMeshActive2();
    }
    function cleanupCoverLayer(el) {
      if (!el) return;
      try {
        if (el.style) el.style.backgroundImage = "none";
        if (el.tagName === "CANVAS") {
          el.width = 0;
          el.height = 0;
        }
        if (typeof el.remove === "function") el.remove();
      } catch (_e) {
      }
    }
    function bakeCoverArtCanvas(canvas, image) {
      if (!canvas || !image || typeof canvas.getContext !== "function") return;
      if (populateBakeSettings) {
        populateBakeSettings(_bakeOpts);
      }
      if (canvas.width !== COVER_BAKE_SIZE) canvas.width = COVER_BAKE_SIZE;
      if (canvas.height !== COVER_BAKE_SIZE) canvas.height = COVER_BAKE_SIZE;
      const posterizeVal = Math.max(0, Math.min(100, parseInt(String(_bakeOpts.sliderBgPosterize), 10) || 0));
      const ctx = canvas.getContext("2d", { willReadFrequently: posterizeVal > 0 });
      if (!ctx) return;
      const doc = getDoc();
      const paddedSize = COVER_BAKE_SIZE + COVER_BAKE_PAD * 2;
      if (!coverBakeScratch && doc && typeof doc.createElement === "function") {
        coverBakeScratch = doc.createElement("canvas");
        coverBakeScratch.width = paddedSize;
        coverBakeScratch.height = paddedSize;
        coverBakeScratchCtx = coverBakeScratch.getContext("2d");
      }
      if (coverBakeScratchCtx) {
        coverBakeScratchCtx.clearRect(0, 0, paddedSize, paddedSize);
        coverBakeScratchCtx.drawImage(image, 0, 0, paddedSize, paddedSize);
        coverBakeScratchCtx.drawImage(image, COVER_BAKE_PAD, COVER_BAKE_PAD, COVER_BAKE_SIZE, COVER_BAKE_SIZE);
      }
      let blurPx = _bakeOpts.effectiveBgBlurPx;
      const custBlurRaw = doc && doc.documentElement && doc.documentElement.style ? parseFloat(doc.documentElement.style.getPropertyValue("--cust-bg-blur")) : NaN;
      const cust = getCustomization();
      const custActivePreset = cust && typeof cust.getCurrentPresetId === "function" ? cust.getCurrentPresetId() : "default";
      const hasExplicitCustBlur = Number.isFinite(custBlurRaw) && custBlurRaw >= 0 && (custActivePreset !== "default" || Math.abs(custBlurRaw - 20) > 0.01);
      if (hasExplicitCustBlur && posterizeVal === 0) {
        blurPx = custBlurRaw;
      }
      const blurRadius = Math.min(28, Math.max(0.5, blurPx * (COVER_BAKE_SIZE / 960)));
      const brightness = Math.max(0.2, Math.min(1.5, (_bakeOpts.sliderBgDim || 74) / 100));
      const contrast = Math.max(0.8, Math.min(2, (_bakeOpts.sliderBgContrast || 128) / 100));
      ctx.save();
      ctx.clearRect(0, 0, COVER_BAKE_SIZE, COVER_BAKE_SIZE);
      if ("filter" in ctx) {
        ctx.filter = `blur(${blurRadius.toFixed(2)}px) saturate(185%) brightness(${brightness.toFixed(2)}) contrast(${contrast.toFixed(2)})`;
      }
      if (coverBakeScratch) {
        ctx.drawImage(
          coverBakeScratch,
          COVER_BAKE_PAD,
          COVER_BAKE_PAD,
          COVER_BAKE_SIZE,
          COVER_BAKE_SIZE,
          0,
          0,
          COVER_BAKE_SIZE,
          COVER_BAKE_SIZE
        );
      } else {
        ctx.drawImage(image, 0, 0, COVER_BAKE_SIZE, COVER_BAKE_SIZE);
      }
      if ("filter" in ctx) ctx.filter = "none";
      ctx.restore();
      if (posterizeVal > 0) {
        const t = posterizeVal / 100;
        const steps = Math.max(3, Math.round(12 - t * 8));
        const invSpan = 1 / (steps - 1);
        const lut = new Uint8ClampedArray(256);
        for (let v = 0; v < 256; v++) {
          const quantized = Math.round(v / 255 * (steps - 1)) * invSpan * 255;
          lut[v] = Math.round(quantized * t + v * (1 - t));
        }
        try {
          const imgData = ctx.getImageData(0, 0, COVER_BAKE_SIZE, COVER_BAKE_SIZE);
          const d = imgData.data;
          for (let i = 0; i < d.length; i += 4) {
            d[i] = lut[d[i]];
            d[i + 1] = lut[d[i + 1]];
            d[i + 2] = lut[d[i + 2]];
          }
          ctx.putImageData(imgData, 0, 0);
          if (!_bakeOpts.bgJitter && doc && typeof doc.createElement === "function") {
            if (!coverBakeSmooth) {
              coverBakeSmooth = doc.createElement("canvas");
              coverBakeSmooth.width = COVER_BAKE_SIZE;
              coverBakeSmooth.height = COVER_BAKE_SIZE;
              coverBakeSmoothCtx = coverBakeSmooth.getContext("2d");
            }
            if (coverBakeSmoothCtx) {
              coverBakeSmoothCtx.clearRect(0, 0, COVER_BAKE_SIZE, COVER_BAKE_SIZE);
              coverBakeSmoothCtx.drawImage(canvas, 0, 0);
              ctx.save();
              if ("filter" in ctx) {
                ctx.filter = `blur(${(0.55 + 0.25 * t).toFixed(2)}px)`;
              }
              ctx.clearRect(0, 0, COVER_BAKE_SIZE, COVER_BAKE_SIZE);
              ctx.drawImage(coverBakeSmooth, 0, 0);
              if ("filter" in ctx) ctx.filter = "none";
              ctx.restore();
            }
          }
        } catch (_e) {
        }
      }
    }
    function fillMeshStepOpts() {
      if (populateMeshStepOpts) {
        populateMeshStepOpts(_meshStepOpts);
      }
      _meshStepOpts.enabled = isMeshActive2();
      const doc = getDoc();
      _meshStepOpts.hidden = doc ? Boolean(doc.hidden) : false;
      return _meshStepOpts;
    }
    function notifyBackdropMeshDirty2() {
      if (!backdropMeshRenderer || !isMeshActive2()) return;
      if (typeof backdropMeshRenderer.markDirty === "function") {
        backdropMeshRenderer.markDirty();
      }
      wakeRenderLoop2();
    }
    function scheduleCoverRebake2() {
      notifyBackdropMeshDirty2();
      if (!currentCoverLayer || !lastBakedCoverImage2 || currentCoverLayer.tagName !== "CANVAS") return;
      if (coverRebakeRaf !== null) return;
      coverRebakeRaf = raf(() => {
        coverRebakeRaf = null;
        if (currentCoverLayer && lastBakedCoverImage2 && currentCoverLayer.tagName === "CANVAS") {
          bakeCoverArtCanvas(currentCoverLayer, lastBakedCoverImage2);
        }
      });
    }
    function ensureBackdropMesh() {
      if (backdropMeshRenderer && backdropMeshCanvas && backdropMeshCanvas.isConnected) {
        return backdropMeshRenderer;
      }
      const mods = getMeshModule();
      if (!mods || typeof mods.createBackdropMeshRenderer !== "function") return null;
      const doc = getDoc();
      if (!doc || typeof doc.querySelector !== "function") return null;
      const backdrop = doc.querySelector(".ambient-backdrop");
      if (!backdrop) return null;
      if (!backdropMeshCanvas) {
        backdropMeshCanvas = doc.createElement("canvas");
        backdropMeshCanvas.className = "backdrop-mesh-canvas";
        backdropMeshCanvas.width = mods.MESH_SIZE || 128;
        backdropMeshCanvas.height = mods.MESH_SIZE || 128;
        if (typeof backdropMeshCanvas.setAttribute === "function") {
          backdropMeshCanvas.setAttribute("aria-hidden", "true");
        }
      }
      if (backdropMeshCanvas.parentNode !== backdrop) {
        backdrop.insertBefore(backdropMeshCanvas, backdrop.firstChild);
      }
      if (!backdropMeshRenderer) {
        backdropMeshRenderer = mods.createBackdropMeshRenderer(backdropMeshCanvas);
      }
      return backdropMeshRenderer;
    }
    function extractPaletteFromImage(image) {
      const mods = getMeshModule();
      if (!image || !mods || typeof mods.extractMeshPalette !== "function") return null;
      const doc = getDoc();
      if (!meshSampleCanvas && doc && typeof doc.createElement === "function") {
        meshSampleCanvas = doc.createElement("canvas");
        meshSampleCanvas.width = MESH_SAMPLE_SIZE;
        meshSampleCanvas.height = MESH_SAMPLE_SIZE;
        meshSampleCtx = meshSampleCanvas.getContext("2d", { willReadFrequently: true });
      }
      if (!meshSampleCtx) return null;
      try {
        meshSampleCtx.clearRect(0, 0, MESH_SAMPLE_SIZE, MESH_SAMPLE_SIZE);
        meshSampleCtx.drawImage(image, 0, 0, MESH_SAMPLE_SIZE, MESH_SAMPLE_SIZE);
        const imgData = meshSampleCtx.getImageData(0, 0, MESH_SAMPLE_SIZE, MESH_SAMPLE_SIZE);
        return mods.extractMeshPalette(imgData.data, MESH_SAMPLE_SIZE, MESH_SAMPLE_SIZE);
      } catch (_e) {
        return null;
      }
    }
    function applyMeshAccentAndParticles(palette) {
      if (!palette) return;
      const doc = getDoc();
      const root = doc && doc.documentElement;
      if (!root || !root.style) return;
      const accent = palette.accent || palette.blobs && palette.blobs[0];
      if (accent && accent.length >= 3) {
        root.style.setProperty("--mesh-accent-rgb", `${accent[0]}, ${accent[1]}, ${accent[2]}`);
      }
      if (palette.blobs && palette.blobs.length >= 2) {
        const b0 = palette.blobs[0];
        const b1 = palette.blobs[2] || palette.blobs[1];
        root.style.setProperty("--mote-a", `rgb(${b0[0]}, ${b0[1]}, ${b0[2]})`);
        root.style.setProperty("--mote-b", `rgb(${b1[0]}, ${b1[1]}, ${b1[2]})`);
        const air = getAirPipeline();
        if (air && typeof air.updateColors === "function") {
          air.updateColors();
        }
      }
    }
    function sampleAndApplyMeshPalette(image) {
      const renderer = ensureBackdropMesh();
      if (!renderer) return false;
      const palette = extractPaletteFromImage(image);
      if (palette) {
        renderer.setPalette(palette);
        applyMeshAccentAndParticles(palette);
      }
      if (backdropMeshCanvas) {
        backdropMeshCanvas.hidden = false;
      }
      const opts = fillMeshStepOpts();
      if (opts.reducedMotion || !opts.isPlaying) {
        renderer.step(41, opts);
      }
      wakeRenderLoop2();
      return true;
    }
    function mountBakedCoverLayer(backdrop, image) {
      const doc = getDoc();
      if (!backdrop || !image || !doc || typeof doc.createElement !== "function") return;
      const layer = doc.createElement("canvas");
      layer.className = "cover-art-blur";
      layer.width = COVER_BAKE_SIZE;
      layer.height = COVER_BAKE_SIZE;
      bakeCoverArtCanvas(layer, image);
      backdrop.insertBefore(layer, backdrop.firstChild);
      raf(() => raf(() => {
        if (layer.classList && typeof layer.classList.add === "function") {
          layer.classList.add("active");
        }
      }));
      const previous = currentCoverLayer;
      currentCoverLayer = layer;
      if (previous) {
        if (previous.classList && typeof previous.classList.remove === "function") {
          previous.classList.remove("active");
        }
        defer(() => cleanupCoverLayer(previous), 1600);
      }
    }
    function hideBakedCoverLayers() {
      if (!currentCoverLayer) return;
      const prev = currentCoverLayer;
      currentCoverLayer = null;
      if (prev.classList && typeof prev.classList.remove === "function") {
        prev.classList.remove("active");
      }
      defer(() => cleanupCoverLayer(prev), 1600);
    }
    function syncBackdropMode2() {
      const mode = getBackdropMode2();
      const doc = getDoc();
      if (doc && doc.documentElement && typeof doc.documentElement.setAttribute === "function") {
        doc.documentElement.setAttribute("data-backdrop-mode", mode);
        doc.documentElement.setAttribute("data-aurora-mesh", mode !== "cover_art" ? "true" : "false");
      }
      const backdrop = doc && typeof doc.querySelector === "function" ? doc.querySelector(".ambient-backdrop") : null;
      const meshOn = mode !== "cover_art";
      const coverOn = mode !== "aurora_mesh";
      if (meshOn) {
        const renderer = ensureBackdropMesh();
        if (backdropMeshCanvas) backdropMeshCanvas.hidden = false;
        if (renderer && lastBakedCoverImage2) {
          sampleAndApplyMeshPalette(lastBakedCoverImage2);
        } else if (renderer) {
          wakeRenderLoop2();
        }
      } else if (backdropMeshCanvas) {
        backdropMeshCanvas.hidden = true;
      }
      if (coverOn) {
        if (backdrop && lastBakedCoverImage2 && !currentCoverLayer) {
          mountBakedCoverLayer(backdrop, lastBakedCoverImage2);
        }
      } else {
        hideBakedCoverLayers();
      }
    }
    function handleCoverImageLoaded(backdrop, img) {
      lastBakedCoverImage2 = img;
      const mode = getBackdropMode2();
      if (mode === "cover_aurora") {
        mountBakedCoverLayer(backdrop, img);
        sampleAndApplyMeshPalette(img);
        return;
      }
      if (mode === "aurora_mesh") {
        sampleAndApplyMeshPalette(img);
        hideBakedCoverLayers();
        return;
      }
      if (backdropMeshCanvas) backdropMeshCanvas.hidden = true;
      mountBakedCoverLayer(backdrop, img);
    }
    function stepMesh(deltaMs) {
      if (!backdropMeshRenderer || !isMeshActive2()) return true;
      const meshRes = backdropMeshRenderer.step(deltaMs, fillMeshStepOpts());
      return meshRes ? Boolean(meshRes.settled) : true;
    }
    function clearCoverState() {
      lastBakedCoverImage2 = null;
      if (coverRebakeRaf !== null) {
        caf(coverRebakeRaf);
        coverRebakeRaf = null;
      }
      if (currentCoverLayer) {
        const el = currentCoverLayer;
        currentCoverLayer = null;
        if (el.classList && typeof el.classList.remove === "function") {
          el.classList.remove("active");
        }
        defer(() => cleanupCoverLayer(el), 1600);
      }
      if (backdropMeshRenderer && typeof backdropMeshRenderer.reset === "function") {
        backdropMeshRenderer.reset();
        wakeRenderLoop2();
      }
      if (backdropMeshCanvas) backdropMeshCanvas.hidden = true;
    }
    return {
      getBackdropMode: getBackdropMode2,
      isMeshActive: isMeshActive2,
      isCoverBlurActive: isCoverBlurActive2,
      isAuroraMeshEnabled,
      cleanupCoverLayer,
      bakeCoverArtCanvas,
      fillMeshStepOpts,
      notifyBackdropMeshDirty: notifyBackdropMeshDirty2,
      scheduleCoverRebake: scheduleCoverRebake2,
      ensureBackdropMesh,
      extractPaletteFromImage,
      applyMeshAccentAndParticles,
      sampleAndApplyMeshPalette,
      mountBakedCoverLayer,
      hideBakedCoverLayers,
      syncBackdropMode: syncBackdropMode2,
      handleCoverImageLoaded,
      stepMesh,
      clearCoverState,
      getCurrentCoverLayer: () => currentCoverLayer,
      setCurrentCoverLayer: (layer) => {
        currentCoverLayer = layer;
      },
      getLastBakedCoverImage: () => lastBakedCoverImage2,
      setLastBakedCoverImage: (img) => {
        lastBakedCoverImage2 = img;
      },
      getMeshRenderer: () => backdropMeshRenderer,
      getMeshCanvas: () => backdropMeshCanvas
    };
  }

  // frontend/src/interlude-dots.js
  var GAP_MIN_MS = 3200;
  var INTERLUDE_ENTER_MS = 320;
  var INTERLUDE_COLLAPSE_MS = 400;
  var INTERLUDE_BREATHE_PERIOD_MS = 2200;
  var INTERLUDE_DOT_PHASE_STEP = 0.85;
  function smoothstep(edge0, edge1, x) {
    if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
    const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
    return t * t * (3 - 2 * t);
  }
  function createInterludeDotsOutput() {
    return {
      envelope: 0,
      breath: 1,
      dots: [
        { fill: 0, opacity: 0, scale: 1, y: 0, glow: 0 },
        { fill: 0, opacity: 0, scale: 1, y: 0, glow: 0 },
        { fill: 0, opacity: 0, scale: 1, y: 0, glow: 0 }
      ]
    };
  }
  function computeInterludeDotsState(input = {}, out = createInterludeDotsOutput()) {
    const p = Math.max(0, Math.min(1, Number(input.progress) || 0));
    const elapsedMs = Math.max(0, Number(input.elapsedMs) || 0);
    const remainingMs = Math.max(0, input.remainingMs === void 0 ? Infinity : Number(input.remainingMs));
    const reducedMotion2 = Boolean(input.reducedMotion);
    const enterEnv = smoothstep(0, INTERLUDE_ENTER_MS, elapsedMs);
    const exitEnv = Number.isFinite(remainingMs) ? smoothstep(0, INTERLUDE_COLLAPSE_MS, remainingMs) : 1;
    const envelope = enterEnv * exitEnv;
    const waveAngle = 2 * Math.PI * elapsedMs / INTERLUDE_BREATHE_PERIOD_MS;
    const breath = reducedMotion2 ? 1 : 0.93 + 0.07 * Math.sin(waveAngle);
    const finalPulse = !reducedMotion2 && Number.isFinite(remainingMs) && remainingMs > INTERLUDE_COLLAPSE_MS && remainingMs < 950 ? Math.sin(smoothstep(950, INTERLUDE_COLLAPSE_MS, remainingMs) * Math.PI) * 0.14 : 0;
    const ranges = DOT_RANGES;
    for (let i = 0; i < 3; i++) {
      const fill = smoothstep(ranges[i][0], ranges[i][1], p);
      const dot = out.dots[i];
      const dotWave = reducedMotion2 ? 0 : Math.sin(waveAngle - i * INTERLUDE_DOT_PHASE_STEP);
      const activeSwell = reducedMotion2 ? 0 : Math.sin(fill * Math.PI) * 0.12;
      dot.fill = fill;
      dot.opacity = (0.24 + 0.74 * fill) * envelope;
      dot.scale = reducedMotion2 ? 1 : (0.82 + 0.28 * fill + activeSwell + finalPulse) * (0.93 + 0.07 * dotWave) * (0.82 + 0.18 * envelope);
      dot.y = reducedMotion2 ? 0 : -3.2 * dotWave * (0.45 + 0.55 * fill) * envelope;
      dot.glow = fill * (0.68 + 0.32 * (0.5 + 0.5 * dotWave)) * envelope;
    }
    out.envelope = envelope;
    out.breath = breath;
    return out;
  }
  var DOT_RANGES = [
    [0, 0.36],
    [0.32, 0.68],
    [0.64, 1]
  ];
  function shouldShowInterlude(ms, lyrics2, opts = {}) {
    const gapMinMs = typeof opts.gapMinMs === "number" ? opts.gapMinMs : GAP_MIN_MS;
    const wasShowing = Boolean(opts.wasShowing);
    if (!Array.isArray(lyrics2) || lyrics2.length === 0) {
      return { show: false, kind: "none", nextIdx: -1, elapsedMs: 0, remainingMs: 0, gapLengthMs: 0 };
    }
    let nextIdx = -1;
    let singing = false;
    for (let i = 0; i < lyrics2.length; i++) {
      const line = lyrics2[i];
      if (ms >= line.startTimeMs - 160 && ms < line.endTimeMs + 260) singing = true;
      if (nextIdx === -1 && line.startTimeMs > ms) nextIdx = i;
      if (nextIdx !== -1 && line.startTimeMs - 160 > ms) break;
    }
    if (singing || nextIdx < 0) {
      return { show: false, kind: "none", nextIdx, elapsedMs: 0, remainingMs: 0, gapLengthMs: 0 };
    }
    const remainingMs = Math.max(0, lyrics2[nextIdx].startTimeMs - ms);
    if (nextIdx === 0) {
      const gapLengthMs2 = lyrics2[0].startTimeMs;
      const show2 = gapLengthMs2 > gapMinMs && (wasShowing || remainingMs > 0);
      return {
        show: show2,
        kind: show2 ? "intro" : "none",
        nextIdx: 0,
        elapsedMs: Math.max(0, ms),
        remainingMs,
        gapLengthMs: gapLengthMs2
      };
    }
    const gapStartMs2 = lyrics2[nextIdx - 1].endTimeMs + 260;
    const gapLengthMs = lyrics2[nextIdx].startTimeMs - gapStartMs2;
    const elapsedMs = Math.max(0, ms - gapStartMs2);
    const show = gapLengthMs > gapMinMs && (wasShowing || remainingMs > gapMinMs);
    return {
      show,
      kind: show ? "mid" : "none",
      nextIdx,
      elapsedMs,
      remainingMs,
      gapLengthMs
    };
  }

  // frontend/src/custom-select.js
  var SELECT_SELECTOR = "select.provider-select, select.cust-select, select.sp-select";
  var CLOSE_DURATION_MS = 150;
  var MENU_OFFSET_PX = 6;
  var VIEWPORT_MARGIN_PX = 10;
  var MIN_MENU_HEIGHT_PX = 120;
  var MAX_MENU_HEIGHT_PX = 260;
  var controllers = /* @__PURE__ */ new WeakMap();
  var activeControllers = /* @__PURE__ */ new Set();
  var openController = null;
  var globalListenersBound = false;
  var autoInitBound = false;
  var menuIdCounter = 0;
  function computeMenuPlacement(rect, viewport, desiredHeight, desiredWidth) {
    const vw = Math.max(200, viewport.width || 800);
    const vh = Math.max(200, viewport.height || 600);
    const spaceBelow = vh - rect.bottom - MENU_OFFSET_PX - VIEWPORT_MARGIN_PX;
    const spaceAbove = rect.top - MENU_OFFSET_PX - VIEWPORT_MARGIN_PX;
    const needed = Math.min(Math.max(desiredHeight || 160, 48), MAX_MENU_HEIGHT_PX);
    let placement = "bottom";
    if (spaceBelow < needed && spaceAbove > spaceBelow) {
      placement = "top";
    }
    const available = placement === "bottom" ? spaceBelow : spaceAbove;
    const maxHeight = Math.max(
      Math.min(MIN_MENU_HEIGHT_PX, Math.max(48, available)),
      Math.min(MAX_MENU_HEIGHT_PX, Math.max(48, available))
    );
    const width = Math.min(
      Math.max(rect.width || 160, desiredWidth || rect.width || 160),
      Math.min(320, vw - VIEWPORT_MARGIN_PX * 2)
    );
    let left = rect.left;
    if (left + width > vw - VIEWPORT_MARGIN_PX) {
      left = rect.right - width;
    }
    if (left < VIEWPORT_MARGIN_PX) {
      left = VIEWPORT_MARGIN_PX;
    }
    if (placement === "bottom") {
      return {
        placement,
        left: Math.round(left),
        top: Math.round(rect.bottom + MENU_OFFSET_PX),
        bottom: null,
        width: Math.round(width),
        maxHeight: Math.round(maxHeight)
      };
    }
    return {
      placement,
      left: Math.round(left),
      top: null,
      bottom: Math.round(vh - rect.top + MENU_OFFSET_PX),
      width: Math.round(width),
      maxHeight: Math.round(maxHeight)
    };
  }
  function createChevronSvg() {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("class", "paprika-select-chevron");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", "13");
    svg.setAttribute("height", "13");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2.2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    const poly = document.createElementNS(ns, "polyline");
    poly.setAttribute("points", "6 9 12 15 18 9");
    svg.appendChild(poly);
    return svg;
  }
  function createCheckSvg() {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("class", "paprika-select-check");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("width", "12");
    svg.setAttribute("height", "12");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2.2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    const poly = document.createElementNS(ns, "polyline");
    poly.setAttribute("points", "3.5 8.5 6.5 11.5 12.5 4.5");
    svg.appendChild(poly);
    return svg;
  }
  function getSelectedOption(select) {
    const options = select.options;
    if (!options || options.length === 0) return null;
    if (typeof select.selectedIndex === "number" && select.selectedIndex >= 0 && options[select.selectedIndex]) {
      return options[select.selectedIndex];
    }
    const val = select.value;
    for (let i = 0; i < options.length; i++) {
      if (options[i].value === val) return options[i];
    }
    return options[0] || null;
  }
  function applyTriggerClasses(select, trigger) {
    trigger.classList.toggle("paprika-select-trigger--provider", select.classList.contains("provider-select"));
    trigger.classList.toggle("paprika-select-trigger--cust", select.classList.contains("cust-select"));
    trigger.classList.toggle("paprika-select-trigger--sm", select.classList.contains("cust-select-sm"));
    trigger.classList.toggle("paprika-select-trigger--sp", select.classList.contains("sp-select"));
  }
  function findAriaLabel(select) {
    const explicit = select.getAttribute && select.getAttribute("aria-label");
    if (explicit) return explicit;
    if (select.id && typeof document.querySelector === "function") {
      const label = document.querySelector(`label[for="${select.id}"]`);
      if (label && label.textContent) return label.textContent.trim();
    }
    return "";
  }
  var SelectController = class {
    /**
     * @param {HTMLSelectElement} select
     */
    constructor(select) {
      this.select = select;
      this.menuId = `paprika-select-menu-${++menuIdCounter}`;
      this.isOpen = false;
      this.focusedIndex = -1;
      this.closeTimer = null;
      this.openRaf = null;
      this.observer = null;
      this.optionNodes = [];
      select.classList.add("paprika-select-native");
      select.setAttribute("aria-hidden", "true");
      select.tabIndex = -1;
      const wrap = select.closest ? select.closest(".sp-select-wrap") : null;
      if (wrap) wrap.classList.add("has-paprika-select");
      const trigger = document.createElement("button");
      trigger.type = "button";
      trigger.className = "paprika-select-trigger";
      trigger.setAttribute("aria-haspopup", "listbox");
      trigger.setAttribute("aria-expanded", "false");
      trigger.setAttribute("aria-controls", this.menuId);
      applyTriggerClasses(select, trigger);
      const ariaLabel = findAriaLabel(select);
      if (ariaLabel) trigger.setAttribute("aria-label", ariaLabel);
      const labelSpan = document.createElement("span");
      labelSpan.className = "paprika-select-label";
      trigger.appendChild(labelSpan);
      trigger.appendChild(createChevronSvg());
      this.trigger = trigger;
      this.labelSpan = labelSpan;
      if (select.parentNode) {
        select.parentNode.insertBefore(trigger, select.nextSibling);
      }
      const menu = document.createElement("div");
      menu.id = this.menuId;
      menu.className = "paprika-select-menu";
      menu.setAttribute("role", "listbox");
      if (ariaLabel) menu.setAttribute("aria-label", ariaLabel);
      menu.hidden = true;
      this.menu = menu;
      this.onTriggerClick = this.handleTriggerClick.bind(this);
      this.onTriggerKeyDown = this.handleTriggerKeyDown.bind(this);
      this.onNativeChange = this.handleNativeChange.bind(this);
      this.onMenuClick = this.handleMenuClick.bind(this);
      trigger.addEventListener("click", this.onTriggerClick);
      trigger.addEventListener("keydown", this.onTriggerKeyDown);
      select.addEventListener("change", this.onNativeChange);
      menu.addEventListener("click", this.onMenuClick);
      if (typeof MutationObserver !== "undefined") {
        this.observer = new MutationObserver(() => {
          this.sync();
        });
        this.observer.observe(select, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ["selected", "disabled", "label"]
        });
      }
      this.sync();
    }
    sync() {
      const sel = this.select;
      const isDisabled = Boolean(sel.disabled);
      this.trigger.disabled = isDisabled;
      this.trigger.classList.toggle("is-disabled", isDisabled);
      applyTriggerClasses(sel, this.trigger);
      const selectedOpt = getSelectedOption(sel);
      this.labelSpan.textContent = selectedOpt ? selectedOpt.textContent || "" : "";
      if (this.isOpen) {
        this.renderOptions();
      }
    }
    renderOptions() {
      const menu = this.menu;
      menu.textContent = "";
      this.optionNodes = [];
      const sel = this.select;
      const options = Array.from(sel.options || []);
      const currentValue = sel.value;
      let lastGroupLabel = null;
      options.forEach((opt, index) => {
        const parent = opt.parentElement;
        const groupLabel = parent && parent.tagName === "OPTGROUP" ? parent.getAttribute("label") || null : null;
        if (groupLabel && groupLabel !== lastGroupLabel) {
          const hdr = document.createElement("div");
          hdr.className = "paprika-select-group-label";
          hdr.setAttribute("role", "presentation");
          hdr.textContent = groupLabel;
          menu.appendChild(hdr);
          lastGroupLabel = groupLabel;
        } else if (!groupLabel && lastGroupLabel !== null) {
          const sep = document.createElement("div");
          sep.className = "paprika-select-group-sep";
          sep.setAttribute("role", "presentation");
          menu.appendChild(sep);
          lastGroupLabel = null;
        }
        const isSelected = opt.value === currentValue || currentValue === "" && opt.selected;
        const isDisabled = Boolean(opt.disabled);
        const item = document.createElement("div");
        item.className = "paprika-select-option";
        if (isSelected) item.classList.add("is-selected");
        if (isDisabled) item.classList.add("is-disabled");
        item.setAttribute("role", "option");
        item.setAttribute("aria-selected", isSelected ? "true" : "false");
        if (isDisabled) item.setAttribute("aria-disabled", "true");
        item.dataset.value = opt.value;
        item.dataset.index = String(index);
        const text = document.createElement("span");
        text.className = "paprika-select-option-label";
        text.textContent = opt.textContent || "";
        item.appendChild(text);
        if (isSelected) {
          item.appendChild(createCheckSvg());
        }
        item.addEventListener("mouseenter", () => {
          if (!isDisabled) this.setFocusedIndex(index, false);
        });
        menu.appendChild(item);
        this.optionNodes.push(item);
      });
    }
    /**
     * @param {number} index
     * @param {boolean} [scrollIntoView=true]
     */
    setFocusedIndex(index, scrollIntoView = true) {
      if (!this.optionNodes.length) {
        this.focusedIndex = -1;
        return;
      }
      const clamped = Math.max(0, Math.min(this.optionNodes.length - 1, index));
      this.focusedIndex = clamped;
      this.optionNodes.forEach((node, i) => {
        node.classList.toggle("is-focused", i === clamped);
      });
      if (scrollIntoView) {
        const target = this.optionNodes[clamped];
        if (target && typeof target.scrollIntoView === "function") {
          target.scrollIntoView({ block: "nearest" });
        }
      }
    }
    /**
     * @param {number} startIndex
     * @param {1 | -1} delta
     * @returns {number}
     */
    findNextEnabledIndex(startIndex, delta) {
      const opts = this.select.options;
      if (!opts || !opts.length) return -1;
      let idx = startIndex;
      for (let i = 0; i < opts.length; i++) {
        idx += delta;
        if (idx < 0 || idx >= opts.length) return startIndex >= 0 ? startIndex : 0;
        if (!opts[idx].disabled) return idx;
      }
      return startIndex >= 0 ? startIndex : 0;
    }
    positionMenu() {
      if (!this.trigger.getBoundingClientRect) return;
      const rect = this.trigger.getBoundingClientRect();
      const viewport = {
        width: typeof window !== "undefined" ? window.innerWidth : 1024,
        height: typeof window !== "undefined" ? window.innerHeight : 768
      };
      const optionCount = this.select.options ? this.select.options.length : 0;
      const estimatedHeight = Math.min(MAX_MENU_HEIGHT_PX, Math.max(44, optionCount * 34 + 12));
      const measuredHeight = this.menu.scrollHeight > 0 ? this.menu.scrollHeight : estimatedHeight;
      const placement = computeMenuPlacement(rect, viewport, measuredHeight, Math.max(rect.width, 160));
      this.menu.dataset.placement = placement.placement;
      this.menu.style.left = `${placement.left}px`;
      this.menu.style.minWidth = `${placement.width}px`;
      this.menu.style.maxHeight = `${placement.maxHeight}px`;
      if (placement.placement === "bottom") {
        this.menu.style.top = `${placement.top}px`;
        this.menu.style.bottom = "auto";
      } else {
        this.menu.style.top = "auto";
        this.menu.style.bottom = `${placement.bottom}px`;
      }
    }
    open() {
      if (this.select.disabled) return;
      if (openController && openController !== this) {
        openController.close(false);
      }
      if (this.closeTimer !== null) {
        clearTimeout(this.closeTimer);
        this.closeTimer = null;
      }
      if (this.openRaf !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(this.openRaf);
        this.openRaf = null;
      }
      this.isOpen = true;
      openController = this;
      this.sync();
      this.renderOptions();
      const menu = this.menu;
      if (document.body && menu.parentNode !== document.body) {
        document.body.appendChild(menu);
      }
      menu.hidden = false;
      menu.classList.remove("is-closing");
      menu.classList.remove("is-open");
      this.positionMenu();
      this.trigger.classList.add("is-open");
      this.trigger.setAttribute("aria-expanded", "true");
      const selectedIdx = Math.max(0, this.optionNodes.findIndex((n) => n.classList.contains("is-selected")));
      this.setFocusedIndex(selectedIdx, true);
      if (prefersReducedMotion()) {
        menu.classList.add("is-open");
      } else if (typeof requestAnimationFrame === "function") {
        this.openRaf = requestAnimationFrame(() => {
          this.openRaf = null;
          if (this.isOpen) menu.classList.add("is-open");
        });
      } else {
        menu.classList.add("is-open");
      }
    }
    /**
     * @param {boolean} [restoreFocus=false]
     */
    close(restoreFocus = false) {
      if (!this.isOpen && this.menu.hidden) return;
      this.isOpen = false;
      if (openController === this) openController = null;
      if (this.openRaf !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(this.openRaf);
        this.openRaf = null;
      }
      this.trigger.classList.remove("is-open");
      this.trigger.setAttribute("aria-expanded", "false");
      const menu = this.menu;
      menu.classList.remove("is-open");
      const finalize = () => {
        this.closeTimer = null;
        if (this.isOpen) return;
        menu.classList.remove("is-closing");
        menu.hidden = true;
        if (menu.parentNode) {
          menu.parentNode.removeChild(menu);
        }
      };
      if (prefersReducedMotion()) {
        finalize();
      } else {
        menu.classList.add("is-closing");
        if (this.closeTimer !== null) clearTimeout(this.closeTimer);
        this.closeTimer = setTimeout(finalize, CLOSE_DURATION_MS);
      }
      if (restoreFocus && typeof this.trigger.focus === "function") {
        this.trigger.focus();
      }
    }
    /**
     * @param {number} index
     */
    selectIndex(index) {
      const opts = this.select.options;
      if (!opts || !opts[index] || opts[index].disabled) return;
      const opt = opts[index];
      this.select.value = opt.value;
      this.labelSpan.textContent = opt.textContent || "";
      this.close(true);
      this.select.dispatchEvent(new Event("change", { bubbles: true }));
      this.sync();
    }
    /**
     * @param {MouseEvent} e
     */
    handleTriggerClick(e) {
      e.stopPropagation();
      if (this.isOpen) {
        this.close(false);
      } else {
        this.open();
      }
    }
    /**
     * @param {KeyboardEvent} e
     */
    handleTriggerKeyDown(e) {
      if (this.select.disabled) return;
      const opts = this.select.options;
      if (!opts || !opts.length) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        if (!this.isOpen) {
          this.open();
          return;
        }
        this.setFocusedIndex(this.findNextEnabledIndex(this.focusedIndex, 1), true);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        if (!this.isOpen) {
          this.open();
          return;
        }
        this.setFocusedIndex(this.findNextEnabledIndex(this.focusedIndex, -1), true);
      } else if (e.key === "Home" && this.isOpen) {
        e.preventDefault();
        const first = this.findNextEnabledIndex(-1, 1);
        this.setFocusedIndex(first, true);
      } else if (e.key === "End" && this.isOpen) {
        e.preventDefault();
        const last = this.findNextEnabledIndex(opts.length, -1);
        this.setFocusedIndex(last, true);
      } else if (e.key === "Enter" || e.key === " ") {
        if (this.isOpen) {
          e.preventDefault();
          if (this.focusedIndex >= 0) {
            this.selectIndex(this.focusedIndex);
          }
        }
      } else if (e.key === "Escape" && this.isOpen) {
        e.preventDefault();
        e.stopPropagation();
        this.close(true);
      } else if (e.key === "Tab" && this.isOpen) {
        this.close(false);
      }
    }
    handleNativeChange() {
      this.sync();
    }
    /**
     * @param {MouseEvent} e
     */
    handleMenuClick(e) {
      e.stopPropagation();
      const target = (
        /** @type {HTMLElement | null} */
        e.target
      );
      const item = (
        /** @type {HTMLElement | null} */
        target && target.closest ? target.closest(".paprika-select-option") : null
      );
      if (!item || item.classList.contains("is-disabled")) return;
      const idx = parseInt(item.dataset.index || "-1", 10);
      if (idx >= 0) {
        this.selectIndex(idx);
      }
    }
    destroy() {
      if (this.closeTimer !== null) clearTimeout(this.closeTimer);
      if (this.openRaf !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(this.openRaf);
      }
      if (this.observer) this.observer.disconnect();
      this.trigger.removeEventListener("click", this.onTriggerClick);
      this.trigger.removeEventListener("keydown", this.onTriggerKeyDown);
      this.select.removeEventListener("change", this.onNativeChange);
      this.menu.removeEventListener("click", this.onMenuClick);
      if (this.menu.parentNode) this.menu.parentNode.removeChild(this.menu);
      if (this.trigger.parentNode) this.trigger.parentNode.removeChild(this.trigger);
      this.select.classList.remove("paprika-select-native");
      this.select.removeAttribute("aria-hidden");
      if (openController === this) openController = null;
      activeControllers.delete(this);
      controllers.delete(this.select);
    }
  };
  function bindGlobalListeners() {
    if (globalListenersBound || typeof window === "undefined" || typeof document === "undefined") return;
    globalListenersBound = true;
    window.addEventListener("pointerdown", (e) => {
      if (!openController) return;
      const target = (
        /** @type {Node | null} */
        e.target
      );
      if (!target) return;
      if (openController.trigger.contains(target) || openController.menu.contains(target)) {
        return;
      }
      openController.close(false);
    }, true);
    window.addEventListener("scroll", (e) => {
      if (!openController) return;
      const target = (
        /** @type {Node | null} */
        e.target
      );
      if (target && (target === openController.menu || openController.menu.contains && openController.menu.contains(target))) {
        return;
      }
      openController.close(false);
    }, true);
    window.addEventListener("resize", () => {
      if (openController) openController.close(false);
    });
  }
  function closeAllCustomSelects(opts = {}) {
    if (!openController) return false;
    openController.close(Boolean(opts.restoreFocus));
    return true;
  }
  function upgradeCustomSelects(root) {
    if (typeof document === "undefined") return 0;
    bindGlobalListeners();
    const scope = root || document;
    if (typeof scope.querySelectorAll !== "function") return 0;
    activeControllers.forEach((ctrl) => {
      if (ctrl.select.isConnected === false) {
        ctrl.destroy();
      }
    });
    const nodes = scope.querySelectorAll(SELECT_SELECTOR);
    let count = 0;
    nodes.forEach((node) => {
      const sel = (
        /** @type {HTMLSelectElement} */
        node
      );
      const existing = controllers.get(sel);
      if (existing) {
        existing.sync();
      } else {
        const ctrl = new SelectController(sel);
        controllers.set(sel, ctrl);
        activeControllers.add(ctrl);
      }
      count++;
    });
    return count;
  }
  function syncCustomSelects(root) {
    return upgradeCustomSelects(root);
  }
  function initCustomSelectAutoUpgrade() {
    if (autoInitBound || typeof document === "undefined") return;
    autoInitBound = true;
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", () => {
        syncCustomSelects();
      }, { once: true });
    } else {
      syncCustomSelects();
    }
  }
  var CustomSelect = {
    upgradeCustomSelects,
    syncCustomSelects,
    closeAllCustomSelects,
    computeMenuPlacement,
    initCustomSelectAutoUpgrade
  };

  // frontend/src/customization-bridge.js
  function getCustomSetting(path, fallback) {
    if (typeof window === "undefined" || !window.customization || typeof window.customization.get !== "function") {
      return fallback;
    }
    const value = window.customization.get(path, fallback);
    return value === void 0 ? fallback : (
      /** @type {T} */
      value
    );
  }
  function getCustomModules() {
    if (typeof window === "undefined") return null;
    return window.customizationModules || null;
  }
  function renderCustomizationPanelSafe() {
    if (typeof window !== "undefined" && typeof window.renderCustomizationPanel === "function") {
      window.renderCustomizationPanel();
    }
  }
  var customizationContract = {
    getCustomSetting,
    getCustomModules,
    renderCustomizationPanelSafe,
    repairDoubleScaledFontSize,
    resolveEffectiveBgBlur,
    resolveLyricAlignment,
    scrimDimToBrightness
  };

  // frontend/src/lyric-spring-engine.js
  var SYLLABLE_SPRING_PRESETS = {
    apple_flow: {
      k: 115,
      c: 20.5,
      // zeta ~= 0.96
      yRestRatio: -0.048,
      yHeldRatio: -0.088,
      onsetImpulseRatio: 0,
      sNormal: 1.03,
      sPassedActive: 1.012,
      sPeakMax: 1.055
    },
    silk_glide: {
      k: 85,
      c: 18.44,
      // zeta = 1.00
      yRestRatio: -0.038,
      yHeldRatio: -0.072,
      onsetImpulseRatio: 0,
      sNormal: 1.022,
      sPassedActive: 1.012,
      sPeakMax: 1.042
    },
    kinetic_bounce: {
      k: 175,
      c: 21.7,
      // zeta ~= 0.82
      yRestRatio: -0.062,
      yHeldRatio: -0.105,
      onsetImpulseRatio: 0.14,
      sNormal: 1.038,
      sPassedActive: 1.012,
      sPeakMax: 1.072
    },
    minimal_fade: {
      k: 0,
      c: 0,
      yRestRatio: 0,
      yHeldRatio: 0,
      onsetImpulseRatio: 0,
      sNormal: 1,
      sPassedActive: 1,
      sPeakMax: 1
    }
  };
  var SCROLL_SPRING_PRESETS = {
    springy: { k: 105, c: 19.45 },
    // zeta ~= 0.95
    smooth: { k: 78, c: 17.66 },
    // zeta = 1.00
    subtle: { k: 115, c: 21.45 },
    // zeta = 1.00
    off: { k: 280, c: 33.47 }
    // zeta = 1.00
  };
  var LINE_CASCADE_PRESETS = {
    springy: { k: 105, c: 19.45, staggerMs: 48 },
    // zeta ~= 0.95
    smooth: { k: 78, c: 17.66, staggerMs: 38 },
    // zeta = 1.00
    subtle: { k: 115, c: 21.45, staggerMs: 24 },
    // zeta = 1.00
    off: { k: 0, c: 0, staggerMs: 0 }
  };
  var SPRING_MASS = 1;
  var MAX_DT_MS = 45;
  var SUBSTEP_THRESHOLD_MS = 16.67;
  var X_SETTLE_EPS = 0.02;
  var VX_SETTLE_EPS = 0.1;
  var Y_SETTLE_EPS = 0.02;
  var VY_SETTLE_EPS = 0.1;
  var S_SETTLE_EPS = 5e-4;
  var VS_SETTLE_EPS = 5e-3;
  var E_SETTLE_EPS = 5e-3;
  var VE_SETTLE_EPS = 0.02;
  var LINE_Y_SETTLE_EPS = 0.08;
  var LINE_VY_SETTLE_EPS = 0.5;
  var DEFAULT_FONT_SIZE_PX = 36;
  var SUSTAIN_MIN_DURATION_MS = 260;
  var SUSTAIN_MAX_DURATION_MS = 780;
  var FAST_MIN_DURATION_MS = 140;
  var FAST_MAX_DURATION_MS = 320;
  var CHAR_WAVE_SIGMA = 0.22;
  var BASELINE_SETTLE_MS = 520;
  var CHORUS_SWELL_BOOST = 1.15;
  var PASSED_ACTIVE_ENERGY = 0.42;
  var WORD_ACCENTS = {
    center_swell: { id: "center_swell", liftMult: 1, scaleMult: 1.15, speedMult: 1, glowMult: 1, xRatio: 0 },
    pure_halo: { id: "pure_halo", liftMult: 0.25, scaleMult: 1.55, speedMult: 0.95, glowMult: 1.35, xRatio: 0 },
    glide_forward: { id: "glide_forward", liftMult: 0.65, scaleMult: 1.05, speedMult: 1, glowMult: 1, xRatio: 0.045 },
    weighted_rise: { id: "weighted_rise", liftMult: 1.25, scaleMult: 1.1, speedMult: 1.3, glowMult: 1.05, xRatio: 0 }
  };
  var HOLD_EFFECT_IDS = ["wave_glide", "center_bloom", "staircase_lift", "shimmer_swell"];
  var WORD_REVEAL_MODES = ["sweep", "pop", "bloom", "letter-rise"];
  var REVEAL_POP_SUSTAIN_GUARD_MS = 420;
  var REVEAL_POP_ULTRA_FAST_MS = 160;
  var REVEAL_POP_OPENER_MAX_MS = 220;
  var REVEAL_POP_SHORT_WORD_MAX_CHARS = 3;
  var REVEAL_POP_SHORT_WORD_MAX_DURATION_MS = 260;
  var REVEAL_POP_HASH_SALT = 7;
  var REVEAL_POP_HASH_PCT = 28;
  var REVEAL_FAST_SWEEP_MAX_MS = 260;
  var REVEAL_BLOOM_MIN_DURATION_MS = 340;
  var REVEAL_BLOOM_MAX_DURATION_MS = 900;
  var REVEAL_BLOOM_MIN_CHARS = 3;
  var REVEAL_BLOOM_OPACITY_END = 0.78;
  var REVEAL_LETTER_RISE_MIN_DURATION_MS = 900;
  var REVEAL_LETTER_RISE_MIN_CHARS = 5;
  var REVEAL_LETTER_RISE_MEDIAN_MULT = 1.45;
  var REVEAL_LETTER_RISE_SHORT_LINE_MIN_MS = 1400;
  var REVEAL_LETTER_RISE_STAGGER = 0.62;
  var REVEAL_LETTER_RISE_WINDOW = 0.32;
  var POP_ATTACK_SPEED_MULT = 1.15;
  var POP_VEL_NUDGE = 1.2;
  var POP_ENERGY_VEL_NUDGE = 1.5;
  var BLOOM_ATTACK_SPEED_MULT = 0.92;
  var BLOOM_SETTLE_MULT = 1.18;
  var BLOOM_ENERGY_VEL_NUDGE = 1.5;
  var SWEEP_ENERGY_VEL_NUDGE = 1.2;
  var MAX_POP_SCALE = 1.052;
  var MAX_POP_LIFT_RATIO = -0.07;
  var MAX_BLOOM_SCALE = 1.062;
  var MAX_NORMAL_SCALE = 1.055;
  var MAX_NORMAL_LIFT_RATIO = -0.085;
  var MAX_X_OFFSET_RATIO = 0.045;
  var LETTER_RISE_PRESET_MULT = {
    silk_glide: 0.78,
    apple_flow: 1,
    kinetic_bounce: 1.28,
    minimal_fade: 0
  };
  function pickWordRevealMode(opts = {}) {
    if (opts.reducedMotion || opts.isLineSync || opts.hasLetters || opts.isMultiSyllableWord) return "sweep";
    const override = opts.highlightReveal || "dynamic";
    if (override === "sweep") return "sweep";
    if (override === "pop") return "pop";
    const style = opts.mainAnimationStyle || "apple_flow";
    if (style === "minimal_fade" || style === "classic_vibrato") return "sweep";
    const dur = typeof opts.durationMs === "number" && Number.isFinite(opts.durationMs) ? opts.durationMs : 250;
    const numChars = typeof opts.numChars === "number" && Number.isFinite(opts.numChars) ? opts.numChars : 0;
    const notBackToBack = opts.prevRevealMode !== "letter-rise" && opts.prevRevealMode !== "bloom";
    const isShortLine = typeof opts.lineSylCount === "number" && opts.lineSylCount > 0 && opts.lineSylCount <= 2;
    const minDur = isShortLine ? REVEAL_LETTER_RISE_SHORT_LINE_MIN_MS : typeof opts.lineMedianDurMs === "number" && Number.isFinite(opts.lineMedianDurMs) && opts.lineMedianDurMs > 0 ? Math.max(REVEAL_LETTER_RISE_MIN_DURATION_MS, opts.lineMedianDurMs * REVEAL_LETTER_RISE_MEDIAN_MULT) : REVEAL_LETTER_RISE_MIN_DURATION_MS;
    if (notBackToBack && dur >= minDur && numChars >= REVEAL_LETTER_RISE_MIN_CHARS) {
      return "letter-rise";
    }
    const hasWordPos = Number.isInteger(opts.lineIdx) && Number.isInteger(opts.wordIdx);
    const hashHit = hasWordPos && hashWordKey(
      /** @type {number} */
      opts.lineIdx,
      /** @type {number} */
      opts.wordIdx,
      REVEAL_POP_HASH_SALT
    ) % 100 < REVEAL_POP_HASH_PCT;
    if (numChars === 1 && dur < REVEAL_POP_SUSTAIN_GUARD_MS || dur <= REVEAL_POP_ULTRA_FAST_MS && opts.prevRevealMode !== "pop" || opts.wordIdx === 0 && dur <= REVEAL_POP_OPENER_MAX_MS || dur <= REVEAL_POP_SHORT_WORD_MAX_DURATION_MS && numChars > 0 && numChars <= REVEAL_POP_SHORT_WORD_MAX_CHARS && opts.prevRevealMode !== "pop" && (Boolean(opts.isAccented) || hashHit)) {
      return "pop";
    }
    const bloomAllowed = opts.prevRevealMode !== "bloom" && opts.prevRevealMode !== "letter-rise";
    const isBloomWindow = dur >= REVEAL_BLOOM_MIN_DURATION_MS && dur <= REVEAL_BLOOM_MAX_DURATION_MS && numChars >= REVEAL_BLOOM_MIN_CHARS;
    const prevDur = typeof opts.prevDurationMs === "number" && Number.isFinite(opts.prevDurationMs) ? opts.prevDurationMs : null;
    const isBloomEmphasis = opts.prevRevealMode === "pop" || prevDur !== null && prevDur <= REVEAL_FAST_SWEEP_MAX_MS || Boolean(opts.isPhraseEnd) || Boolean(opts.isAccented);
    if (bloomAllowed && isBloomWindow && isBloomEmphasis) {
      return "bloom";
    }
    return "sweep";
  }
  function computeWordPopOpacity(progress) {
    const p = clamp2(typeof progress === "number" && Number.isFinite(progress) ? progress : 0, 0, 1);
    if (p <= 0) return 0;
    if (p >= 0.75) return 1;
    return smoothstep2(0, 0.75, p);
  }
  function computeWordBloomOpacity(progress) {
    const p = clamp2(typeof progress === "number" && Number.isFinite(progress) ? progress : 0, 0, 1);
    if (p <= 0) return 0;
    if (p >= REVEAL_BLOOM_OPACITY_END) return 1;
    return smoothstep2(0, REVEAL_BLOOM_OPACITY_END, p);
  }
  function computeLetterRevealProgress(charIdx, numChars, progress) {
    if (!Number.isFinite(numChars) || numChars <= 0) return 0;
    const p = clamp2(typeof progress === "number" && Number.isFinite(progress) ? progress : 0, 0, 1);
    if (p <= 0) return 0;
    if (p >= 1) return 1;
    if (numChars === 1) return smoothstep2(0, 0.35, p);
    const u = clamp2(charIdx / (numChars - 1), 0, 1);
    const onset = u * REVEAL_LETTER_RISE_STAGGER;
    return smoothstep2(onset, onset + REVEAL_LETTER_RISE_WINDOW, p);
  }
  function computeLetterRevealLift(charIdx, numChars, progress, fontSizePx = DEFAULT_FONT_SIZE_PX, intensity = 1, mainAnimationStyle = "apple_flow", lineIdx = 0, wordIdx = 0) {
    if (!Number.isFinite(numChars) || numChars <= 0) return { y: 0, s: 1 };
    const p = clamp2(typeof progress === "number" && Number.isFinite(progress) ? progress : 0, 0, 1);
    if (p <= 0 || p >= 0.94) return { y: 0, s: 1 };
    const safeInt = typeof intensity === "number" && Number.isFinite(intensity) ? clamp2(intensity, 0, 2) : 1;
    if (safeInt <= 0) return { y: 0, s: 1 };
    const styleMult = Object.prototype.hasOwnProperty.call(LETTER_RISE_PRESET_MULT, mainAnimationStyle) ? LETTER_RISE_PRESET_MULT[mainAnimationStyle] : 1;
    if (styleMult <= 0) return { y: 0, s: 1 };
    const u = numChars === 1 ? 0.5 : clamp2(charIdx / (numChars - 1), 0, 1);
    const wordHash = hashWordKey(lineIdx, wordIdx, 31);
    const contour = wordHash & 3;
    let contourMult = 1;
    if (contour === 0) {
      const t = 2 * u - 1;
      contourMult = 0.82 + 0.36 * (1 - t * t);
    } else if (contour === 1) {
      contourMult = 0.84 + 0.24 * u + 0.1 * Math.sin(u * Math.PI);
    } else if (contour === 2) {
      contourMult = 1.14 - 0.32 * u;
    } else {
      contourMult = 0.9 + 0.22 * Math.sin(u * Math.PI);
    }
    const halfWidth = 0.26 + (wordHash >>> 4) % 9 * 0.01;
    const charHash = hashWordKey(lineIdx, wordIdx, 73 + (charIdx | 0));
    const charAmp = 0.76 + charHash % 45 / 100;
    const phaseJitter = ((charHash >>> 8) % 7 - 3) * 0.01;
    const crest = clamp2(u * REVEAL_LETTER_RISE_STAGGER + REVEAL_LETTER_RISE_WINDOW * 0.45 + phaseJitter, 0.06, 0.88);
    const dist = Math.abs(p - crest);
    if (dist >= halfWidth) return { y: 0, s: 1 };
    const bell = 0.5 * (1 + Math.cos(Math.PI * dist / halfWidth));
    const sinP = Math.sin(p * Math.PI);
    const env = sinP * sinP;
    const tail = 1 - smoothstep2(0.84, 0.94, p);
    const w = bell * env * tail * safeInt * styleMult * contourMult * charAmp;
    if (w <= 0) return { y: 0, s: 1 };
    const fontSize = safeFontSize(fontSizePx);
    return {
      y: -0.075 * fontSize * w || 0,
      s: 1 + 0.042 * w
    };
  }
  function hashWordKey(lineIdx, wordIdx, salt = 0) {
    const l = typeof lineIdx === "number" && Number.isFinite(lineIdx) ? lineIdx | 0 : 0;
    const w = typeof wordIdx === "number" && Number.isFinite(wordIdx) ? wordIdx | 0 : 0;
    let h = l * 374761393 + w * 668265263 + (salt | 0) * 1442695041 | 0;
    h = Math.imul(h ^ h >>> 13, 1274126177);
    h = h ^ h >>> 16;
    return h >>> 0;
  }
  function pickWordAccent(lineIdx, wordIdx, ctx = {}) {
    const h = hashWordKey(lineIdx, wordIdx, 0) % 100;
    let key;
    if (wordIdx === 0 || ctx.isAccented) {
      key = h < 45 ? "weighted_rise" : h < 70 ? "center_swell" : h < 88 ? "pure_halo" : "glide_forward";
    } else {
      key = h < 35 ? "center_swell" : h < 60 ? "pure_halo" : h < 80 ? "glide_forward" : "weighted_rise";
    }
    const base = WORD_ACCENTS[key];
    let liftMult = base.liftMult;
    let scaleMult = base.scaleMult;
    let speedMult = base.speedMult;
    let glowMult = base.glowMult;
    let xRatio = base.xRatio;
    if (ctx.isBackground || ctx.isAdlib) {
      liftMult *= 0.65;
      speedMult *= 0.7;
      glowMult *= 0.8;
      xRatio *= 0.5;
    } else if (ctx.isChorus) {
      liftMult *= 1.15;
      scaleMult *= 1.15;
      glowMult *= 1.15;
    }
    return { id: base.id, liftMult, scaleMult, speedMult, glowMult, xRatio };
  }
  function pickHoldEffect(lineIdx, wordIdx) {
    const l = typeof lineIdx === "number" && Number.isFinite(lineIdx) ? lineIdx | 0 : 0;
    const w = typeof wordIdx === "number" && Number.isFinite(wordIdx) ? wordIdx | 0 : 0;
    const n = HOLD_EFFECT_IDS.length;
    const start = ((l & 1) === 0 ? 0 : 1) + (hashWordKey(l, 0, 17) & 1) * 2;
    const stride = (l & 1) === 0 ? 1 : 3;
    const idx = (start + (w % n + n) % n * stride) % n;
    return HOLD_EFFECT_IDS[idx];
  }
  function computeSustainWeight(durationMs = 250) {
    const dur = typeof durationMs === "number" && Number.isFinite(durationMs) ? durationMs : 250;
    return smoothstep2(SUSTAIN_MIN_DURATION_MS, SUSTAIN_MAX_DURATION_MS, dur);
  }
  function computeFastWeight(durationMs = 250) {
    const dur = typeof durationMs === "number" && Number.isFinite(durationMs) ? durationMs : 250;
    return 1 - smoothstep2(FAST_MIN_DURATION_MS, FAST_MAX_DURATION_MS, dur);
  }
  function clamp2(val, min, max) {
    return val < min ? min : val > max ? max : val;
  }
  function smoothstep2(edge0, edge1, x) {
    const t = clamp2((x - edge0) / Math.max(1e-6, edge1 - edge0), 0, 1);
    return t * t * (3 - 2 * t);
  }
  function safeFontSize(fontSizePx) {
    return typeof fontSizePx === "number" && Number.isFinite(fontSizePx) && fontSizePx > 0 ? fontSizePx : DEFAULT_FONT_SIZE_PX;
  }
  function resolveScrollPreset(mode = "springy") {
    const key = mode && Object.prototype.hasOwnProperty.call(SCROLL_SPRING_PRESETS, mode) ? mode : "springy";
    const preset = SCROLL_SPRING_PRESETS[key];
    return { k: preset.k, c: preset.c, m: SPRING_MASS };
  }
  function resolveSyllablePreset(style = "apple_flow", settleMs = BASELINE_SETTLE_MS, durationMs) {
    const key = style && Object.prototype.hasOwnProperty.call(SYLLABLE_SPRING_PRESETS, style) ? style : "apple_flow";
    const base = SYLLABLE_SPRING_PRESETS[key];
    if (key === "minimal_fade") {
      return {
        style: key,
        k: 0,
        c: 0,
        m: SPRING_MASS,
        yRestRatio: 0,
        yHeldRatio: 0,
        onsetImpulseRatio: 0,
        sNormal: 1,
        sPassedActive: 1,
        sPeakMax: 1
      };
    }
    const safeSettle = typeof settleMs === "number" && Number.isFinite(settleMs) && settleMs > 0 ? settleMs : BASELINE_SETTLE_MS;
    const baseF = clamp2(BASELINE_SETTLE_MS / safeSettle, 0.25, 3.5);
    const fastWeight = typeof durationMs === "number" && Number.isFinite(durationMs) ? computeFastWeight(durationMs) : 0;
    const speedMult = 1 + 0.3 * fastWeight;
    const f = baseF * speedMult;
    return {
      style: key,
      k: base.k * f * f,
      c: base.c * f,
      m: SPRING_MASS,
      yRestRatio: base.yRestRatio,
      yHeldRatio: base.yHeldRatio,
      onsetImpulseRatio: base.onsetImpulseRatio,
      sNormal: base.sNormal,
      sPassedActive: base.sPassedActive,
      sPeakMax: base.sPeakMax
    };
  }
  function computeSyllableTarget(state, opts = {}) {
    if (opts.reducedMotion) {
      return { xTarget: 0, yTarget: 0, sTarget: 1, eTarget: 0 };
    }
    const style = opts.mainAnimationStyle || "apple_flow";
    if (style === "minimal_fade") {
      return { xTarget: 0, yTarget: 0, sTarget: 1, eTarget: 0 };
    }
    const rawIntensity = typeof opts.wordMotionIntensity === "number" ? opts.wordMotionIntensity : 1;
    const intensity = Number.isFinite(rawIntensity) ? clamp2(rawIntensity, 0, 2) : 1;
    if (intensity <= 0) {
      return { xTarget: 0, yTarget: 0, sTarget: 1, eTarget: 0 };
    }
    const preset = resolveSyllablePreset(style, opts.syllableSettleMs);
    const fontSize = safeFontSize(opts.fontSizePx);
    const popEnabled = opts.syllablePopEnabled !== false;
    const stretchEnabled = opts.syllableStretchEnabled !== false;
    const dur = typeof opts.durationMs === "number" && Number.isFinite(opts.durationMs) ? opts.durationMs : 250;
    if (state === "future") {
      return { xTarget: 0, yTarget: 0, sTarget: 1, eTarget: 0 };
    }
    if (state === "passed") {
      return {
        xTarget: 0,
        yTarget: 0,
        sTarget: 1,
        eTarget: opts.isLineActive ? PASSED_ACTIVE_ENERGY : 0
      };
    }
    const hasWordKey = Number.isInteger(opts.lineIdx) && Number.isInteger(opts.wordIdx);
    const accent = hasWordKey ? pickWordAccent(
      /** @type {number} */
      opts.lineIdx,
      /** @type {number} */
      opts.wordIdx,
      {
        isChorus: Boolean(opts.isChorus),
        isBackground: Boolean(opts.isBackground),
        isAdlib: Boolean(opts.isAdlib),
        isAccented: Boolean(opts.isAccented)
      }
    ) : null;
    const liftMult = accent ? accent.liftMult : 1;
    const scaleMult = accent ? accent.scaleMult : 1;
    const glowMult = accent ? accent.glowMult : 1;
    const xRatio = accent ? accent.xRatio : 0;
    const chorusBoost = !accent && opts.isChorus ? CHORUS_SWELL_BOOST : 1;
    if (opts.revealMode === "pop" && popEnabled) {
      const pPop = clamp2(typeof opts.progress === "number" ? opts.progress : 0, 0, 1);
      const popRise = smoothstep2(0, 0.22, pPop);
      const popTail = 1 - 0.25 * smoothstep2(0.8, 1, pPop);
      const popEnv = popRise * popTail;
      return {
        xTarget: clamp2(xRatio * fontSize * intensity * popEnv || 0, 0, MAX_X_OFFSET_RATIO * fontSize),
        yTarget: clamp2(preset.yRestRatio * 1.12 * fontSize * intensity * liftMult * popEnv || 0, MAX_POP_LIFT_RATIO * fontSize, 0),
        sTarget: clamp2(1 + (preset.sNormal - 1) * 1.2 * intensity * scaleMult * popEnv, 1, MAX_POP_SCALE),
        eTarget: clamp2((0.25 + 0.75 * popRise) * glowMult, 0, 1)
      };
    }
    if (opts.revealMode === "bloom") {
      const pBloom = clamp2(typeof opts.progress === "number" ? opts.progress : 0, 0, 1);
      const bloomRise = smoothstep2(0, 0.45, pBloom);
      const bloomTail = 1 - 0.3 * smoothstep2(0.75, 1, pBloom);
      const bloomEnv = bloomRise * bloomTail;
      const liftTarget = popEnabled ? clamp2(preset.yRestRatio * 1.08 * fontSize * intensity * liftMult * bloomEnv || 0, MAX_NORMAL_LIFT_RATIO * fontSize, 0) : 0;
      const scaleTarget = popEnabled || stretchEnabled ? clamp2(1 + (preset.sPeakMax - 1) * 1.15 * intensity * scaleMult * bloomEnv, 1, MAX_BLOOM_SCALE) : 1;
      return {
        xTarget: 0,
        yTarget: liftTarget,
        sTarget: scaleTarget,
        eTarget: clamp2((0.2 + 0.8 * bloomRise) * glowMult, 0, 1)
      };
    }
    const p = clamp2(typeof opts.progress === "number" ? opts.progress : 0, 0, 1);
    const fastWeight = computeFastWeight(dur);
    const sustainWeight = computeSustainWeight(dur);
    const rampEnd = 0.34 - 0.12 * fastWeight;
    const rise = smoothstep2(0, rampEnd, p);
    let xTarget = popEnabled ? xRatio * fontSize * intensity * rise : 0;
    const restY = popEnabled ? preset.yRestRatio * fontSize * intensity * liftMult : 0;
    let yTarget = restY * rise || 0;
    const normalScale = popEnabled ? 1 + (preset.sNormal - 1) * intensity * scaleMult : 1;
    let sTarget = 1 + (normalScale - 1) * rise;
    let eTarget = clamp2((0.25 + 0.75 * rise) * glowMult, 0, 1);
    if (stretchEnabled && sustainWeight > 0) {
      let heldEnv = 1;
      if (p < 0.38) heldEnv = smoothstep2(0, 0.38, p);
      else if (p > 0.7) heldEnv = 1 - 0.55 * smoothstep2(0.7, 1, p);
      if (popEnabled) {
        const heldExtraY = (preset.yHeldRatio - preset.yRestRatio) * fontSize * sustainWeight * intensity * liftMult;
        yTarget += heldExtraY * heldEnv;
      }
      const peakBonus = (preset.sPeakMax - 1) * sustainWeight * chorusBoost * intensity * scaleMult;
      const sustainScale = 1 + peakBonus * heldEnv;
      sTarget = Math.max(sTarget, sustainScale);
      eTarget = clamp2(Math.max(eTarget, (0.35 + 0.65 * heldEnv * sustainWeight * chorusBoost) * glowMult), 0, 1);
    }
    if (p > 0.72 && opts.isLineActive) {
      const tail = smoothstep2(0.72, 1, p) * 0.4;
      yTarget *= 1 - tail;
      sTarget = sTarget + (1 - sTarget) * tail;
      xTarget *= 1 - tail;
    }
    return {
      xTarget: clamp2(xTarget || 0, 0, MAX_X_OFFSET_RATIO * fontSize),
      yTarget: clamp2(yTarget, MAX_NORMAL_LIFT_RATIO * fontSize, 0),
      sTarget: clamp2(sTarget, 1, MAX_NORMAL_SCALE),
      eTarget
    };
  }
  function computeCharWaveBump(charIdx, numChars, progress, durationMs) {
    if (numChars <= 1) return 0;
    const p = clamp2(progress, 0, 1);
    if (p <= 0 || p >= 1) return 0;
    const s = Math.sin(p * Math.PI);
    const env = s * s;
    if (env <= 0) return 0;
    const sustainW = typeof durationMs === "number" && Number.isFinite(durationMs) ? computeSustainWeight(durationMs) : 1;
    if (sustainW <= 0) return 0;
    const norm = charIdx / (numChars - 1);
    const dist = norm - p;
    return Math.exp(-(dist * dist) / (2 * CHAR_WAVE_SIGMA * CHAR_WAVE_SIGMA)) * env * sustainW;
  }
  function computeCharHoldTransform(effectId, charIdx, numChars, progress, sustainWeight, fontSizePx = DEFAULT_FONT_SIZE_PX, intensity = 1) {
    if (numChars <= 1) return { y: 0, s: 1 };
    const p = clamp2(typeof progress === "number" ? progress : 0, 0, 1);
    if (p <= 0 || p >= 1) return { y: 0, s: 1 };
    const sustainW = typeof sustainWeight === "number" && Number.isFinite(sustainWeight) ? clamp2(sustainWeight, 0, 1) : 0;
    if (sustainW <= 0) return { y: 0, s: 1 };
    const safeInt = typeof intensity === "number" && Number.isFinite(intensity) ? clamp2(intensity, 0, 2) : 1;
    if (safeInt <= 0) return { y: 0, s: 1 };
    const sinP = Math.sin(p * Math.PI);
    const env = sinP * sinP;
    if (env <= 0) return { y: 0, s: 1 };
    const fontSize = safeFontSize(fontSizePx);
    const u = charIdx / (numChars - 1);
    const amp = env * sustainW * safeInt;
    if (effectId === "center_bloom") {
      const t = 2 * u - 1;
      const arch = 1 - t * t;
      const w2 = arch * amp;
      return { y: -0.055 * fontSize * w2, s: 1 + 0.045 * w2 };
    }
    if (effectId === "staircase_lift") {
      const local = smoothstep2(u * 0.55, u * 0.55 + 0.35, p) * (1 - smoothstep2(0.75, 1, p));
      const w2 = local * amp;
      return { y: -0.06 * fontSize * w2, s: 1 + 0.03 * w2 };
    }
    if (effectId === "shimmer_swell") {
      const dist2 = u - p;
      const g2 = Math.exp(-(dist2 * dist2) / (2 * CHAR_WAVE_SIGMA * CHAR_WAVE_SIGMA));
      const w2 = g2 * amp;
      return { y: -0.018 * fontSize * w2, s: 1 + 0.055 * w2 };
    }
    const dist = u - p;
    const g = Math.exp(-(dist * dist) / (2 * CHAR_WAVE_SIGMA * CHAR_WAVE_SIGMA));
    const w = g * amp;
    return { y: -0.055 * fontSize * w, s: 1 + 0.035 * w };
  }
  function formatTransform(x, y, s) {
    return `translate3d(${x.toFixed(3)}px, ${y.toFixed(3)}px, 0) scale(${s.toFixed(4)})`;
  }
  function createLyricSpringEngine() {
    const active = /* @__PURE__ */ new Set();
    function ensureState(sylDom) {
      if (!sylDom._spring) {
        sylDom._spring = {
          x: 0,
          vx: 0,
          xTarget: 0,
          y: 0,
          vy: 0,
          yTarget: 0,
          s: 1,
          vs: 0,
          sTarget: 1,
          e: 0,
          ve: 0,
          eTarget: 0,
          k: 115,
          c: 20.5,
          fontSizePx: DEFAULT_FONT_SIZE_PX,
          prevState: "future",
          lastTf: "",
          lastEnergy: ""
        };
      }
      return sylDom._spring;
    }
    function clearElementStyles(el, st) {
      if (!el || !el.style) return;
      if (st.lastTf !== "") {
        st.lastTf = "";
        el.style.transform = "";
      }
      if (st.lastEnergy !== "") {
        st.lastEnergy = "";
        if (typeof el.style.removeProperty === "function") {
          el.style.removeProperty("--syl-energy");
        }
      }
    }
    function setTarget(sylDom, state, opts = {}) {
      if (!sylDom || !sylDom.element) return;
      const style = opts.mainAnimationStyle || "apple_flow";
      const rawIntensity = typeof opts.wordMotionIntensity === "number" ? opts.wordMotionIntensity : 1;
      const intensity = Number.isFinite(rawIntensity) ? clamp2(rawIntensity, 0, 2) : 1;
      const fontSize = safeFontSize(opts.fontSizePx);
      if (opts.reducedMotion || style === "minimal_fade" || intensity <= 0) {
        if (sylDom._spring) {
          const st2 = sylDom._spring;
          st2.x = 0;
          st2.vx = 0;
          st2.xTarget = 0;
          st2.y = 0;
          st2.vy = 0;
          st2.yTarget = 0;
          st2.s = 1;
          st2.vs = 0;
          st2.sTarget = 1;
          st2.e = 0;
          st2.ve = 0;
          st2.eTarget = 0;
          st2.prevState = state;
          clearElementStyles(sylDom.element, st2);
          active.delete(sylDom);
        }
        return;
      }
      const { xTarget, yTarget, sTarget, eTarget } = computeSyllableTarget(state, opts);
      const hasExisting = Boolean(sylDom._spring && active.has(sylDom));
      if (!hasExisting && xTarget === 0 && yTarget === 0 && sTarget === 1 && eTarget === 0) {
        if (sylDom._spring) {
          const st2 = sylDom._spring;
          const atRest = st2.x === 0 && st2.y === 0 && st2.s === 1 && st2.e === 0;
          st2.prevState = state;
          if (atRest) return;
        } else {
          return;
        }
      }
      const st = ensureState(sylDom);
      const dur = typeof opts.durationMs === "number" && Number.isFinite(opts.durationMs) ? opts.durationMs : 250;
      const safeSettle = typeof opts.syllableSettleMs === "number" && Number.isFinite(opts.syllableSettleMs) && opts.syllableSettleMs > 0 ? opts.syllableSettleMs : BASELINE_SETTLE_MS;
      const isPopSinging = state === "singing" && opts.revealMode === "pop";
      const isBloomSinging = state === "singing" && opts.revealMode === "bloom";
      const wasBloom = st.lastRevealMode === "bloom" || opts.revealMode === "bloom";
      const passedSettle = safeSettle * (1 + 0.35 * computeSustainWeight(dur)) * (wasBloom ? BLOOM_SETTLE_MULT : 1);
      const attackSettle = Math.min(safeSettle, BASELINE_SETTLE_MS) + Math.max(0, safeSettle - BASELINE_SETTLE_MS) * 0.25;
      const preset = state === "passed" ? resolveSyllablePreset(style, passedSettle) : isPopSinging ? resolveSyllablePreset(style, BASELINE_SETTLE_MS, opts.durationMs) : resolveSyllablePreset(style, attackSettle, opts.durationMs);
      let speedMult = 1;
      const isFastSweep = state === "singing" && opts.revealMode === "sweep" && dur <= REVEAL_FAST_SWEEP_MAX_MS;
      if (state === "passed") {
        speedMult = wasBloom ? 0.76 : 0.8;
      } else if (isPopSinging) {
        speedMult = POP_ATTACK_SPEED_MULT;
      } else if (isBloomSinging) {
        speedMult = BLOOM_ATTACK_SPEED_MULT;
      } else if (isFastSweep) {
        speedMult = 1.08;
      } else if (Number.isInteger(opts.lineIdx) && Number.isInteger(opts.wordIdx)) {
        const accent = pickWordAccent(
          /** @type {number} */
          opts.lineIdx,
          /** @type {number} */
          opts.wordIdx,
          {
            isChorus: Boolean(opts.isChorus),
            isBackground: Boolean(opts.isBackground),
            isAdlib: Boolean(opts.isAdlib),
            isAccented: Boolean(opts.isAccented)
          }
        );
        speedMult = accent.speedMult;
      }
      const prevState = st.prevState;
      if (state === "singing") {
        st.lastRevealMode = opts.revealMode || st.lastRevealMode;
      } else if (state === "future") {
        st.lastRevealMode = void 0;
      }
      st.k = preset.k * speedMult * speedMult;
      st.c = preset.c * speedMult;
      st.fontSizePx = fontSize;
      st.xTarget = xTarget;
      st.yTarget = yTarget;
      st.sTarget = sTarget;
      st.eTarget = eTarget;
      const progress = typeof opts.progress === "number" && Number.isFinite(opts.progress) ? clamp2(opts.progress, 0, 1) : 0;
      if (isPopSinging && prevState !== "singing" && opts.syllablePopEnabled !== false && intensity > 0) {
        const popLift = Math.abs(clamp2(preset.yRestRatio * 1.12 * fontSize * intensity, MAX_POP_LIFT_RATIO * fontSize, 0));
        const popScaleBonus = clamp2((preset.sNormal - 1) * 1.2 * intensity, 0, MAX_POP_SCALE - 1);
        st.vy -= popLift * POP_VEL_NUDGE;
        st.vs += popScaleBonus * POP_VEL_NUDGE;
        st.ve = Math.max(st.ve, (eTarget - st.e) * POP_ENERGY_VEL_NUDGE);
      } else if (isBloomSinging && prevState !== "singing" && (opts.syllablePopEnabled !== false || opts.syllableStretchEnabled !== false) && intensity > 0) {
        st.ve = Math.max(st.ve, (eTarget - st.e) * BLOOM_ENERGY_VEL_NUDGE);
      } else if (state === "singing" && prevState !== "singing" && opts.syllablePopEnabled !== false && intensity > 0) {
        if (progress > 0) {
          st.ve = Math.max(st.ve, (eTarget - st.e) * SWEEP_ENERGY_VEL_NUDGE);
        }
        if (preset.onsetImpulseRatio > 0) {
          st.vy -= preset.onsetImpulseRatio * fontSize * intensity;
        }
      }
      st.prevState = state;
      active.add(sylDom);
    }
    function step(deltaMs) {
      if (active.size === 0) return true;
      const clampedMs = clamp2(
        typeof deltaMs === "number" && Number.isFinite(deltaMs) && deltaMs > 0 ? deltaMs : 16.6,
        0.1,
        MAX_DT_MS
      );
      const steps = clampedMs > SUBSTEP_THRESHOLD_MS ? Math.ceil(clampedMs / SUBSTEP_THRESHOLD_MS) : 1;
      const h = clampedMs / 1e3 / steps;
      for (const sylDom of active) {
        const st = sylDom._spring;
        const el = sylDom.element;
        if (!st || !el || !el.style) {
          active.delete(sylDom);
          continue;
        }
        const k = st.k;
        const c = st.c;
        if (k <= 0) {
          st.x = 0;
          st.vx = 0;
          st.y = 0;
          st.vy = 0;
          st.s = 1;
          st.vs = 0;
          st.e = 0;
          st.ve = 0;
          clearElementStyles(el, st);
          active.delete(sylDom);
          continue;
        }
        for (let i = 0; i < steps; i++) {
          const ax = -k * (st.x - st.xTarget) - c * st.vx;
          st.vx += ax * h;
          st.x += st.vx * h;
          const ay = -k * (st.y - st.yTarget) - c * st.vy;
          st.vy += ay * h;
          st.y += st.vy * h;
          const as = -k * (st.s - st.sTarget) - c * st.vs;
          st.vs += as * h;
          st.s += st.vs * h;
          const ke = st.eTarget > st.e ? k * 1.5 : k;
          const ce = st.eTarget > st.e ? c * 1.22474487139 : c;
          const ae = -ke * (st.e - st.eTarget) - ce * st.ve;
          st.ve += ae * h;
          st.e += st.ve * h;
        }
        const xSettled = Math.abs(st.x - st.xTarget) < X_SETTLE_EPS && Math.abs(st.vx) < VX_SETTLE_EPS;
        const ySettled = Math.abs(st.y - st.yTarget) < Y_SETTLE_EPS && Math.abs(st.vy) < VY_SETTLE_EPS;
        const sSettled = Math.abs(st.s - st.sTarget) < S_SETTLE_EPS && Math.abs(st.vs) < VS_SETTLE_EPS;
        const eSettled = Math.abs(st.e - st.eTarget) < E_SETTLE_EPS && Math.abs(st.ve) < VE_SETTLE_EPS;
        if (xSettled) {
          st.x = st.xTarget;
          st.vx = 0;
        }
        if (ySettled) {
          st.y = st.yTarget;
          st.vy = 0;
        }
        if (sSettled) {
          st.s = st.sTarget;
          st.vs = 0;
        }
        if (eSettled) {
          st.e = st.eTarget;
          st.ve = 0;
        }
        if (xSettled && ySettled && sSettled && eSettled && st.xTarget === 0 && st.yTarget === 0 && st.sTarget === 1 && st.eTarget === 0) {
          clearElementStyles(el, st);
          active.delete(sylDom);
          continue;
        }
        const tf = formatTransform(st.x, st.y, st.s);
        if (tf !== st.lastTf) {
          st.lastTf = tf;
          el.style.transform = tf;
        }
        const energyStr = clamp2(st.e, 0, 1).toFixed(2);
        if (energyStr !== st.lastEnergy && typeof el.style.setProperty === "function") {
          st.lastEnergy = energyStr;
          el.style.setProperty("--syl-energy", energyStr);
        }
      }
      return active.size === 0;
    }
    function clearAll() {
      for (const sylDom of active) {
        const st = sylDom._spring;
        if (st) {
          st.x = 0;
          st.vx = 0;
          st.xTarget = 0;
          st.y = 0;
          st.vy = 0;
          st.yTarget = 0;
          st.s = 1;
          st.vs = 0;
          st.sTarget = 1;
          st.e = 0;
          st.ve = 0;
          st.eTarget = 0;
          st.prevState = "future";
          clearElementStyles(sylDom && sylDom.element, st);
        }
      }
      active.clear();
    }
    function clearOne(sylDom) {
      if (!sylDom) return;
      if (sylDom._spring) {
        const st = sylDom._spring;
        st.x = 0;
        st.vx = 0;
        st.xTarget = 0;
        st.y = 0;
        st.vy = 0;
        st.yTarget = 0;
        st.s = 1;
        st.vs = 0;
        st.sTarget = 1;
        st.e = 0;
        st.ve = 0;
        st.eTarget = 0;
        st.prevState = "future";
        clearElementStyles(sylDom.element, st);
      }
      active.delete(sylDom);
    }
    return {
      setTarget,
      step,
      clearAll,
      clearOne,
      getActiveCount: () => active.size,
      isSettled: () => active.size === 0
    };
  }
  function createLineCascadeEngine() {
    const active = /* @__PURE__ */ new Set();
    function ensureState(lDom, initialY) {
      if (!lDom._cascade) {
        lDom._cascade = {
          y: initialY,
          vy: 0,
          targetY: initialY,
          pendingTargetY: initialY,
          k: 105,
          c: 19.45,
          delayMs: 0,
          lastTranslate: ""
        };
      }
      return lDom._cascade;
    }
    function setScrollTarget(lyricDom2, activeIdx, prevIdx, targetScrollY2, baseScrollY, opts = {}) {
      if (!lyricDom2 || lyricDom2.length === 0 || typeof activeIdx !== "number" || activeIdx < 0) return;
      const mode = opts.mode || "springy";
      if (opts.reducedMotion || mode === "off") {
        clearAll();
        return;
      }
      const preset = Object.prototype.hasOwnProperty.call(LINE_CASCADE_PRESETS, mode) ? LINE_CASCADE_PRESETS[mode] : LINE_CASCADE_PRESETS.springy;
      if (preset.k <= 0) {
        clearAll();
        return;
      }
      const safeTarget = Number.isFinite(targetScrollY2) ? Math.max(0, targetScrollY2) : 0;
      const safeBase = Number.isFinite(baseScrollY) ? Math.max(0, baseScrollY) : 0;
      const isBackward = typeof prevIdx === "number" && prevIdx >= 0 && activeIdx < prevIdx;
      const startIdx = Math.max(0, activeIdx - 3);
      const endIdx = Math.min(lyricDom2.length - 1, activeIdx + 7);
      const exitStepMs = Math.round(preset.staggerMs * 0.6);
      for (let i = startIdx; i <= endIdx; i++) {
        const lDom = lyricDom2[i];
        if (!lDom || !lDom.element) continue;
        const wasActive = active.has(lDom);
        const st = ensureState(lDom, safeBase);
        if (!wasActive) {
          st.y = safeBase;
          st.vy = 0;
          st.targetY = safeBase;
          st.pendingTargetY = safeBase;
        }
        let delayMs = 0;
        if (i !== activeIdx) {
          if (isBackward) {
            delayMs = i < activeIdx ? Math.min(2, activeIdx - i) * exitStepMs : Math.min(6, i - activeIdx) * preset.staggerMs;
          } else {
            delayMs = i > activeIdx ? Math.min(6, i - activeIdx) * preset.staggerMs : Math.min(2, activeIdx - i) * exitStepMs;
          }
        }
        st.k = preset.k;
        st.c = preset.c;
        if (delayMs === 0) {
          st.targetY = safeTarget;
          st.pendingTargetY = safeTarget;
          st.delayMs = 0;
        } else {
          st.pendingTargetY = safeTarget;
          st.delayMs = delayMs;
        }
        if (lDom.element.style) lDom.element.style.willChange = "translate";
        active.add(lDom);
      }
    }
    function step(deltaMs, baseScrollY = 0) {
      if (active.size === 0) return true;
      const safeBase = Number.isFinite(baseScrollY) ? baseScrollY : 0;
      const clampedMs = clamp2(
        typeof deltaMs === "number" && Number.isFinite(deltaMs) && deltaMs > 0 ? deltaMs : 16.6,
        0.1,
        MAX_DT_MS
      );
      const steps = clampedMs > 8.33 ? Math.ceil(clampedMs / 8.33) : 1;
      const h = clampedMs / 1e3 / steps;
      for (const lDom of active) {
        const st = lDom._cascade;
        const el = lDom.element;
        if (!st || !el || !el.style) {
          active.delete(lDom);
          continue;
        }
        if (st.delayMs > 0) {
          st.delayMs -= clampedMs;
          if (st.delayMs <= 0) {
            st.delayMs = 0;
            st.targetY = st.pendingTargetY;
          }
        } else if (st.targetY !== st.pendingTargetY) {
          st.targetY = st.pendingTargetY;
        }
        for (let i = 0; i < steps; i++) {
          const a = -st.k * (st.y - st.targetY) - st.c * st.vy;
          st.vy += a * h;
          st.y += st.vy * h;
        }
        const lineSettled = st.delayMs <= 0 && st.targetY === st.pendingTargetY && Math.abs(st.y - st.targetY) < LINE_Y_SETTLE_EPS && Math.abs(st.vy) < LINE_VY_SETTLE_EPS;
        if (lineSettled) {
          st.y = st.targetY;
          st.vy = 0;
        }
        const rawOffset = safeBase - st.y;
        const offset = clamp2(rawOffset, -180, 180);
        if (lineSettled && Math.abs(rawOffset) < LINE_Y_SETTLE_EPS) {
          if (st.lastTranslate !== "") {
            st.lastTranslate = "";
            el.style.translate = "";
          }
          el.style.willChange = "";
          active.delete(lDom);
          continue;
        }
        const next = `0 ${offset.toFixed(2)}px`;
        if (next !== st.lastTranslate) {
          st.lastTranslate = next;
          el.style.translate = next;
        }
      }
      return active.size === 0;
    }
    function clearAll() {
      for (const lDom of active) {
        const st = lDom._cascade;
        if (st) {
          st.y = st.targetY;
          st.pendingTargetY = st.targetY;
          st.vy = 0;
          st.delayMs = 0;
          st.lastTranslate = "";
        }
        if (lDom && lDom.element && lDom.element.style) {
          lDom.element.style.translate = "";
          lDom.element.style.willChange = "";
        }
      }
      active.clear();
    }
    return {
      setScrollTarget,
      step,
      clearAll,
      getActiveCount: () => active.size,
      isSettled: () => active.size === 0
    };
  }

  // frontend/src/legacy-lyric-motion.js
  var ANTICIPATION_MS = 480;
  var ANTICIPATION_LIFT_PX = 0.9;
  var ANTICIPATION_GROWTH = 0.012;
  function leanTransform(b, amp) {
    if (!(b > 0)) return "";
    return `translate3d(0, ${(-ANTICIPATION_LIFT_PX * b * amp).toFixed(2)}px, 0) scale(${(1 + ANTICIPATION_GROWTH * b * amp).toFixed(3)})`;
  }
  function anticipationBias(sylDom, ms) {
    const start = sylDom && sylDom.startTimeMs;
    if (!(start > 0) || typeof ms !== "number") return 0;
    const lead = start - ms;
    if (lead <= 0 || lead > ANTICIPATION_MS) return 0;
    return (1 - lead / ANTICIPATION_MS) ** 2;
  }
  function leanRelease(sylDom, ms, dur, amp = 1) {
    if (!sylDom || !(sylDom.leanCarry > 0) || typeof ms !== "number") return "";
    const windowMs = Math.min(ANTICIPATION_MS, Math.max(1, dur * 0.9));
    const released = 1 - Math.max(0, ms - sylDom.startTimeMs) / windowMs;
    return leanTransform(sylDom.leanCarry * Math.max(0, Math.min(1, released)), Math.min(1, amp));
  }
  var MOTION_VARIANTS = {
    normal: [
      { id: "lift", f: (c) => ({ y: Math.sin(c.t / 270) * 0.9 * c.e - c.e * 1.1, r: Math.sin(c.t / 270) * 0.45 * c.e }) },
      { id: "hop", f: (c) => {
        const b = Math.sin(Math.min(1, c.p * 1.7) * Math.PI);
        return { y: -b * 1.4 * c.e - c.e * 0.4, s: 1 + b * 0.018 * c.e };
      }, special: true, grows: true },
      { id: "tilt", f: (c) => ({ r: Math.sin(c.t / 300) * 0.7 * c.e, y: -c.e * 0.7, s: 1 + Math.sin(c.t / 300) * 8e-3 * c.e }) },
      { id: "breathe", f: (c) => ({ s: 1 + Math.sin(c.p * Math.PI) * 0.035 * c.e, y: -c.e * 0.9 }), grows: true },
      { id: "drift", f: (c) => ({ x: Math.sin(c.t / 340) * 1.2 * c.e, y: -c.e * 0.7 }) },
      { id: "bob", f: (c) => ({ y: Math.sin(c.t / 230) * 1 * c.e - c.e * 0.9 }) },
      { id: "swell", f: (c) => ({ s: 1 + (0.35 + 0.65 * c.p) * 0.028 * c.e, y: -c.e * 1 }), special: true, grows: true },
      { id: "lean", f: (c) => ({ r: Math.sin(c.p * Math.PI) * 0.6 * c.e, y: -c.e * 0.9, x: (0.5 - c.p) * 0.8 * c.e }), special: true },
      { id: "tide", f: (c) => ({ x: Math.sin(c.p * Math.PI) * 0.9 * c.e, y: -Math.sin(c.p * Math.PI) * 0.8 * c.e }) },
      { id: "knee", f: (c) => {
        const b = Math.exp(-c.p * 3.2);
        return { y: -(1 - b) * 1.1 * c.e, s: 1 - b * 0.01 * c.e };
      } },
      { id: "swaylo", f: (c) => ({ y: Math.sin(c.t / 310 + c.parity * 1.6) * 0.9 * c.e - c.e * 0.5, s: 1 + Math.sin(c.t / 310) * 6e-3 * c.e }) },
      { id: "swellSoft", grows: true, f: (c) => ({ s: 1 + Math.sin(Math.min(1, c.p * 1.3) * Math.PI) * 0.03 * c.e, y: -Math.sin(c.p * Math.PI) * 0.7 * c.e }) }
    ],
    fast: [
      { id: "tick", f: (c) => {
        const b = 1 - Math.min(1, c.p * 2.2);
        return { y: -b * 1.1 * c.e, s: 1 + b * 0.02 * c.e };
      } },
      { id: "snap", f: (c) => {
        const b = Math.exp(-c.p * 4.5);
        return { s: 1 + b * 0.024 * c.e, y: -b * 0.5 * c.e };
      }, special: true, grows: true },
      { id: "flick", f: (c) => {
        const b = Math.exp(-c.p * 4);
        return { x: -b * 1 * c.e };
      }, special: true },
      { id: "blip", f: (c) => ({ y: Math.sin(Math.min(1, c.p * 1.4) * Math.PI) * -0.9 * c.e, s: 1 + Math.sin(c.p * Math.PI) * 0.012 * c.e }), grows: true },
      { id: "skim", f: (c) => ({ y: -c.e * 0.7 }) },
      { id: "jitter", f: (c) => ({ y: Math.sin(c.t / 90) * 0.8 * c.e - c.e * 0.5, s: 1 + Math.sin(c.t / 90) * 8e-3 * c.e }) },
      { id: "pat", f: (c) => {
        const b = Math.exp(-c.p * 3.6);
        return { y: -b * 0.9 * c.e, s: 1 + b * 0.014 * c.e };
      } },
      { id: "skip", f: (c) => {
        const b = Math.sin(Math.min(1, c.p * 2) * Math.PI);
        return { y: -b * 1 * c.e, x: (c.parity ? 1 : -1) * b * 0.5 * c.e };
      } },
      { id: "glide2", f: (c) => ({ x: Math.sin(c.t / 150) * 0.7 * c.e, y: -c.e * 0.5 }) }
    ],
    hold: [
      {
        id: "wave",
        chars: true,
        special: true,
        grows: true,
        f: (c) => ({ y: -c.e * 1.5, s: 1 + c.e * 0.012 }),
        fc: (c) => ({ y: -c.e * 1.1 + Math.sin(c.p * Math.PI * 2 * 1.6 - c.k * 0.7) * c.e * 1.2 })
      },
      {
        id: "ripple",
        chars: true,
        special: true,
        grows: true,
        f: (c) => ({ y: -c.e * 1 }),
        fc: (c) => {
          const wave = Math.sin((c.p * 2 - 0.5) * Math.PI - c.k * 0.9);
          return { s: 1 + wave * 0.022 * c.e, y: -wave * 0.6 * c.e };
        }
      },
      { id: "bloom", special: true, grows: true, f: (c) => ({ s: 1 + Math.sin(c.p * Math.PI) * 0.04 * c.e, y: -c.e * 1.3 }) },
      {
        id: "ladder",
        chars: true,
        special: true,
        f: () => ({}),
        fc: (c) => {
          const local = Math.max(0, Math.min(1, (c.p - c.k / Math.max(1, c.n) * 0.55) * 3));
          return { y: -local * 1.8 * c.e, s: 1 + local * 0.018 * c.e };
        }
      },
      { id: "swing", f: (c) => ({ r: Math.sin(c.p * Math.PI * 2 * 0.85) * 0.8 * c.e, y: -c.e * 1.2, x: Math.sin(c.p * Math.PI * 2 * 0.85) * 0.7 * c.e }) },
      {
        id: "xwave",
        chars: true,
        special: true,
        f: () => ({}),
        fc: (c) => ({ x: Math.sin(c.p * Math.PI * 2 * 1.3 - c.k * 0.8) * 1.3 * c.e })
      },
      { id: "float", f: (c) => ({ y: -c.e * 1.5 + Math.sin(c.p * Math.PI * 2) * 0.8 * c.e }) },
      {
        id: "shimmer",
        chars: true,
        f: (c) => ({ y: -Math.sin(c.p * Math.PI) * 1.2 * c.e }),
        fc: (c) => ({ s: 1 + Math.sin(c.p * Math.PI * 2 * 1.2 - c.k * 0.55) * 0.014 * c.e })
      },
      { id: "surge", grows: true, f: (c) => {
        const b = Math.sin(Math.min(1, c.p * 1.35) * Math.PI);
        return { y: -b * 1.9 * c.e, s: 1 + b * 0.016 * c.e };
      } },
      {
        id: "cradle",
        chars: true,
        f: (c) => ({ y: -Math.sin(c.p * Math.PI) * 1.3 * c.e }),
        fc: (c) => ({ y: -Math.abs(Math.sin(c.p * Math.PI - c.k * 0.7)) * 0.9 * c.e })
      }
    ],
    backing: [
      { id: "ghost", f: (c) => ({ y: Math.sin(c.t / 420) * 0.7 * c.e - c.e * 0.6, s: 1 + Math.sin(c.t / 420) * 6e-3 * c.e }) },
      { id: "echo", f: (c) => ({ x: Math.sin(c.t / 560) * 1 * c.e, y: -c.e * 0.5 }) },
      { id: "hum", f: (c) => ({ s: 1 + Math.sin(c.p * Math.PI) * 0.032 * c.e }) },
      { id: "veil", f: (c) => ({ y: -c.e * 0.6, s: 1 - c.e * 0.012 }) },
      { id: "hush", f: (c) => ({ y: -c.e * 0.45, s: 1 - Math.sin(c.p * Math.PI) * 0.018 * c.e }) },
      { id: "runnel", f: (c) => ({ x: Math.sin(c.p * Math.PI) * 1.1 * c.e, y: -c.e * 0.4, s: 1 + c.e * 8e-3 }) }
    ],
    chorus: [
      { id: "chorusLeap", special: true, grows: true, f: (c) => {
        const b = Math.sin(Math.min(1, c.p * 1.5) * Math.PI);
        return { y: -b * 2 * c.e, s: 1 + b * 0.03 * c.e, r: Math.sin(c.p * Math.PI) * 0.5 * c.e };
      } },
      { id: "chorusBeat", special: true, grows: true, f: (c) => {
        const beat = Math.sin(c.t / 240);
        return { s: 1 + beat * 0.016 * c.e, y: -Math.abs(beat) * 1.1 * c.e };
      } },
      {
        id: "chorusSweep",
        chars: true,
        special: true,
        f: (c) => ({ y: -c.e * 1.5 }),
        fc: (c) => {
          const local = Math.max(0, Math.min(1, (c.p - c.k / Math.max(1, c.n) * 0.6) * 2.6));
          return { y: -local * 2.6 * c.e, s: 1 + local * 0.03 * c.e };
        }
      },
      {
        id: "chorusRipple",
        chars: true,
        special: true,
        grows: true,
        f: (c) => ({ s: 1 + c.e * 0.012 }),
        fc: (c) => {
          const wave = Math.sin((c.p * 2.2 - 0.6) * Math.PI - c.k * 0.85);
          return { s: 1 + wave * 0.035 * c.e, y: -wave * 0.9 * c.e };
        }
      },
      { id: "chorusTilt", special: true, f: (c) => ({ r: (c.parity ? 0.6 : -0.6) * c.e * (0.6 + 0.4 * Math.sin(c.p * Math.PI)), y: -c.e * 1.6, s: 1 + c.e * 0.018 }) },
      { id: "chorusSwell", special: true, grows: true, f: (c) => ({ s: 1 + (0.3 + 0.7 * c.p) * 0.042 * c.e, y: -c.e * 1.5, x: Math.sin(c.p * Math.PI) * 0.9 * c.e }) },
      { id: "chorusArc", special: true, grows: true, f: (c) => {
        const b = Math.sin(c.p * Math.PI);
        return { y: -b * 1.8 * c.e, s: 1 + b * 0.022 * c.e, x: (c.parity ? 1 : -1) * b * 0.4 * c.e };
      } },
      {
        id: "chorusRing",
        chars: true,
        special: true,
        f: (c) => ({ y: -c.e * 1.4 }),
        fc: (c) => {
          const local = Math.max(0, Math.min(1, c.p * 1.6 - c.k * 0.25));
          return { y: -Math.sin(local * Math.PI) * 1.4 * c.e, s: 1 + c.e * 0.01 };
        }
      }
    ],
    chorusHold: [
      {
        id: "chorusChant",
        chars: true,
        special: true,
        f: (c) => ({ y: -c.e * 1.5 }),
        fc: (c) => ({ y: -c.e * 1.1, s: 1 + c.e * 0.012 })
      },
      {
        id: "chorusWaveBig",
        chars: true,
        special: true,
        grows: true,
        f: (c) => ({ y: -c.e * 1.5 }),
        fc: (c) => ({ y: -c.e * 1.5 + Math.sin(c.p * Math.PI * 2 * 2 - c.k * 0.9) * c.e * 1.9 })
      },
      {
        id: "chorusChime",
        chars: true,
        special: true,
        f: (c) => ({ y: -c.e * 1.5 }),
        fc: (c) => ({ s: 1 + Math.sin(c.p * Math.PI * 2 * 1.5 - c.k * 0.75) * 0.02 * c.e, y: -c.e * 0.4 })
      },
      { id: "chorusSway", special: true, f: (c) => ({ x: Math.sin(c.p * Math.PI * 2) * 0.9 * c.e, y: -c.e * 1.4, s: 1 + Math.sin(c.p * Math.PI) * 0.012 * c.e }) }
    ],
    adlib: [
      { id: "sigh", f: (c) => ({ y: (0.4 + c.p * 0.9) * c.e - c.e * 0.3, s: 1 - c.p * 0.02 * c.e }) },
      { id: "coo", f: (c) => ({ y: -Math.sin(c.p * Math.PI) * 1.6 * c.e, s: 1 + Math.sin(c.p * Math.PI) * 0.018 * c.e }) },
      { id: "dodge", f: (c) => ({ x: (c.parity ? 1 : -1) * Math.sin(c.p * Math.PI) * 1.2 * c.e }) },
      { id: "peek", f: (c) => ({ y: -(1 - Math.min(1, c.p * 2)) * 1.4 * c.e, s: 1 + (1 - Math.min(1, c.p * 2)) * 0.015 * c.e }) },
      { id: "murmur", f: (c) => ({ y: Math.sin(c.t / 180) * 0.7 * c.e - c.e * 0.5, x: Math.cos(c.t / 260) * 0.6 * c.e }) },
      { id: "swaylet", f: (c) => ({ r: (c.parity ? 1 : -1) * Math.sin(c.p * Math.PI) * 0.5 * c.e, y: -c.e * 0.6 }) },
      { id: "flicker", f: (c) => ({ s: 1 + Math.sin(Math.min(1, c.p * 2.4) * Math.PI) * 0.022 * c.e, y: -c.e * 0.6 }), special: true },
      { id: "wisp", f: (c) => ({ y: -c.e * 0.5, s: 1 + c.e * 0.012, x: Math.sin(c.p * Math.PI) * 0.7 * c.e }) },
      { id: "nudge", f: (c) => ({ x: (c.parity ? -1 : 1) * Math.sin(Math.min(1, c.p * 1.6) * Math.PI) * 0.9 * c.e }) },
      { id: "settle", f: (c) => {
        const b = Math.exp(-c.p * 2.6);
        return { s: 1 - b * 0.018 * c.e, y: -Math.sin(c.p * Math.PI) * 0.5 * c.e };
      } }
    ]
  };
  var QUIET_FALLBACKS = {
    normal: "lift",
    fast: "tick",
    hold: "float",
    chorus: "chorusBeat",
    chorusHold: "chorusChant",
    adlib: "coo",
    backing: "ghost"
  };
  function variantPoolFor(sylDom, lDom) {
    const dur = sylDom && sylDom.durationMs || 250;
    const chorus = !!(lDom && lDom.isChorus);
    if (lDom && lDom.isBackground) return MOTION_VARIANTS.backing;
    if (chorus && dur >= 1e3) return MOTION_VARIANTS.chorusHold;
    if (chorus) return MOTION_VARIANTS.chorus;
    if (dur >= 1e3) return MOTION_VARIANTS.hold;
    if (dur <= 200) return MOTION_VARIANTS.fast;
    if (lDom && lDom.isAdlib) return MOTION_VARIANTS.adlib;
    return MOTION_VARIANTS.normal;
  }
  function pickVariant(lDom, sylDom, sIdx) {
    const pool = variantPoolFor(sylDom, lDom);
    if (!pool || pool.length === 0) return null;
    const poolName = pool === MOTION_VARIANTS.normal ? "normal" : pool === MOTION_VARIANTS.fast ? "fast" : pool === MOTION_VARIANTS.hold ? "hold" : pool === MOTION_VARIANTS.backing ? "backing" : pool === MOTION_VARIANTS.chorus ? "chorus" : pool === MOTION_VARIANTS.chorusHold ? "chorusHold" : "adlib";
    const lineIdx = lDom && lDom.index || 0;
    const idx = (Math.max(0, sIdx) + lineIdx * 3) % pool.length;
    let v = pool[idx];
    const lineSylCount = lDom && Array.isArray(lDom.words) ? lDom.words.reduce((a, w) => a + (w && Array.isArray(w.syllables) ? w.syllables.length : 0), 0) : 1;
    const budget = Math.min(3, Math.max(1, Math.round(lineSylCount / 7)));
    const specialsBefore = lDom && lDom.specialsUsed || 0;
    if (v.special && specialsBefore >= budget && !(lDom && lDom.isChorus)) {
      const quietPool = pool.filter((x) => !x.special);
      if (quietPool.length > 0) {
        const startIdx = Math.max(0, quietPool.findIndex((x) => x.id === QUIET_FALLBACKS[poolName]));
        v = quietPool[(startIdx + (lDom && lDom.quietCursor || 0)) % quietPool.length];
        if (lDom) lDom.quietCursor = (lDom.quietCursor || 0) + 1;
      }
    } else if (v.special && specialsBefore < budget && lDom) {
      lDom.specialsUsed = specialsBefore + 1;
    }
    return v;
  }
  var _ctx = {
    e: 0,
    e0: 0,
    p: 0.5,
    t: 0,
    d: 250,
    k: 0,
    n: 1,
    parity: 0
  };
  function clearLegacySyllableTransforms(sylDom) {
    if (!sylDom) return;
    if (sylDom.baseEl && sylDom.baseEl.style && sylDom.baseEl.style.transform) {
      sylDom.baseEl.style.transform = "";
    }
    if (sylDom.highlightEl && sylDom.highlightEl.style && sylDom.highlightEl.style.transform) {
      sylDom.highlightEl.style.transform = "";
    }
    if (sylDom.numChars > 0) {
      for (let c = 0; c < sylDom.numChars; c++) {
        if (sylDom.baseChars && sylDom.baseChars[c] && sylDom.baseChars[c].style && sylDom.baseChars[c].style.transform) {
          sylDom.baseChars[c].style.transform = "";
        }
        if (sylDom.highlightChars && sylDom.highlightChars[c] && sylDom.highlightChars[c].style && sylDom.highlightChars[c].style.transform) {
          sylDom.highlightChars[c].style.transform = "";
        }
      }
    }
    sylDom.anticipation = "";
    sylDom.leanBias = 0;
    sylDom.leanCarry = 0;
    sylDom._hasLegacyMotion = false;
  }
  function applyLegacySyllableMotion(sylDom, state, opts = {}) {
    if (!sylDom) return;
    if (opts.reducedMotion) {
      if (sylDom._hasLegacyMotion || sylDom.anticipation) {
        clearLegacySyllableTransforms(sylDom);
      }
      return;
    }
    const ms = typeof opts.ms === "number" ? opts.ms : null;
    const amp = typeof opts.amp === "number" && Number.isFinite(opts.amp) ? Math.max(0, Math.min(2, opts.amp)) : 1;
    const lDom = opts.lDom || null;
    if (state === "passed") {
      if (sylDom._hasLegacyMotion || sylDom.anticipation) {
        clearLegacySyllableTransforms(sylDom);
      }
      return;
    }
    if (state === "future") {
      const bias = anticipationBias(sylDom, ms);
      sylDom.leanBias = bias;
      const lead = leanTransform(bias, Math.min(1, amp));
      if (lead !== sylDom.anticipation) {
        sylDom.anticipation = lead;
        sylDom._hasLegacyMotion = Boolean(lead);
        if (sylDom.baseEl && sylDom.baseEl.style) sylDom.baseEl.style.transform = lead;
        if (sylDom.highlightEl && sylDom.highlightEl.style) sylDom.highlightEl.style.transform = lead;
      }
      return;
    }
    if (sylDom._legacyPrevState !== "singing") {
      sylDom.leanCarry = sylDom.leanBias || 0;
      sylDom.leanBias = 0;
    }
    sylDom._legacyPrevState = state;
    sylDom._hasLegacyMotion = true;
    if (!sylDom.variant) {
      let wordIdx = 0;
      let targetWord = null;
      if (lDom && Array.isArray(lDom.words)) {
        for (let w = 0; w < lDom.words.length; w++) {
          const wObj = lDom.words[w];
          if (wObj && Array.isArray(wObj.syllables) && wObj.syllables.indexOf(sylDom) !== -1) {
            wordIdx = w;
            targetWord = wObj;
            break;
          }
        }
      }
      if (targetWord && targetWord._legacyVariant) {
        sylDom.variant = targetWord._legacyVariant;
      } else {
        const picked = pickVariant(lDom, sylDom, wordIdx);
        sylDom.variant = picked;
        if (targetWord) targetWord._legacyVariant = picked;
      }
    }
    const p = opts.progress !== null && opts.progress !== void 0 ? opts.progress : 0.5;
    const halfSine = Math.sin(p * Math.PI);
    const envelope = halfSine * halfSine;
    const dur = sylDom.durationMs || (sylDom.isExtended ? 900 : 250);
    const t = ms !== null ? ms : 0;
    _ctx.e = envelope * Math.min(1, dur / 520);
    _ctx.e0 = envelope;
    _ctx.p = p;
    _ctx.t = t;
    _ctx.d = dur;
    _ctx.k = 0;
    _ctx.n = sylDom.numChars || 1;
    _ctx.parity = sylDom.parity || 0;
    const scaleOf = (s) => Math.max(0.82, Math.min(1.38, 1 + (s - 1) * amp)).toFixed(3);
    const xy = (v, limit) => Math.max(-limit, Math.min(limit, v * amp)).toFixed(2);
    const rotOf = (r) => Math.max(-9, Math.min(9, r * amp)).toFixed(3);
    const buildTransform = (o) => {
      const parts = [];
      if (o.x || o.y) parts.push(`translate3d(${xy(o.x || 0, 12)}px, ${xy(o.y || 0, 14)}px, 0)`);
      if (o.r) parts.push(`rotate(${rotOf(o.r)}deg)`);
      if (o.s) parts.push(`scale(${scaleOf(o.s)})`);
      return parts.length ? parts.join(" ") : "";
    };
    const variant = sylDom.variant;
    if (!variant) return;
    const lean = leanRelease(sylDom, ms, dur, amp);
    const motion = buildTransform(variant.f(_ctx));
    const layerTransform = lean && motion ? `${lean} ${motion}` : lean || motion;
    if (sylDom.baseEl && sylDom.baseEl.style) sylDom.baseEl.style.transform = layerTransform;
    if (sylDom.highlightEl && sylDom.highlightEl.style) sylDom.highlightEl.style.transform = layerTransform;
    if (variant.fc && sylDom.numChars > 1) {
      for (let c = 0; c < sylDom.numChars; c++) {
        _ctx.k = c;
        const tf = buildTransform(variant.fc(_ctx));
        if (sylDom.baseChars && sylDom.baseChars[c] && sylDom.baseChars[c].style) {
          sylDom.baseChars[c].style.transform = tf;
        }
        if (sylDom.highlightChars && sylDom.highlightChars[c] && sylDom.highlightChars[c].style) {
          sylDom.highlightChars[c].style.transform = tf;
        }
      }
      _ctx.k = 0;
    }
  }

  // frontend/src/bootstrap-modules.js
  if (typeof window !== "undefined") {
    window.__paprikaModules = {
      ipc,
      getHostBackend,
      HOST_IPC_ENTRYPOINTS,
      verifyInboundContracts,
      SettingsStore,
      UNIFIED_SCHEMA_VERSION,
      customizationContract,
      customSelect: CustomSelect,
      backdropMesh: BackdropMesh,
      MESH_SIZE,
      FRAME_INTERVAL_MS,
      CROSSFADE_DURATION_MS,
      extractMeshPalette,
      pickAccentColor,
      createBackdropMeshRenderer,
      createPlaybackClock,
      SEEK_GUARD_MS,
      SYNC_IGNORE_MS,
      SYNC_SNAP_MS,
      SYNC_GLIDE_MS,
      SYNC_GLIDE_TAU_MS,
      SYNC_SOFT_TAU_MS,
      SYNC_JUMP_THRESHOLD_MS,
      createBackdropRenderer,
      COVER_BAKE_SIZE,
      COVER_BAKE_PAD,
      MESH_SAMPLE_SIZE,
      BACKDROP_MODES,
      GAP_MIN_MS,
      INTERLUDE_ENTER_MS,
      INTERLUDE_COLLAPSE_MS,
      INTERLUDE_BREATHE_PERIOD_MS,
      smoothstep,
      createInterludeDotsOutput,
      computeInterludeDotsState,
      shouldShowInterlude,
      createLyricSpringEngine,
      createLineCascadeEngine,
      computeCharWaveBump,
      computeCharHoldTransform,
      pickWordAccent,
      pickHoldEffect,
      WORD_ACCENTS,
      HOLD_EFFECT_IDS,
      computeSustainWeight,
      computeFastWeight,
      resolveScrollPreset,
      resolveSyllablePreset,
      computeSyllableTarget,
      LINE_CASCADE_PRESETS,
      WORD_REVEAL_MODES,
      pickWordRevealMode,
      computeWordPopOpacity,
      computeWordBloomOpacity,
      computeLetterRevealProgress,
      computeLetterRevealLift,
      MOTION_VARIANTS,
      QUIET_FALLBACKS,
      variantPoolFor,
      pickVariant,
      anticipationBias,
      leanTransform,
      leanRelease,
      applyLegacySyllableMotion,
      clearLegacySyllableTransforms
    };
    if (!window.UIMotion) {
      window.UIMotion = UIMotion;
    }
    window.syncCustomSelects = syncCustomSelects;
    window.upgradeCustomSelects = upgradeCustomSelects;
    window.closeAllCustomSelects = closeAllCustomSelects;
    initCustomSelectAutoUpgrade();
  }

  // frontend/src/legacy-app.js
  var DEFAULT_LATENCY_MS = 800;
  var isPlaying = false;
  var renderLoopActive = false;
  var playheadMs = 0;
  var renderMs = 0;
  var latencyOffsetMs = DEFAULT_LATENCY_MS;
  var currentTrackOffsetIsDefault = true;
  var lastTick = performance.now();
  var lyrics = [];
  var lyricDom = [];
  var currentTrackKey = "";
  var _paprikaMods = typeof window !== "undefined" && window.__paprikaModules ? window.__paprikaModules : null;
  var _playbackClock = _paprikaMods && typeof _paprikaMods.createPlaybackClock === "function" ? _paprikaMods.createPlaybackClock({ now: () => performance.now() }) : null;
  var targetDriftMs = 0;
  var glideUntilMs = 0;
  function syncGlideInFlight() {
    if (!_playbackClock) return glideUntilMs > 0 && performance.now() < glideUntilMs;
    _playbackClock.glideUntilMs = glideUntilMs;
    return _playbackClock.isGlideInFlight();
  }
  var anchorPosMs = 0;
  var anchorWallMs = 0;
  var MAX_GAP_BRIDGE_MS = 700;
  function predictedPlayhead() {
    if (!_playbackClock) return anchorPosMs + (performance.now() - anchorWallMs) + targetDriftMs;
    _playbackClock.anchorPosMs = anchorPosMs;
    _playbackClock.anchorWallMs = anchorWallMs;
    _playbackClock.targetDriftMs = targetDriftMs;
    return _playbackClock.predictedPlayhead();
  }
  var SOFT_BACK_MAX_MS = 90;
  var MOTION_STYLES = ["auto", "subtle", "lively", "wild"];
  var motionStyle = "auto";
  var chorusCount = 0;
  var Settings = {
    get(key, fallback) {
      try {
        const v = localStorage.getItem("sl_" + key);
        return v === null ? fallback : v;
      } catch (e) {
        return fallback;
      }
    },
    set(key, value) {
      try {
        localStorage.setItem("sl_" + key, value);
      } catch (e) {
      }
    },
    remove(key) {
      try {
        localStorage.removeItem("sl_" + key);
      } catch (e) {
      }
    }
  };
  var globalHotkeysBound = false;
  function refreshHotkeyBinding() {
    const api = window.pywebview && window.pywebview.api;
    if (!api || !api.get_hotkey_binding) return;
    Promise.resolve(api.get_hotkey_binding()).then((binding) => {
      globalHotkeysBound = !!(binding && binding.sync);
    }).catch(() => {
    });
  }
  refreshHotkeyBinding();
  window.addEventListener("pywebviewready", refreshHotkeyBinding);
  setTimeout(refreshHotkeyBinding, 1200);
  var VIEW_FADE_MS = 260;
  var viewFadeTimer = null;
  var viewFadeSafety = null;
  function cancelViewFade() {
    if (viewFadeTimer) {
      clearTimeout(viewFadeTimer);
      viewFadeTimer = null;
    }
    if (viewFadeSafety) {
      clearTimeout(viewFadeSafety);
      viewFadeSafety = null;
    }
  }
  function setViewOpacity(value) {
    if (container) container.style.opacity = value;
  }
  function fadeOutView(onHidden) {
    cancelViewFade();
    setViewOpacity("0");
    viewFadeTimer = setTimeout(() => {
      viewFadeTimer = null;
      onHidden();
    }, VIEW_FADE_MS);
  }
  function fadeInView() {
    cancelViewFade();
    setViewOpacity("0");
    if (!container) return;
    requestAnimationFrame(() => requestAnimationFrame(() => setViewOpacity("1")));
    viewFadeSafety = setTimeout(() => {
      viewFadeSafety = null;
      setViewOpacity("1");
    }, 140);
  }
  var currentScrollY = 0;
  var targetScrollY = 0;
  var scrollVelocity = 0;
  var SPRING_K = 105;
  var SPRING_D = 19.45;
  var SPRING_M = 1;
  var lyricSpringEngine = typeof window !== "undefined" && window.__paprikaModules && typeof window.__paprikaModules.createLyricSpringEngine === "function" ? window.__paprikaModules.createLyricSpringEngine() : null;
  var lineCascadeEngine = typeof window !== "undefined" && window.__paprikaModules && typeof window.__paprikaModules.createLineCascadeEngine === "function" ? window.__paprikaModules.createLineCascadeEngine() : null;
  var computeCharWaveBumpFn = typeof window !== "undefined" && window.__paprikaModules && typeof window.__paprikaModules.computeCharWaveBump === "function" ? window.__paprikaModules.computeCharWaveBump : null;
  var computeCharHoldTransformFn = typeof window !== "undefined" && window.__paprikaModules && typeof window.__paprikaModules.computeCharHoldTransform === "function" ? window.__paprikaModules.computeCharHoldTransform : null;
  var pickHoldEffectFn = typeof window !== "undefined" && window.__paprikaModules && typeof window.__paprikaModules.pickHoldEffect === "function" ? window.__paprikaModules.pickHoldEffect : null;
  var computeSustainWeightFn = typeof window !== "undefined" && window.__paprikaModules && typeof window.__paprikaModules.computeSustainWeight === "function" ? window.__paprikaModules.computeSustainWeight : null;
  var pickWordRevealModeFn = typeof window !== "undefined" && window.__paprikaModules && typeof window.__paprikaModules.pickWordRevealMode === "function" ? window.__paprikaModules.pickWordRevealMode : null;
  var computeWordPopOpacityFn = typeof window !== "undefined" && window.__paprikaModules && typeof window.__paprikaModules.computeWordPopOpacity === "function" ? window.__paprikaModules.computeWordPopOpacity : null;
  var computeWordBloomOpacityFn = typeof window !== "undefined" && window.__paprikaModules && typeof window.__paprikaModules.computeWordBloomOpacity === "function" ? window.__paprikaModules.computeWordBloomOpacity : null;
  var computeLetterRevealProgressFn = typeof window !== "undefined" && window.__paprikaModules && typeof window.__paprikaModules.computeLetterRevealProgress === "function" ? window.__paprikaModules.computeLetterRevealProgress : null;
  var computeLetterRevealLiftFn = typeof window !== "undefined" && window.__paprikaModules && typeof window.__paprikaModules.computeLetterRevealLift === "function" ? window.__paprikaModules.computeLetterRevealLift : null;
  var applyLegacySyllableMotionFn = typeof window !== "undefined" && window.__paprikaModules && typeof window.__paprikaModules.applyLegacySyllableMotion === "function" ? window.__paprikaModules.applyLegacySyllableMotion : null;
  var clearLegacySyllableTransformsFn = typeof window !== "undefined" && window.__paprikaModules && typeof window.__paprikaModules.clearLegacySyllableTransforms === "function" ? window.__paprikaModules.clearLegacySyllableTransforms : null;
  var activeLineIdx = -1;
  var activeScrollLineIdx = -1;
  var lastActiveSig = "";
  var lastWrittenScrollTop = -1;
  var lastWrittenScrollLeft = -1;
  var cachedIntroDotsEl = null;
  var cachedIntroDotsDisplay = "";
  var userScrolledRecently = false;
  var userScrollTimer = null;
  var lastDisplayedSecond = -1;
  var lastRenderEnd = 0;
  var latencySaveTimer = null;
  var autoLatency = Settings.get("autoLatency", "off");
  var lastAutoLatencyMs = 0;
  var useDefaultLatency = Settings.get("useDefaultLatency", "off") === "on";
  var lastAutoTrackKey = "";
  var lyricLoadStartedAt = 0;
  var AUTO_LATENCY_MIN_MS = 100;
  var AUTO_LATENCY_MAX_MS = 8e3;
  var container = document.getElementById("lyrics-container");
  var playBtns = [
    document.getElementById("art-tp-play"),
    document.getElementById("side-tp-play")
  ].filter(Boolean);
  var LYRIC_FONTS = [
    // The sans stack is the default: readable at every tempo, with real
    // multi-script glyph coverage.
    {
      id: "apple",
      label: "System",
      weight: "700",
      stack: "-apple-system, BlinkMacSystemFont, 'Segoe UI Variable Display', 'Segoe UI', 'PingFang SC', 'Hiragino Sans', 'Microsoft YaHei UI', 'Yu Gothic UI', 'Noto Sans CJK SC', 'Noto Sans CJK JP', system-ui, sans-serif"
    },
    // A sung line in a serif is a different mood entirely, and the sweep distances
    // are remeasured on every change, so nothing about the motion is hard-coded.
    {
      id: "serif",
      label: "Serif",
      weight: "700",
      stack: "Georgia, Cambria, 'Times New Roman', 'Songti SC', 'Source Han Serif SC', 'Yu Mincho', Times, serif"
    },
    {
      id: "rounded",
      label: "Rounded",
      weight: "700",
      stack: "'Trebuchet MS', 'Segoe UI', 'PingFang SC', 'Hiragino Sans', 'Microsoft YaHei UI', 'Yu Gothic UI', 'Noto Sans CJK SC', 'Noto Sans CJK JP', Verdana, system-ui, sans-serif"
    },
    // Barriecito is naturally thick at weight 400, and its CJK/Cyrillic/Arabic
    // fall back to a mismatched system font mid-line — the option, not the default.
    {
      id: "barriecito",
      label: "Barriecito",
      weight: "400",
      stack: "'Barriecito', 'PingFang SC', 'Hiragino Sans', 'Microsoft YaHei UI', 'Yu Gothic UI', 'Noto Sans CJK SC', 'Noto Sans CJK JP', cursive, sans-serif"
    }
  ];
  var UI_FONTS = [
    {
      id: "inter",
      label: "Inter",
      stack: "'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI Variable Display', 'Segoe UI', 'PingFang SC', 'Hiragino Sans', 'Microsoft YaHei UI', 'Yu Gothic UI', 'Noto Sans CJK SC', 'Noto Sans CJK JP', system-ui, sans-serif"
    },
    {
      id: "system",
      label: "System",
      stack: "-apple-system, BlinkMacSystemFont, 'Segoe UI Variable Display', 'Segoe UI', 'PingFang SC', 'Hiragino Sans', 'Microsoft YaHei UI', 'Yu Gothic UI', 'Noto Sans CJK SC', 'Noto Sans CJK JP', system-ui, sans-serif"
    },
    {
      id: "serif",
      label: "Serif",
      stack: "Georgia, Cambria, 'Times New Roman', 'Songti SC', 'Source Han Serif SC', 'Yu Mincho', Times, serif"
    },
    {
      id: "mono",
      label: "Mono",
      stack: "'Cascadia Mono', Consolas, 'SF Mono', ui-monospace, 'Microsoft YaHei UI', monospace"
    }
  ];
  function fontById(table, id, fallback) {
    return table.find((f) => f.id === id) || table.find((f) => f.id === fallback) || table[0];
  }
  var BUILTIN_FACES = [
    { id: "system", label: "System", lyricId: "apple", uiId: "system" },
    { id: "serif", label: "Serif", lyricId: "serif", uiId: "serif" },
    { id: "rounded", label: "Rounded", lyricId: "rounded" },
    { id: "barriecito", label: "Barriecito", lyricId: "barriecito" },
    { id: "mono", label: "Mono", uiId: "mono" },
    { id: "inter", label: "Inter", uiId: "inter" }
  ];
  var DEFAULT_LYRIC_FACE = "system";
  var DEFAULT_UI_FACE = "inter";
  var fontLibrary = null;
  var fontsReady = false;
  var fontBusy = false;
  var fontStatusText = "";
  var fontRemoveArmed = "";
  var fontListSig = "";
  var fontFaceState = /* @__PURE__ */ new Map();
  var fontFacePromises = /* @__PURE__ */ new Map();
  function fontBridge(name, ...args) {
    const api = window.pywebview && window.pywebview.api;
    if (!api || typeof api[name] !== "function") return Promise.resolve(null);
    try {
      return Promise.resolve(api[name](...args));
    } catch (err) {
      return Promise.reject(err);
    }
  }
  function customStackFor(id) {
    return `'${String(id).replace(/'/g, "")}', 'Segoe UI', 'PingFang SC', 'Hiragino Sans', 'Microsoft YaHei UI', 'Yu Gothic UI', 'Noto Sans CJK SC', 'Noto Sans CJK JP', system-ui, sans-serif`;
  }
  function fontEntries() {
    return fontLibrary && Array.isArray(fontLibrary.entries) ? fontLibrary.entries : [];
  }
  function faceDisplayName(entry) {
    const family = String(entry && (entry.label || entry.family || entry.name) || "");
    const sub = String(entry && entry.subfamily || "").trim();
    if (!sub) return family;
    const lowered = sub.toLowerCase();
    if (lowered === "regular" || lowered === "normal" || lowered === "book") return family;
    if (lowered === family.toLowerCase()) return family;
    return family ? family + " " + sub : sub;
  }
  var systemFontsList = [];
  var systemFontsLoaded = false;
  var FONT_SYS_PREFIX = "sys:";
  function isSystemFontId(id) {
    return typeof id === "string" && id.startsWith(FONT_SYS_PREFIX);
  }
  function makeSystemFace(family) {
    const clean = String(family || "").trim();
    return {
      id: FONT_SYS_PREFIX + clean,
      label: clean,
      builtin: true,
      system: true,
      lyricId: FONT_SYS_PREFIX + clean,
      uiId: FONT_SYS_PREFIX + clean,
      weight: 400,
      stack: customStackFor(clean),
      roles: { lyrics: true, interface: true, secondary: true }
    };
  }
  function fontCatalog() {
    const faces = BUILTIN_FACES.map((face) => ({
      id: face.id,
      label: face.label,
      builtin: true,
      lyricId: face.lyricId,
      uiId: face.uiId,
      roles: { lyrics: !!face.lyricId, interface: !!face.uiId, secondary: true }
    }));
    for (const entry of fontEntries()) {
      const id = entry.id || entry.file || entry.name;
      if (!id) continue;
      faces.push({
        id,
        label: faceDisplayName(entry),
        builtin: false,
        file: entry.file,
        entry,
        roles: { lyrics: true, interface: true, secondary: true }
      });
    }
    for (const family of systemFontsList) {
      faces.push(makeSystemFace(family));
    }
    return faces;
  }
  function faceById(id) {
    if (!id) return null;
    const found = fontCatalog().find((f) => f.id === id);
    if (found) return found;
    if (isSystemFontId(id)) return makeSystemFace(id.slice(FONT_SYS_PREFIX.length));
    return null;
  }
  function fontEntry(id) {
    return fontEntries().find((e) => (e.id || e.file || e.name) === id) || null;
  }
  function faceStack(face, role) {
    if (!face) return "";
    if (face.system && face.stack) return face.stack;
    if (!face.builtin) return customStackFor(face.id);
    const tableId = role === "lyrics" ? face.lyricId : face.uiId;
    const table = role === "lyrics" ? LYRIC_FONTS : UI_FONTS;
    const found = table.find((f) => f.id === tableId);
    return found ? found.stack : "";
  }
  function ensureFontFace(id) {
    if (isSystemFontId(id)) return Promise.resolve(true);
    if (fontFaceState.get(id) === "ready") return Promise.resolve(true);
    const pending = fontFacePromises.get(id);
    if (pending) return pending;
    const entry = fontEntry(id);
    if (!entry) return Promise.resolve(false);
    const promise = fontBridge("font_data", entry.file).then((fontUrl) => {
      const src = String(fontUrl || entry.url || "");
      if (!src || !(src.startsWith("data:") || src.startsWith("https://") || src.startsWith("http://") || src.startsWith("/"))) {
        throw new Error("no font data");
      }
      const weight = String(entry.weight || 400);
      const face = new FontFace(
        id,
        `url("${src}")`,
        { weight, style: entry.style === "italic" ? "italic" : "normal" }
      );
      return face.load().then(() => {
        document.fonts.add(face);
        if (!LYRIC_FONTS.some((f) => f.id === id)) {
          LYRIC_FONTS.push({
            id,
            label: faceDisplayName(entry),
            weight,
            stack: customStackFor(id),
            custom: true
          });
        }
        if (!UI_FONTS.some((f) => f.id === id)) {
          UI_FONTS.push({
            id,
            label: faceDisplayName(entry),
            stack: customStackFor(id),
            custom: true
          });
        }
        fontFaceState.set(id, "ready");
        return true;
      });
    }).catch(() => {
      fontFacePromises.delete(id);
      fontFaceState.set(id, "failed");
      return false;
    });
    fontFacePromises.set(id, promise);
    return promise;
  }
  function unregisterFace(id) {
    for (const table of [LYRIC_FONTS, UI_FONTS]) {
      const i = table.findIndex((f) => f.id === id);
      if (i >= 0) table.splice(i, 1);
    }
    try {
      for (const face of document.fonts) {
        if (face && face.family === id) document.fonts.delete(face);
      }
    } catch (e) {
    }
    fontFaceState.delete(id);
    fontFacePromises.delete(id);
  }
  function setFontStatus(text) {
    fontStatusText = text || "";
    const el = document.getElementById("qp-font-status");
    if (el && el.textContent !== fontStatusText) el.textContent = fontStatusText;
    renderFontPanel();
  }
  function applyFontSnapshot(snapshot, status) {
    if (!snapshot || typeof snapshot !== "object") return;
    fontLibrary = snapshot;
    if (status) fontStatusText = status;
    fontListSig = "";
    renderFontPanel();
  }
  function refreshSystemFonts() {
    if (systemFontsLoaded) return Promise.resolve(systemFontsList);
    return fontBridge("font_system_list").then((res) => {
      if (res && Array.isArray(res.fonts)) {
        systemFontsList = res.fonts.filter((f) => typeof f === "string" && f.trim().length > 0);
        systemFontsLoaded = true;
      }
    }).catch(() => {
    }).then(() => {
      fontListSig = "";
      renderFontPanel();
      return systemFontsList;
    });
  }
  function refreshFonts() {
    return fontBridge("font_list").then((snapshot) => {
      applyFontSnapshot(snapshot, "");
    }).catch(() => {
    }).then(() => refreshSystemFonts()).then(() => {
      fontsReady = true;
      renderFontPanel();
    });
  }
  function adoptLegacyFonts() {
    let raw = null;
    try {
      raw = Settings.get("customFonts", null);
    } catch (e) {
      raw = null;
    }
    if (!raw) return Promise.resolve();
    let parsed = [];
    try {
      parsed = JSON.parse(raw) || [];
    } catch (e) {
      parsed = [];
    }
    const entries = (Array.isArray(parsed) ? parsed : []).filter((f) => f && typeof f.dataUrl === "string" && f.dataUrl.indexOf("data:") === 0).map((f) => ({
      name: String(f.label || f.id || "font"),
      legacyId: String(f.id || ""),
      dataUrl: f.dataUrl
    }));
    if (!entries.length) {
      Settings.remove("customFonts");
      return Promise.resolve();
    }
    return fontBridge("font_adopt", entries).then((snapshot) => {
      if (!snapshot) return;
      Settings.remove("customFonts");
      applyFontSnapshot(snapshot, snapshot.status);
    }).catch(() => {
    });
  }
  function fontRun(name, args, busyLabel) {
    if (fontBusy) return Promise.resolve();
    fontBusy = true;
    fontListSig = "";
    renderFontPanel();
    if (busyLabel) setFontStatus(busyLabel);
    return fontBridge(name, ...args).then((snapshot) => {
      applyFontSnapshot(snapshot, snapshot && snapshot.status);
      return snapshot;
    }).catch((err) => {
      setFontStatus("That did not work: " + (err && err.message ? err.message : err));
      throw err;
    }).finally(() => {
      fontBusy = false;
      renderFontPanel();
    });
  }
  function importFonts() {
    return fontRun("font_import", [], "Waiting for the file picker…");
  }
  function revealFonts() {
    fontBridge("font_reveal", "").catch(() => {
    });
  }
  function flashOptionFeedback(el, kind) {
    if (!el) return;
    const host = el.closest ? el.closest(".sp-slider-card, .qp-row, .spicy-key-card, .sp-sync-dock, .sp-credits-card") || el : el;
    const cls = kind === "damage" ? "fx-damage" : "fx-heal";
    host.classList.remove("fx-heal", "fx-damage");
    void host.offsetWidth;
    host.classList.add(cls);
    clearTimeout(host._fxTimer);
    host._fxTimer = setTimeout(() => host.classList.remove(cls), kind === "damage" ? 520 : 860);
  }
  window.flashOptionFeedback = flashOptionFeedback;
  function chooseFace(face, role) {
    if (!face) return Promise.resolve();
    const apply = role === "lyrics" ? applyFont : role === "secondary" ? applySecondaryFont : applyUiFont;
    const rowId = role === "lyrics" ? "qp-font-dd-lyrics" : role === "secondary" ? "qp-font-dd-secondary" : "qp-font-dd-interface";
    const row = document.getElementById(rowId);
    if (face.id === "inherit" || face.builtin || fontFaceState.get(face.id) === "ready") {
      apply(face.id);
      flashOptionFeedback(row, "heal");
      return Promise.resolve();
    }
    return ensureFontFace(face.id).then((ok) => {
      if (ok) {
        apply(face.id);
        flashOptionFeedback(row, "heal");
      } else {
        setFontStatus("Could not load " + face.label + " — unreadable font.");
        flashOptionFeedback(row, "damage");
      }
    });
  }
  function removeFace(face) {
    if (!face || face.builtin) return Promise.resolve();
    if (fontRemoveArmed !== face.id) {
      fontRemoveArmed = face.id;
      renderFontPanel();
      setFontStatus("Click Remove again to move " + (face.entry && face.entry.name || face.label) + " to the font folder’s .trash.");
      return Promise.resolve();
    }
    fontRemoveArmed = "";
    const id = face.id;
    return fontRun("font_remove", [face.file]).then(() => {
      unregisterFace(id);
      if (lyricFontName === id) applyFont(DEFAULT_LYRIC_FACE);
      if (uiFontName === id) applyUiFont(DEFAULT_UI_FACE);
      if (secondaryFontName === id) applySecondaryFont("inherit");
      renderFontPanel();
    });
  }
  function formatFontSize(bytes) {
    const kb = Math.max(1, Math.round((Number(bytes) || 0) / 1024));
    return kb >= 1024 ? (kb / 1024).toFixed(1) + " MB" : kb + " KB";
  }
  function closeAllFontDropdowns(restoreFocusTo) {
    document.querySelectorAll(".font-dd-menu").forEach((m) => {
      if (!m.hidden) {
        m.hidden = true;
        const trig = m.previousElementSibling;
        if (trig) {
          trig.classList.remove("active");
          trig.setAttribute("aria-expanded", "false");
          if (restoreFocusTo === m) trig.focus();
        }
      }
    });
  }
  if (!window._fontDdGlobalBound) {
    window._fontDdGlobalBound = true;
    window.addEventListener("click", () => closeAllFontDropdowns());
  }
  function buildFontDropdown(mount, role) {
    if (!mount) return;
    const activeId = role === "lyrics" ? lyricFontName : role === "secondary" ? secondaryFontName : uiFontName;
    const baseFaces = fontCatalog().filter((f) => f.roles[role]);
    const faces = role === "secondary" ? [{ id: "inherit", label: "Match Lyrics", builtin: true, inherit: true, roles: { secondary: true } }, ...baseFaces] : baseFaces;
    const activeFace = faces.find((f) => f.id === activeId) || faces[0];
    const prevMenu = mount.querySelector(".font-dd-menu");
    const wasOpen = prevMenu && !prevMenu.hidden;
    mount.replaceChildren();
    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = "font-dd-trigger" + (wasOpen ? " active" : "");
    trigger.setAttribute("aria-haspopup", "listbox");
    trigger.setAttribute("aria-expanded", wasOpen ? "true" : "false");
    trigger.setAttribute("aria-label", (role === "lyrics" ? "Lyrics font: " : "Interface font: ") + (activeFace ? activeFace.label : ""));
    trigger.disabled = fontBusy;
    const val = document.createElement("span");
    val.className = "font-dd-value";
    val.textContent = activeFace ? activeFace.label : role === "lyrics" ? "System" : "Inter";
    if (activeFace) {
      const stack = faceStack(activeFace, role);
      if (activeFace.builtin || fontFaceState.get(activeFace.id) === "ready") {
        if (stack) val.style.fontFamily = stack;
      } else {
        ensureFontFace(activeFace.id).then((ok) => {
          if (ok && stack) val.style.fontFamily = stack;
        });
      }
    }
    const chevron = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    chevron.setAttribute("class", "font-dd-chevron");
    chevron.setAttribute("viewBox", "0 0 24 24");
    chevron.setAttribute("fill", "none");
    chevron.setAttribute("stroke", "currentColor");
    chevron.setAttribute("stroke-width", "2.2");
    chevron.setAttribute("stroke-linecap", "round");
    chevron.setAttribute("stroke-linejoin", "round");
    chevron.innerHTML = '<polyline points="6 9 12 15 18 9"></polyline>';
    trigger.appendChild(val);
    trigger.appendChild(chevron);
    const menu = document.createElement("div");
    menu.className = "font-dd-menu";
    menu.setAttribute("role", "listbox");
    menu.hidden = !wasOpen;
    const builtins = faces.filter((f) => f.builtin && !f.system);
    const imports = faces.filter((f) => !f.builtin);
    const systems = faces.filter((f) => f.system);
    const optEls = [];
    let activeFilter = mount._fontFilter || "all";
    let searchQuery = mount._fontSearch || "";
    let currentPage = mount._fontPage || 0;
    const SYSTEM_PAGE_SIZE = 50;
    const controls = document.createElement("div");
    controls.className = "font-dd-controls";
    controls.addEventListener("click", (e) => e.stopPropagation());
    const searchInput = document.createElement("input");
    searchInput.type = "text";
    searchInput.className = "font-dd-search";
    searchInput.placeholder = systems.length ? `Search ${builtins.length + imports.length + systems.length} fonts…` : "Search fonts…";
    searchInput.value = searchQuery;
    searchInput.setAttribute("aria-label", "Search fonts");
    controls.appendChild(searchInput);
    const pillsBar = document.createElement("div");
    pillsBar.className = "font-dd-pills";
    const pillDefs = [
      { key: "all", label: "All" },
      { key: "builtin", label: "Built-in" },
      { key: "imported", label: `Custom${imports.length ? " (" + imports.length + ")" : ""}` },
      { key: "system", label: `System${systems.length ? " (" + systems.length + ")" : ""}` }
    ];
    const pillBtns = [];
    pillDefs.forEach((pd) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "font-dd-pill" + (activeFilter === pd.key ? " active" : "");
      btn.textContent = pd.label;
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        activeFilter = pd.key;
        mount._fontFilter = activeFilter;
        currentPage = 0;
        mount._fontPage = 0;
        pillBtns.forEach((b) => b.classList.toggle("active", b === btn));
        renderFilteredList();
        listWrap.scrollTop = 0;
      });
      pillBtns.push(btn);
      pillsBar.appendChild(btn);
    });
    controls.appendChild(pillsBar);
    const listWrap = document.createElement("div");
    listWrap.className = "font-dd-list";
    const pager = document.createElement("div");
    pager.className = "font-dd-pager";
    pager.hidden = true;
    pager.addEventListener("click", (e) => e.stopPropagation());
    pager.addEventListener("mousedown", (e) => e.stopPropagation());
    const prevBtn = document.createElement("button");
    prevBtn.type = "button";
    prevBtn.className = "font-dd-page-btn";
    prevBtn.textContent = "‹ Prev";
    prevBtn.setAttribute("aria-label", "Previous page of system fonts");
    const pageInfo = document.createElement("span");
    pageInfo.className = "font-dd-page-info";
    const nextBtn = document.createElement("button");
    nextBtn.type = "button";
    nextBtn.className = "font-dd-page-btn";
    nextBtn.textContent = "Next ›";
    nextBtn.setAttribute("aria-label", "Next page of system fonts");
    pager.appendChild(prevBtn);
    pager.appendChild(pageInfo);
    pager.appendChild(nextBtn);
    menu.appendChild(controls);
    menu.appendChild(listWrap);
    menu.appendChild(pager);
    const previewStrip = document.getElementById("qp-font-preview-strip");
    let prevStripFamily = "";
    const renderGroup = (labelText, list) => {
      if (!list.length) return;
      const gl = document.createElement("div");
      gl.className = "font-dd-group-label";
      gl.textContent = labelText;
      listWrap.appendChild(gl);
      list.forEach((face) => {
        const selected = face.id === activeId;
        const opt = document.createElement("div");
        opt.className = "font-dd-opt" + (selected ? " selected" : "");
        opt.setAttribute("role", "option");
        opt.setAttribute("aria-selected", selected ? "true" : "false");
        opt.dataset.face = face.id;
        const main = document.createElement("div");
        main.className = "font-dd-opt-main";
        const name = document.createElement("span");
        name.className = "font-dd-opt-name";
        name.textContent = face.label;
        const stack = faceStack(face, role);
        if ((face.builtin || fontFaceState.get(face.id) === "ready") && stack) {
          name.style.fontFamily = stack;
        } else if (fontFaceState.get(face.id) === "failed") {
          name.classList.add("is-unreadable");
        }
        main.appendChild(name);
        if (!face.builtin) {
          const meta = document.createElement("span");
          meta.className = "font-dd-opt-meta";
          meta.textContent = fontFaceState.get(face.id) === "failed" ? "Unreadable font file" : [formatFontSize(face.entry && face.entry.size), face.entry && face.entry.name].filter(Boolean).join(" · ");
          main.appendChild(meta);
        }
        const right = document.createElement("div");
        right.className = "font-dd-opt-right";
        const sample = document.createElement("span");
        sample.className = "font-dd-sample";
        sample.textContent = "AaBb";
        if ((face.builtin || fontFaceState.get(face.id) === "ready") && stack) {
          sample.style.fontFamily = stack;
        }
        right.appendChild(sample);
        if (!face.builtin) {
          const rm = document.createElement("button");
          rm.type = "button";
          rm.className = "font-dd-remove";
          rm.textContent = fontRemoveArmed === face.id ? "Confirm" : "Remove";
          rm.title = "Move to font folder .trash";
          rm.addEventListener("click", (e) => {
            e.stopPropagation();
            removeFace(face);
          });
          right.appendChild(rm);
        }
        if (selected) {
          const chk = document.createElement("span");
          chk.className = "font-dd-check";
          chk.textContent = "✓";
          right.appendChild(chk);
        }
        opt.appendChild(main);
        opt.appendChild(right);
        opt.addEventListener("mouseenter", () => {
          if (previewStrip && stack) {
            if (!prevStripFamily) prevStripFamily = previewStrip.style.fontFamily || "";
            previewStrip.style.fontFamily = stack;
          }
        });
        opt.addEventListener("click", (e) => {
          e.stopPropagation();
          prevStripFamily = "";
          closeAllFontDropdowns();
          chooseFace(face, role);
          trigger.focus();
        });
        opt._loadPreview = () => {
          if (face.builtin || fontFaceState.get(face.id) === "ready" || fontFaceState.get(face.id) === "failed") return;
          ensureFontFace(face.id).then((ok) => {
            if (ok && stack) {
              name.style.fontFamily = stack;
              sample.style.fontFamily = stack;
            } else {
              name.classList.add("is-unreadable");
            }
          });
        };
        optEls.push(opt);
        listWrap.appendChild(opt);
      });
    };
    let totalSysPages = 1;
    const goToPage = (p) => {
      const clamped = Math.max(0, Math.min(totalSysPages - 1, p));
      if (clamped === currentPage) return;
      currentPage = clamped;
      mount._fontPage = currentPage;
      renderFilteredList();
      listWrap.scrollTop = 0;
    };
    prevBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      goToPage(currentPage - 1);
    });
    nextBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      goToPage(currentPage + 1);
    });
    const renderFilteredList = () => {
      optEls.length = 0;
      listWrap.replaceChildren();
      const q = searchQuery.trim().toLowerCase();
      const match = (f) => !q || String(f.label || "").toLowerCase().includes(q);
      if (activeFilter === "all" || activeFilter === "builtin") {
        renderGroup("Built-in", builtins.filter(match));
      }
      if (activeFilter === "all" || activeFilter === "imported") {
        renderGroup("Custom Imported", imports.filter(match));
      }
      if (activeFilter === "all" || activeFilter === "system") {
        const matchedSys = systems.filter(match);
        totalSysPages = Math.max(1, Math.ceil(matchedSys.length / SYSTEM_PAGE_SIZE));
        if (currentPage >= totalSysPages) {
          currentPage = totalSysPages - 1;
          mount._fontPage = currentPage;
        }
        const start = currentPage * SYSTEM_PAGE_SIZE;
        const end = Math.min(matchedSys.length, start + SYSTEM_PAGE_SIZE);
        const pageSlice = matchedSys.slice(start, end);
        const label = totalSysPages > 1 ? `System Fonts (${start + 1}–${end} of ${matchedSys.length})` : "System Fonts";
        renderGroup(label, pageSlice);
        if (totalSysPages > 1) {
          pager.hidden = false;
          prevBtn.disabled = currentPage === 0;
          nextBtn.disabled = currentPage >= totalSysPages - 1;
          pageInfo.textContent = `Page ${currentPage + 1} of ${totalSysPages} · ${start + 1}–${end}`;
        } else {
          pager.hidden = true;
        }
      } else {
        totalSysPages = 1;
        pager.hidden = true;
      }
      if (!optEls.length) {
        const empty = document.createElement("div");
        empty.className = "font-dd-empty";
        empty.textContent = q ? `No fonts matching "${searchQuery}"` : "No fonts in this category";
        listWrap.appendChild(empty);
      }
      if (!menu.hidden) {
        optEls.forEach((o) => o._loadPreview && o._loadPreview());
      }
    };
    listWrap.addEventListener("mouseleave", () => {
      if (previewStrip && prevStripFamily !== "") {
        previewStrip.style.fontFamily = prevStripFamily;
        prevStripFamily = "";
      }
    });
    searchInput.addEventListener("input", () => {
      searchQuery = searchInput.value;
      mount._fontSearch = searchQuery;
      currentPage = 0;
      mount._fontPage = 0;
      renderFilteredList();
      listWrap.scrollTop = 0;
    });
    searchInput.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        closeAllFontDropdowns(menu);
      }
    });
    renderFilteredList();
    const loadAllPreviews = () => optEls.forEach((o) => o._loadPreview && o._loadPreview());
    trigger.addEventListener("click", (e) => {
      e.stopPropagation();
      const willOpen = menu.hidden;
      closeAllFontDropdowns();
      if (typeof window.closeAllCustomSelects === "function") window.closeAllCustomSelects();
      document.querySelectorAll(".sp-custom-select-menu").forEach((m) => {
        m.hidden = true;
        m.previousElementSibling?.classList.remove("active");
        m.previousElementSibling?.setAttribute("aria-expanded", "false");
      });
      menu.hidden = !willOpen;
      trigger.classList.toggle("active", willOpen);
      trigger.setAttribute("aria-expanded", willOpen ? "true" : "false");
      if (willOpen) {
        if (!systemFontsLoaded) refreshSystemFonts();
        loadAllPreviews();
        const idx = Math.max(0, optEls.findIndex((o) => o.classList.contains("selected")));
        optEls.forEach((o, i) => o.classList.toggle("is-focused", i === idx));
        if (optEls[idx]) optEls[idx].scrollIntoView({ block: "nearest" });
        setTimeout(() => searchInput.focus(), 20);
      }
    });
    trigger.addEventListener("keydown", (e) => {
      if (!optEls.length) return;
      let idx = optEls.findIndex((o) => o.classList.contains("is-focused"));
      if (idx < 0) idx = Math.max(0, optEls.findIndex((o) => o.classList.contains("selected")));
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        if (menu.hidden) {
          trigger.click();
          return;
        }
        const next = e.key === "ArrowDown" ? Math.min(optEls.length - 1, idx + 1) : Math.max(0, idx - 1);
        optEls.forEach((o, i) => o.classList.toggle("is-focused", i === next));
        optEls[next].scrollIntoView({ block: "nearest" });
      } else if ((e.key === "Home" || e.key === "End") && !menu.hidden) {
        e.preventDefault();
        const next = e.key === "Home" ? 0 : optEls.length - 1;
        optEls.forEach((o, i) => o.classList.toggle("is-focused", i === next));
        optEls[next].scrollIntoView({ block: "nearest" });
      } else if ((e.key === "Enter" || e.key === " ") && !menu.hidden) {
        e.preventDefault();
        if (optEls[idx]) optEls[idx].click();
      }
    });
    mount.appendChild(trigger);
    mount.appendChild(menu);
    if (wasOpen) loadAllPreviews();
  }
  function renderFontPanel() {
    const statusEl = document.getElementById("qp-font-status");
    if (statusEl && statusEl.textContent !== fontStatusText) statusEl.textContent = fontStatusText;
    const lyricsMount = document.getElementById("qp-font-dd-lyrics");
    const uiMount = document.getElementById("qp-font-dd-interface");
    const secondaryMount = document.getElementById("qp-font-dd-secondary");
    if (!lyricsMount && !uiMount && !secondaryMount) return;
    const faces = fontCatalog();
    const signature = JSON.stringify([
      fontBusy,
      fontRemoveArmed,
      fontStatusText,
      lyricFontName,
      uiFontName,
      secondaryFontName,
      faces.map((f) => [f.id, f.label, f.builtin ? 1 : 0])
    ]);
    if (signature === fontListSig) return;
    fontListSig = signature;
    buildFontDropdown(lyricsMount, "lyrics");
    buildFontDropdown(uiMount, "interface");
    buildFontDropdown(secondaryMount, "secondary");
  }
  var lyricFontName = "system";
  var savedLineSync = null;
  try {
    const _ls = Settings.get("lineSync", null);
    if (_ls) savedLineSync = _ls;
  } catch (e) {
  }
  var uiFontName = "inter";
  function applyFont(name) {
    const face = faceById(name);
    if (face && face.roles.lyrics && (face.builtin || fontFaceState.get(face.id) === "ready")) {
      paintLyricFace(face);
      return;
    }
    if (face && face.roles.lyrics) {
      ensureFontFace(face.id).then((ok) => applyFont(ok ? face.id : DEFAULT_LYRIC_FACE));
      return;
    }
    if (!fontsReady) return;
    if (name !== DEFAULT_LYRIC_FACE) applyFont(DEFAULT_LYRIC_FACE);
  }
  function paintLyricFace(face) {
    const font = face.system ? { stack: face.stack, weight: face.weight || 400 } : fontById(LYRIC_FONTS, face.builtin ? face.lyricId : face.id, "apple");
    lyricFontName = face.id;
    document.documentElement.style.setProperty("--lyric-font-family", font.stack);
    document.documentElement.style.setProperty("--cust-lyrics-font-family", font.stack);
    document.documentElement.style.setProperty("--lyric-font-weight", font.weight);
    const previewStrip = document.getElementById("qp-font-preview-strip");
    if (previewStrip) previewStrip.style.fontFamily = font.stack;
    Settings.set("font", lyricFontName);
    rebuildLineMotion();
    fitLyricLines();
    syncLyricsClearance();
    syncSettingsPanel();
  }
  function applyUiFont(name) {
    const face = faceById(name);
    if (face && face.roles.interface && (face.builtin || fontFaceState.get(face.id) === "ready")) {
      paintUiFace(face);
      return;
    }
    if (face && face.roles.interface) {
      ensureFontFace(face.id).then((ok) => applyUiFont(ok ? face.id : DEFAULT_UI_FACE));
      return;
    }
    if (!fontsReady) return;
    if (name !== DEFAULT_UI_FACE) applyUiFont(DEFAULT_UI_FACE);
  }
  function paintUiFace(face) {
    const font = face.system ? { stack: face.stack } : fontById(UI_FONTS, face.builtin ? face.uiId : face.id, "inter");
    uiFontName = face.id;
    document.documentElement.style.setProperty("--ui-font", font.stack);
    Settings.set("uiFont", uiFontName);
    syncSettingsPanel();
  }
  var secondaryFontName = "inherit";
  function applySecondaryFont(name) {
    if (!name || name === "inherit") {
      secondaryFontName = "inherit";
      document.documentElement.style.setProperty("--cust-lyrics-font-family-secondary", "inherit");
      document.documentElement.style.setProperty("--cust-lyrics-font-family-adlib", "inherit");
      Settings.set("secondaryFont", "inherit");
      syncSettingsPanel();
      return;
    }
    const face = faceById(name);
    if (face && (face.builtin || fontFaceState.get(face.id) === "ready")) {
      paintSecondaryFace(face);
      return;
    }
    if (face) {
      ensureFontFace(face.id).then((ok) => applySecondaryFont(ok ? face.id : "inherit"));
      return;
    }
    if (!fontsReady) return;
    applySecondaryFont("inherit");
  }
  function paintSecondaryFace(face) {
    const stack = faceStack(face, "lyrics") || faceStack(face, "interface") || "inherit";
    secondaryFontName = face.id;
    document.documentElement.style.setProperty("--cust-lyrics-font-family-secondary", stack);
    document.documentElement.style.setProperty("--cust-lyrics-font-family-adlib", stack);
    Settings.set("secondaryFont", secondaryFontName);
    rebuildLineMotion();
    fitLyricLines();
    syncSettingsPanel();
  }
  var LINESYNC_MODES = ["auto", "on", "off"];
  var lineSyncMode = "auto";
  var lineSyncActive = false;
  function trackIsLineTimed() {
    if (!lyrics || lyrics.length === 0) return false;
    let timed = 0;
    for (let i = 0; i < lyrics.length; i++) {
      const line = lyrics[i];
      if (!line.words || line.words.length === 0) continue;
      let staggered = false;
      for (let w = 1; w < line.words.length; w++) {
        const prev = line.words[w - 1];
        const cur = line.words[w];
        if (cur.startTimeMs > prev.startTimeMs + 120) {
          staggered = true;
          break;
        }
      }
      if (staggered) timed++;
    }
    const worded = lyrics.filter((l) => l.words && l.words.length > 1).length;
    if (worded === 0) return true;
    return timed / worded < 0.25;
  }
  function resolveLineSync() {
    const want = lineSyncMode === "on" || lineSyncMode === "auto" && trackIsLineTimed();
    if (want === lineSyncActive) return;
    lineSyncActive = want;
    document.body.classList.toggle("line-sync", want);
    lastActiveSig = "";
    if (lyrics.length > 0) renderProgress((isPlaying ? predictedPlayhead() : playheadMs) + latencyOffsetMs);
    syncSettingsPanel();
  }
  function applyLineSyncMode(mode) {
    if (!LINESYNC_MODES.includes(mode)) mode = "auto";
    lineSyncMode = mode;
    Settings.set("lineSync", mode);
    resolveLineSync();
    syncSettingsPanel();
  }
  function cycleLineSync() {
    applyLineSyncMode(LINESYNC_MODES[(LINESYNC_MODES.indexOf(lineSyncMode) + 1) % LINESYNC_MODES.length]);
  }
  var BASE_FADE_TOP = 70;
  var FADE_CLEARANCE_MARGIN = 12;
  function syncLyricsClearance() {
    if (!container) return;
    const floatEl = document.getElementById("track-float");
    if (!floatEl || getComputedStyle(floatEl).display === "none") {
      container.style.removeProperty("--lyrics-fade-top");
      return;
    }
    const cardBottom = floatEl.getBoundingClientRect().bottom;
    const listTop = container.getBoundingClientRect().top;
    const fade = Math.max(BASE_FADE_TOP, Math.ceil(cardBottom - listTop) + FADE_CLEARANCE_MARGIN);
    container.style.setProperty("--lyrics-fade-top", `${fade}px`);
  }
  if (typeof ResizeObserver === "function") {
    const _floatElForRo = document.getElementById("track-float");
    if (_floatElForRo) {
      const _floatRo = new ResizeObserver(() => {
        syncLyricsClearance();
      });
      _floatRo.observe(_floatElForRo);
    }
  }
  var LAYOUTS = ["compact", "split"];
  var isFullscreen = false;
  var layoutMode = "compact";
  var dragSurfacesEnabled = true;
  function syncWindowDrag() {
    dragSurfacesEnabled = !isFullscreen;
  }
  function initWindowDrag() {
    document.addEventListener("mousedown", (event) => {
      if (event.button !== 0 || !dragSurfacesEnabled) return;
      if (event.detail > 1) return;
      const target = event.target;
      if (!target || !target.closest) return;
      if (target.closest("[data-no-drag]")) return;
      if (!target.closest("[data-drag]")) return;
      const api = window.pywebview && window.pywebview.api;
      if (api && api.begin_drag) api.begin_drag();
    }, true);
  }
  function applyLayoutState() {
    document.body.classList.toggle("is-fullscreen", isFullscreen);
    const splitActive = layoutMode === "split" && isFullscreen;
    document.body.classList.toggle("layout-split", splitActive);
    document.body.classList.toggle("layout-compact", !splitActive);
    document.body.classList.remove("layout-split-suppressed");
    fitLyricLines();
    resetTilt();
    syncWindowDrag();
    Settings.set("layout", layoutMode);
    Settings.set("fullscreen", isFullscreen ? "1" : "0");
    if (typeof window.resetFloatArtState === "function" && (!isFullscreen || splitActive)) {
      window.resetFloatArtState();
    }
    syncArtControls();
    syncLyricsClearance();
    if (activeLineIdx >= 0 && lyricDom[activeLineIdx]) {
      scrollToActiveCluster([activeLineIdx]);
    }
    if (window.airPipeline) window.airPipeline.resize();
    syncSettingsPanel();
  }
  function cycleLayout() {
    const idx = LAYOUTS.indexOf(layoutMode);
    layoutMode = LAYOUTS[(idx + 1) % LAYOUTS.length];
    applyLayoutState();
  }
  function setFullscreen(on) {
    wakeRenderLoop();
    isFullscreen = !!on;
    applyLayoutState();
    syncArtControls();
    applyWindowOpacity();
    scheduleCursorHide();
  }
  var UIMotion2 = /* @__PURE__ */ (() => {
    const prefersReducedMotion2 = () => {
      if (typeof reducedMotion !== "undefined" && reducedMotion) return true;
      if (typeof document !== "undefined") {
        if (document.body && document.body.classList && document.body.classList.contains("reduce-motion")) return true;
        if (document.documentElement && document.documentElement.classList && document.documentElement.classList.contains("reduce-motion")) return true;
      }
      try {
        return !!(typeof window !== "undefined" && window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
      } catch (_) {
        return false;
      }
    };
    const createSpring2 = (initial, stiffness, damping, epsilon = 2e-3) => ({
      x: initial,
      v: 0,
      target: initial,
      k: stiffness,
      c: damping,
      eps: epsilon
    });
    const stepSpring2 = (s, dt) => {
      const steps = dt > 0.014 ? 2 : 1;
      const h = dt / steps;
      for (let i = 0; i < steps; i++) {
        const acc = -s.k * (s.x - s.target) - s.c * s.v;
        s.v += acc * h;
        s.x += s.v * h;
      }
      if (Math.abs(s.x - s.target) < s.eps && Math.abs(s.v) < s.eps * 12) {
        s.x = s.target;
        s.v = 0;
        return false;
      }
      return true;
    };
    return { createSpring: createSpring2, stepSpring: stepSpring2, prefersReducedMotion: prefersReducedMotion2 };
  })();
  if (typeof window !== "undefined") window.UIMotion = UIMotion2;
  var artHoverTimer = null;
  function initFloatArt() {
    const wrap = document.getElementById("float-art-wrap");
    if (!wrap) return;
    const textEl = document.querySelector("#track-float .track-text");
    const lyricsEl = document.getElementById("lyrics-container");
    const artSpring = UIMotion2.createSpring(0, 275, 25, 15e-4);
    let artRaf = null;
    let artLastTs = 0;
    let artHoverActive = false;
    const paintArtSpring = () => {
      const e = artSpring.x;
      const eClamped = Math.max(0, Math.min(1.08, e));
      const isFs = document.body.classList.contains("is-fullscreen");
      if (!isFs) {
        wrap.classList.remove("physics-live");
        if (textEl) textEl.classList.remove("physics-live");
        if (lyricsEl) lyricsEl.classList.remove("physics-live");
        wrap.style.transform = "";
        wrap.style.borderRadius = "";
        if (textEl) textEl.style.transform = "";
        if (lyricsEl) {
          lyricsEl.style.transform = "";
          lyricsEl.style.removeProperty("--art-push-y");
        }
        return;
      }
      const scale = 0.32 + eClamped * (1 - 0.32);
      const radius = Math.max(12, 36 - eClamped * 24);
      const textX = eClamped * 204;
      const pushY = eClamped * 236;
      wrap.style.transform = `scale(${scale.toFixed(4)})`;
      wrap.style.borderRadius = `${radius.toFixed(2)}px`;
      if (textEl) textEl.style.transform = `translate3d(${textX.toFixed(2)}px, 0, 0)`;
      if (lyricsEl) lyricsEl.style.transform = `translate3d(0, ${pushY.toFixed(2)}px, 0)`;
    };
    const stopArtPhysics = () => {
      if (artRaf) {
        cancelAnimationFrame(artRaf);
        artRaf = null;
      }
      artLastTs = 0;
      wrap.classList.remove("physics-live");
      if (textEl) textEl.classList.remove("physics-live");
      if (lyricsEl) lyricsEl.classList.remove("physics-live");
      if (!artHoverActive) {
        wrap.style.transform = "";
        wrap.style.borderRadius = "";
        if (textEl) textEl.style.transform = "";
        if (lyricsEl) {
          lyricsEl.style.transform = "";
          lyricsEl.style.removeProperty("--art-push-y");
        }
      }
    };
    window.resetFloatArtState = () => {
      clearTimeout(artHoverTimer);
      artHoverActive = false;
      artSpring.x = 0;
      artSpring.v = 0;
      artSpring.target = 0;
      document.body.classList.remove("art-hover");
      stopArtPhysics();
      if (typeof tiltRects !== "undefined" && tiltRects) tiltRects.delete(wrap);
    };
    const tickArtSpring = (ts) => {
      artRaf = null;
      if (UIMotion2.prefersReducedMotion() || !document.body.classList.contains("is-fullscreen")) {
        artSpring.x = artSpring.target;
        artSpring.v = 0;
        paintArtSpring();
        stopArtPhysics();
        return;
      }
      const dt = artLastTs ? Math.min(0.032, Math.max(1e-3, (ts - artLastTs) / 1e3)) : 0.016;
      artLastTs = ts;
      const moving = UIMotion2.stepSpring(artSpring, dt);
      paintArtSpring();
      if (moving) {
        artRaf = requestAnimationFrame(tickArtSpring);
      } else {
        artLastTs = 0;
        if (!artHoverActive) stopArtPhysics();
      }
    };
    const setArtHover = (on) => {
      if (artHoverActive === on) return;
      artHoverActive = on;
      document.body.classList.toggle("art-hover", on);
      if (!document.body.classList.contains("is-fullscreen")) return;
      if (UIMotion2.prefersReducedMotion()) {
        artSpring.x = artSpring.target = on ? 1 : 0;
        artSpring.v = 0;
        paintArtSpring();
        if (!on) stopArtPhysics();
        return;
      }
      wrap.classList.add("physics-live");
      if (textEl) textEl.classList.add("physics-live");
      if (lyricsEl) lyricsEl.classList.add("physics-live");
      if (typeof tiltRects !== "undefined" && tiltRects) tiltRects.delete(wrap);
      artSpring.target = on ? 1 : 0;
      paintArtSpring();
      if (!artRaf) {
        artLastTs = 0;
        artRaf = requestAnimationFrame(tickArtSpring);
      }
    };
    wrap.addEventListener("mouseenter", () => {
      clearTimeout(artHoverTimer);
      setArtHover(true);
    });
    wrap.addEventListener("mouseleave", () => {
      clearTimeout(artHoverTimer);
      artHoverTimer = setTimeout(() => setArtHover(false), 120);
    });
    wrap.addEventListener("focusin", (e) => {
      if (e.target && typeof e.target.matches === "function" && e.target.matches(":focus-visible")) {
        clearTimeout(artHoverTimer);
        setArtHover(true);
      }
    });
    wrap.addEventListener("focusout", () => {
      clearTimeout(artHoverTimer);
      artHoverTimer = setTimeout(() => {
        if (!wrap.matches(":hover") && !wrap.matches(":has(:focus-visible)")) {
          setArtHover(false);
        }
      }, 80);
    });
  }
  function syncArtControls() {
    const isSplit = layoutMode === "split";
    const layoutBtn = document.getElementById("art-btn-layout");
    if (layoutBtn) layoutBtn.classList.toggle("is-on", isSplit);
    const sideLayoutBtn = document.getElementById("side-btn-layout");
    if (sideLayoutBtn) sideLayoutBtn.classList.toggle("is-on", isSplit);
    document.querySelectorAll(".art-controls .art-btn[data-when]").forEach((btn) => {
      const wantsFullscreen = btn.dataset.when === "fullscreen";
      btn.classList.toggle("is-hidden", wantsFullscreen !== isFullscreen);
    });
  }
  var alwaysOnTop = false;
  function applyAlwaysOnTop() {
    Settings.set("ontop", alwaysOnTop ? "1" : "0");
    syncAlwaysOnTopUI();
    if (window.pywebview && window.pywebview.api && window.pywebview.api.set_always_on_top) {
      window.pywebview.api.set_always_on_top(alwaysOnTop);
    }
  }
  function syncAlwaysOnTopUI() {
    document.body.classList.toggle("is-ontop", alwaysOnTop);
    syncSettingsPanel();
  }
  window.setAlwaysOnTop = function(on) {
    alwaysOnTop = !!on;
    syncAlwaysOnTopUI();
  };
  function applyAlwaysOnTopWhenReady() {
    if (window.pywebview && window.pywebview.api) {
      applyAlwaysOnTop();
      return;
    }
    window.addEventListener("pywebviewready", () => applyAlwaysOnTop());
  }
  function toggleAlwaysOnTop() {
    alwaysOnTop = !alwaysOnTop;
    applyAlwaysOnTop();
  }
  function toggleFullscreen() {
    if (miniMode && !isFullscreen) setMiniMode(false);
    if (window.pywebview?.api?.toggle_fullscreen) {
      window.pywebview.api.toggle_fullscreen().then((state) => setFullscreen(!!state)).catch(() => {
      });
    } else {
      setFullscreen(!isFullscreen);
    }
  }
  var miniMode = false;
  function applyMiniState() {
    document.body.classList.toggle("mini", miniMode);
    setMiniBarRevealed(false);
    resetTilt();
    syncWindowDrag();
    syncLyricsClearance();
    fitLyricLines();
    if (activeLineIdx >= 0 && lyricDom[activeLineIdx]) {
      scrollToActiveCluster([activeLineIdx]);
    }
    if (window.airPipeline) window.airPipeline.resize();
    wakeRenderLoop();
  }
  function setMiniMode(on) {
    const wants = !!on;
    if (wants === miniMode) return;
    miniMode = wants;
    applyMiniState();
    const api = window.pywebview && window.pywebview.api;
    if (api && api.set_mini_mode) {
      Promise.resolve(api.set_mini_mode(wants)).then((state) => {
        if (typeof state === "boolean" && state !== miniMode) {
          miniMode = state;
          applyMiniState();
        }
      }).catch(() => {
      });
    }
  }
  function toggleMiniMode() {
    setMiniMode(!miniMode);
  }
  window.setMiniMode = function(on) {
    const wants = !!on;
    if (wants === miniMode) return;
    miniMode = wants;
    applyMiniState();
  };
  var MINI_BAR_REVEAL_PX = 64;
  function setMiniBarRevealed(on) {
    document.body.classList.toggle("bar-revealed", !!on);
  }
  var CARD_POSITIONS = ["left", "center"];
  var cardPosition = "left";
  function applyCardPosition() {
    document.body.classList.toggle("card-center", cardPosition === "center");
    Settings.set("cardPosition", cardPosition);
    syncLyricsClearance();
    syncSettingsPanel();
  }
  function cycleCardPosition() {
    const idx = CARD_POSITIONS.indexOf(cardPosition);
    cardPosition = CARD_POSITIONS[(idx + 1) % CARD_POSITIONS.length];
    applyCardPosition();
  }
  var OPACITY_LEVELS = [1, 0.95, 0.9, 0.8, 0.7, 0.6];
  var OPACITY_LABELS = ["Off", "95%", "90%", "80%", "70%", "60%"];
  var HOVER_FADE_LEVELS = ["off", "light", "clear"];
  var HOVER_FADE_LABELS = { off: "Off", light: "Light", clear: "Clear" };
  var HOVER_FADE_ALPHA = { light: 0.86, clear: 0.7 };
  var opacityIndex = 0;
  var hoverFade = "off";
  var hoverFadeInside = false;
  var hoverFadeCtrl = false;
  var appliedAlpha = 1;
  function windowOpacityValue() {
    return OPACITY_LEVELS[opacityIndex] || 1;
  }
  function windowAlphaTarget() {
    if (isFullscreen) return 1;
    const base = windowOpacityValue();
    if (document.body.classList.contains("settings-open")) return base;
    if (hoverFade === "off" || !hoverFadeInside || hoverFadeCtrl) return base;
    return Math.min(base, HOVER_FADE_ALPHA[hoverFade] || base);
  }
  function applyWindowOpacity() {
    const target = windowAlphaTarget();
    if (Math.abs(target - appliedAlpha) < 1e-3) return;
    appliedAlpha = target;
    const api = window.pywebview && window.pywebview.api;
    if (api && api.set_window_alpha) api.set_window_alpha(target);
  }
  function cycleWindowOpacity() {
    opacityIndex = (opacityIndex + 1) % OPACITY_LEVELS.length;
    Settings.set("opacity", String(opacityIndex));
    applyWindowOpacity();
    syncSettingsPanel();
  }
  function cycleHoverFade() {
    const idx = HOVER_FADE_LEVELS.indexOf(hoverFade);
    hoverFade = HOVER_FADE_LEVELS[(idx + 1) % HOVER_FADE_LEVELS.length];
    Settings.set("hoverFade", hoverFade);
    pushHoverFadeSetting();
    applyWindowOpacity();
    syncSettingsPanel();
  }
  window.setHoverFadeInside = function(inside) {
    hoverFadeInside = !!inside;
    applyWindowOpacity();
  };
  function pushHoverFadeSetting() {
    const api = window.pywebview && window.pywebview.api;
    if (api && api.set_hover_fade) api.set_hover_fade(hoverFade !== "off");
  }
  function pushHoverFadeSettingWhenReady() {
    if (window.pywebview && window.pywebview.api) {
      pushHoverFadeSetting();
      return;
    }
    window.addEventListener("pywebviewready", () => pushHoverFadeSetting());
  }
  function initHoverFade() {
    const doc = document.documentElement;
    doc.addEventListener("mouseenter", () => {
      hoverFadeInside = true;
      applyWindowOpacity();
    });
    doc.addEventListener("mouseleave", () => {
      hoverFadeInside = false;
      hoverFadeCtrl = false;
      applyWindowOpacity();
    });
    window.addEventListener("blur", () => {
      hoverFadeInside = false;
      hoverFadeCtrl = false;
      applyWindowOpacity();
    });
    window.addEventListener("keydown", (e) => {
      if (e.key === "Control") {
        hoverFadeCtrl = true;
        applyWindowOpacity();
      }
    });
    window.addEventListener("keyup", (e) => {
      if (e.key === "Control") {
        hoverFadeCtrl = false;
        applyWindowOpacity();
      }
    });
    document.addEventListener("mousemove", (e) => {
      const ctrl = !!e.ctrlKey;
      if (!hoverFadeInside || ctrl !== hoverFadeCtrl) {
        hoverFadeInside = true;
        hoverFadeCtrl = ctrl;
        applyWindowOpacity();
      }
    });
  }
  function initPointerChrome() {
    document.addEventListener("mousemove", (e) => {
      if (miniMode) setMiniBarRevealed(e.clientY <= MINI_BAR_REVEAL_PX);
    });
    document.addEventListener("mouseleave", () => setMiniBarRevealed(false));
    window.addEventListener("blur", () => setMiniBarRevealed(false));
  }
  var CURSOR_IDLE_MS = 2e3;
  var cursorIdleTimer = null;
  function scheduleCursorHide() {
    clearTimeout(cursorIdleTimer);
    document.body.classList.remove("cursor-hidden");
    if (!isFullscreen || document.body.classList.contains("settings-open") || document.body.classList.contains("seeking") || document.body.classList.contains("resizing")) {
      return;
    }
    cursorIdleTimer = setTimeout(() => document.body.classList.add("cursor-hidden"), CURSOR_IDLE_MS);
  }
  function initCursorIdle() {
    document.addEventListener("mousemove", scheduleCursorHide, { passive: true });
    document.addEventListener("mouseleave", () => {
      clearTimeout(cursorIdleTimer);
      document.body.classList.remove("cursor-hidden");
    });
    window.addEventListener("blur", () => document.body.classList.remove("cursor-hidden"));
  }
  var showSecondary = true;
  var audioReactiveMode = "lyric-onset";
  var liveAudioFrame = { sub: 0, mid: 0, high: 0, flux: 0, active: false };
  var lastLiveAudioFrameAt = 0;
  var lastAudioBeatImpulseAt = 0;
  var lastLyricOnsetAt = 0;
  var LIVE_AUDIO_STALE_MS = 600;
  function isLiveAudioFresh(now) {
    if (audioReactiveMode !== "audio-reactive" || !liveAudioFrame.active) return false;
    const ts = typeof now === "number" ? now : performance.now();
    return ts - lastLiveAudioFrameAt <= LIVE_AUDIO_STALE_MS;
  }
  function applyAudioReactiveSetting() {
    const wantAudio = audioReactiveMode === "audio-reactive";
    if (window.pywebview && window.pywebview.api && typeof window.pywebview.api.set_audio_reactive === "function") {
      Promise.resolve(window.pywebview.api.set_audio_reactive(wantAudio)).catch(() => {
      });
    }
    syncSettingsPanel();
  }
  function toggleAudioReactiveMode() {
    audioReactiveMode = audioReactiveMode === "audio-reactive" ? "lyric-onset" : "audio-reactive";
    if (audioReactiveMode !== "audio-reactive") {
      liveAudioFrame = { sub: 0, mid: 0, high: 0, flux: 0, active: false };
      lastLiveAudioFrameAt = 0;
    }
    Settings.set("audio_mode", audioReactiveMode);
    applyAudioReactiveSetting();
  }
  window.toggleAudioReactiveMode = toggleAudioReactiveMode;
  function applySecondaryVisibility() {
    if (container) container.classList.toggle("hide-secondary", !showSecondary);
    syncSettingsPanel();
  }
  function toggleTranslations() {
    showSecondary = !showSecondary;
    Settings.set("secondary", showSecondary ? "1" : "0");
    applySecondaryVisibility();
  }
  var AUTO_DETECT_PAD_MS = 600;
  var AUTO_TRIM_KEY_PREFIX = "autoLatencyTrim_";
  var AUTO_TRIM_MAX_MS = 2e3;
  function autoLatencyEligible() {
    return autoLatency === "on" && !!transportState && transportState.timeline === false;
  }
  function autoLatencyPlayer() {
    return transportState && transportState.app ? String(transportState.app) : "";
  }
  function autoTrimKey(player) {
    return AUTO_TRIM_KEY_PREFIX + (player || "unknown");
  }
  function getAutoTrim(player) {
    const raw = parseFloat(Settings.get(autoTrimKey(player), "0"));
    if (isNaN(raw)) return 0;
    return Math.max(-AUTO_TRIM_MAX_MS, Math.min(AUTO_TRIM_MAX_MS, raw));
  }
  function setAutoTrim(player, value) {
    Settings.set(
      autoTrimKey(player),
      String(Math.max(-AUTO_TRIM_MAX_MS, Math.min(AUTO_TRIM_MAX_MS, Math.round(value))))
    );
  }
  function snapAutoLatency(ms) {
    return Math.round(Math.max(0, Math.min(AUTO_LATENCY_MAX_MS, ms)) / 50) * 50;
  }
  function takeAutoLatency(offsetIsDefault) {
    const startedAt = lyricLoadStartedAt;
    lyricLoadStartedAt = 0;
    if (!startedAt || !offsetIsDefault || !autoLatencyEligible()) return null;
    const loadMs = performance.now() - startedAt;
    if (loadMs < AUTO_LATENCY_MIN_MS || loadMs > AUTO_LATENCY_MAX_MS) return null;
    const raw = loadMs + AUTO_DETECT_PAD_MS + getAutoTrim(autoLatencyPlayer());
    return snapAutoLatency(raw);
  }
  function cycleAutoLatency() {
    autoLatency = autoLatency === "on" ? "off" : "on";
    Settings.set("autoLatency", autoLatency);
    if (autoLatency === "off") {
      lastAutoLatencyMs = 0;
      lastAutoTrackKey = "";
    }
    syncSettingsPanel();
  }
  function cycleDefaultLatency() {
    useDefaultLatency = !useDefaultLatency;
    Settings.set("useDefaultLatency", useDefaultLatency ? "on" : "off");
    syncSettingsPanel();
  }
  function nudgeLatency(deltaMs) {
    window.adjustLatency(deltaMs);
  }
  window.nudgeLatency = nudgeLatency;
  function resetLatencyToZero() {
    if (latencyOffsetMs !== 0) {
      window.adjustLatency(-latencyOffsetMs);
    } else {
      if (window.renderLatencySlider) window.renderLatencySlider();
      if (window.renderModalLatencyFader) window.renderModalLatencyFader();
      updateLatencyUI();
      syncSettingsPanel();
    }
    const detentTag = document.getElementById("sp-detent-indicator");
    if (detentTag) {
      detentTag.classList.remove("detent-pulse");
      void detentTag.offsetWidth;
      detentTag.classList.add("detent-pulse");
    }
    const dock = document.getElementById("sp-latency-channel");
    if (dock) flashOptionFeedback(dock, "heal");
  }
  window.resetLatencyToZero = resetLatencyToZero;
  function onTypeScaleInput(val) {
    const size = parseInt(val, 10);
    if (isNaN(size)) return;
    applyZoom(size);
    const badge = document.getElementById("badge-typescale");
    if (badge) setValueText(badge, `${size}px`);
    const islandSlider = document.getElementById("island-slider-typescale");
    if (islandSlider && parseInt(islandSlider.value, 10) !== size) islandSlider.value = size;
    const islandBadge = document.getElementById("island-badge-typescale");
    if (islandBadge) islandBadge.textContent = `${size}px`;
  }
  window.onTypeScaleInput = onTypeScaleInput;
  function setValueText(el, text, flash = true) {
    if (!el || el.textContent === text) return;
    el.textContent = text;
    if (flash) {
      el.classList.remove("value-flash");
      void el.offsetWidth;
      el.classList.add("value-flash");
    }
  }
  function updateLatencyUI() {
    const isDetent = latencyOffsetMs === 0;
    const latTxt = `${latencyOffsetMs > 0 ? "+" : ""}${latencyOffsetMs}ms`;
    const dispTxt = isDetent ? "0ms DETENT" : latTxt;
    const fader = document.getElementById("modal-latency-fader");
    const isDragging = fader && fader.classList.contains("dragging");
    setValueText(document.getElementById("qp-latency"), latTxt, !isDragging);
    setValueText(document.getElementById("latency-display"), dispTxt, !isDragging);
    setValueText(document.getElementById("latency-rail-value"), latTxt, !isDragging);
    if (window.renderLatencySlider) window.renderLatencySlider();
    if (window.renderModalLatencyFader) window.renderModalLatencyFader();
  }
  var _bootingSettings = false;
  function syncSettingsPanel() {
    if (_bootingSettings) return;
    setValueText(document.querySelector("#qp-trans .qp-state"), showSecondary ? "On" : "Off");
    setValueText(document.querySelector("#qp-font .qp-state"), (faceById(lyricFontName) || { label: "System" }).label);
    setValueText(document.querySelector("#qp-ui-font .qp-state"), (faceById(uiFontName) || { label: "Inter" }).label);
    setValueText(document.getElementById("qp-linesync-state"), lineSyncMode.charAt(0).toUpperCase() + lineSyncMode.slice(1));
    renderFontPanel();
    setValueText(document.querySelector("#qp-motion .qp-state"), reducedMotion ? "Reduced" : "Full");
    setValueText(document.getElementById("qp-motion-style-state"), motionStyle.charAt(0).toUpperCase() + motionStyle.slice(1));
    if (typeof animFpsLabel === "function") {
      setValueText(document.getElementById("qp-anim-fps-state"), animFpsLabel(animFpsMode));
    }
    setValueText(document.getElementById("qp-beat-state"), EFFECT_LEVEL_LABELS[beatLevel] || "Subtle");
    setValueText(
      document.getElementById("qp-audio-mode-state"),
      audioReactiveMode === "audio-reactive" ? "Audio loopback" : "Lyric onset"
    );
    setValueText(document.getElementById("qp-moments-state"), EFFECT_LEVEL_LABELS[momentLevel] || "Subtle");
    setValueText(document.getElementById("qp-ambient-state"), EFFECT_LEVEL_LABELS[ambientLevel] || "Subtle");
    setValueText(document.getElementById("qp-tilt-state"), EFFECT_LEVEL_LABELS[tiltLevel] || "Subtle");
    setValueText(document.getElementById("qp-bg-posterize-state"), POSTERIZE_LABELS[posterizeStyle] || "Off");
    const bJitterEl = document.getElementById("qp-bg-jitter-state");
    if (bJitterEl) setValueText(bJitterEl, bgJitter ? "On" : "Off");
    syncSegmentedControls();
    setValueText(document.querySelector("#qp-clickthrough .qp-state"), clickThrough ? "On" : "Off");
    setValueText(
      document.getElementById("qp-layout-state"),
      layoutMode === "compact" ? "Compact" : isFullscreen ? "Split" : "Split (needs FS)"
    );
    setValueText(
      document.getElementById("qp-align-state"),
      lyricAlign.charAt(0).toUpperCase() + lyricAlign.slice(1)
    );
    setValueText(document.getElementById("qp-fs-state"), isFullscreen ? "On" : "Off");
    setValueText(document.getElementById("qp-ontop-state"), alwaysOnTop ? "On" : "Off");
    setValueText(
      document.getElementById("qp-card-position-state"),
      cardPosition === "center" ? "Center" : "Left"
    );
    setValueText(document.getElementById("qp-hover-fade-state"), HOVER_FADE_LABELS[hoverFade] || "Off");
    renderCreditsInSettings();
    setValueText(
      document.getElementById("qp-auto-latency-state"),
      autoLatency !== "on" ? "Off" : lastAutoLatencyMs ? `On · ${lastAutoLatencyMs > 0 ? "+" : ""}${lastAutoLatencyMs}ms` : "On"
    );
    setValueText(document.getElementById("qp-default-latency-state"), useDefaultLatency ? "On" : "Off");
    const sbDef = document.getElementById("sidebar-btn-default-latency");
    if (sbDef) sbDef.classList.toggle("active", !!useDefaultLatency);
    const sbAuto = document.getElementById("sidebar-btn-auto-latency");
    if (sbAuto) sbAuto.classList.toggle("active", autoLatency === "on");
    setValueText(document.getElementById("qp-opacity-state"), OPACITY_LABELS[opacityIndex] || "Off");
    const typeSlider = document.getElementById("slider-typescale");
    if (typeSlider && parseInt(typeSlider.value, 10) !== lyricFontSize) {
      typeSlider.value = lyricFontSize;
    }
    const typeBadge = document.getElementById("badge-typescale");
    if (typeBadge) setValueText(typeBadge, `${lyricFontSize}px`);
    updateLatencyUI();
    renderDiagnostics();
    const cornerAttrOn = Settings.get("cornerAttribution", "1") !== "0";
    setValueText(document.getElementById("qp-corner-attr-state"), cornerAttrOn ? "On" : "Off");
    const creditsPill = document.getElementById("sp-credits-corner-pill");
    if (creditsPill) setValueText(creditsPill, cornerAttrOn ? "On" : "Off");
    const creditsCornerState = document.getElementById("qp-credits-corner-attr-state");
    if (creditsCornerState) setValueText(creditsCornerState, cornerAttrOn ? "On" : "Off");
    const trackCardOn = Settings.get("showTrackCard", "1") !== "0";
    setValueText(document.getElementById("qp-track-card-state"), trackCardOn ? "On" : "Off");
    const quickControlsOn = Settings.get("showQuickControls", "1") !== "0";
    setValueText(document.getElementById("qp-quick-controls-state"), quickControlsOn ? "On" : "Off");
    const countdownChipOn = Settings.get("showCountdownChip", "1") !== "0";
    setValueText(document.getElementById("qp-countdown-chip-state"), countdownChipOn ? "On" : "Off");
    syncSettingsGroupSummaries();
    if (typeof window.syncIslandControls === "function") {
      window.syncIslandControls();
    }
    if (window.ProfileManager && typeof window.ProfileManager.renderSidebar === "function") {
      window.ProfileManager.renderSidebar();
    }
  }
  var reducedMotion = false;
  function clearCharWaveTransforms(sDom) {
    if (!sDom) return;
    if (sDom._hasCharWave) {
      sDom._hasCharWave = false;
      for (let c = 0; c < (sDom.numChars || 0); c++) {
        if (sDom.baseChars && sDom.baseChars[c]) sDom.baseChars[c].style.transform = "";
        if (sDom.highlightChars && sDom.highlightChars[c]) sDom.highlightChars[c].style.transform = "";
      }
    }
    clearRevealInlineStyles(sDom);
  }
  function clearSwayTransforms() {
    if (lyricSpringEngine) lyricSpringEngine.clearAll();
    if (lineCascadeEngine) lineCascadeEngine.clearAll();
    for (let i = 0; i < lyricDom.length; i++) {
      const lDom = lyricDom[i];
      if (!lDom || !lDom.words) continue;
      for (let w = 0; w < lDom.words.length; w++) {
        const wDom = lDom.words[w];
        for (let s = 0; s < wDom.syllables.length; s++) {
          const sDom = wDom.syllables[s];
          clearCharWaveTransforms(sDom);
          if (clearLegacySyllableTransformsFn) clearLegacySyllableTransformsFn(sDom);
          if (sDom && sDom.element && sDom.element.style && sDom.element.style.transform) {
            sDom.element.style.transform = "";
          }
        }
      }
    }
  }
  if (typeof window !== "undefined") window.clearSwayTransforms = clearSwayTransforms;
  function applyMotionPreference() {
    document.documentElement.classList.toggle("reduce-motion", reducedMotion);
    if (reducedMotion) clearSwayTransforms();
    if (reducedMotion) resetTilt();
    if (reducedMotion) stopBeatEngine();
    else startBeatEngine();
    if (reducedMotion) stopMomentEngine();
    else startMomentEngine();
    syncSettingsPanel();
  }
  function toggleMotion() {
    reducedMotion = !reducedMotion;
    Settings.set("motion", reducedMotion ? "reduced" : "full");
    applyMotionPreference();
  }
  function cycleMotionStyle() {
    const idx = MOTION_STYLES.indexOf(motionStyle);
    motionStyle = MOTION_STYLES[(idx + 1) % MOTION_STYLES.length];
    Settings.set("motionStyle", motionStyle);
    clearSwayTransforms();
    syncSettingsPanel();
    renderDiagnostics();
    wakeRenderLoop();
    if (lyrics.length > 0) renderProgress(playheadMs + latencyOffsetMs);
  }
  var EFFECT_LEVEL_LABELS = ["Off", "Minimal", "Subtle", "Vivid", "Apex"];
  var BEAT_LEVEL_SCALES = [0, 0.4, 0.75, 1.05, 1.4];
  var AMBIENT_LEVEL_OPACITIES = [0, 0.35, 0.62, 0.88, 1];
  var TILT_LEVEL_AMPS = [0, 0.35, 0.7, 1.2, 1.7];
  var beatLevel = 2;
  var chromaLevel = 2;
  var ambientLevel = 2;
  var momentLevel = 2;
  var tiltLevel = 2;
  function getLegacyMode(lvl) {
    if (lvl === 0) return "off";
    if (lvl >= 3) return "bold";
    return "on";
  }
  function parseLevelSetting(val, fallback = 2) {
    if (val === null || val === void 0) return fallback;
    if (typeof val === "number") return Math.max(0, Math.min(4, Math.round(val)));
    if (val === "off" || val === "0") return 0;
    if (val === "min" || val === "1") return 1;
    if (val === "on" || val === "subtle" || val === "2") return 2;
    if (val === "bold" || val === "vivid" || val === "3") return 3;
    if (val === "apex" || val === "4") return 4;
    const num = parseInt(val, 10);
    return isNaN(num) ? fallback : Math.max(0, Math.min(4, num));
  }
  var beatMode = "on";
  var BEAT_LABELS = { on: "Subtle", bold: "Bold", off: "Off" };
  var momentsMode = "on";
  var ambientMode = "on";
  var tiltMode = "on";
  var sliderBeat = parseInt(Settings.get("sliderBeat", "45"), 10);
  if (isNaN(sliderBeat)) sliderBeat = 45;
  var sliderBeatBg = parseInt(Settings.get("sliderBeatBg", "100"), 10);
  if (isNaN(sliderBeatBg)) sliderBeatBg = 100;
  var sliderBgSpeed = parseInt(Settings.get("sliderBgSpeed", "100"), 10);
  if (isNaN(sliderBgSpeed)) sliderBgSpeed = 100;
  var sliderBeatArt = parseInt(Settings.get("sliderBeatArt", "100"), 10);
  if (isNaN(sliderBeatArt)) sliderBeatArt = 100;
  var sliderBeatWarp = parseInt(Settings.get("sliderBeatWarp", "0"), 10);
  if (isNaN(sliderBeatWarp)) sliderBeatWarp = 0;
  var sliderChroma = parseInt(Settings.get("sliderChroma", "30"), 10);
  if (isNaN(sliderChroma)) sliderChroma = 30;
  var sliderArt = parseInt(Settings.get("sliderArt", "40"), 10);
  if (isNaN(sliderArt)) sliderArt = 40;
  var sliderParticles = parseInt(Settings.get("sliderParticles", "28"), 10);
  if (isNaN(sliderParticles)) sliderParticles = 28;
  var sliderParticleOpacity = parseInt(Settings.get("sliderParticleOpacity", "80"), 10);
  if (isNaN(sliderParticleOpacity)) sliderParticleOpacity = 80;
  var sliderParticleSize = parseInt(Settings.get("sliderParticleSize", "70"), 10);
  if (isNaN(sliderParticleSize)) sliderParticleSize = 70;
  var sliderMoments = parseInt(Settings.get("sliderMoments", "35"), 10);
  if (isNaN(sliderMoments)) sliderMoments = 35;
  var sliderTilt = parseInt(Settings.get("sliderTilt", "50"), 10);
  if (isNaN(sliderTilt)) sliderTilt = 50;
  var sliderBgBlur = parseInt(Settings.get("sliderBgBlur", "14"), 10);
  if (isNaN(sliderBgBlur)) sliderBgBlur = 14;
  var sliderBgPosterize = parseInt(Settings.get("sliderBgPosterize", "0"), 10);
  if (isNaN(sliderBgPosterize)) sliderBgPosterize = 0;
  var sliderBgContrast = parseInt(Settings.get("sliderBgContrast", "128"), 10);
  if (isNaN(sliderBgContrast)) sliderBgContrast = 128;
  var sliderBgDim = parseInt(Settings.get("sliderBgDim", "74"), 10);
  if (isNaN(sliderBgDim)) sliderBgDim = 74;
  var posterizeStyle = Settings.get("posterizeStyle", "off");
  var POSTERIZE_STYLES = ["off", "silk", "pop", "graphic"];
  var POSTERIZE_LABELS = { off: "Off", silk: "Silkscreen", pop: "Pop Art", graphic: "Graphic" };
  var bgJitter = Settings.get("bgJitter", "off") === "on";
  var posterizeAnimRaf = null;
  var effectiveBgBlurPx = 38;
  var coverLayerToken = 0;
  function applyEffectiveBgBlur(posterizeVal, baseBlurVal) {
    const p = Math.max(0, Math.min(100, parseInt(posterizeVal, 10) || 0));
    const base = Math.max(0, parseInt(baseBlurVal !== void 0 ? baseBlurVal : sliderBgBlur, 10) || 0);
    const ambientBlur = Math.max(38, base);
    const t = p / 100;
    const effectivePx = Math.round(ambientBlur * (1 - t) + base * t);
    effectiveBgBlurPx = effectivePx;
    document.documentElement.style.setProperty("--bg-blur", `${effectivePx}px`);
    for (const ab of document.querySelectorAll(".ambient-backdrop")) {
      ab.style.setProperty("--bg-blur", `${effectivePx}px`);
    }
    scheduleCoverRebake();
    return effectivePx;
  }
  function applyBgBlur(val) {
    const px = Math.max(0, parseInt(val, 10) || 0);
    sliderBgBlur = px;
    applyEffectiveBgBlur(sliderBgPosterize, px);
  }
  window.applyBgBlur = applyBgBlur;
  function applyPosterizeFilter(val) {
    val = Math.max(0, Math.min(100, parseInt(val, 10) || 0));
    applyEffectiveBgBlur(val, sliderBgBlur);
    scheduleCoverRebake();
  }
  window.applyPosterizeFilter = applyPosterizeFilter;
  function toggleBgJitter() {
    bgJitter = !bgJitter;
    Settings.set("bgJitter", bgJitter ? "on" : "off");
    const el = document.getElementById("qp-bg-jitter-state");
    if (el) setValueText(el, bgJitter ? "On" : "Off");
    applyPosterizeFilter(sliderBgPosterize);
    if (window.ProfileManager) window.ProfileManager.syncFromCurrentVisuals();
    syncSettingsPanel();
  }
  window.toggleBgJitter = toggleBgJitter;
  function applyBgContrast(val) {
    const pct = Math.max(80, Math.min(200, parseInt(val, 10) || 128));
    const c = (pct / 100).toFixed(2);
    document.documentElement.style.setProperty("--bg-contrast", c);
    for (const ab of document.querySelectorAll(".ambient-backdrop")) {
      ab.style.setProperty("--bg-contrast", c);
    }
    scheduleCoverRebake();
  }
  window.applyBgContrast = applyBgContrast;
  function applyBgDim(val) {
    const pct = Math.max(20, Math.min(100, parseInt(val, 10) || 74));
    const b = (pct / 100).toFixed(2);
    document.documentElement.style.setProperty("--bg-brightness", b);
    document.documentElement.style.setProperty("--bg-base-op", b);
    for (const ab of document.querySelectorAll(".ambient-backdrop")) {
      ab.style.setProperty("--bg-brightness", b);
      ab.style.setProperty("--bg-base-op", b);
    }
    scheduleCoverRebake();
  }
  window.applyBgDim = applyBgDim;
  function animatePosterizeTransition(targetVal, targetContrast, duration = 320) {
    if (posterizeAnimRaf) {
      cancelAnimationFrame(posterizeAnimRaf);
      posterizeAnimRaf = null;
    }
    const startVal = sliderBgPosterize;
    const startContrast = sliderBgContrast;
    const startTime = performance.now();
    function step(now) {
      const elapsed = now - startTime;
      const progress = Math.min(1, elapsed / duration);
      const ease = 1 - Math.pow(1 - progress, 3);
      const curVal = Math.round(startVal + (targetVal - startVal) * ease);
      const curContrast = Math.round(startContrast + (targetContrast - startContrast) * ease);
      sliderBgPosterize = curVal;
      sliderBgContrast = curContrast;
      applyPosterizeFilter(curVal);
      applyBgContrast(curContrast);
      const slider = document.getElementById("slider-bg-posterize");
      if (slider) slider.value = curVal;
      const badge = document.getElementById("badge-bg-posterize");
      if (badge) badge.textContent = curVal === 0 ? "Off" : `${curVal}%`;
      const sliderC = document.getElementById("slider-bg-contrast");
      if (sliderC) sliderC.value = curContrast;
      const badgeC = document.getElementById("badge-bg-contrast");
      if (badgeC) badgeC.textContent = `${curContrast}%`;
      if (progress < 1) {
        posterizeAnimRaf = requestAnimationFrame(step);
      } else {
        posterizeAnimRaf = null;
        sliderBgPosterize = targetVal;
        sliderBgContrast = targetContrast;
        applyPosterizeFilter(targetVal);
        applyBgContrast(targetContrast);
        Settings.set("sliderBgPosterize", targetVal);
        Settings.set("sliderBgContrast", targetContrast);
        syncVisualSliders();
      }
    }
    posterizeAnimRaf = requestAnimationFrame(step);
  }
  function cyclePosterizeMode() {
    const idx = POSTERIZE_STYLES.indexOf(posterizeStyle);
    posterizeStyle = POSTERIZE_STYLES[(idx + 1) % POSTERIZE_STYLES.length];
    Settings.set("posterizeStyle", posterizeStyle);
    let targetPosterize = 0;
    let targetContrast = 110;
    if (posterizeStyle === "silk") {
      targetPosterize = 55;
      targetContrast = 128;
    } else if (posterizeStyle === "pop") {
      targetPosterize = 75;
      targetContrast = 155;
    } else if (posterizeStyle === "graphic") {
      targetPosterize = 100;
      targetContrast = 180;
    } else if (posterizeStyle === "off") {
      targetPosterize = 0;
      targetContrast = 110;
    }
    setValueText(document.getElementById("qp-bg-posterize-state"), POSTERIZE_LABELS[posterizeStyle] || "Off");
    animatePosterizeTransition(targetPosterize, targetContrast);
    if (window.ProfileManager) window.ProfileManager.syncFromCurrentVisuals();
    syncSettingsPanel();
  }
  window.cyclePosterizeMode = cyclePosterizeMode;
  var ANIM_FPS_MODES = [0, 60, 90, 120, 144];
  var animFpsMode = (() => {
    const saved = parseInt(Settings.get("animFps", "0"), 10);
    return ANIM_FPS_MODES.includes(saved) ? saved : 0;
  })();
  function animFpsLabel(v) {
    return v > 0 ? `${v} fps` : "Auto";
  }
  function cycleAnimFps() {
    const idx = ANIM_FPS_MODES.indexOf(animFpsMode);
    animFpsMode = ANIM_FPS_MODES[(idx + 1) % ANIM_FPS_MODES.length];
    Settings.set("animFps", String(animFpsMode));
    const el = document.getElementById("qp-anim-fps-state");
    if (el) setValueText(el, animFpsLabel(animFpsMode));
    flashOptionFeedback(document.getElementById("qp-anim-fps"), "heal");
  }
  window.cycleAnimFps = cycleAnimFps;
  function _easeOutQuint(t) {
    const u = 1 - t;
    return 1 - u * u * u * u * u;
  }
  var _sheetAnimState = null;
  function flushSheetAnimation() {
    if (!_sheetAnimState) return;
    const prev = _sheetAnimState;
    _sheetAnimState = null;
    if (prev.raf) {
      cancelAnimationFrame(prev.raf);
      prev.raf = 0;
    }
    const sheet = document.querySelector(".sp-sheet");
    if (sheet) {
      sheet.classList.remove("is-resizing-height");
      sheet.style.height = "";
    }
    if (prev.onDone) {
      const done = prev.onDone;
      prev.onDone = null;
      done();
    }
  }
  function animateSheetHeight(startSheetH, endSheetH, durationMs, onStep, onDone) {
    const sheet = document.querySelector(".sp-sheet");
    const maxH = sheet ? parseFloat(getComputedStyle(sheet).maxHeight) || window.innerHeight * 0.88 : window.innerHeight * 0.88;
    const clampedStart = Math.min(maxH, Math.max(0, startSheetH));
    const clampedEnd = Math.min(maxH, Math.max(0, endSheetH));
    const isStaticSheet = Math.abs(clampedEnd - clampedStart) < 1;
    if (_sheetAnimState) {
      flushSheetAnimation();
    }
    const st = { raf: 0, startTs: 0, lastPaintTs: 0, onDone: onDone || null };
    _sheetAnimState = st;
    if (sheet) {
      sheet.classList.add("is-resizing-height");
      sheet.style.height = `${clampedStart.toFixed(2)}px`;
    }
    const finish = () => {
      st.raf = 0;
      if (_sheetAnimState === st) _sheetAnimState = null;
      if (sheet) {
        sheet.classList.remove("is-resizing-height");
        sheet.style.height = "";
      }
      if (st.onDone) {
        const done = st.onDone;
        st.onDone = null;
        done();
      }
    };
    const step = (ts) => {
      if (_sheetAnimState !== st) return;
      if (!st.startTs) st.startTs = ts;
      const minInterval = animFpsMode > 0 ? 1e3 / animFpsMode - 1.5 : 0;
      const elapsed = ts - st.startTs;
      const rawT = Math.min(1, elapsed / Math.max(1, durationMs));
      if (rawT < 1 && minInterval > 0 && st.lastPaintTs && ts - st.lastPaintTs < minInterval) {
        st.raf = requestAnimationFrame(step);
        return;
      }
      st.lastPaintTs = ts;
      const e = _easeOutQuint(rawT);
      if (sheet) {
        if (isStaticSheet) {
          sheet.style.height = `${clampedStart.toFixed(2)}px`;
        } else {
          const sh = clampedStart + (clampedEnd - clampedStart) * e;
          sheet.style.height = `${sh.toFixed(2)}px`;
        }
      }
      if (onStep) onStep(e, rawT);
      if (rawT < 1) {
        st.raf = requestAnimationFrame(step);
      } else {
        finish();
      }
    };
    st.raf = requestAnimationFrame(step);
  }
  function toggleSubSection(id) {
    const section = document.getElementById(id);
    const btn = document.querySelector(`[aria-controls="${id}"]`);
    if (!section) return;
    const willOpen = section.hidden;
    if (btn) {
      btn.setAttribute("aria-expanded", String(willOpen));
      btn.classList.toggle("sp-expanded", willOpen);
    }
    Settings.set(`expand_${id}`, willOpen ? "1" : "0");
    if (document.documentElement.classList.contains("reduce-motion")) {
      section.hidden = !willOpen;
      return;
    }
    const sheet = document.querySelector(".sp-sheet");
    const startSheetH = sheet ? sheet.getBoundingClientRect().height : 0;
    const startH = section.hidden ? 0 : section.getBoundingClientRect().height;
    section.classList.add("is-animating");
    let endH = 0;
    if (willOpen) {
      section.hidden = false;
      section.style.height = "auto";
      endH = section.scrollHeight;
      section.style.height = `${startH}px`;
      section.style.opacity = "0";
    }
    const endSheetH = startSheetH + (endH - startH);
    animateSheetHeight(
      startSheetH,
      endSheetH,
      willOpen ? 300 : 250,
      (e) => {
        const h = startH + (endH - startH) * e;
        section.style.height = `${h.toFixed(2)}px`;
        section.style.opacity = willOpen ? e.toFixed(3) : (1 - Math.min(1, e * 1.4)).toFixed(3);
      },
      () => {
        if (!willOpen) section.hidden = true;
        section.classList.remove("is-animating");
        section.style.height = "";
        section.style.opacity = "";
      }
    );
  }
  window.toggleSubSection = toggleSubSection;
  function restoreSubSections() {
    ["beat-sub", "air-sub", "bg-sub"].forEach((id) => {
      const isExpanded = Settings.get(`expand_${id}`, "0") === "1";
      const section = document.getElementById(id);
      const btn = document.querySelector(`[aria-controls="${id}"]`);
      if (section && btn && isExpanded) {
        section.hidden = false;
        btn.setAttribute("aria-expanded", "true");
        btn.classList.add("sp-expanded");
      }
    });
  }
  window.restoreSubSections = restoreSubSections;
  function syncVisualSliders() {
    const sliders = [
      { id: "slider-beat", badge: "badge-beat", val: sliderBeat, unit: "%" },
      { id: "slider-beat-bg", badge: "badge-beat-bg", val: sliderBeatBg, unit: "%" },
      { id: "slider-bg-speed", badge: "badge-bg-speed", val: sliderBgSpeed, unit: "%" },
      { id: "slider-beat-art", badge: "badge-beat-art", val: sliderBeatArt, unit: "%" },
      { id: "slider-beat-warp", badge: "badge-beat-warp", val: sliderBeatWarp, unit: "%" },
      { id: "slider-chroma", badge: "badge-chroma", val: sliderChroma, unit: "%" },
      { id: "slider-art", badge: "badge-art", val: sliderArt, unit: "%" },
      { id: "slider-particles", badge: "badge-particles", val: sliderParticles, unit: " motes" },
      { id: "slider-particle-opacity", badge: "badge-particle-opacity", val: sliderParticleOpacity, unit: "%" },
      { id: "slider-particle-size", badge: "badge-particle-size", val: sliderParticleSize, unit: "%" },
      { id: "slider-moments", badge: "badge-moments", val: sliderMoments, unit: "%" },
      { id: "slider-tilt", badge: "badge-tilt", val: sliderTilt, unit: "%" },
      { id: "slider-bg-blur", badge: "badge-bg-blur", val: sliderBgBlur, unit: "px" },
      { id: "slider-bg-posterize", badge: "badge-bg-posterize", val: sliderBgPosterize, unit: "%" },
      { id: "slider-bg-contrast", badge: "badge-bg-contrast", val: sliderBgContrast, unit: "%" },
      { id: "slider-bg-dim", badge: "badge-bg-dim", val: sliderBgDim, unit: "%" }
    ];
    for (const s of sliders) {
      const el = document.getElementById(s.id);
      if (el) el.value = s.val;
      const b = document.getElementById(s.badge);
      if (b) b.textContent = s.id === "slider-bg-blur" && s.val === 0 ? "0px" : s.val === 0 ? "Off" : `${s.val}${s.unit}`;
    }
    document.documentElement.style.setProperty("--beat-bg-scale", (sliderBeatBg / 100).toFixed(2));
    document.documentElement.style.setProperty("--beat-art-scale", (sliderBeatArt / 100).toFixed(2));
    document.documentElement.style.setProperty("--art-slider-scale", (sliderArt / 100).toFixed(2));
    document.documentElement.style.setProperty("--tilt-amp", String(sliderTilt / 100 * 1.2));
    applyBgBlur(sliderBgBlur);
    applyPosterizeFilter(sliderBgPosterize);
    applyBgContrast(sliderBgContrast);
    applyBgDim(sliderBgDim);
    restoreSubSections();
    if (typeof window.syncIslandControls === "function") {
      window.syncIslandControls();
    }
  }
  window.syncVisualSliders = syncVisualSliders;
  function onVisualSliderInput(name, value) {
    const val = Math.max(0, parseInt(value, 10) || 0);
    if (name === "beat") {
      sliderBeat = val;
      beatLevel = val === 0 ? 0 : val < 25 ? 1 : val < 60 ? 2 : val < 85 ? 3 : 4;
      const b = document.getElementById("badge-beat");
      if (b) b.textContent = val === 0 ? "Off" : `${val}%`;
      const is = document.getElementById("island-slider-beat");
      if (is && parseInt(is.value, 10) !== val) is.value = val;
      const ib = document.getElementById("island-badge-beat");
      if (ib) ib.textContent = val === 0 ? "Off" : `${val}%`;
      notifyBackdropMeshDirty();
    } else if (name === "beat-bg") {
      sliderBeatBg = val;
      document.documentElement.style.setProperty("--beat-bg-scale", (val / 100).toFixed(2));
      const b = document.getElementById("badge-beat-bg");
      if (b) b.textContent = val === 0 ? "Off" : `${val}%`;
      notifyBackdropMeshDirty();
    } else if (name === "bg-speed") {
      sliderBgSpeed = val;
      const b = document.getElementById("badge-bg-speed");
      if (b) b.textContent = val === 0 ? "Frozen" : `${val}%`;
      notifyBackdropMeshDirty();
    } else if (name === "beat-art") {
      sliderBeatArt = val;
      document.documentElement.style.setProperty("--beat-art-scale", (val / 100).toFixed(2));
      const b = document.getElementById("badge-beat-art");
      if (b) b.textContent = val === 0 ? "Off" : `${val}%`;
    } else if (name === "beat-warp") {
      sliderBeatWarp = val;
      const b = document.getElementById("badge-beat-warp");
      if (b) b.textContent = val === 0 ? "Off" : `${val}%`;
      notifyBackdropMeshDirty();
    } else if (name === "chroma") {
      sliderChroma = val;
      chromaLevel = val === 0 ? 0 : 2;
      if (val === 0) setChromaOffset(0);
      const b = document.getElementById("badge-chroma");
      if (b) b.textContent = val === 0 ? "Off" : `${val}%`;
    } else if (name === "art") {
      sliderArt = val;
      document.documentElement.style.setProperty("--art-slider-scale", (val / 100).toFixed(2));
      const b = document.getElementById("badge-art");
      if (b) b.textContent = val === 0 ? "Off" : `${val}%`;
    } else if (name === "particles") {
      sliderParticles = val;
      ambientLevel = val === 0 ? 0 : 2;
      if (window.airPipeline) {
        if (val === 0) {
          if (window.airPipeline.ctx && window.airPipeline.canvas) {
            window.airPipeline.ctx.clearRect(0, 0, window.airPipeline.canvas.width, window.airPipeline.canvas.height);
          }
          window.airPipeline.pool.clear();
        } else if (window.airPipeline.pool.count === 0) {
          window.airPipeline.seedParticles();
        }
      }
      const b = document.getElementById("badge-particles");
      if (b) b.textContent = val === 0 ? "Off" : `${val} motes`;
    } else if (name === "particle-opacity") {
      sliderParticleOpacity = val;
      const b = document.getElementById("badge-particle-opacity");
      if (b) b.textContent = `${val}%`;
    } else if (name === "particle-size") {
      sliderParticleSize = val;
      const b = document.getElementById("badge-particle-size");
      if (b) b.textContent = `${val}%`;
    } else if (name === "moments") {
      sliderMoments = val;
      momentLevel = val === 0 ? 0 : 2;
      if (val === 0) releaseMomentGrade();
      const b = document.getElementById("badge-moments");
      if (b) b.textContent = val === 0 ? "Off" : `${val}%`;
    } else if (name === "tilt") {
      sliderTilt = val;
      tiltLevel = val === 0 ? 0 : 2;
      document.documentElement.style.setProperty("--tilt-amp", String(val / 100 * 1.2));
      if (val === 0) resetTilt();
      const b = document.getElementById("badge-tilt");
      if (b) b.textContent = val === 0 ? "Off" : `${val}%`;
    } else if (name === "bg-blur") {
      sliderBgBlur = val;
      applyBgBlur(val);
      const b = document.getElementById("badge-bg-blur");
      if (b) b.textContent = `${val}px`;
      const is = document.getElementById("island-slider-bg-blur");
      if (is && parseInt(is.value, 10) !== val) is.value = val;
      const ib = document.getElementById("island-badge-bg-blur");
      if (ib) ib.textContent = `${val}px`;
    } else if (name === "bg-posterize") {
      if (posterizeAnimRaf) {
        cancelAnimationFrame(posterizeAnimRaf);
        posterizeAnimRaf = null;
      }
      sliderBgPosterize = val;
      applyPosterizeFilter(val);
      const b = document.getElementById("badge-bg-posterize");
      if (b) b.textContent = val === 0 ? "Off" : `${val}%`;
      if (val === 0) posterizeStyle = "off";
      else if (val >= 90) posterizeStyle = "graphic";
      else if (val >= 70) posterizeStyle = "pop";
      else posterizeStyle = "silk";
      setValueText(document.getElementById("qp-bg-posterize-state"), POSTERIZE_LABELS[posterizeStyle] || "Off");
    } else if (name === "bg-contrast") {
      sliderBgContrast = val;
      applyBgContrast(val);
      const b = document.getElementById("badge-bg-contrast");
      if (b) b.textContent = `${val}%`;
    } else if (name === "bg-dim") {
      sliderBgDim = val;
      applyBgDim(val);
      const b = document.getElementById("badge-bg-dim");
      if (b) b.textContent = `${val}%`;
      const is = document.getElementById("island-slider-bg-dim");
      if (is && parseInt(is.value, 10) !== val) is.value = val;
      const ib = document.getElementById("island-badge-bg-dim");
      if (ib) ib.textContent = `${val}%`;
    }
  }
  function onVisualSliderChange(name, value) {
    onVisualSliderChange_handler(name, value);
  }
  function onVisualSliderChange_handler(name, value) {
    onVisualSliderInput(name, value);
    const val = Math.max(0, parseInt(value, 10) || 0);
    if (name === "beat") {
      Settings.set("sliderBeat", val);
      Settings.set("beatLevel", beatLevel);
      startBeatEngine();
    } else if (name === "beat-bg") {
      Settings.set("sliderBeatBg", val);
    } else if (name === "bg-speed") {
      Settings.set("sliderBgSpeed", val);
    } else if (name === "beat-art") {
      Settings.set("sliderBeatArt", val);
    } else if (name === "beat-warp") {
      Settings.set("sliderBeatWarp", val);
    } else if (name === "chroma") {
      Settings.set("sliderChroma", val);
      Settings.set("chromaLevel", chromaLevel);
    } else if (name === "art") {
      Settings.set("sliderArt", val);
    } else if (name === "particles") {
      Settings.set("sliderParticles", val);
      Settings.set("ambientLevel", ambientLevel);
    } else if (name === "particle-opacity") {
      Settings.set("sliderParticleOpacity", val);
    } else if (name === "particle-size") {
      Settings.set("sliderParticleSize", val);
    } else if (name === "moments") {
      Settings.set("sliderMoments", val);
      Settings.set("momentLevel", momentLevel);
      startMomentEngine();
    } else if (name === "tilt") {
      Settings.set("sliderTilt", val);
      Settings.set("tiltLevel", tiltLevel);
      if (val === 0) resetTilt();
    } else if (name === "bg-blur") {
      Settings.set("sliderBgBlur", val);
    } else if (name === "bg-posterize") {
      Settings.set("sliderBgPosterize", val);
      Settings.set("posterizeStyle", posterizeStyle);
    } else if (name === "bg-contrast") {
      Settings.set("sliderBgContrast", val);
    } else if (name === "bg-dim") {
      Settings.set("sliderBgDim", val);
    }
    if (window.ProfileManager) window.ProfileManager.syncFromCurrentVisuals();
    syncSettingsPanel();
    wakeRenderLoop();
  }
  window.onVisualSliderInput = onVisualSliderInput;
  window.onVisualSliderChange = onVisualSliderChange;
  function syncSegmentedControls() {
    syncVisualSliders();
  }
  window.syncSegmentedControls = syncSegmentedControls;
  function setEffectLevel(name, level) {
    level = Math.max(0, Math.min(4, parseInt(level, 10) || 0));
    const lvlToPct = [0, 25, 45, 75, 100];
    const lvlToMotes = [0, 14, 28, 48, 80];
    if (name === "beat") {
      beatLevel = level;
      beatMode = getLegacyMode(level);
      sliderBeat = lvlToPct[level];
      Settings.set("sliderBeat", sliderBeat);
      Settings.set("beatLevel", level);
      Settings.set("beatMode", beatMode);
      startBeatEngine();
    } else if (name === "chroma") {
      chromaLevel = level;
      sliderChroma = lvlToPct[level];
      Settings.set("sliderChroma", sliderChroma);
      Settings.set("chromaLevel", level);
      if (chromaLevel === 0) setChromaOffset(0);
    } else if (name === "ambient") {
      ambientLevel = level;
      ambientMode = getLegacyMode(level);
      sliderParticles = lvlToMotes[level];
      Settings.set("sliderParticles", sliderParticles);
      Settings.set("ambientLevel", level);
      Settings.set("ambientMode", ambientMode);
      applyAmbientMode();
    } else if (name === "moments") {
      momentLevel = level;
      momentsMode = getLegacyMode(level);
      sliderMoments = lvlToPct[level];
      Settings.set("sliderMoments", sliderMoments);
      Settings.set("momentLevel", level);
      Settings.set("momentsMode", momentsMode);
      startMomentEngine();
    } else if (name === "tilt") {
      tiltLevel = level;
      tiltMode = getLegacyMode(level);
      sliderTilt = lvlToPct[level];
      Settings.set("sliderTilt", sliderTilt);
      Settings.set("tiltLevel", level);
      Settings.set("tiltMode", tiltMode);
      applyTiltMode();
      if (tiltLevel === 0) resetTilt();
    }
    syncVisualSliders();
    if (window.ProfileManager) window.ProfileManager.syncFromCurrentVisuals();
    syncSettingsPanel();
    renderDiagnostics();
    wakeRenderLoop();
    if (lyrics && lyrics.length > 0) renderProgress(playheadMs + latencyOffsetMs);
  }
  window.setEffectLevel = setEffectLevel;
  function cycleBeatMode() {
    setEffectLevel("beat", (beatLevel + 1) % 5);
  }
  function cycleMoments() {
    setEffectLevel("moments", (momentLevel + 1) % 5);
  }
  function cycleAmbient() {
    setEffectLevel("ambient", (ambientLevel + 1) % 5);
  }
  function cycleTilt() {
    setEffectLevel("tilt", (tiltLevel + 1) % 5);
  }
  var beatPlan = null;
  var beatPlanIndex = 0;
  var beatPhaseIndex = 0;
  var beatPhase = null;
  var beatBpm = 0;
  var beatTargetStrength = 0;
  var beatCurrentStrength = 0;
  var beatGateOpen = false;
  var BEAT_LEAD_FRAC = 0.16;
  function beatRunAt(ms) {
    const runs = beatPlan && beatPlan.runs;
    if (!runs || runs.length === 0) return null;
    let i = Math.min(beatPlanIndex, runs.length - 1);
    while (i > 0 && ms < runs[i][0]) i--;
    while (i < runs.length - 1 && ms > runs[i][1]) i++;
    beatPlanIndex = i;
    const run = runs[i];
    return ms >= run[0] && ms <= run[1] ? run : null;
  }
  function beatPhaseAt(ms) {
    const phases = beatPlan && beatPlan.phases;
    if (!phases || phases.length === 0) return null;
    let i = Math.min(beatPhaseIndex, phases.length - 1);
    while (i > 0 && ms < phases[i][0]) i--;
    while (i < phases.length - 1 && ms > phases[i][1]) i++;
    beatPhaseIndex = i;
    const span = phases[i];
    return ms >= span[0] && ms <= span[1] ? span[2] : null;
  }
  function setBeatPhase(kind) {
    if (kind === beatPhase) return;
    beatPhase = kind;
    document.body.classList.toggle("beat-phase-build", kind === "build");
    document.body.classList.toggle("beat-phase-drop", kind === "drop");
  }
  function alignBeatToGrid(ms) {
    if (!beatPlan || !beatPlan.periodMs) return;
    const period = beatPlan.periodMs;
    const lead = period * BEAT_LEAD_FRAC;
    const nextBeat = beatPlan.phaseMs + Math.ceil((ms - beatPlan.phaseMs) / period) * period;
    const residue = ((nextBeat - ms - lead) % period + period) % period;
    const delay = residue === 0 ? 0 : residue - period;
    document.body.style.setProperty("--beat-lead-ms", `${delay.toFixed(0)}ms`);
  }
  var lastBeatStrengthStr = "";
  function setBodyBeatStrength(body, valStr) {
    if (!body || !body.style || lastBeatStrengthStr === valStr) return;
    lastBeatStrengthStr = valStr;
    body.style.setProperty("--beat-strength", valStr);
  }
  function stopBeatEngine() {
    beatPlanIndex = 0;
    beatPhaseIndex = 0;
    beatTargetStrength = 0;
    beatCurrentStrength = 0;
    beatGateOpen = false;
    setBeatPhase(null);
    const body = document.body;
    body.classList.remove("beat-on", "beat-bold", "beat-live");
    setBodyBeatStrength(body, "0");
    if (window.audioDspClock) window.audioDspClock.reset();
  }
  function startBeatEngine() {
    stopBeatEngine();
    if (beatLevel === 0 || reducedMotion || !beatPlan) return;
    const body = document.body;
    body.style.setProperty("--beat-ms", `${beatPlan.periodMs.toFixed(0)}ms`);
    body.classList.add(beatLevel >= 3 ? "beat-bold" : "beat-on");
    if (window.audioDspClock) window.audioDspClock.reset();
  }
  function pulseCoverage() {
    if (!beatPlan || !beatPlan.runs.length) return 0;
    const active = beatPlan.runs.reduce((sum, run) => sum + (run[1] - run[0]), 0);
    const span = beatPlan.runs[beatPlan.runs.length - 1][1] || 1;
    return Math.round(active / span * 100);
  }
  function pulseRange() {
    if (!beatPlan || !beatPlan.runs.length) return "—";
    let lo = 1, hi = 0;
    for (const run of beatPlan.runs) {
      if (run[2] < lo) lo = run[2];
      if (run[2] > hi) hi = run[2];
    }
    return `${lo.toFixed(1)}–${hi.toFixed(1)}`;
  }
  function updateBeatEnvelope(dt) {
    const body = document.body;
    if (!body) return true;
    if (isLiveAudioFresh()) {
      return true;
    }
    if (!isPlaying || sliderBeat === 0 || beatLevel === 0 || reducedMotion || !beatPlan) {
      beatTargetStrength = 0;
      beatCurrentStrength = 0;
      beatGateOpen = false;
      if (body.classList.contains("beat-live")) {
        setBodyBeatStrength(body, "0");
        body.classList.remove("beat-live");
        setBeatPhase(null);
      }
      return true;
    }
    const clampedMs = Math.min(50, Math.max(0, dt || 16.6));
    const diff = beatTargetStrength - beatCurrentStrength;
    if (Math.abs(diff) <= 4e-3 && beatTargetStrength === 0) {
      beatCurrentStrength = 0;
      if (body.classList.contains("beat-live")) {
        setBodyBeatStrength(body, "0");
        body.classList.remove("beat-live");
        setBeatPhase(null);
      }
      return true;
    }
    const tauMs = diff > 0 ? 180 : 520;
    const alpha = Math.min(1, clampedMs / tauMs);
    beatCurrentStrength += diff * alpha;
    setBodyBeatStrength(body, Math.max(0, beatCurrentStrength).toFixed(3));
    return Math.abs(diff) < 4e-3;
  }
  function updateBeatLive(ms) {
    if (audioReactiveMode === "audio-reactive" && liveAudioFrame.active) {
      if (isLiveAudioFresh()) {
        return;
      }
      liveAudioFrame.active = false;
      lastLiveAudioFrameAt = 0;
    }
    const body = document.body;
    if (sliderBeat === 0 || beatLevel === 0 || reducedMotion || !beatPlan || !isPlaying) {
      beatTargetStrength = 0;
      beatCurrentStrength = 0;
      beatGateOpen = false;
      setBodyBeatStrength(body, "0");
      if (body.classList.contains("beat-live")) body.classList.remove("beat-live");
      setBeatPhase(null);
      return;
    }
    const run = beatRunAt(ms);
    const sliderFrac = sliderBeat / 100;
    const enterGate = Math.max(0.28, 0.48 - sliderFrac * 0.18);
    const exitGate = Math.max(0.2, enterGate - 0.1);
    const stasis = window.customizationModules && window.customizationModules.stasis;
    const stasisDamp = stasis ? Math.max(0, 1 - (stasis.stasisFactor || 0) * 1.35) : 1;
    const passesRunGate = !!(run && run[2] >= (beatGateOpen ? exitGate : enterGate) && stasisDamp > 0.05);
    const passesGrooveFallback = !passesRunGate && activeScrollLineIdx >= 0 && stasisDamp > 0.05;
    const live = body.classList.contains("beat-live");
    if (passesRunGate || passesGrooveFallback) {
      beatGateOpen = true;
      const scale = 0.35 + sliderFrac * 0.85;
      beatTargetStrength = passesRunGate ? Math.min(1, run[2] * scale * stasisDamp) : Math.min(1, 0.35 * sliderFrac * stasisDamp);
      if (!live) {
        beatCurrentStrength = Math.min(beatTargetStrength, 0.08);
        setBodyBeatStrength(body, beatCurrentStrength.toFixed(3));
        alignBeatToGrid(ms);
        body.classList.add("beat-live");
      }
      setBeatPhase(beatPhaseAt(ms));
    } else {
      beatGateOpen = false;
      beatTargetStrength = 0;
    }
  }
  var beatSpringPos = 0;
  var beatSpringVel = 0;
  var subSpringPos = 0;
  var subSpringVel = 0;
  var chromaAmount = 0;
  var chromaOffsetCache = 0;
  function setChromaOffset(px) {
    const rounded = Math.round(px * 20) / 20;
    if (rounded === chromaOffsetCache) return;
    chromaOffsetCache = rounded;
    const r = document.getElementById("chroma-r");
    const b = document.getElementById("chroma-b");
    const targets = [
      document.getElementById("track-art"),
      document.getElementById("side-art")
    ];
    if (rounded > 0.05) {
      if (r) r.setAttribute("dx", (-rounded).toFixed(2));
      if (b) b.setAttribute("dx", rounded.toFixed(2));
      for (let i = 0; i < targets.length; i++) {
        const target = targets[i];
        if (target && !target.classList.contains("chroma-active")) {
          target.classList.add("chroma-active");
        }
      }
    } else {
      if (r) r.setAttribute("dx", "0");
      if (b) b.setAttribute("dx", "0");
      for (let i = 0; i < targets.length; i++) {
        const target = targets[i];
        if (target && target.classList.contains("chroma-active")) {
          target.classList.remove("chroma-active");
        }
      }
    }
  }
  var lastBeatScaleStr = "";
  var lastLampBeatSpringStr = "";
  var cachedBeatStageEls = null;
  var cachedArtLightEls = null;
  var cachedBeatBloomEl = null;
  var lastBeatBloomOpStr = "";
  var bgDriftPhase = 0;
  var bgDriftSpeedVel = 0;
  var bgKickX = 0;
  var bgKickY = 0;
  var bgKickVx = 0;
  var bgKickVy = 0;
  var bgRot = 0;
  var bgRotVel = 0;
  var bgSkewX = 0;
  var bgSkewY = 0;
  var bgSkewVx = 0;
  var bgSkewVy = 0;
  function updateBackdropDrift(clampedDt) {
    const _br = getBackdropRenderer();
    const coverActive = typeof isCoverBlurActive === "function" ? isCoverBlurActive() : true;
    const meshActive = typeof isMeshActive === "function" ? isMeshActive() : false;
    const layer = coverActive && _br ? _br.getCurrentCoverLayer() : null;
    const meshCanvas = meshActive && _br ? _br.getMeshCanvas() : null;
    const clearLayer = (el) => {
      if (el && el.classList && el.classList.contains("bg-drift-live")) {
        el.classList.remove("bg-drift-live");
        if (el.style) el.style.transform = "";
      }
    };
    if ((!layer || !layer.style) && (!meshCanvas || !meshCanvas.style || meshCanvas.hidden)) {
      bgDriftSpeedVel = 0;
      bgKickVx = 0;
      bgKickVy = 0;
      bgRotVel = 0;
      bgSkewVx = 0;
      bgSkewVy = 0;
      return true;
    }
    if (!isPlaying || reducedMotion || miniMode) {
      clearLayer(layer);
      clearLayer(meshCanvas);
      bgDriftSpeedVel = 0;
      bgKickVx = 0;
      bgKickVy = 0;
      bgRotVel = 0;
      bgSkewVx = 0;
      bgSkewVy = 0;
      return true;
    }
    const beatMove = sliderBeatBg / 100;
    const ambientSpeed = sliderBgSpeed / 100;
    const bgBeatScale = sliderBeat > 0 && beatLevel > 0 ? sliderBeat / 100 * beatMove : 0;
    const warpFrac = sliderBeatWarp / 100 * (sliderBeat > 0 && beatLevel > 0 ? Math.max(0.35, sliderBeat / 100) : 0.35);
    const driveMesh = Boolean(meshCanvas && meshCanvas.style && !meshCanvas.hidden && (bgBeatScale > 1e-3 || warpFrac > 1e-3));
    if (!driveMesh) clearLayer(meshCanvas);
    if (layer && layer.classList && !layer.classList.contains("bg-drift-live")) {
      layer.classList.add("bg-drift-live");
    }
    if (driveMesh && meshCanvas.classList && !meshCanvas.classList.contains("bg-drift-live")) {
      meshCanvas.classList.add("bg-drift-live");
    }
    if (ambientSpeed <= 1e-3 && bgBeatScale <= 1e-3 && warpFrac <= 1e-3) {
      bgDriftSpeedVel = 0;
      bgKickX = 0;
      bgKickY = 0;
      bgKickVx = 0;
      bgKickVy = 0;
      bgRot = 0;
      bgRotVel = 0;
      if (layer && layer.style) layer.style.transform = `scale(1.24) translate3d(0, 0, 0)`;
      return true;
    }
    if (!layer && !driveMesh) {
      return true;
    }
    const beatBoost = beatCurrentStrength * bgBeatScale * 3.4;
    bgDriftSpeedVel *= Math.exp(-clampedDt * 3.8);
    const ambientRate = 0.72 * ambientSpeed;
    const speed = ambientRate + beatBoost + bgDriftSpeedVel * bgBeatScale + warpFrac * 1.4;
    bgDriftPhase += clampedDt * speed;
    const k = 38;
    const c = 8.5;
    bgKickVx += (-k * bgKickX - c * bgKickVx) * clampedDt;
    bgKickX += bgKickVx * clampedDt;
    bgKickVy += (-k * bgKickY - c * bgKickVy) * clampedDt;
    bgKickY += bgKickVy * clampedDt;
    bgRotVel += (-26 * bgRot - 6.8 * bgRotVel) * clampedDt;
    bgRot += bgRotVel * clampedDt;
    bgSkewVx += (-44 * bgSkewX - 7.5 * bgSkewVx) * clampedDt;
    bgSkewX += bgSkewVx * clampedDt;
    bgSkewVy += (-40 * bgSkewY - 7.2 * bgSkewVy) * clampedDt;
    bgSkewY += bgSkewVy * clampedDt;
    const ambientAmp = ambientSpeed > 1e-3 ? 1 : 0;
    const p = bgDriftPhase;
    const baseX = (Math.sin(p * 1.13) * 3.4 + Math.sin(p * 2.71 + 1.3) * 1.55 + Math.cos(p * 4.37) * 0.65) * ambientAmp;
    const baseY = (Math.cos(p * 0.89 + 0.7) * 2.6 + Math.sin(p * 2.29 + 2.1) * 1.35 + Math.sin(p * 3.91) * 0.55) * ambientAmp;
    const maxTx = Math.max(4.5, Math.min(9.5, 6.6 * Math.max(1, beatMove)));
    const maxTy = Math.max(3.8, Math.min(7.8, 5.4 * Math.max(1, beatMove)));
    const tx = Math.max(-maxTx, Math.min(maxTx, baseX + bgKickX * beatMove));
    const ty = Math.max(-maxTy, Math.min(maxTy, baseY + bgKickY * beatMove));
    const baseRot = (Math.sin(p * 1.47 + 0.4) * 1.2 + Math.cos(p * 3.13) * 0.55) * ambientAmp;
    const rot = Math.max(-6.5, Math.min(6.5, baseRot + bgRot * beatMove));
    const zoomBoost = Math.sin(p * 1.79) * 0.032 * ambientAmp + Math.abs(beatSpringPos) * 0.045 * bgBeatScale;
    const baseScale = Math.max(1.24, 1.26 + Math.max(0, beatMove - 0.5) * 0.12 + zoomBoost + warpFrac * 0.14);
    let tf;
    if (warpFrac > 5e-3) {
      const waveX = Math.sin(p * 3.4) * 3.2 + Math.cos(p * 5.7) * 1.8;
      const waveY = Math.cos(p * 2.9 + 0.8) * 2.6 + Math.sin(p * 5.1) * 1.4;
      const skX = Math.max(-10, Math.min(10, waveX * warpFrac + bgSkewX));
      const skY = Math.max(-8, Math.min(8, waveY * warpFrac + bgSkewY));
      const squash = (Math.sin(p * 4.1) * 0.065 + Math.abs(beatSpringPos) * 0.08) * warpFrac;
      const sx = baseScale * (1 + squash);
      const sy = baseScale * (1 - squash * 0.72);
      tf = `scale(${sx.toFixed(4)}, ${sy.toFixed(4)}) translate3d(${tx.toFixed(3)}%, ${ty.toFixed(3)}%, 0) rotate(${rot.toFixed(3)}deg) skew(${skX.toFixed(2)}deg, ${skY.toFixed(2)}deg)`;
    } else {
      tf = `scale(${baseScale.toFixed(4)}) translate3d(${tx.toFixed(3)}%, ${ty.toFixed(3)}%, 0) rotate(${rot.toFixed(3)}deg)`;
    }
    if (layer && layer.style) layer.style.transform = tf;
    if (driveMesh) meshCanvas.style.transform = tf;
    return false;
  }
  function updateBeatSprings(dt) {
    const clampedDt = Math.min(0.045, (dt || 16.6) / 1e3);
    if (clampedDt <= 0) return true;
    const k = 230;
    const c = 26;
    const acc = -k * beatSpringPos - c * beatSpringVel;
    beatSpringVel += acc * clampedDt;
    beatSpringPos += beatSpringVel * clampedDt;
    const subK = 340;
    const subC = 34;
    const subAcc = -subK * subSpringPos - subC * subSpringVel;
    subSpringVel += subAcc * clampedDt;
    subSpringPos += subSpringVel * clampedDt;
    if (chromaAmount > 0.03) {
      chromaAmount -= chromaAmount * Math.min(1, clampedDt * 16);
      setChromaOffset(chromaAmount);
    } else if (chromaAmount > 0) {
      chromaAmount = 0;
      setChromaOffset(0);
    }
    const scaleMult = sliderBeat / 100 * 0.9;
    const artScale = sliderArt / 100 * (sliderBeatArt / 100);
    const currentScale = 1 + (beatSpringPos * 0.02 + subSpringPos * 6e-3) * scaleMult * artScale;
    const lampSpring = (beatSpringPos * 0.25 + subSpringPos * 0.08) * scaleMult * artScale;
    const scaleStr = currentScale.toFixed(4);
    if (scaleStr !== lastBeatScaleStr) {
      lastBeatScaleStr = scaleStr;
      if (!cachedBeatStageEls || cachedBeatStageEls.length === 0) {
        cachedBeatStageEls = document.querySelectorAll(".tilt-stage");
      }
      for (let i = 0; i < cachedBeatStageEls.length; i++) {
        cachedBeatStageEls[i].style.setProperty("--beat-scale", scaleStr);
      }
    }
    const lampStr = lampSpring.toFixed(3);
    if (lampStr !== lastLampBeatSpringStr) {
      lastLampBeatSpringStr = lampStr;
      if (!cachedArtLightEls || cachedArtLightEls.length === 0) {
        cachedArtLightEls = document.querySelectorAll(".art-light");
      }
      for (let i = 0; i < cachedArtLightEls.length; i++) {
        cachedArtLightEls[i].style.setProperty("--lamp-beat-spring", lampStr);
      }
    }
    const settled = Math.abs(beatSpringPos) < 1e-3 && Math.abs(beatSpringVel) < 4e-3 && Math.abs(subSpringPos) < 1e-3 && Math.abs(subSpringVel) < 4e-3;
    if (settled) {
      beatSpringPos = 0;
      beatSpringVel = 0;
      subSpringPos = 0;
      subSpringVel = 0;
    }
    const bloomOp = !isPlaying || reducedMotion || sliderBeat === 0 || beatLevel === 0 ? 0 : Math.min(0.5, Math.abs(beatSpringPos) * 0.48 * (sliderBeat / 100) * Math.max(0.4, sliderBeatBg / 100));
    const bloomStr = bloomOp.toFixed(3);
    if (bloomStr !== lastBeatBloomOpStr) {
      lastBeatBloomOpStr = bloomStr;
      if (!cachedBeatBloomEl) cachedBeatBloomEl = document.getElementById("backdrop-beat-bloom");
      if (cachedBeatBloomEl && cachedBeatBloomEl.style) {
        cachedBeatBloomEl.style.opacity = bloomStr;
      }
    }
    const driftSettled = updateBackdropDrift(clampedDt);
    return settled && driftSettled;
  }
  function triggerBeatTransient(strength, isDrop) {
    if (sliderBeat === 0 || beatLevel === 0 || reducedMotion) return;
    const dropMult = isDrop ? 1.35 : 1;
    let stasisMult = 1;
    if (window.customizationModules && window.customizationModules.stasis) {
      stasisMult = window.customizationModules.stasis.getImpulseMultiplier();
    }
    const effStrength = strength * stasisMult;
    beatSpringVel = Math.min(1.8, beatSpringVel + 1.15 * effStrength * dropMult);
    const bgScale = sliderBeatBg / 100;
    if (bgScale > 0) {
      const kickMag = effStrength * dropMult * bgScale;
      bgDriftSpeedVel = Math.min(5.5, bgDriftSpeedVel + 2.4 * kickMag);
      const angle = Math.random() * Math.PI * 2;
      const impulse = (isDrop ? 18 : 11.5) * kickMag;
      bgKickVx = Math.max(-28, Math.min(28, bgKickVx + Math.cos(angle) * impulse));
      bgKickVy = Math.max(-22, Math.min(22, bgKickVy + Math.sin(angle) * impulse * 0.8));
      bgRotVel = Math.max(-18, Math.min(18, bgRotVel + (Math.random() * 2 - 1) * (isDrop ? 11 : 6.5) * kickMag));
    }
    if (sliderBeatWarp > 0) {
      const wMag = effStrength * dropMult * (sliderBeatWarp / 100);
      bgSkewVx = Math.max(-36, Math.min(36, bgSkewVx + (Math.random() * 2 - 1) * (isDrop ? 28 : 16) * wMag));
      bgSkewVy = Math.max(-30, Math.min(30, bgSkewVy + (Math.random() * 2 - 1) * (isDrop ? 22 : 13) * wMag));
    }
    if (sliderChroma > 0) {
      const chromaScale = sliderChroma / 100;
      chromaAmount = Math.min(1.2, 0.85 * effStrength * dropMult * chromaScale);
      setChromaOffset(chromaAmount);
    }
    if (window.customizationModules && window.customizationModules.reactive) {
      window.customizationModules.reactive.triggerBeat(effStrength, isDrop);
    }
    if (window.airPipeline && sliderParticles > 0) {
      const surge = (isDrop ? 2.2 : 0.9) * effStrength;
      window.airPipeline.onBeatImpulse(surge);
    }
  }
  function triggerSubBeatTransient(strength) {
    if (sliderBeat === 0 || beatLevel === 0 || reducedMotion) return;
    let stasisMult = 1;
    if (window.customizationModules && window.customizationModules.stasis) {
      stasisMult = window.customizationModules.stasis.getImpulseMultiplier();
    }
    const effStrength = strength * stasisMult;
    subSpringVel = Math.min(0.9, subSpringVel + 0.55 * effStrength);
    if (window.customizationModules && window.customizationModules.reactive) {
      window.customizationModules.reactive.triggerSubBeat(effStrength);
    }
    if (window.airPipeline && sliderParticles > 0 && sliderBeat >= 35) {
      window.airPipeline.onSubBeatImpulse(effStrength * 0.4);
    }
  }
  var AudioDspClockEngine = class {
    constructor() {
      this.lastMs = 0;
      this.jitterSamples = new Float32Array(8);
      this.jitterIdx = 0;
      this.avgJitter = 0;
      this.lastBeatGridIndex = -1;
      this.lastSubBeatGridIndex = -1;
    }
    reset() {
      this.lastMs = 0;
      this.jitterSamples.fill(0);
      this.jitterIdx = 0;
      this.avgJitter = 0;
      this.lastBeatGridIndex = -1;
      this.lastSubBeatGridIndex = -1;
    }
    recordJitter(sampleMs, wallDelta) {
      if (this.lastMs > 0 && wallDelta > 0) {
        const audioDelta = sampleMs - this.lastMs;
        const jitter = Math.abs(audioDelta - wallDelta);
        this.jitterSamples[this.jitterIdx] = jitter;
        this.jitterIdx = this.jitterIdx + 1 & 7;
        let sum = 0;
        for (let i = 0; i < 8; i++) sum += this.jitterSamples[i];
        this.avgJitter = sum / 8;
      }
      this.lastMs = sampleMs;
    }
    process(ms, delta) {
      if (!beatPlan || sliderBeat === 0 || beatLevel === 0 || reducedMotion || !isPlaying) return;
      if (!beatGateOpen || beatTargetStrength <= 0) return;
      const run = beatRunAt(ms);
      if (!run && activeScrollLineIdx < 0) return;
      const baseStrength = run ? run[2] : 0.35;
      const period = beatPlan.periodMs;
      if (period <= 0) return;
      const phaseOffset = beatPlan.phaseMs;
      const beatGridIdx = Math.floor((ms - phaseOffset) / period);
      const subGridIdx = Math.floor((ms - phaseOffset) * 2 / period);
      if (this.lastBeatGridIndex < 0 || beatGridIdx - this.lastBeatGridIndex > 2) {
        this.lastBeatGridIndex = beatGridIdx;
        this.lastSubBeatGridIndex = subGridIdx;
        return;
      }
      const envGain = beatTargetStrength > 0.01 ? Math.min(1, beatCurrentStrength / beatTargetStrength) : 0;
      if (envGain <= 0.02) return;
      const lookaheadMs = Math.max(8, Math.min(24, (delta || 16.6) * 0.75 + this.avgJitter * 0.5));
      const nextBeatMs = phaseOffset + (beatGridIdx + 1) * period;
      const timeToNextBeat = nextBeatMs - ms;
      if (beatGridIdx > this.lastBeatGridIndex && (timeToNextBeat <= lookaheadMs || ms >= phaseOffset + beatGridIdx * period)) {
        this.lastBeatGridIndex = beatGridIdx;
        const strength = run ? run[2] * (sliderBeat / 100) * 0.9 * envGain : baseStrength * (sliderBeat / 100) * envGain;
        const isDrop = beatPhaseAt(ms) === "drop";
        triggerBeatTransient(strength, isDrop);
      }
      if (subGridIdx > this.lastSubBeatGridIndex && subGridIdx !== beatGridIdx * 2 && sliderBeat >= 35) {
        this.lastSubBeatGridIndex = subGridIdx;
        const strength = baseStrength * (sliderBeat / 100) * 0.45 * envGain;
        triggerSubBeatTransient(strength);
      }
    }
  };
  var audioDspClock = new AudioDspClockEngine();
  window.audioDspClock = audioDspClock;
  var momentPlan = null;
  var momentIndex = 0;
  var momentLast = null;
  var momentsFired = { total: 0, drop: 0, hook: 0 };
  function momentAt(ms) {
    const list = momentPlan;
    if (!list || !list.length) return null;
    let i = Math.min(momentIndex, list.length - 1);
    while (i > 0 && ms < list[i].ms) i--;
    while (i < list.length - 1 && ms > list[i].endMs) i++;
    momentIndex = i;
    const moment = list[i];
    return ms >= moment.ms && ms <= moment.endMs ? moment : null;
  }
  var lastMomentStrengthStr = "";
  var liveMoment = null;
  var momentShortEnergy = 0;
  var momentBaseEnergy = 0.28;
  var momentHighStreakMs = 0;
  var momentLowStreakMs = 0;
  var lastMomentAudioAt = 0;
  var liveMomentCooldownUntil = 0;
  function momentSmoothstep(edge0, edge1, x) {
    if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
    const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
    return t * t * (3 - 2 * t);
  }
  function releaseMomentGrade() {
    const body = document.body;
    body.classList.remove("moment-live", "moment-attack");
    if (lastMomentStrengthStr !== "") {
      lastMomentStrengthStr = "";
      body.style.removeProperty("--moment-strength");
    }
    momentLast = null;
  }
  function stopMomentEngine() {
    momentPlan = null;
    momentIndex = 0;
    liveMoment = null;
    momentShortEnergy = 0;
    momentBaseEnergy = 0.28;
    momentHighStreakMs = 0;
    momentLowStreakMs = 0;
    lastMomentAudioAt = 0;
    liveMomentCooldownUntil = 0;
    momentsFired = { total: 0, drop: 0, hook: 0 };
    releaseMomentGrade();
  }
  function startMomentEngine() {
    stopMomentEngine();
    if (sliderMoments === 0 || momentLevel === 0 || reducedMotion || miniMode) return;
    if (!lyrics || !lyrics.length) return;
    momentPlan = momentStarts(lyrics, beatPlan);
  }
  function updateLiveAudioMoment(now, sub, mid, high, flux, isDropHit) {
    const dt = lastMomentAudioAt > 0 ? Math.min(120, Math.max(10, now - lastMomentAudioAt)) : 33;
    lastMomentAudioAt = now;
    const instEnergy = Math.min(1, sub * 0.52 + mid * 0.26 + flux * 0.42 + high * 0.08);
    momentShortEnergy = momentShortEnergy === 0 ? instEnergy : momentShortEnergy * 0.72 + instEnergy * 0.28;
    momentBaseEnergy = momentBaseEnergy * 0.982 + instEnergy * 0.018;
    if (momentShortEnergy > 0.58 && sub > 0.42) {
      momentHighStreakMs += dt;
      momentLowStreakMs = 0;
    } else if (momentShortEnergy < 0.22) {
      momentLowStreakMs += dt;
      momentHighStreakMs = 0;
    } else {
      momentHighStreakMs = Math.max(0, momentHighStreakMs - dt * 0.5);
      momentLowStreakMs = 0;
    }
    if (sliderMoments === 0 || momentLevel === 0 || reducedMotion || miniMode || !isPlaying) {
      liveMoment = null;
      return;
    }
    const contrast = momentShortEnergy - momentBaseEnergy;
    if (liveMoment) {
      if (momentLowStreakMs >= 450 && now > liveMoment.startAt + 700) {
        liveMoment.endAt = Math.min(liveMoment.endAt, now + 500);
      } else if (momentShortEnergy > 0.52 && now - liveMoment.startAt < MOMENT_MAX_HOLD_MS) {
        liveMoment.endAt = Math.min(liveMoment.startAt + MOMENT_MAX_HOLD_MS, Math.max(liveMoment.endAt, now + 1200));
        liveMoment.strength = Math.max(liveMoment.strength * 0.98, Math.min(1, momentShortEnergy * 1.12));
      }
      if (now >= liveMoment.endAt) {
        liveMoment = null;
      }
      return;
    }
    if (now < liveMomentCooldownUntil) return;
    const strongImpact = (isDropHit || sub > 0.62 && flux > 0.34) && contrast > 0.16 && momentShortEnergy > 0.52;
    const sustainedClimax = momentHighStreakMs >= 300 && contrast > 0.15 && momentShortEnergy > 0.62;
    if (strongImpact || sustainedClimax) {
      const kind = strongImpact ? "drop" : "hook";
      const strength = Math.min(1, Math.max(0.65, momentShortEnergy * 1.18 + (strongImpact ? 0.12 : 0)));
      const holdMs = strongImpact ? 4800 : 5200;
      liveMoment = {
        startAt: now,
        endAt: now + holdMs,
        kind,
        strength,
        fromLiveAudio: true
      };
      liveMomentCooldownUntil = now + 11e3;
    }
  }
  function updateMoment(ms) {
    const body = document.body;
    if (sliderMoments === 0 || momentLevel === 0 || reducedMotion || miniMode || !isPlaying || syncGlideInFlight()) {
      if (body.classList.contains("moment-live")) releaseMomentGrade();
      return;
    }
    const now = performance.now();
    const liveFresh = typeof isLiveAudioFresh === "function" ? isLiveAudioFresh(now) : false;
    if (liveMoment && (!liveFresh || now >= liveMoment.endAt)) {
      liveMoment = null;
    }
    let active = liveMoment;
    let elapsed = 0;
    let remaining = 0;
    let baseStrength = 0;
    if (active) {
      elapsed = Math.max(0, now - active.startAt);
      remaining = Math.max(0, active.endAt - now);
      baseStrength = Math.max(active.strength, Math.min(1, momentShortEnergy * 1.1));
    } else {
      const planned = momentAt(ms);
      if (!planned) {
        if (body.classList.contains("moment-live")) releaseMomentGrade();
        return;
      }
      if (liveFresh && planned.kind === "hook" && momentShortEnergy < 0.28) {
        if (body.classList.contains("moment-live")) releaseMomentGrade();
        return;
      }
      active = planned;
      elapsed = Math.max(0, ms - planned.ms);
      remaining = Math.max(0, planned.endMs - ms);
      baseStrength = liveFresh ? Math.min(1, Math.max(planned.strength * 0.85, momentShortEnergy * 1.15)) : planned.strength;
    }
    if (active !== momentLast) {
      momentLast = active;
      momentsFired.total += 1;
      momentsFired[active.kind] = (momentsFired[active.kind] || 0) + 1;
      if (active.kind === "drop") {
        if (!active.fromLiveAudio && typeof triggerBeatTransient === "function" && sliderBeat > 0 && beatLevel > 0) {
          triggerBeatTransient(Math.max(0.85, baseStrength), true);
        } else if (window.airPipeline && sliderParticles > 0) {
          window.airPipeline.onBeatImpulse(1.8);
        }
        if (sliderChroma > 0 && !reducedMotion) {
          const chromaScale = sliderChroma / 100;
          chromaAmount = Math.min(1.2, chromaAmount + 0.6 * chromaScale);
          setChromaOffset(chromaAmount);
        }
      }
    }
    const attackEnv = momentSmoothstep(0, active.kind === "drop" ? 260 : 620, elapsed);
    const releaseEnv = momentSmoothstep(0, 820, remaining);
    const beatCoupling = sliderBeat > 0 && beatLevel > 0 ? 0.84 + 0.28 * Math.min(1, Math.abs(beatSpringPos)) : 1;
    const depth = sliderMoments / 100 * 0.78;
    const effectiveStrength = Math.min(1, baseStrength * depth * attackEnv * releaseEnv * beatCoupling);
    const momentStr = effectiveStrength.toFixed(2);
    if (momentStr !== lastMomentStrengthStr) {
      lastMomentStrengthStr = momentStr;
      body.style.setProperty("--moment-strength", momentStr);
    }
    body.classList.toggle("moment-attack", active.kind === "drop" && elapsed < 900);
    body.classList.add("moment-live");
  }
  function dustHash(i, salt) {
    let h = Math.imul(i + 1, 2654435761) ^ Math.imul(salt, 2246822519);
    h = Math.imul(h ^ h >>> 15, 1274126177);
    h ^= h >>> 13;
    return (h >>> 0) / 4294967296;
  }
  function dustLayout(count) {
    const out = [];
    for (let i = 0; i < count; i++) {
      out.push({
        x: dustHash(i, 1),
        y: dustHash(i, 2),
        size: 2.5 + dustHash(i, 3) * 4.5,
        delay: -dustHash(i, 4) * 16,
        dur: 10 + dustHash(i, 5) * 10,
        drift: 0.6 + dustHash(i, 6) * 2
      });
    }
    return out;
  }
  window.dustLayout = dustLayout;
  function parseCssColor(str, fallback = { r: 185, g: 205, b: 255 }) {
    if (!str || typeof str !== "string") return fallback;
    str = str.trim();
    if (str.startsWith("#")) {
      const hex = str.slice(1);
      if (hex.length === 3) {
        return {
          r: parseInt(hex[0] + hex[0], 16),
          g: parseInt(hex[1] + hex[1], 16),
          b: parseInt(hex[2] + hex[2], 16)
        };
      }
      if (hex.length >= 6) {
        return {
          r: parseInt(hex.slice(0, 2), 16),
          g: parseInt(hex.slice(2, 4), 16),
          b: parseInt(hex.slice(4, 6), 16)
        };
      }
    }
    const match = str.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/);
    if (match) {
      return {
        r: Math.round(parseFloat(match[1])),
        g: Math.round(parseFloat(match[2])),
        b: Math.round(parseFloat(match[3]))
      };
    }
    return fallback;
  }
  var AirParticlePool = class {
    constructor(capacity = 120) {
      this.capacity = capacity;
      this.count = 0;
      this.x = new Float32Array(capacity);
      this.y = new Float32Array(capacity);
      this.prevX = new Float32Array(capacity);
      this.prevY = new Float32Array(capacity);
      this.vx = new Float32Array(capacity);
      this.vy = new Float32Array(capacity);
      this.beatVx = new Float32Array(capacity);
      this.beatVy = new Float32Array(capacity);
      this.size = new Float32Array(capacity);
      this.rawSize = new Float32Array(capacity);
      this.meanSize = new Float32Array(capacity);
      this.alpha = new Float32Array(capacity);
      this.life = new Float32Array(capacity);
      this.maxLife = new Float32Array(capacity);
      this.seed = new Float32Array(capacity);
      this.colorIdx = new Uint8Array(capacity);
      this.shapeType = new Uint8Array(capacity);
      this.shapeParam = new Float32Array(capacity);
      this.rot = new Float32Array(capacity);
      this.rotSpeed = new Float32Array(capacity);
      this.baseRotSpeed = new Float32Array(capacity);
      this.bloom = new Float32Array(capacity);
      this.reactivity = new Float32Array(capacity);
      this.twinkleType = new Uint8Array(capacity);
      this.twinkleFreq = new Float32Array(capacity);
      this.twinklePhase = new Float32Array(capacity);
      this.twinkleDepth = new Float32Array(capacity);
      this.r = new Uint8Array(capacity);
      this.g = new Uint8Array(capacity);
      this.b = new Uint8Array(capacity);
    }
    spawn(x, y, vx, vy, rawSize, meanSize, maxLife, colorIdx, seed, r, g, b, shapeType = 0, shapeParam = 0.5, rot = 0, rotSpeed = 0, bloom = 1, reactivity = 1, twinkleType = 0, twinkleFreq = 2, twinklePhase = 0, twinkleDepth = 0.8) {
      if (this.count >= this.capacity) return -1;
      const i = this.count++;
      this.x[i] = x;
      this.y[i] = y;
      this.prevX[i] = x;
      this.prevY[i] = y;
      this.vx[i] = vx;
      this.vy[i] = vy;
      this.beatVx[i] = 0;
      this.beatVy[i] = 0;
      this.rawSize[i] = rawSize;
      this.meanSize[i] = meanSize;
      this.size[i] = rawSize;
      this.alpha[i] = 0;
      this.life[i] = 0;
      this.maxLife[i] = maxLife;
      this.colorIdx[i] = colorIdx;
      this.seed[i] = seed;
      this.shapeType[i] = shapeType;
      this.shapeParam[i] = shapeParam;
      this.rot[i] = rot;
      this.rotSpeed[i] = rotSpeed;
      this.baseRotSpeed[i] = rotSpeed;
      this.bloom[i] = bloom;
      this.reactivity[i] = reactivity;
      this.twinkleType[i] = twinkleType;
      this.twinkleFreq[i] = twinkleFreq;
      this.twinklePhase[i] = twinklePhase;
      this.twinkleDepth[i] = twinkleDepth;
      this.r[i] = r;
      this.g[i] = g;
      this.b[i] = b;
      return i;
    }
    clear() {
      this.count = 0;
    }
  };
  var _airSpriteCache = /* @__PURE__ */ new Map();
  function clearAirSpriteCache() {
    if (_airSpriteCache.size === 0) return;
    for (const canvas of _airSpriteCache.values()) {
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
    }
    _airSpriteCache.clear();
  }
  function _getAirSpriteCanvas(kind, r, g, b) {
    if (typeof document === "undefined" || typeof document.createElement !== "function") return null;
    const qr = r & 248;
    const qg = g & 248;
    const qb = b & 248;
    const key = `${kind}:${qr},${qg},${qb}`;
    const cached = _airSpriteCache.get(key);
    if (cached) return cached;
    const canvas = document.createElement("canvas");
    if (!canvas || typeof canvas.getContext !== "function") return null;
    const dim = kind === "luminous-orb" ? 96 : 64;
    canvas.width = dim;
    canvas.height = dim;
    const sctx = canvas.getContext("2d");
    if (!sctx || typeof sctx.createRadialGradient !== "function") return null;
    const half = dim * 0.5;
    const grad = sctx.createRadialGradient(half, half, 0, half, half, half);
    if (kind === "bokeh-orb") {
      grad.addColorStop(0, `rgba(${qr}, ${qg}, ${qb}, 0.50)`);
      grad.addColorStop(0.28, `rgba(${qr}, ${qg}, ${qb}, 0.24)`);
      grad.addColorStop(0.62, `rgba(${qr}, ${qg}, ${qb}, 0.08)`);
      grad.addColorStop(1, `rgba(${qr}, ${qg}, ${qb}, 0)`);
    } else if (kind === "core-white") {
      grad.addColorStop(0, "rgba(255, 255, 255, 0.96)");
      grad.addColorStop(0.45, "rgba(255, 255, 255, 0.55)");
      grad.addColorStop(1, `rgba(${qr}, ${qg}, ${qb}, 0)`);
    } else if (kind === "luminous-orb") {
      grad.addColorStop(0, `rgba(${qr}, ${qg}, ${qb}, 0.18)`);
      grad.addColorStop(0.55, `rgba(${qr}, ${qg}, ${qb}, 0.26)`);
      grad.addColorStop(0.82, `rgba(${qr}, ${qg}, ${qb}, 0.34)`);
      grad.addColorStop(0.92, "rgba(255, 255, 255, 0.16)");
      grad.addColorStop(1, `rgba(${qr}, ${qg}, ${qb}, 0)`);
    } else if (kind === "glint-white") {
      grad.addColorStop(0, "rgba(255, 255, 255, 0.42)");
      grad.addColorStop(1, "rgba(255, 255, 255, 0)");
    } else if (kind === "star-halo") {
      grad.addColorStop(0, `rgba(${qr}, ${qg}, ${qb}, 0.52)`);
      grad.addColorStop(0.38, `rgba(${qr}, ${qg}, ${qb}, 0.20)`);
      grad.addColorStop(1, `rgba(${qr}, ${qg}, ${qb}, 0)`);
    }
    sctx.fillStyle = grad;
    sctx.beginPath();
    sctx.arc(half, half, half, 0, Math.PI * 2);
    sctx.fill();
    if (_airSpriteCache.size >= 48) {
      const oldestKey = _airSpriteCache.keys().next().value;
      _airSpriteCache.delete(oldestKey);
    }
    _airSpriteCache.set(key, canvas);
    return canvas;
  }
  function drawAirBokehOrb(ctx, x, y, size, r, g, b, alpha, bloom) {
    const rad = size * 1.45 * bloom;
    const coreRad = Math.max(0.9, size * 0.3);
    const canDrawImage = typeof ctx.drawImage === "function";
    const orbSprite = canDrawImage ? _getAirSpriteCanvas("bokeh-orb", r, g, b) : null;
    const coreSprite = canDrawImage ? _getAirSpriteCanvas("core-white", r, g, b) : null;
    if (orbSprite && coreSprite) {
      const prevAlpha = ctx.globalAlpha;
      ctx.globalAlpha = prevAlpha * alpha;
      ctx.drawImage(orbSprite, x - rad, y - rad, rad * 2, rad * 2);
      ctx.drawImage(coreSprite, x - coreRad, y - coreRad, coreRad * 2, coreRad * 2);
      ctx.globalAlpha = prevAlpha;
      return;
    }
    const grad = ctx.createRadialGradient(x, y, 0, x, y, rad);
    grad.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${alpha * 0.5})`);
    grad.addColorStop(0.28, `rgba(${r}, ${g}, ${b}, ${alpha * 0.24})`);
    grad.addColorStop(0.62, `rgba(${r}, ${g}, ${b}, ${alpha * 0.08})`);
    grad.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(x, y, rad, 0, Math.PI * 2);
    ctx.fill();
    const coreGrad = ctx.createRadialGradient(x, y, 0, x, y, coreRad);
    coreGrad.addColorStop(0, `rgba(255, 255, 255, ${Math.min(1, alpha * 0.96)})`);
    coreGrad.addColorStop(0.45, `rgba(255, 255, 255, ${alpha * 0.55})`);
    coreGrad.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
    ctx.fillStyle = coreGrad;
    ctx.beginPath();
    ctx.arc(x, y, coreRad, 0, Math.PI * 2);
    ctx.fill();
  }
  function drawAirLuminousOrb(ctx, x, y, size, rot, r, g, b, alpha, bloom, shapeParam) {
    const rad = size * (1.25 + (shapeParam || 0) * 0.15) * bloom;
    const glintDist = rad * 0.32;
    const gx = x + Math.cos(rot - 0.7) * glintDist;
    const gy = y + Math.sin(rot - 0.7) * glintDist;
    const glintRad = Math.max(1, rad * 0.22);
    const canDrawImage = typeof ctx.drawImage === "function";
    const orbSprite = canDrawImage ? _getAirSpriteCanvas("luminous-orb", r, g, b) : null;
    const glintSprite = canDrawImage ? _getAirSpriteCanvas("glint-white", 255, 255, 255) : null;
    if (orbSprite && glintSprite) {
      const prevAlpha = ctx.globalAlpha;
      ctx.globalAlpha = prevAlpha * alpha;
      ctx.drawImage(orbSprite, x - rad, y - rad, rad * 2, rad * 2);
      ctx.drawImage(glintSprite, gx - glintRad, gy - glintRad, glintRad * 2, glintRad * 2);
      ctx.globalAlpha = prevAlpha;
      return;
    }
    const grad = ctx.createRadialGradient(x, y, 0, x, y, rad);
    grad.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${alpha * 0.18})`);
    grad.addColorStop(0.55, `rgba(${r}, ${g}, ${b}, ${alpha * 0.26})`);
    grad.addColorStop(0.82, `rgba(${r}, ${g}, ${b}, ${alpha * 0.34})`);
    grad.addColorStop(0.92, `rgba(255, 255, 255, ${alpha * 0.16})`);
    grad.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(x, y, rad, 0, Math.PI * 2);
    ctx.fill();
    const glintGrad = ctx.createRadialGradient(gx, gy, 0, gx, gy, glintRad);
    glintGrad.addColorStop(0, `rgba(255, 255, 255, ${alpha * 0.42})`);
    glintGrad.addColorStop(1, `rgba(255, 255, 255, 0)`);
    ctx.fillStyle = glintGrad;
    ctx.beginPath();
    ctx.arc(gx, gy, glintRad, 0, Math.PI * 2);
    ctx.fill();
  }
  function drawAirDiamondStar(ctx, x, y, size, rot, r, g, b, alpha, bloom, shapeParam) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(rot);
    const haloRad = size * 1.8 * bloom;
    const canDrawImage = typeof ctx.drawImage === "function";
    const haloSprite = canDrawImage ? _getAirSpriteCanvas("star-halo", r, g, b) : null;
    if (haloSprite) {
      const prevAlpha = ctx.globalAlpha;
      ctx.globalAlpha = prevAlpha * alpha;
      ctx.drawImage(haloSprite, -haloRad, -haloRad, haloRad * 2, haloRad * 2);
      ctx.globalAlpha = prevAlpha;
    } else {
      const halo = ctx.createRadialGradient(0, 0, 0, 0, 0, haloRad);
      halo.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${alpha * 0.5})`);
      halo.addColorStop(0.4, `rgba(${r}, ${g}, ${b}, ${alpha * 0.18})`);
      halo.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(0, 0, haloRad, 0, Math.PI * 2);
      ctx.fill();
    }
    const rayLen = size * (1.45 + shapeParam * 0.45);
    const rayWidth = Math.max(0.6, size * (0.1 + shapeParam * 0.08));
    ctx.fillStyle = `rgba(255, 255, 255, ${Math.min(1, alpha * 0.84)})`;
    ctx.beginPath();
    ctx.moveTo(0, -rayLen);
    ctx.quadraticCurveTo(0, 0, rayWidth, 0);
    ctx.quadraticCurveTo(0, 0, 0, rayLen);
    ctx.quadraticCurveTo(0, 0, -rayWidth, 0);
    ctx.quadraticCurveTo(0, 0, 0, -rayLen);
    ctx.closePath();
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(-rayLen, 0);
    ctx.quadraticCurveTo(0, 0, 0, rayWidth);
    ctx.quadraticCurveTo(0, 0, rayLen, 0);
    ctx.quadraticCurveTo(0, 0, 0, -rayWidth);
    ctx.quadraticCurveTo(0, 0, -rayLen, 0);
    ctx.closePath();
    ctx.fill();
    const centerRad = Math.max(1.1, size * 0.28);
    const coreSprite = canDrawImage ? _getAirSpriteCanvas("core-white", r, g, b) : null;
    if (coreSprite) {
      const prevAlpha = ctx.globalAlpha;
      ctx.globalAlpha = prevAlpha * alpha;
      ctx.drawImage(coreSprite, -centerRad, -centerRad, centerRad * 2, centerRad * 2);
      ctx.globalAlpha = prevAlpha;
    } else {
      const coreGrad = ctx.createRadialGradient(0, 0, 0, 0, 0, centerRad);
      coreGrad.addColorStop(0, `rgba(255, 255, 255, ${Math.min(1, alpha * 0.96)})`);
      coreGrad.addColorStop(0.5, `rgba(255, 255, 255, ${alpha * 0.55})`);
      coreGrad.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
      ctx.fillStyle = coreGrad;
      ctx.beginPath();
      ctx.arc(0, 0, centerRad, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }
  function drawAirCelestialSparkle(ctx, x, y, size, rot, r, g, b, alpha, bloom, shapeParam) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(rot);
    const haloRad = size * 1.9 * bloom;
    const canDrawImage = typeof ctx.drawImage === "function";
    const haloSprite = canDrawImage ? _getAirSpriteCanvas("star-halo", r, g, b) : null;
    if (haloSprite) {
      const prevAlpha = ctx.globalAlpha;
      ctx.globalAlpha = prevAlpha * alpha;
      ctx.drawImage(haloSprite, -haloRad, -haloRad, haloRad * 2, haloRad * 2);
      ctx.globalAlpha = prevAlpha;
    } else {
      const halo = ctx.createRadialGradient(0, 0, 0, 0, 0, haloRad);
      halo.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${alpha * 0.52})`);
      halo.addColorStop(0.35, `rgba(${r}, ${g}, ${b}, ${alpha * 0.2})`);
      halo.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(0, 0, haloRad, 0, Math.PI * 2);
      ctx.fill();
    }
    const mainLen = size * (1.5 + shapeParam * 0.5);
    const mainWidth = Math.max(0.55, size * 0.1);
    ctx.fillStyle = `rgba(255, 255, 255, ${Math.min(1, alpha * 0.84)})`;
    ctx.beginPath();
    ctx.moveTo(0, -mainLen);
    ctx.quadraticCurveTo(0, 0, mainWidth, 0);
    ctx.quadraticCurveTo(0, 0, 0, mainLen);
    ctx.quadraticCurveTo(0, 0, -mainWidth, 0);
    ctx.closePath();
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(-mainLen, 0);
    ctx.quadraticCurveTo(0, 0, 0, mainWidth);
    ctx.quadraticCurveTo(0, 0, mainLen, 0);
    ctx.quadraticCurveTo(0, 0, 0, -mainWidth);
    ctx.closePath();
    ctx.fill();
    const diagLen = mainLen * 0.4;
    const diagWidth = Math.max(0.5, mainWidth * 0.65);
    ctx.save();
    ctx.rotate(Math.PI / 4);
    ctx.fillStyle = `rgba(255, 255, 255, ${alpha * 0.72})`;
    ctx.beginPath();
    ctx.moveTo(0, -diagLen);
    ctx.quadraticCurveTo(0, 0, diagWidth, 0);
    ctx.quadraticCurveTo(0, 0, 0, diagLen);
    ctx.quadraticCurveTo(0, 0, -diagWidth, 0);
    ctx.closePath();
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(-diagLen, 0);
    ctx.quadraticCurveTo(0, 0, 0, diagWidth);
    ctx.quadraticCurveTo(0, 0, diagLen, 0);
    ctx.quadraticCurveTo(0, 0, 0, -diagWidth);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
    const coreRad = Math.max(1.2, size * 0.28);
    const coreSprite = canDrawImage ? _getAirSpriteCanvas("core-white", r, g, b) : null;
    if (coreSprite) {
      const prevAlpha = ctx.globalAlpha;
      ctx.globalAlpha = prevAlpha * alpha;
      ctx.drawImage(coreSprite, -coreRad, -coreRad, coreRad * 2, coreRad * 2);
      ctx.globalAlpha = prevAlpha;
    } else {
      const coreGrad = ctx.createRadialGradient(0, 0, 0, 0, 0, coreRad);
      coreGrad.addColorStop(0, `rgba(255, 255, 255, ${Math.min(1, alpha * 0.96)})`);
      coreGrad.addColorStop(0.5, `rgba(255, 255, 255, ${alpha * 0.55})`);
      coreGrad.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
      ctx.fillStyle = coreGrad;
      ctx.beginPath();
      ctx.arc(0, 0, coreRad, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }
  var AirParticlePipeline = class {
    constructor() {
      this.canvas = null;
      this.ctx = null;
      this.width = 0;
      this.height = 0;
      this.dpr = 1;
      this.pool = new AirParticlePool(120);
      this.lastSpawn = 0;
      this.colorA = { r: 185, g: 205, b: 255 };
      this.colorB = { r: 220, g: 235, b: 255 };
      this.coverPixelGrid = null;
      this.setupDone = false;
      this.resizeObserver = null;
      this.lastRenderAt = 0;
      this._accumDt = 0;
      this._renderedPausedFrame = false;
    }
    init() {
      this.canvas = document.getElementById("fx-canvas");
      if (!this.canvas) return;
      this.ctx = this.canvas.getContext("2d", { alpha: true });
      this.resize();
      window.addEventListener("resize", () => this.resize(), { passive: true });
      if (window.ResizeObserver && !this.resizeObserver) {
        this.resizeObserver = new ResizeObserver((entries) => {
          for (const entry of entries) {
            const cr = entry.contentRect;
            if (cr.width > 0 && cr.height > 0) {
              this.handleResize(cr.width, cr.height);
            }
          }
        });
        this.resizeObserver.observe(this.canvas);
      }
      this.updateColors();
      this.seedParticles();
      if (window.customizationModules && window.customizationModules.visuals) {
        window.customizationModules.visuals.attachToAirPipeline(this);
      }
      this.setupDone = true;
    }
    resize() {
      if (!this.canvas) return;
      const rect = this.canvas.getBoundingClientRect();
      const w = rect.width || window.innerWidth;
      const h = rect.height || window.innerHeight;
      this.handleResize(w, h);
    }
    handleResize(newW, newH) {
      if (!this.canvas || newW <= 0 || newH <= 0) return;
      const oldW = this.width;
      const oldH = this.height;
      this.width = newW;
      this.height = newH;
      this.dpr = 1;
      this.canvas.width = Math.round(newW);
      this.canvas.height = Math.round(newH);
      const p = this.pool;
      if (oldW > 0 && oldH > 0 && p.count > 0 && (Math.abs(oldW - newW) > 2 || Math.abs(oldH - newH) > 2)) {
        const scaleX = newW / oldW;
        const scaleY = newH / oldH;
        for (let i = 0; i < p.count; i++) {
          p.x[i] *= scaleX;
          p.y[i] *= scaleY;
          p.prevX[i] *= scaleX;
          p.prevY[i] *= scaleY;
        }
      } else if (p.count === 0 && sliderParticles > 0) {
        this.seedParticles();
      }
    }
    setCoverPixelGrid(pixels) {
      this.coverPixelGrid = pixels;
      this.updateColors();
    }
    sampleBackdropColor(normX, normY) {
      if (!this.coverPixelGrid) return null;
      const nx = Math.max(0, Math.min(0.999, normX));
      const ny = Math.max(0, Math.min(0.999, normY));
      const gx = Math.min(23, Math.max(0, Math.floor(nx * 24)));
      const gy = Math.min(23, Math.max(0, Math.floor(ny * 24)));
      const idx = (gy * 24 + gx) * 4;
      if (idx + 2 >= this.coverPixelGrid.length) return null;
      return {
        r: this.coverPixelGrid[idx],
        g: this.coverPixelGrid[idx + 1],
        b: this.coverPixelGrid[idx + 2]
      };
    }
    computeParticleColor(yPos, seedIndex, xPos = null) {
      if (xPos !== null && this.coverPixelGrid && this.width > 0 && this.height > 0) {
        const bg = this.sampleBackdropColor(xPos / this.width, yPos / this.height);
        if (bg) {
          const bgLuma = (bg.r * 299 + bg.g * 587 + bg.b * 114) / 1e3;
          const lift = Math.max(0, 75 - bgLuma) * 0.75;
          return {
            r: Math.min(255, Math.round(bg.r + lift)),
            g: Math.min(255, Math.round(bg.g + lift)),
            b: Math.min(255, Math.round(bg.b + lift))
          };
        }
      }
      const isTop = yPos < this.height * 0.52 + (dustHash(seedIndex, 7) - 0.5) * (this.height * 0.2);
      const base = isTop ? this.colorA : this.colorB;
      const jitter = (dustHash(seedIndex, 8) - 0.5) * 32;
      const highlight = dustHash(seedIndex, 9) > 0.82;
      let r, g, b;
      if (highlight) {
        r = Math.min(255, Math.max(160, Math.round(base.r * 0.6 + 255 * 0.4 + jitter * 0.5)));
        g = Math.min(255, Math.max(160, Math.round(base.g * 0.6 + 255 * 0.4 + jitter * 0.5)));
        b = Math.min(255, Math.max(160, Math.round(base.b * 0.6 + 255 * 0.4 + jitter * 0.5)));
      } else {
        r = Math.min(255, Math.max(10, Math.round(base.r + jitter * 1.15)));
        g = Math.min(255, Math.max(10, Math.round(base.g + jitter * 0.95)));
        b = Math.min(255, Math.max(10, Math.round(base.b + jitter * 1.25)));
      }
      return { r, g, b };
    }
    updateColors() {
      const root = document.documentElement;
      const c1 = root.style.getPropertyValue("--mote-a").trim() || root.style.getPropertyValue("--art-accent").trim() || "#b9cdff";
      const c2 = root.style.getPropertyValue("--mote-b").trim() || root.style.getPropertyValue("--art-accent").trim() || "#e0ecff";
      this.colorA = parseCssColor(c1, { r: 185, g: 205, b: 255 });
      this.colorB = parseCssColor(c2, { r: 220, g: 235, b: 255 });
      const p = this.pool;
      for (let i = 0; i < p.count; i++) {
        const c = this.computeParticleColor(p.y[i], i, p.x[i]);
        p.r[i] = c.r;
        p.g[i] = c.g;
        p.b[i] = c.b;
      }
    }
    seedParticles() {
      this.pool.clear();
      const targetCount = sliderParticles > 0 ? sliderParticles : 0;
      if (targetCount <= 0 || this.width <= 0 || this.height <= 0) return;
      for (let i = 0; i < targetCount; i++) {
        const x = (dustHash(i, 1) * 0.96 + 0.02) * this.width;
        const y = (dustHash(i, 2) * 0.96 + 0.02) * this.height;
        const hashVal = dustHash(i, 11);
        let shapeType = 0;
        let rawSize = 8;
        let meanSize = 8;
        let reactivity = 1;
        if (hashVal < 0.32) {
          shapeType = 0;
          meanSize = 6.5;
          rawSize = 4 + dustHash(i, 3) * 5;
          reactivity = 0.4 + dustHash(i, 17) * 0.3;
        } else if (hashVal < 0.6) {
          shapeType = 2;
          meanSize = 9.5;
          rawSize = 6 + dustHash(i, 3) * 7.5;
          reactivity = 0.8 + dustHash(i, 17) * 0.65;
        } else if (hashVal < 0.82) {
          shapeType = 3;
          meanSize = 10.5;
          rawSize = 6.5 + dustHash(i, 3) * 8;
          reactivity = 0.75 + dustHash(i, 17) * 0.6;
        } else {
          shapeType = 1;
          meanSize = 12.5;
          rawSize = 8.5 + dustHash(i, 3) * 8;
          reactivity = 0.6 + dustHash(i, 17) * 0.5;
        }
        const shapeParam = dustHash(i, 18);
        const maxLife = 16e3 + dustHash(i, 5) * 18e3;
        const life = dustHash(i, 4) * maxLife;
        const colorIdx = i % 2;
        const seed = dustHash(i, 6) * 100;
        const col = this.computeParticleColor(y, i, x);
        const rot = dustHash(i, 12) * Math.PI * 2;
        const speedTier = dustHash(i, 13);
        let rotSpeed = 0;
        if (speedTier < 0.65) {
          rotSpeed = (dustHash(i, 19) - 0.5) * 18e-4;
        } else if (speedTier < 0.9) {
          rotSpeed = (dustHash(i, 19) - 0.5) * 36e-4;
        } else {
          rotSpeed = (dustHash(i, 19) - 0.5) * 6e-3;
        }
        const bloom = 0.85 + dustHash(i, 14) * 0.5;
        const vx = (dustHash(i, 15) - 0.5) * 0.2;
        const vy = -0.05 - dustHash(i, 16) * 0.18;
        const twVal = dustHash(i, 20);
        let twinkleType = 0;
        if (twVal < 0.4) twinkleType = 1;
        else if (twVal < 0.7) twinkleType = 2;
        else twinkleType = 0;
        const twinkleFreq = 1.6 + dustHash(i, 21) * 2.2;
        const twinklePhase = dustHash(i, 22) * Math.PI * 2;
        const twinkleDepth = 0.6 + dustHash(i, 23) * 0.6;
        const idx = this.pool.spawn(
          x,
          y,
          vx,
          vy,
          rawSize,
          meanSize,
          maxLife,
          colorIdx,
          seed,
          col.r,
          col.g,
          col.b,
          shapeType,
          shapeParam,
          rot,
          rotSpeed,
          bloom,
          reactivity,
          twinkleType,
          twinkleFreq,
          twinklePhase,
          twinkleDepth
        );
        if (idx >= 0) {
          this.pool.life[idx] = life;
        }
      }
    }
    spawnParticle(i, respawnAnywhere = false) {
      const p = this.pool;
      p.life[i] = 0;
      p.maxLife[i] = 16e3 + Math.random() * 18e3;
      p.beatVx[i] = 0;
      p.beatVy[i] = 0;
      if (respawnAnywhere) {
        p.x[i] = Math.random() * this.width;
        p.y[i] = Math.random() * this.height;
      } else {
        const edge = Math.random();
        if (edge < 0.5) {
          p.x[i] = Math.random() * this.width;
          p.y[i] = this.height + 15;
        } else if (edge < 0.75) {
          p.x[i] = Math.random() < 0.5 ? -15 : this.width + 15;
          p.y[i] = Math.random() * this.height;
        } else {
          p.x[i] = Math.random() * this.width;
          p.y[i] = Math.random() * (this.height * 0.7);
        }
      }
      p.prevX[i] = p.x[i];
      p.prevY[i] = p.y[i];
      const hashVal = Math.random();
      let rawSize = 8;
      let meanSize = 8;
      if (hashVal < 0.32) {
        p.shapeType[i] = 0;
        meanSize = 6.5;
        rawSize = 4 + Math.random() * 5;
        p.reactivity[i] = 0.4 + Math.random() * 0.3;
      } else if (hashVal < 0.6) {
        p.shapeType[i] = 2;
        meanSize = 9.5;
        rawSize = 6 + Math.random() * 7.5;
        p.reactivity[i] = 0.8 + Math.random() * 0.65;
      } else if (hashVal < 0.82) {
        p.shapeType[i] = 3;
        meanSize = 10.5;
        rawSize = 6.5 + Math.random() * 8;
        p.reactivity[i] = 0.75 + Math.random() * 0.6;
      } else {
        p.shapeType[i] = 1;
        meanSize = 12.5;
        rawSize = 8.5 + Math.random() * 8;
        p.reactivity[i] = 0.6 + Math.random() * 0.5;
      }
      p.rawSize[i] = rawSize;
      p.meanSize[i] = meanSize;
      p.size[i] = rawSize;
      p.shapeParam[i] = Math.random();
      p.vx[i] = (Math.random() - 0.5) * 0.2;
      p.vy[i] = -0.05 - Math.random() * 0.18;
      p.rot[i] = Math.random() * Math.PI * 2;
      const speedTier = Math.random();
      if (speedTier < 0.65) {
        p.rotSpeed[i] = (Math.random() - 0.5) * 18e-4;
      } else if (speedTier < 0.9) {
        p.rotSpeed[i] = (Math.random() - 0.5) * 36e-4;
      } else {
        p.rotSpeed[i] = (Math.random() - 0.5) * 6e-3;
      }
      p.baseRotSpeed[i] = p.rotSpeed[i];
      p.bloom[i] = 0.85 + Math.random() * 0.5;
      p.seed[i] = Math.random() * 100;
      const twVal = Math.random();
      if (twVal < 0.4) p.twinkleType[i] = 1;
      else if (twVal < 0.7) p.twinkleType[i] = 2;
      else p.twinkleType[i] = 0;
      p.twinkleFreq[i] = 1.6 + Math.random() * 2.2;
      p.twinklePhase[i] = Math.random() * Math.PI * 2;
      p.twinkleDepth[i] = 0.6 + Math.random() * 0.6;
      const col = this.computeParticleColor(p.y[i], i, p.x[i]);
      p.r[i] = col.r;
      p.g[i] = col.g;
      p.b[i] = col.b;
    }
    onBeatImpulse(surge) {
      if (window.customizationModules && window.customizationModules.visuals) {
        window.customizationModules.visuals.onBeatImpulse(surge);
      }
      if (sliderParticles === 0 || ambientLevel === 0 || reducedMotion) return;
      const p = this.pool;
      const mult = surge * (sliderParticles >= 40 ? 1.1 : 0.85);
      const halfW = this.width * 0.5;
      const halfH = this.height * 0.5;
      for (let i = 0; i < p.count; i++) {
        const react = p.reactivity[i];
        if (react <= 0.05) continue;
        const hash1 = dustHash(i, 7);
        const hash2 = dustHash(i, 8);
        const hash3 = dustHash(i, 9);
        const behavior = i % 4;
        let impulseX = 0;
        let impulseY = 0;
        if (behavior === 0) {
          impulseY = -(0.22 + hash1 * 0.38) * mult * react;
          impulseX = (hash2 - 0.5) * 0.22 * mult * react;
        } else if (behavior === 1) {
          impulseX = (hash2 > 0.5 ? 1 : -1) * (0.16 + hash1 * 0.32) * mult * react;
          impulseY = -(0.06 + hash3 * 0.16) * mult * react;
        } else if (behavior === 2) {
          const dx = p.x[i] - halfW;
          const dy = p.y[i] - halfH;
          const dist = Math.hypot(dx, dy) || 1;
          const push = (0.14 + hash1 * 0.28) * mult * react;
          impulseX = dx / dist * push;
          impulseY = dy / dist * push - 0.1 * mult * react;
        } else {
          const swirlAngle = Math.atan2(p.y[i] - halfH, p.x[i] - halfW) + Math.PI * 0.5;
          const push = (0.12 + hash1 * 0.24) * mult * react;
          impulseX = Math.cos(swirlAngle) * push;
          impulseY = Math.sin(swirlAngle) * push - 0.12 * mult * react;
        }
        p.beatVx[i] += impulseX;
        p.beatVy[i] += impulseY;
        const rotKick = (hash3 - 0.5) * 14e-4 * mult * react;
        p.rotSpeed[i] = Math.max(-7e-3, Math.min(7e-3, p.rotSpeed[i] + rotKick));
      }
    }
    onSubBeatImpulse(strength) {
      if (sliderParticles === 0 || ambientLevel === 0 || reducedMotion) return;
      const p = this.pool;
      for (let i = 0; i < p.count; i++) {
        const react = p.reactivity[i];
        p.beatVy[i] -= (0.04 + dustHash(i, 10) * 0.08) * strength * react;
      }
    }
    updateAndRender(dt, now) {
      if (sliderParticles === 0 || ambientLevel === 0 || reducedMotion || miniMode) {
        if (this.ctx && this.pool.count > 0) {
          this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
          this.pool.clear();
        }
        clearAirSpriteCache();
        this._accumDt = 0;
        this.lastRenderAt = 0;
        this._renderedPausedFrame = false;
        return;
      }
      if (!this.setupDone) this.init();
      if (!this.ctx) return;
      if (this.width <= 0 || this.height <= 0) {
        this.resize();
        if (this.width <= 0 || this.height <= 0) return;
      }
      if (!isPlaying) {
        if (this._renderedPausedFrame) return;
        this._renderedPausedFrame = true;
      } else {
        this._renderedPausedFrame = false;
      }
      this._accumDt += dt || 16.6;
      if (isPlaying && this.lastRenderAt > 0 && now - this.lastRenderAt < 32) {
        return;
      }
      this.lastRenderAt = now;
      const clampedDt = Math.min(50, this._accumDt || dt || 16.6);
      this._accumDt = 0;
      const ctx = this.ctx;
      const p = this.pool;
      const custVisuals = window.customizationModules && window.customizationModules.visuals ? window.customizationModules.visuals : null;
      const custOpts = custVisuals && custVisuals.options ? custVisuals.options : null;
      const custCount = custOpts && Number.isFinite(custOpts.particleCount) ? custOpts.particleCount : null;
      const targetCount = custCount !== null && sliderParticles > 0 ? Math.max(0, Math.min(80, Math.round(custCount * (sliderParticles / 28)))) : sliderParticles;
      const custSpeedMult = custOpts && Number.isFinite(custOpts.particleSpeed) ? Math.max(0.1, Math.min(3, custOpts.particleSpeed)) : 1;
      const custSizeMult = custOpts && Number.isFinite(custOpts.particleSize) ? Math.max(0.35, Math.min(3, custOpts.particleSize / 4)) : 1;
      const custOpacityMult = custOpts && Number.isFinite(custOpts.particleOpacity) ? Math.max(0, Math.min(1, custOpts.particleOpacity / 0.6)) : 1;
      let stasisSpeedMult = 1;
      if (window.customizationModules && window.customizationModules.stasis) {
        stasisSpeedMult = window.customizationModules.stasis.getSpeedMultiplier();
      }
      if (p.count < targetCount && now - this.lastSpawn > 80) {
        this.lastSpawn = now;
        const i = p.count;
        this.spawnParticle(i, true);
        p.count++;
      }
      ctx.save();
      ctx.scale(this.dpr, this.dpr);
      ctx.clearRect(0, 0, this.width, this.height);
      ctx.globalCompositeOperation = "lighter";
      if (custVisuals) {
        const custType = custOpts ? custOpts.particleType : "motes";
        if (custType === "none" || targetCount <= 0) {
          if (this.pool.count > 0) this.pool.clear();
          clearAirSpriteCache();
          ctx.restore();
          return;
        }
        if (custType !== "motes") {
          window.customizationModules.visuals.render(ctx, this.width, this.height, clampedDt * stasisSpeedMult);
          ctx.restore();
          return;
        }
      }
      const acousticDrag = Math.exp(-clampedDt / 280);
      const activeCount = Math.min(p.count, targetCount);
      for (let i = 0; i < activeCount; i++) {
        p.life[i] += clampedDt;
        if (p.life[i] >= p.maxLife[i]) {
          this.spawnParticle(i, true);
        } else if (p.y[i] < -35) {
          p.y[i] = this.height + 15;
          p.x[i] = Math.random() * this.width;
          p.prevX[i] = p.x[i];
          p.prevY[i] = p.y[i];
        } else if (p.y[i] > this.height + 35) {
          p.y[i] = -15;
          p.x[i] = Math.random() * this.width;
          p.prevX[i] = p.x[i];
          p.prevY[i] = p.y[i];
        } else if (p.x[i] < -35) {
          p.x[i] = this.width + 15;
          p.prevX[i] = p.x[i];
        } else if (p.x[i] > this.width + 35) {
          p.x[i] = -15;
          p.prevX[i] = p.x[i];
        }
        p.prevX[i] = p.x[i];
        p.prevY[i] = p.y[i];
        p.beatVx[i] *= acousticDrag;
        p.beatVy[i] *= acousticDrag;
        const seed = p.seed[i];
        const t = p.life[i] * 1e-3;
        const curlX = Math.sin(t * 0.7 + seed) * 0.35 + Math.cos(t * 1.3 + seed * 2) * 0.15;
        const curlY = Math.cos(t * 0.6 + seed * 1.5) * 0.22 - 0.14;
        p.vx[i] = p.vx[i] * 0.95 + curlX * 0.05;
        p.vy[i] = p.vy[i] * 0.95 + curlY * 0.05;
        const effVx = (p.vx[i] + p.beatVx[i]) * stasisSpeedMult * custSpeedMult;
        const effVy = (p.vy[i] + p.beatVy[i]) * stasisSpeedMult * custSpeedMult;
        p.x[i] += effVx * clampedDt * 0.06;
        p.y[i] += effVy * clampedDt * 0.06;
        p.rotSpeed[i] = p.rotSpeed[i] * 0.95 + p.baseRotSpeed[i] * 0.05;
        p.rot[i] += p.rotSpeed[i];
        const progress = p.life[i] / p.maxLife[i];
        let alpha = 1;
        if (progress < 0.2) {
          alpha = Math.sin(progress / 0.2 * (Math.PI / 2));
        } else if (progress > 0.8) {
          alpha = Math.sin((1 - progress) / 0.2 * (Math.PI / 2));
        }
        let scaleMult = 1;
        let bloomMult = 1;
        const twType = p.twinkleType[i];
        if (twType === 1) {
          const twCycle = Math.sin(t * p.twinkleFreq[i] + p.twinklePhase[i]);
          const glint = Math.pow(Math.max(0, twCycle), 6);
          const depth = p.twinkleDepth[i];
          alpha *= 0.42 + 0.38 * Math.sin(t * 1.1 + seed) + glint * 1.3 * depth;
          scaleMult = 1 + glint * 0.38 * depth;
          bloomMult = 1 + glint * 0.85 * depth;
        } else if (twType === 2) {
          const breath = Math.sin(t * 0.85 + seed);
          alpha *= 0.76 + breath * 0.24;
          scaleMult = 1 + breath * 0.12;
        } else {
          const shimmer = 0.88 + Math.sin(t * 1.6 + seed) * 0.12;
          alpha *= shimmer;
        }
        alpha = Math.min(1, Math.max(0, alpha));
        const beatLumBoost = isPlaying && !reducedMotion && sliderBeat > 0 ? 1 + Math.min(1, Math.abs(beatSpringPos)) * 0.18 : 1;
        alpha = Math.min(1, alpha * beatLumBoost);
        const levelMult = Math.min(1, 0.45 + sliderParticles / 80 * 0.55);
        alpha *= levelMult;
        const opacityFactor = Math.max(0, Math.min(1, (sliderParticleOpacity || 80) / 100 * custOpacityMult));
        alpha *= opacityFactor;
        if (p.shapeType[i] === 0) {
          alpha *= 0.65;
        }
        p.alpha[i] = alpha;
        let r = p.r[i], g = p.g[i], b = p.b[i];
        if (this.coverPixelGrid && this.width > 0 && this.height > 0) {
          const bg = this.sampleBackdropColor(p.x[i] / this.width, p.y[i] / this.height);
          if (bg) {
            const bgLuma = (bg.r * 299 + bg.g * 587 + bg.b * 114) / 1e3;
            const lift = Math.max(0, 75 - bgLuma) * 0.75;
            const targetR = Math.min(255, bg.r + lift);
            const targetG = Math.min(255, bg.g + lift);
            const targetB = Math.min(255, bg.b + lift);
            const colorWeight = Math.min(1, 0.45 + alpha * 0.55);
            r = Math.round(p.r[i] * (1 - colorWeight) + targetR * colorWeight);
            g = Math.round(p.g[i] * (1 - colorWeight) + targetG * colorWeight);
            b = Math.round(p.b[i] * (1 - colorWeight) + targetB * colorWeight);
            const starlightWhiteness = (1 - alpha) * 0.35;
            r = Math.min(255, Math.round(r * (1 - starlightWhiteness) + 255 * starlightWhiteness));
            g = Math.min(255, Math.round(g * (1 - starlightWhiteness) + 255 * starlightWhiteness));
            b = Math.min(255, Math.round(b * (1 - starlightWhiteness) + 255 * starlightWhiteness));
          }
        }
        const varFactor = Math.max(0, Math.min(1, (sliderParticleSize !== void 0 ? sliderParticleSize : 70) / 100));
        const baseEffectiveSize = (p.meanSize[i] * (1 - varFactor) + p.rawSize[i] * varFactor) * custSizeMult;
        const size = baseEffectiveSize * scaleMult;
        const bloom = p.bloom[i] * bloomMult;
        const shape = p.shapeType[i];
        const param = p.shapeParam[i];
        if (shape === 0) {
          drawAirBokehOrb(ctx, p.x[i], p.y[i], size, r, g, b, alpha, bloom);
        } else if (shape === 1) {
          drawAirLuminousOrb(ctx, p.x[i], p.y[i], size, p.rot[i], r, g, b, alpha, bloom, param);
        } else if (shape === 2) {
          drawAirDiamondStar(ctx, p.x[i], p.y[i], size, p.rot[i], r, g, b, alpha, bloom, param);
        } else if (shape === 3) {
          drawAirCelestialSparkle(ctx, p.x[i], p.y[i], size, p.rot[i], r, g, b, alpha, bloom, param);
        } else {
          drawAirDiamondStar(ctx, p.x[i], p.y[i], size, p.rot[i], r, g, b, alpha, bloom, param);
        }
      }
      ctx.restore();
    }
  };
  var airPipeline = new AirParticlePipeline();
  window.airPipeline = airPipeline;
  function applyMoteTints() {
    if (window.airPipeline) window.airPipeline.updateColors();
  }
  function applyAmbientMode() {
    document.body.classList.toggle("ambient-off", ambientLevel === 0);
    const op = AMBIENT_LEVEL_OPACITIES[ambientLevel] || 0;
    document.documentElement.style.setProperty("--dust-op", String(op));
    document.documentElement.style.setProperty("--fx-canvas-op", String(op));
    if (window.airPipeline) {
      window.airPipeline.resize();
      window.airPipeline.seedParticles();
    }
  }
  function tiltVector(clientX, clientY, rect) {
    const clamp3 = (v) => Math.max(-1, Math.min(1, v));
    const halfW = (rect && rect.width ? rect.width : 1) / 2;
    const halfH = (rect && rect.height ? rect.height : 1) / 2;
    return {
      x: clamp3((clientX - (rect.left + halfW)) / halfW),
      y: clamp3((clientY - (rect.top + halfH)) / halfH)
    };
  }
  window.tiltVector = tiltVector;
  function setTilt(x, y) {
    const root = document.documentElement;
    root.style.setProperty("--tilt-x", x.toFixed(3));
    root.style.setProperty("--tilt-y", y.toFixed(3));
  }
  function resetTilt() {
    pendingTilt = null;
    tiltRects.clear();
    setTilt(0, 0);
  }
  var pendingTilt = null;
  var tiltFrame = 0;
  function scheduleTilt(x, y) {
    pendingTilt = { x, y };
    if (tiltFrame) return;
    tiltFrame = requestAnimationFrame(() => {
      tiltFrame = 0;
      const v = pendingTilt;
      pendingTilt = null;
      if (v) setTilt(v.x, v.y);
    });
  }
  var tiltRects = /* @__PURE__ */ new Map();
  function tiltRectFor(wrap) {
    let rect = tiltRects.get(wrap);
    if (!rect || !rect.width) {
      rect = wrap.getBoundingClientRect();
      tiltRects.set(wrap, rect);
    }
    return rect;
  }
  function applyTiltMode() {
    document.documentElement.style.setProperty("--tilt-amp", String(TILT_LEVEL_AMPS[tiltLevel] || 0));
  }
  function initArtTilt() {
    const wraps = [document.getElementById("float-art-wrap"), document.querySelector(".side-art-wrap")];
    for (const wrap of wraps) {
      if (!wrap) continue;
      wrap.addEventListener("mouseenter", () => {
        tiltRects.delete(wrap);
        tiltRectFor(wrap);
      });
      wrap.addEventListener("mousemove", (event) => {
        if (tiltLevel === 0 || reducedMotion || miniMode) return;
        const v = tiltVector(event.clientX, event.clientY, tiltRectFor(wrap));
        scheduleTilt(v.x, v.y);
      });
      wrap.addEventListener("mouseleave", resetTilt);
    }
    window.addEventListener("resize", () => tiltRects.clear());
    window.addEventListener("scroll", (e) => {
      const t = e && e.target;
      if (!t || t === document || t === document.documentElement || t === window) {
        tiltRects.clear();
        return;
      }
      for (const w of tiltRects.keys()) {
        if (typeof t.contains === "function" && t.contains(w)) {
          tiltRects.delete(w);
        }
      }
    }, true);
    window.addEventListener("blur", resetTilt);
  }
  var diagnostics = null;
  var transportState = null;
  var transportNotice = "";
  function escapeHtml(str) {
    if (str === null || str === void 0) return "";
    return String(str).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");
  }
  function safeHttpUrl(raw, fallback = "") {
    if (raw === null || raw === void 0) return fallback;
    const s = String(raw).trim();
    if (!s) return fallback;
    if (/[\u0000-\u0020\u007f]/.test(s)) return fallback;
    if (!/^https?:\/\//i.test(s)) return fallback;
    try {
      const parsed = new URL(s);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return fallback;
      if (!parsed.hostname) return fallback;
      return s;
    } catch (_) {
      return fallback;
    }
  }
  function openExternalUrl(url) {
    const safe = safeHttpUrl(url);
    if (!safe) return;
    try {
      if (window.pywebview && window.pywebview.api && typeof window.pywebview.api.open_external_url === "function") {
        window.pywebview.api.open_external_url(safe);
        return;
      }
    } catch (e) {
      console.warn("pywebview open_external_url failed, falling back:", e);
    }
    try {
      window.open(safe, "_blank", "noopener,noreferrer");
    } catch (e) {
      console.error("Failed to open external url:", e);
    }
  }
  window.safeHttpUrl = safeHttpUrl;
  window.openExternalUrl = openExternalUrl;
  var currentAttribution = null;
  var currentLyricsSource = "";
  function formatCreditUsername(nameOrId) {
    if (!nameOrId) return "";
    const s = String(nameOrId).trim();
    return s.startsWith("@") ? s : "@" + s;
  }
  function resolveAttributionProvider(attr, srcLabel) {
    const attrObj = attr && typeof attr === "object" ? attr : {};
    let rawProvider = (attrObj.provider != null ? String(attrObj.provider) : "").trim().toLowerCase();
    let rawSource = (srcLabel != null ? String(srcLabel) : "").trim();
    let s = rawSource.toLowerCase();
    let provider = "";
    if (rawProvider === "spicy_lyrics" || rawProvider === "spicy" || rawProvider === "community" || rawProvider === "spicylyrics") {
      provider = "spicy_lyrics";
    } else if (rawProvider === "apple_music" || rawProvider === "apple") {
      provider = "apple_music";
    } else if (rawProvider === "spotify") {
      provider = "spotify";
    } else if (rawProvider === "lrclib") {
      provider = "lrclib";
    } else if (rawProvider === "binilyrics" || rawProvider === "lyricsplus") {
      provider = "binilyrics";
    } else if (rawProvider === "better_lyrics" || rawProvider === "betterlyrics") {
      provider = "better_lyrics";
    } else if (rawProvider === "better_lyrics_portato" || rawProvider === "portato") {
      provider = "better_lyrics_portato";
    } else if (rawProvider === "unison") {
      provider = "unison";
    } else if (rawProvider === "amll" || rawProvider === "amll-ttml-db" || rawProvider === "amll_ttml_db") {
      provider = "amll";
    } else if (rawProvider === "musixmatch" || rawProvider === "mxm") {
      provider = "musixmatch";
    } else if (rawProvider === "netease" || rawProvider === "netease_yrc" || rawProvider === "yrc") {
      provider = "netease";
    } else if (rawProvider === "qq_music" || rawProvider === "qq_qrc" || rawProvider === "qrc") {
      provider = "qq_music";
    } else if (rawProvider === "local") {
      provider = "local";
    } else if (rawProvider === "none" || rawProvider === "unknown") {
      provider = "unknown";
    } else if (!rawProvider) {
      if (s === "unknown" || s === "none" || s.includes("(unknown)") || s.includes("(none)")) provider = "unknown";
      else if (s.includes("apple")) provider = "apple_music";
      else if (s.includes("spotify")) provider = "spotify";
      else if (s.includes("binilyrics") || s.includes("lyricsplus")) provider = "binilyrics";
      else if (s.includes("portato")) provider = "better_lyrics_portato";
      else if (s.includes("better lyrics") || s.includes("betterlyrics")) provider = "better_lyrics";
      else if (s.includes("unison")) provider = "unison";
      else if (s.includes("amll")) provider = "amll";
      else if (s.includes("musixmatch") || s.includes("mxm")) provider = "musixmatch";
      else if (s.includes("netease") || s.includes("yrc")) provider = "netease";
      else if (s.includes("qq") || s.includes("qrc")) provider = "qq_music";
      else if (s.includes("lrclib")) provider = "lrclib";
      else if (s.includes("local")) provider = "local";
      else if (s.includes("spicy") || s.includes("community")) provider = "spicy_lyrics";
      else if (attrObj.maker || attrObj.uploader) provider = "spicy_lyrics";
      else provider = "unknown";
    } else {
      provider = rawProvider;
    }
    let label = (attrObj.provider_label != null ? String(attrObj.provider_label) : "").trim();
    const labelLower = label.toLowerCase();
    if (provider === "spicy_lyrics" || labelLower === "community lyrics" || labelLower === "community" || labelLower === "spicy lyrics" || labelLower === "spicylyrics" || labelLower === "spicy") {
      label = "Spicy Lyrics";
    } else if (labelLower === "apple music" || provider === "apple_music") {
      label = "Apple Music";
    } else if (labelLower === "spotify" || provider === "spotify") {
      label = "Spotify";
    } else if (provider === "binilyrics") {
      label = "BiniLyrics";
    } else if (provider === "better_lyrics") {
      label = "Better Lyrics";
    } else if (provider === "better_lyrics_portato") {
      label = "Better Lyrics Portato";
    } else if (provider === "unison") {
      label = "Unison";
    } else if (provider === "amll") {
      label = "AMLL TTML DB";
    } else if (provider === "musixmatch") {
      label = "Musixmatch";
    } else if (provider === "netease") {
      label = "NetEase YRC";
    } else if (provider === "qq_music") {
      label = "QQ Music QRC";
    } else if (labelLower === "lrclib" || provider === "lrclib") {
      label = "LRCLIB";
    } else if (provider === "local") {
      label = label || "Local lyrics";
    } else if (!label || labelLower === "none" || labelLower === "unknown" || labelLower === "null" || provider === "unknown") {
      label = "Unknown";
    }
    return { provider, providerLabel: label };
  }
  window.resolveAttributionProvider = resolveAttributionProvider;
  function renderCreditsInSettings() {
    const badgeEl = document.getElementById("sp-credits-provider-badge");
    const writersRow = document.getElementById("sp-credits-writers-row");
    const writersEl = document.getElementById("sp-credits-writers");
    const makerRow = document.getElementById("sp-credits-maker-row");
    const makerEl = document.getElementById("sp-credits-maker");
    const uploaderRow = document.getElementById("sp-credits-uploader-row");
    const uploaderEl = document.getElementById("sp-credits-uploader");
    if (!badgeEl) return;
    const attr = currentAttribution || diagnostics && diagnostics.attribution || null;
    const rawSource = diagnostics && diagnostics.source || currentLyricsSource || "";
    const { provider, providerLabel } = resolveAttributionProvider(attr, rawSource);
    let displayLabel = providerLabel;
    if (!attr && !rawSource && (!lyrics || lyrics.length === 0)) {
      displayLabel = "Not loaded";
    } else if (!displayLabel || displayLabel.toLowerCase() === "none" || displayLabel.toLowerCase() === "not loaded") {
      displayLabel = "Unknown";
    }
    if (provider === "unison") {
      const unisonSongUrl = safeHttpUrl(attr && attr.url, "https://unison.betterlyrics.org");
      badgeEl.innerHTML = `<a class="sp-credit-user-link" href="${escapeHtml(unisonSongUrl)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;">Lyrics from Unison</a>`;
    } else {
      badgeEl.textContent = displayLabel;
    }
    if (attr && Array.isArray(attr.songwriters) && attr.songwriters.length > 0) {
      if (writersRow) writersRow.style.display = "";
      if (writersEl) writersEl.textContent = attr.songwriters.join(", ");
    } else {
      if (writersRow) writersRow.style.display = "none";
      if (writersEl) writersEl.textContent = "—";
    }
    const unisonSubmitterName = attr && attr.submitter_name || attr && attr.maker && (attr.maker.username || attr.maker.id) || "";
    const unisonSubmitterUrl = attr && attr.submitter_url || attr && attr.maker && attr.maker.url || "";
    if (provider === "unison" && unisonSubmitterName) {
      if (makerRow) makerRow.style.display = "";
      if (makerEl) {
        const uname = formatCreditUsername(unisonSubmitterName);
        const u = attr && attr.maker || {};
        const url = safeHttpUrl(unisonSubmitterUrl, u.id ? "https://unison.betterlyrics.org/curator/" + encodeURIComponent(u.id) : "https://unison.betterlyrics.org");
        const avatar = safeHttpUrl(u.avatar);
        makerEl.innerHTML = `submitted by <a class="sp-credit-user-link" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;" title="${escapeHtml(uname)}">${avatar ? `<img class="sp-credit-avatar" src="${escapeHtml(avatar)}" alt="" onerror="this.style.display='none'">` : ""}<span class="sp-credit-username">${escapeHtml(uname)}</span></a>`;
      }
    } else if (attr && attr.maker && (attr.maker.username || attr.maker.id)) {
      if (makerRow) makerRow.style.display = "";
      if (makerEl) {
        const u = attr.maker;
        const fallbackUrl = u.id ? "https://spicylyrics.org/uid/" + encodeURIComponent(u.id) : "https://spicylyrics.org/u/" + encodeURIComponent(u.username);
        const url = safeHttpUrl(u.url, fallbackUrl);
        const avatar = safeHttpUrl(u.avatar);
        const uname = formatCreditUsername(u.username || u.id);
        makerEl.innerHTML = `<a class="sp-credit-user-link" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;" title="${escapeHtml(uname)}">${avatar ? `<img class="sp-credit-avatar" src="${escapeHtml(avatar)}" alt="" onerror="this.style.display='none'">` : ""}<span class="sp-credit-username">${escapeHtml(uname)}</span></a>`;
      }
    } else {
      if (makerRow) makerRow.style.display = "none";
      if (makerEl) makerEl.textContent = "—";
    }
    if (attr && attr.uploader && (attr.uploader.username || attr.uploader.id)) {
      if (uploaderRow) uploaderRow.style.display = "";
      if (uploaderEl) {
        const u = attr.uploader;
        const fallbackUrl = u.id ? "https://spicylyrics.org/uid/" + encodeURIComponent(u.id) : "https://spicylyrics.org/u/" + encodeURIComponent(u.username);
        const url = safeHttpUrl(u.url, fallbackUrl);
        const avatar = safeHttpUrl(u.avatar);
        const uname = formatCreditUsername(u.username || u.id);
        uploaderEl.innerHTML = `<a class="sp-credit-user-link" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;" title="${escapeHtml(uname)}">${avatar ? `<img class="sp-credit-avatar" src="${escapeHtml(avatar)}" alt="" onerror="this.style.display='none'">` : ""}<span class="sp-credit-username">${escapeHtml(uname)}</span></a>`;
      }
    } else {
      if (uploaderRow) uploaderRow.style.display = "none";
      if (uploaderEl) uploaderEl.textContent = "—";
    }
    const emptyHint = document.getElementById("sp-credits-empty-hint");
    const hasDetails = attr && Array.isArray(attr.songwriters) && attr.songwriters.length > 0 || provider === "unison" && Boolean(unisonSubmitterName) || attr && attr.maker && (attr.maker.username || attr.maker.id) || attr && attr.uploader && (attr.uploader.username || attr.uploader.id);
    if (emptyHint) {
      emptyHint.style.display = hasDetails ? "none" : "";
    }
  }
  function appendLyricsCredits(containerEl, attr, srcLabel) {
    if (!containerEl) return;
    const existing = document.getElementById("lyrics-credits");
    if (existing) existing.remove();
    const attrObj = attr && typeof attr === "object" ? attr : {};
    const songwriters = Array.isArray(attrObj.songwriters) ? attrObj.songwriters.filter(Boolean) : [];
    const maker = attrObj.maker && typeof attrObj.maker === "object" ? attrObj.maker : null;
    const uploader = attrObj.uploader && typeof attrObj.uploader === "object" ? attrObj.uploader : null;
    const { provider, providerLabel } = resolveAttributionProvider(attrObj, srcLabel);
    const creditsEl = document.createElement("div");
    creditsEl.className = "lyrics-credits";
    creditsEl.id = "lyrics-credits";
    if (songwriters.length > 0) {
      const writersEl = document.createElement("div");
      writersEl.className = "lyrics-credits-writers";
      writersEl.innerHTML = `Written by <strong>${escapeHtml(songwriters.join(", "))}</strong>`;
      creditsEl.appendChild(writersEl);
    }
    const rowEl = document.createElement("div");
    rowEl.className = "lyrics-credits-attribution";
    const isSpicyLyrics = provider === "spicy_lyrics" || provider === "spicy" || provider === "community";
    const isSameUser = Boolean(
      maker && uploader && (maker.id && uploader.id && String(maker.id).trim() === String(uploader.id).trim() || maker.username && uploader.username && String(maker.username).trim().toLowerCase() === String(uploader.username).trim().toLowerCase())
    );
    if (isSpicyLyrics) {
      const provSpan = document.createElement("span");
      provSpan.className = "lyrics-credit-provider";
      provSpan.textContent = "Spicy Lyrics";
      rowEl.appendChild(provSpan);
      if (maker && (maker.username || maker.id)) {
        const dot = document.createElement("span");
        dot.className = "lyrics-credit-dot";
        dot.textContent = "·";
        rowEl.appendChild(dot);
        const makerItem = document.createElement("span");
        makerItem.className = "lyrics-credit-item";
        const uname = formatCreditUsername(maker.username || maker.id);
        const mFallback = maker.id ? "https://spicylyrics.org/uid/" + encodeURIComponent(maker.id) : "https://spicylyrics.org/u/" + encodeURIComponent(maker.username);
        const mUrl = safeHttpUrl(maker.url, mFallback);
        const mAvatar = safeHttpUrl(maker.avatar);
        const rolePrefix = isSameUser ? "Made &amp; uploaded by" : "Made by";
        makerItem.innerHTML = `${rolePrefix} <a class="lyrics-credit-link" href="${escapeHtml(mUrl)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;" title="${escapeHtml(uname)}">${mAvatar ? `<img class="lyrics-credit-avatar" src="${escapeHtml(mAvatar)}" alt="" onerror="this.style.display='none'">` : ""}<span class="lyrics-credit-username">${escapeHtml(uname)}</span></a>`;
        rowEl.appendChild(makerItem);
      }
      if (uploader && (uploader.username || uploader.id) && !isSameUser) {
        const dot = document.createElement("span");
        dot.className = "lyrics-credit-dot";
        dot.textContent = "·";
        rowEl.appendChild(dot);
        const uploaderItem = document.createElement("span");
        uploaderItem.className = "lyrics-credit-item";
        const uname = formatCreditUsername(uploader.username || uploader.id);
        const uFallback = uploader.id ? "https://spicylyrics.org/uid/" + encodeURIComponent(uploader.id) : "https://spicylyrics.org/u/" + encodeURIComponent(uploader.username);
        const uUrl = safeHttpUrl(uploader.url, uFallback);
        const uAvatar = safeHttpUrl(uploader.avatar);
        uploaderItem.innerHTML = `Uploaded by <a class="lyrics-credit-link" href="${escapeHtml(uUrl)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;" title="${escapeHtml(uname)}">${uAvatar ? `<img class="lyrics-credit-avatar" src="${escapeHtml(uAvatar)}" alt="" onerror="this.style.display='none'">` : ""}<span class="lyrics-credit-username">${escapeHtml(uname)}</span></a>`;
        rowEl.appendChild(uploaderItem);
      }
    } else if (provider === "apple_music") {
      const provSpan = document.createElement("span");
      provSpan.className = "lyrics-credit-provider";
      provSpan.textContent = "Apple Music";
      rowEl.appendChild(provSpan);
      const dot = document.createElement("span");
      dot.className = "lyrics-credit-dot";
      dot.textContent = "·";
      rowEl.appendChild(dot);
      const descSpan = document.createElement("span");
      descSpan.className = "lyrics-credit-desc";
      descSpan.textContent = "Lyrics provided by Apple Music";
      rowEl.appendChild(descSpan);
    } else if (provider === "spotify") {
      const provSpan = document.createElement("span");
      provSpan.className = "lyrics-credit-provider";
      provSpan.textContent = "Spotify";
      rowEl.appendChild(provSpan);
      const dot = document.createElement("span");
      dot.className = "lyrics-credit-dot";
      dot.textContent = "·";
      rowEl.appendChild(dot);
      const descSpan = document.createElement("span");
      descSpan.className = "lyrics-credit-desc";
      descSpan.textContent = "Lyrics provided by Spotify";
      rowEl.appendChild(descSpan);
    } else if (provider === "unison") {
      const unisonSongUrl = safeHttpUrl(attrObj.url, "https://unison.betterlyrics.org");
      const provSpan = document.createElement("span");
      provSpan.className = "lyrics-credit-provider";
      provSpan.innerHTML = `<a class="lyrics-credit-link" href="${escapeHtml(unisonSongUrl)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;">Lyrics from Unison</a>`;
      rowEl.appendChild(provSpan);
      const subName = attrObj.submitter_name || maker && (maker.username || maker.id) || "";
      const subFallback = maker && maker.id ? "https://unison.betterlyrics.org/curator/" + encodeURIComponent(maker.id) : "https://unison.betterlyrics.org";
      const subUrl = safeHttpUrl(attrObj.submitter_url || maker && maker.url, subFallback);
      const subAvatar = maker ? safeHttpUrl(maker.avatar) : "";
      if (subName) {
        const dot = document.createElement("span");
        dot.className = "lyrics-credit-dot";
        dot.textContent = "·";
        rowEl.appendChild(dot);
        const subItem = document.createElement("span");
        subItem.className = "lyrics-credit-item";
        const uname = formatCreditUsername(subName);
        subItem.innerHTML = `submitted by <a class="lyrics-credit-link" href="${escapeHtml(subUrl)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;" title="${escapeHtml(uname)}">${subAvatar ? `<img class="lyrics-credit-avatar" src="${escapeHtml(subAvatar)}" alt="" onerror="this.style.display='none'">` : ""}<span class="lyrics-credit-username">${escapeHtml(uname)}</span></a>`;
        rowEl.appendChild(subItem);
      }
    } else if (provider === "binilyrics" || provider === "better_lyrics" || provider === "better_lyrics_portato") {
      const provSpan = document.createElement("span");
      provSpan.className = "lyrics-credit-provider";
      const linkUrl = safeHttpUrl(attrObj.url);
      if (linkUrl) {
        provSpan.innerHTML = `<a class="lyrics-credit-link" href="${escapeHtml(linkUrl)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;">${escapeHtml(providerLabel)}</a>`;
      } else {
        provSpan.textContent = providerLabel;
      }
      rowEl.appendChild(provSpan);
    } else if (provider === "lrclib") {
      const provSpan = document.createElement("span");
      provSpan.className = "lyrics-credit-provider";
      provSpan.textContent = "LRCLIB";
      rowEl.appendChild(provSpan);
      const dot = document.createElement("span");
      dot.className = "lyrics-credit-dot";
      dot.textContent = "·";
      rowEl.appendChild(dot);
      const descSpan = document.createElement("span");
      descSpan.className = "lyrics-credit-desc";
      descSpan.innerHTML = `<a class="lyrics-credit-link" href="https://lrclib.net" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;">Open-source lyrics</a>`;
      rowEl.appendChild(descSpan);
    } else if (provider === "local") {
      const provSpan = document.createElement("span");
      provSpan.className = "lyrics-credit-provider";
      provSpan.textContent = providerLabel || "Local lyrics";
      rowEl.appendChild(provSpan);
      if (attrObj.file) {
        const dot = document.createElement("span");
        dot.className = "lyrics-credit-dot";
        dot.textContent = "·";
        rowEl.appendChild(dot);
        const fileSpan = document.createElement("span");
        fileSpan.className = "lyrics-credit-desc";
        fileSpan.textContent = attrObj.file;
        rowEl.appendChild(fileSpan);
      }
    } else if (provider === "unknown" || provider === "none") {
      const provSpan = document.createElement("span");
      provSpan.className = "lyrics-credit-provider";
      provSpan.textContent = "Unknown";
      rowEl.appendChild(provSpan);
      const dot = document.createElement("span");
      dot.className = "lyrics-credit-dot";
      dot.textContent = "·";
      rowEl.appendChild(dot);
      const descSpan = document.createElement("span");
      descSpan.className = "lyrics-credit-desc";
      descSpan.textContent = "Source unknown";
      rowEl.appendChild(descSpan);
    } else {
      const provSpan = document.createElement("span");
      provSpan.className = "lyrics-credit-provider";
      provSpan.textContent = providerLabel || "Unknown";
      rowEl.appendChild(provSpan);
    }
    creditsEl.appendChild(rowEl);
    containerEl.appendChild(creditsEl);
  }
  function renderCornerAttribution() {
    const hud = document.getElementById("hud-attribution");
    if (!hud) return;
    const isEnabled = Settings.get("cornerAttribution", "1") !== "0";
    const hasLyrics = Array.isArray(lyrics) && lyrics.length > 0;
    if (!isEnabled || !hasLyrics) {
      hud.style.display = "none";
      hud.innerHTML = "";
      return;
    }
    const attr = currentAttribution || diagnostics && diagnostics.attribution || null;
    const attrObj = attr && typeof attr === "object" ? attr : {};
    const maker = attrObj.maker && typeof attrObj.maker === "object" ? attrObj.maker : null;
    const uploader = attrObj.uploader && typeof attrObj.uploader === "object" ? attrObj.uploader : null;
    const { provider, providerLabel } = resolveAttributionProvider(attrObj, currentLyricsSource);
    const isSpicyLyrics = provider === "spicy_lyrics" || provider === "spicy" || provider === "community";
    const isSameUser = Boolean(
      maker && uploader && (maker.id && uploader.id && String(maker.id).trim() === String(uploader.id).trim() || maker.username && uploader.username && String(maker.username).trim().toLowerCase() === String(uploader.username).trim().toLowerCase())
    );
    let html = "";
    if (isSpicyLyrics) {
      html += `<span class="hud-attr-prov">Spicy Lyrics</span>`;
      if (maker && (maker.username || maker.id)) {
        const mFallback = maker.id ? "https://spicylyrics.org/uid/" + encodeURIComponent(maker.id) : "https://spicylyrics.org/u/" + encodeURIComponent(maker.username);
        const mUrl = safeHttpUrl(maker.url, mFallback);
        const mAvatar = safeHttpUrl(maker.avatar);
        const mName = formatCreditUsername(maker.username || maker.id);
        html += `<span class="hud-attr-dot">·</span>`;
        html += `<span class="hud-attr-role">Made by</span>`;
        html += `<a class="hud-attr-user" href="${escapeHtml(mUrl)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;" title="${escapeHtml(mName)}">${mAvatar ? `<img class="hud-attr-avatar" src="${escapeHtml(mAvatar)}" alt="" onerror="this.style.display='none'">` : ""}<span class="hud-attr-name">${escapeHtml(mName)}</span></a>`;
      }
      if (uploader && (uploader.username || uploader.id) && !isSameUser) {
        const uFallback = uploader.id ? "https://spicylyrics.org/uid/" + encodeURIComponent(uploader.id) : "https://spicylyrics.org/u/" + encodeURIComponent(uploader.username);
        const uUrl = safeHttpUrl(uploader.url, uFallback);
        const uAvatar = safeHttpUrl(uploader.avatar);
        const uName = formatCreditUsername(uploader.username || uploader.id);
        html += `<span class="hud-attr-dot">·</span>`;
        html += `<span class="hud-attr-role">Uploaded by</span>`;
        html += `<a class="hud-attr-user" href="${escapeHtml(uUrl)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;" title="${escapeHtml(uName)}">${uAvatar ? `<img class="hud-attr-avatar" src="${escapeHtml(uAvatar)}" alt="" onerror="this.style.display='none'">` : ""}<span class="hud-attr-name">${escapeHtml(uName)}</span></a>`;
      }
    } else if (provider === "apple_music") {
      html += `<span class="hud-attr-prov">Apple Music</span>`;
    } else if (provider === "spotify") {
      html += `<span class="hud-attr-prov">Spotify</span>`;
    } else if (provider === "unison") {
      const uUrl = safeHttpUrl(attrObj.url, "https://unison.betterlyrics.org");
      html += `<a class="hud-attr-link" href="${escapeHtml(uUrl)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;"><span class="hud-attr-prov">Unison</span></a>`;
      if (maker && maker.username) {
        const mName = formatCreditUsername(maker.username);
        html += `<span class="hud-attr-dot">·</span>`;
        html += `<span class="hud-attr-role">by</span>`;
        html += `<span class="hud-attr-name">${escapeHtml(mName)}</span>`;
      }
    } else if (provider === "amll") {
      const aUrl = safeHttpUrl(attrObj.url, "https://github.com/amll-dev/amll-ttml-db");
      html += `<a class="hud-attr-link" href="${escapeHtml(aUrl)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;"><span class="hud-attr-prov">AMLL TTML DB</span></a>`;
    } else if (provider === "musixmatch") {
      const mUrl = safeHttpUrl(attrObj.url, "https://www.musixmatch.com");
      html += `<a class="hud-attr-link" href="${escapeHtml(mUrl)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;"><span class="hud-attr-prov">Musixmatch</span></a>`;
    } else if (provider === "netease") {
      const nUrl = safeHttpUrl(attrObj.url, "https://music.163.com");
      html += `<a class="hud-attr-link" href="${escapeHtml(nUrl)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;"><span class="hud-attr-prov">NetEase YRC</span></a>`;
    } else if (provider === "qq_music") {
      const qUrl = safeHttpUrl(attrObj.url, "https://y.qq.com");
      html += `<a class="hud-attr-link" href="${escapeHtml(qUrl)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;"><span class="hud-attr-prov">QQ Music QRC</span></a>`;
    } else if (provider === "binilyrics") {
      const bUrl = safeHttpUrl(attrObj.url, "https://lyricsplus.binimum.org");
      html += `<a class="hud-attr-link" href="${escapeHtml(bUrl)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;"><span class="hud-attr-prov">BiniLyrics</span></a>`;
    } else if (provider === "better_lyrics") {
      const blUrl = safeHttpUrl(attrObj.url, "https://betterlyrics.org");
      html += `<a class="hud-attr-link" href="${escapeHtml(blUrl)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;"><span class="hud-attr-prov">Better Lyrics</span></a>`;
    } else if (provider === "better_lyrics_portato") {
      const bpUrl = safeHttpUrl(attrObj.url, "https://betterlyrics.org");
      html += `<a class="hud-attr-link" href="${escapeHtml(bpUrl)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;"><span class="hud-attr-prov">Better Lyrics Portato</span></a>`;
    } else if (provider === "lrclib") {
      html += `<a class="hud-attr-link" href="https://lrclib.net" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;"><span class="hud-attr-prov">LRCLIB</span></a>`;
    } else if (provider === "local") {
      html += `<span class="hud-attr-prov">${escapeHtml(providerLabel || "Local lyrics")}</span>`;
    } else if (provider === "unknown" || provider === "none") {
      html += `<span class="hud-attr-prov">Unknown</span>`;
    } else {
      html += `<span class="hud-attr-prov">${escapeHtml(providerLabel || "Unknown")}</span>`;
    }
    hud.innerHTML = html;
    hud.style.display = "inline-flex";
  }
  window.renderCornerAttribution = renderCornerAttribution;
  function applyCornerAttributionPreference() {
    const enabled = Settings.get("cornerAttribution", "1") !== "0";
    document.body.classList.toggle("hide-corner-attribution", !enabled);
    renderCornerAttribution();
    syncSettingsPanel();
  }
  function toggleCornerAttribution() {
    const current = Settings.get("cornerAttribution", "1") !== "0";
    Settings.set("cornerAttribution", current ? "0" : "1");
    applyCornerAttributionPreference();
  }
  window.toggleCornerAttribution = toggleCornerAttribution;
  function applyTrackCardVisibility() {
    const enabled = Settings.get("showTrackCard", "1") !== "0";
    document.body.classList.toggle("hide-track-card", !enabled);
    syncLyricsClearance();
    syncSettingsPanel();
  }
  function toggleTrackCardVisibility() {
    const current = Settings.get("showTrackCard", "1") !== "0";
    Settings.set("showTrackCard", current ? "0" : "1");
    applyTrackCardVisibility();
  }
  window.toggleTrackCardVisibility = toggleTrackCardVisibility;
  function applyQuickControlsVisibility() {
    const enabled = Settings.get("showQuickControls", "1") !== "0";
    document.body.classList.toggle("hide-quick-controls", !enabled);
    if (!enabled && typeof window.concealSidebar === "function") {
      window.concealSidebar();
    }
    syncSettingsPanel();
  }
  function toggleQuickControlsVisibility() {
    const current = Settings.get("showQuickControls", "1") !== "0";
    Settings.set("showQuickControls", current ? "0" : "1");
    applyQuickControlsVisibility();
  }
  window.toggleQuickControlsVisibility = toggleQuickControlsVisibility;
  function applyCountdownChipVisibility() {
    const enabled = Settings.get("showCountdownChip", "1") !== "0";
    document.body.classList.toggle("hide-gap-chip", !enabled);
    if (!enabled && gapChip) {
      closeGapChip();
    }
    syncSettingsPanel();
  }
  function toggleCountdownChipVisibility() {
    const current = Settings.get("showCountdownChip", "1") !== "0";
    Settings.set("showCountdownChip", current ? "0" : "1");
    applyCountdownChipVisibility();
  }
  window.toggleCountdownChipVisibility = toggleCountdownChipVisibility;
  window.setAttribution = function(attr) {
    currentAttribution = attr && typeof attr === "object" ? attr : null;
    renderCreditsInSettings();
    renderCornerAttribution();
    if (container && lyrics && lyrics.length > 0) {
      appendLyricsCredits(container, currentAttribution, currentLyricsSource);
    }
  };
  window.setDiagnostics = function(diag) {
    diagnostics = diag && typeof diag === "object" ? diag : null;
    if (diagnostics && diagnostics.attribution) {
      currentAttribution = diagnostics.attribution;
      renderCreditsInSettings();
      renderCornerAttribution();
    }
    renderDiagnostics();
  };
  var RESOLVE_LABELS = {
    "no-key": "Spicy skipped · no API key",
    "no-track-id": "no Spotify track id found",
    "no-lyrics": "Spicy has no lyrics for this track",
    "key-sdk-only": "Spicy key requires browser SDK / approval",
    "key-not-approved": "Spicy key / app not approved",
    "key-refused": "Spicy key rejected or disabled"
  };
  function renderDiagnostics() {
    const box = document.getElementById("qp-info-body");
    if (!box) return;
    const d = diagnostics && typeof diagnostics === "object" ? diagnostics : {};
    const rawSource = typeof d.source === "string" ? d.source : "";
    let sourceText = rawSource || "—";
    if (rawSource) {
      const sLower = rawSource.trim().toLowerCase();
      if (sLower === "none" || sLower === "unknown" || sLower === "spicy (unknown)" || sLower === "spicy (none)") {
        sourceText = "Unknown";
      } else if (sLower.includes("community") || sLower === "spicy" || sLower === "spicy_lyrics" || sLower === "spicy (spicy_lyrics)" || sLower === "spicy (community)") {
        sourceText = "Spicy Lyrics";
      } else if (sLower === "spicy (apple_music)" || sLower === "apple_music") {
        sourceText = "Apple Music";
      } else if (sLower === "spicy (spotify)" || sLower === "spotify") {
        sourceText = "Spotify";
      }
    }
    let provLabel = "";
    if (d.attribution) {
      const provInfo = resolveAttributionProvider(d.attribution, rawSource);
      provLabel = provInfo.providerLabel;
    }
    const syncTxt = `${latencyOffsetMs > 0 ? "+" : ""}${latencyOffsetMs}ms`;
    const planStats = beatPlan && beatPlan.stats && typeof beatPlan.stats === "object" ? beatPlan.stats : {};
    const hasRuns = Boolean(beatPlan && Array.isArray(beatPlan.runs) && beatPlan.runs.length > 0);
    const cohText = Number.isFinite(planStats.coherence) ? String(planStats.coherence) : "—";
    const buildsCount = Number.isFinite(planStats.builds) ? planStats.builds : 0;
    const dropsCount = Number.isFinite(planStats.drops) ? planStats.drops : 0;
    const rows = [
      ["Source", sourceText],
      ["Cache", d.cache ? d.cache === "hit" ? "Hit" : d.cache === "local" ? "Local file" : "Miss" : "—"],
      ["Local TTML", d.ttml ? d.ttml + (d.ttml_match ? " · " + d.ttml_match : "") : "—"],
      ["Timing", d.timing || "—"],
      ["Album", d.album || "—"],
      ["Metadata", d.metadata || "—"],
      ["Lines", d.lines === void 0 || d.lines === null ? "—" : String(d.lines)],
      ["Syllables", d.syllables === void 0 || d.syllables === null ? "—" : String(d.syllables)],
      ["API key", d.api_key === void 0 ? "—" : d.api_key ? "Set" : "Missing"],
      // Rendered only when the resolver reported one: see RESOLVE_LABELS.
      ...d.resolve ? [["Resolution", RESOLVE_LABELS[d.resolve] || d.resolve]] : [],
      // What the player itself reports about its transport. "no timeline from
      // player" means the playhead and the duration cannot come from GSMTC — the
      // lyrics still scroll on the local clock, and a seek cannot be confirmed.
      ["Player", transportState && transportState.app ? transportState.app : "—"],
      ["Transport", transportSummary()],
      ["Last command", transportNotice || "—"],
      ["Sync", syncTxt],
      ["Motion", `${motionStyle} · ${chorusCount} chorus`],
      ["Beat sync", beatBpm > 0 && beatMode !== "off" ? `${beatBpm} BPM · ${BEAT_LABELS[beatMode]}` : "Off"],
      // Where the pulse is allowed to run, and how much of the track that is.
      // "no plan" means the track gave too little rhythmic evidence to pulse at
      // all, which is a result, not a failure.
      ["Beat plan", beatPlan && Array.isArray(beatPlan.runs) ? `${beatPlan.runs.length} run(s) · ${pulseCoverage()}% of track · coherence ${cohText}` : "no rhythmic evidence"],
      // The macro envelope: how deep the pulse swings (the strength range) and how
      // many times the track builds into a hit. Purely for verifying the shape.
      ["Beat shape", hasRuns ? `${pulseRange()} · ${buildsCount} build(s) · ${dropsCount} drop(s)` : "—"],
      // Moments are a per-track result, like the beat plan: a track that never
      // dropped says so instead of leaving the effect looking broken.
      ["Moments", momentsMode === "off" ? "Off" : momentsFired.total ? `${momentsFired.total} fired · ${momentsFired.drop} drop(s) · ${momentsFired.hook} hook(s)` : "none yet"],
      ...provLabel ? [["Provider", provLabel]] : [],
      ...d.attribution && Array.isArray(d.attribution.songwriters) && d.attribution.songwriters.length ? [["Songwriters", d.attribution.songwriters.join(", ")]] : [],
      ...d.attribution && d.attribution.maker && (d.attribution.maker.username || d.attribution.maker.id) ? [["Sync Maker", formatCreditUsername(d.attribution.maker.username || d.attribution.maker.id)]] : [],
      ...d.attribution && d.attribution.uploader && (d.attribution.uploader.username || d.attribution.uploader.id) ? [["Sync Uploader", formatCreditUsername(d.attribution.uploader.username || d.attribution.uploader.id)]] : [],
      ["Track ID", d.track_id || "—"],
      // Which build produced this report, and which cached-payload format it
      // speaks: the two numbers a bug report needs. Both come from config.py.
      ["App", d.app_version ? `v${d.app_version}` : "—"],
      ["Parser", d.parser_version === void 0 || d.parser_version === null ? "—" : `v${d.parser_version}`]
    ];
    box.textContent = "";
    for (let i = 0; i < rows.length; i++) {
      const row = document.createElement("div");
      row.className = "qp-info-row";
      const keyEl = document.createElement("span");
      keyEl.className = "qp-info-key";
      keyEl.textContent = rows[i][0];
      const valEl = document.createElement("span");
      valEl.className = "qp-info-val";
      valEl.textContent = rows[i][1];
      row.appendChild(keyEl);
      row.appendChild(valEl);
      box.appendChild(row);
    }
  }
  function toggleDiagnostics() {
    const info = document.getElementById("qp-info");
    const caret = document.getElementById("qp-info-caret");
    const toggle = document.getElementById("qp-info-toggle");
    if (!info) return;
    const open = !info.classList.contains("open");
    info.classList.toggle("open", open);
    if (caret) caret.textContent = open ? "Hide" : "Show";
    if (toggle) toggle.setAttribute("aria-expanded", open ? "true" : "false");
    if (open) renderDiagnostics();
  }
  async function clearLyricsCache() {
    const btn = document.getElementById("qp-clear-lyrics-cache");
    const status = document.getElementById("qp-clear-cache-status");
    if (btn) btn.disabled = true;
    if (status) status.textContent = "Clearing…";
    try {
      if (!window.pywebview || !window.pywebview.api || typeof window.pywebview.api.clear_lyrics_cache !== "function") {
        if (status) status.textContent = "Unavailable";
        return;
      }
      const res = await window.pywebview.api.clear_lyrics_cache();
      if (res && res.ok) {
        const lyricsCount = Number.isFinite(res.cleared_lyrics) ? res.cleared_lyrics : 0;
        const tracksCount = Number.isFinite(res.cleared_tracks) ? res.cleared_tracks : 0;
        if (status) status.textContent = `Cleared (${lyricsCount}L / ${tracksCount}T)`;
        if (typeof showToast === "function") {
          showToast("Lyrics cache cleared (settings preserved)");
        }
      } else {
        if (status) status.textContent = "Failed";
      }
    } catch (err) {
      console.warn("clearLyricsCache failed:", err);
      if (status) status.textContent = "Failed";
    } finally {
      if (btn) btn.disabled = false;
    }
  }
  var clickThrough = false;
  window.setClickThrough = function(enabled) {
    clickThrough = !!enabled;
    hoverFadeInside = false;
    hoverFadeCtrl = false;
    applyWindowOpacity();
    syncSettingsPanel();
    if (clickThrough) openSettings(false);
  };
  function toggleClickThrough() {
    if (!window.pywebview || !window.pywebview.api || !window.pywebview.api.set_click_through) return;
    if (!clickThrough) openSettings(false);
    window.pywebview.api.set_click_through(!clickThrough).then((state) => {
      if (typeof state === "boolean") window.setClickThrough(state);
    }).catch(() => {
    });
  }
  var ttmlSnapshot = null;
  var ttmlBusy = false;
  var ttmlRemoveArmed = "";
  var ttmlStatusTimer = null;
  var ttmlStatusText = "";
  var currentTrackMeta = { title: "", artist: "" };
  function ttmlTrackArgs() {
    const album = diagnostics && diagnostics.album || "";
    return [
      currentTrackMeta.title || "",
      currentTrackMeta.artist || "",
      album,
      sideTotalMs > 0 ? Math.round(sideTotalMs) : 0
    ];
  }
  function ttmlBridge(name, ...args) {
    const api = window.pywebview && window.pywebview.api;
    if (!api || typeof api[name] !== "function") return Promise.reject(new Error("bridge"));
    return Promise.resolve(api[name](...args));
  }
  function setTtmlStatus(text) {
    ttmlStatusText = text || "";
    const el = document.getElementById("qp-ttml-status");
    if (el) el.textContent = ttmlStatusText;
    clearTimeout(ttmlStatusTimer);
    if (ttmlStatusText) {
      ttmlStatusTimer = setTimeout(() => {
        ttmlStatusText = "";
        const again = document.getElementById("qp-ttml-status");
        if (again) again.textContent = "";
      }, 6500);
    }
  }
  function setTtmlBusy(busy) {
    ttmlBusy = !!busy;
    ["qp-ttml-import", "qp-ttml-rescan", "qp-ttml-reveal"].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.disabled = ttmlBusy;
    });
  }
  function refreshTtml() {
    if (!window.pywebview || !window.pywebview.api) return Promise.resolve();
    return ttmlBridge("ttml_list", ...ttmlTrackArgs()).then((snapshot) => {
      applyTtmlSnapshot(snapshot);
    }).catch(() => {
    });
  }
  function applyTtmlSnapshot(snapshot, status) {
    ttmlSnapshot = snapshot && typeof snapshot === "object" ? snapshot : null;
    renderTtmlPanel();
    syncSettingsGroupSummaries();
    if (status !== void 0) setTtmlStatus(status);
  }
  function ttmlRun(name, args, busyLabel) {
    if (ttmlBusy) return Promise.resolve();
    setTtmlBusy(true);
    if (busyLabel) setTtmlStatus(busyLabel);
    return ttmlBridge(name, ...args).then((snapshot) => {
      applyTtmlSnapshot(snapshot, snapshot && snapshot.status || "");
    }).catch((err) => {
      setTtmlStatus("That did not work: " + (err && err.message ? err.message : err));
    }).then(() => {
      setTtmlBusy(false);
    });
  }
  function importTtml() {
    return ttmlRun("ttml_import", ttmlTrackArgs(), "Waiting for the file picker…");
  }
  function rescanTtml() {
    return ttmlRun("ttml_rescan", ttmlTrackArgs());
  }
  function revealTtml(file) {
    return ttmlBridge("ttml_reveal", file || "").catch(() => {
    });
  }
  function bindTtml(file) {
    if (!currentTrackMeta.title) {
      setTtmlStatus("Play a song first — a file is bound to the track it belongs to.");
      return Promise.resolve();
    }
    return ttmlRun("ttml_bind", [file, ...ttmlTrackArgs()]);
  }
  function setTtmlEnabled(enabled) {
    if (!currentTrackMeta.title) return Promise.resolve();
    return ttmlRun("ttml_set_enabled", [!!enabled, ...ttmlTrackArgs()]);
  }
  function removeTtml(file) {
    if (ttmlRemoveArmed !== file) {
      ttmlRemoveArmed = file;
      renderTtmlPanel();
      setTtmlStatus("Click Remove again to move " + file + " to the .trash folder.");
      return Promise.resolve();
    }
    ttmlRemoveArmed = "";
    return ttmlRun("ttml_remove", [file, ...ttmlTrackArgs()]);
  }
  function ttmlFileRow(entry) {
    const row = document.createElement("div");
    row.className = "ttml-row";
    row.dataset.file = entry.file;
    const main = document.createElement("div");
    main.className = "ttml-row-main";
    const title = document.createElement("div");
    title.className = "ttml-row-title";
    title.textContent = entry.title || entry.name;
    title.title = entry.title || entry.name;
    const sub = document.createElement("div");
    sub.className = "ttml-row-sub";
    if (entry.error) {
      sub.textContent = "⚠ " + entry.name + " · " + entry.error;
    } else {
      const bits = [entry.name];
      if (entry.artist) bits.push(entry.artist);
      if (entry.timing) bits.push(entry.timing + " timing");
      bits.push(String(entry.line_count || 0) + " lines");
      sub.textContent = bits.join(" · ");
    }
    main.appendChild(title);
    main.appendChild(sub);
    row.appendChild(main);
    const actions = document.createElement("div");
    actions.className = "ttml-row-actions";
    if (entry.state === "bound") {
      actions.appendChild(ttmlChip("Bound here", "is-active"));
    } else if (entry.state === "match") {
      actions.appendChild(ttmlChip("Auto-matched", "is-active"));
    } else if (entry.state === "off") {
      actions.appendChild(ttmlChip("Off for this song", "is-warn"));
    } else if (entry.state === "candidate") {
      actions.appendChild(ttmlChip("Looks like this song", "is-warn"));
    }
    if (!entry.error && currentTrackMeta.title) {
      const use = document.createElement("button");
      use.className = "ttml-act";
      use.dataset.action = "use";
      use.textContent = entry.state === "bound" ? "Using" : "Use here";
      use.disabled = entry.state === "bound" || ttmlBusy;
      use.title = "Use this file for “" + currentTrackMeta.title + "”";
      actions.appendChild(use);
    }
    const remove = document.createElement("button");
    remove.className = "ttml-act ttml-act-danger";
    remove.dataset.action = "remove";
    remove.textContent = ttmlRemoveArmed === entry.file ? "Confirm" : "Remove";
    remove.disabled = ttmlBusy;
    remove.title = "Move to the .trash folder inside the library";
    actions.appendChild(remove);
    row.appendChild(actions);
    return row;
  }
  function ttmlChip(text, modifier) {
    const chip = document.createElement("span");
    chip.className = "ttml-chip" + (modifier ? " " + modifier : "");
    chip.textContent = text;
    return chip;
  }
  function renderTtmlPanel() {
    const currentEl = document.getElementById("qp-ttml-current");
    const listEl = document.getElementById("qp-ttml-list");
    if (!currentEl || !listEl) return;
    const snap = ttmlSnapshot || {};
    const entries = Array.isArray(snap.entries) ? snap.entries : [];
    const current = snap.current || null;
    currentEl.replaceChildren();
    const stateText = { bound: "Bound to this song", match: "Auto-matched", off: "Local lyrics off" };
    const head = document.createElement("div");
    head.className = "ttml-current-row";
    const label = document.createElement("div");
    label.className = "ttml-current-label";
    label.textContent = "This song";
    label.style.flex = "1 1 auto";
    head.appendChild(label);
    if (current && current.kind && stateText[current.kind]) {
      head.appendChild(ttmlChip(
        stateText[current.kind],
        current.kind === "off" ? "is-warn" : "is-active"
      ));
    }
    if (current && (current.kind === "bound" || current.kind === "match" || current.kind === "off")) {
      const toggle = document.createElement("button");
      toggle.className = "ttml-act";
      toggle.textContent = current.kind === "off" ? "Allow local file" : "Use online instead";
      toggle.disabled = ttmlBusy;
      toggle.onclick = () => setTtmlEnabled(current.kind === "off");
      head.appendChild(toggle);
    }
    currentEl.appendChild(head);
    const value = document.createElement("div");
    value.className = "ttml-current-value";
    if (!current) {
      value.textContent = "No track playing";
      value.style.opacity = "0.6";
    } else if (current.kind === "bound") {
      value.textContent = "Using " + (current.name || current.file);
    } else if (current.kind === "match") {
      value.textContent = "Using " + (current.name || current.file) + " (matched by title and artist)";
    } else if (current.kind === "off") {
      value.textContent = "Online lyrics for “" + current.title + "”";
    } else if (current.candidates && current.candidates.length) {
      value.textContent = current.candidates.length + " file(s) look like “" + current.title + "”";
    } else {
      value.textContent = "No local file for “" + current.title + "”";
    }
    currentEl.appendChild(value);
    listEl.replaceChildren();
    if (!ttmlSnapshot) {
      const empty = document.createElement("div");
      empty.className = "ttml-empty";
      empty.textContent = "Library unavailable.";
      listEl.appendChild(empty);
      return;
    }
    if (!entries.length) {
      const empty = document.createElement("div");
      empty.className = "ttml-empty";
      empty.textContent = "No local files yet. Import a .ttml export for a song the online lookup gets wrong.";
      listEl.appendChild(empty);
    } else {
      entries.forEach((entry) => listEl.appendChild(ttmlFileRow(entry)));
    }
    if (snap.trash > 0 && !ttmlStatusText) {
      setTtmlStatus(snap.trash + " removed file(s) are in the library’s .trash folder.");
    }
  }
  document.addEventListener("click", (e) => {
    const button = e.target && e.target.closest ? e.target.closest(".ttml-row-actions button") : null;
    if (!button) return;
    const row = button.closest(".ttml-row");
    if (!row || !row.dataset.file) return;
    e.stopPropagation();
    const action = button.dataset.action;
    if (action === "use") bindTtml(row.dataset.file);
    else if (action === "remove") removeTtml(row.dataset.file);
  });
  var providerPrefsState = {
    providers: [],
    order: ["spicy", "binilyrics", "better_lyrics", "unison", "better_lyrics_portato", "amll", "netease_yrc", "qq_qrc", "lrclib"],
    enabled: {
      spicy: true,
      binilyrics: true,
      better_lyrics: true,
      unison: true,
      better_lyrics_portato: true,
      amll: true,
      netease_yrc: true,
      qq_qrc: false,
      lrclib: true
    },
    preferred: ""
  };
  var providerPrefsWired = false;
  function setProviderFeedback(text, modifier) {
    const fb = document.getElementById("provider-prefs-feedback");
    if (!fb) return;
    fb.className = "spicy-key-feedback visible" + (modifier ? " " + modifier : "");
    fb.textContent = text;
    if (!modifier || modifier === "is-success" || modifier === "is-info") {
      setTimeout(() => {
        if (fb.textContent === text) fb.classList.remove("visible");
      }, 4e3);
    }
  }
  function wireProviderControls() {
    if (providerPrefsWired) return;
    const saveBtn = document.getElementById("provider-prefs-save");
    const resetBtn = document.getElementById("provider-prefs-reset");
    const prefSel = document.getElementById("provider-preferred-select");
    if (saveBtn) saveBtn.addEventListener("click", () => saveProviderSettings(true));
    if (resetBtn) resetBtn.addEventListener("click", () => resetProviderSettings());
    if (prefSel) {
      prefSel.addEventListener("change", () => {
        providerPrefsState.preferred = prefSel.value || "";
        renderProviderSettings();
      });
    }
    providerPrefsWired = true;
  }
  function moveProviderOrder(pid, delta) {
    const order = providerPrefsState.order.slice();
    const idx = order.indexOf(pid);
    if (idx < 0) return;
    const target = idx + delta;
    if (target < 0 || target >= order.length) return;
    const tmp = order[idx];
    order[idx] = order[target];
    order[target] = tmp;
    providerPrefsState.order = order;
    renderProviderSettings();
  }
  function renderProviderSettings() {
    wireProviderControls();
    const listEl = document.getElementById("provider-order-list");
    const prefSel = document.getElementById("provider-preferred-select");
    const metaById = {};
    (providerPrefsState.providers || []).forEach((p) => {
      if (p && p.id) metaById[p.id] = p;
    });
    if (prefSel) {
      const current = providerPrefsState.preferred || "";
      prefSel.textContent = "";
      const autoOpt = document.createElement("option");
      autoOpt.value = "";
      autoOpt.textContent = "Auto (follow priority order)";
      prefSel.appendChild(autoOpt);
      providerPrefsState.order.forEach((pid) => {
        const meta = metaById[pid] || { id: pid, label: pid };
        const opt = document.createElement("option");
        opt.value = pid;
        opt.textContent = meta.label || pid;
        prefSel.appendChild(opt);
      });
      prefSel.value = current;
    }
    if (typeof window.syncCustomSelects === "function") window.syncCustomSelects();
    if (!listEl) return;
    listEl.textContent = "";
    providerPrefsState.order.forEach((pid, idx) => {
      const meta = metaById[pid] || { id: pid, label: pid, detail: "" };
      const isEnabled = Boolean(providerPrefsState.enabled[pid]);
      const isPreferred = Boolean(providerPrefsState.preferred && providerPrefsState.preferred === pid);
      const row = document.createElement("div");
      row.className = "provider-item" + (isEnabled ? "" : " is-disabled") + (isPreferred ? " is-preferred" : "");
      row.setAttribute("role", "listitem");
      const main = document.createElement("div");
      main.className = "provider-item-main";
      const rank = document.createElement("span");
      rank.className = "provider-rank";
      rank.textContent = String(idx + 1);
      main.appendChild(rank);
      const toggle = document.createElement("input");
      toggle.type = "checkbox";
      toggle.className = "provider-toggle";
      toggle.checked = isEnabled;
      toggle.setAttribute("aria-label", "Enable " + (meta.label || pid));
      toggle.addEventListener("change", () => {
        providerPrefsState.enabled[pid] = Boolean(toggle.checked);
        renderProviderSettings();
      });
      main.appendChild(toggle);
      const textWrap = document.createElement("div");
      textWrap.className = "provider-item-text";
      const nameEl = document.createElement("span");
      nameEl.className = "provider-name";
      nameEl.textContent = (meta.label || pid) + (isPreferred ? " ★" : "");
      const detailEl = document.createElement("span");
      detailEl.className = "provider-detail";
      detailEl.textContent = meta.detail || "";
      textWrap.appendChild(nameEl);
      textWrap.appendChild(detailEl);
      main.appendChild(textWrap);
      row.appendChild(main);
      const move = document.createElement("div");
      move.className = "provider-move";
      const upBtn = document.createElement("button");
      upBtn.type = "button";
      upBtn.className = "provider-move-btn";
      upBtn.textContent = "↑";
      upBtn.title = "Move up";
      upBtn.disabled = idx === 0;
      upBtn.addEventListener("click", () => moveProviderOrder(pid, -1));
      const downBtn = document.createElement("button");
      downBtn.type = "button";
      downBtn.className = "provider-move-btn";
      downBtn.textContent = "↓";
      downBtn.title = "Move down";
      downBtn.disabled = idx === providerPrefsState.order.length - 1;
      downBtn.addEventListener("click", () => moveProviderOrder(pid, 1));
      move.appendChild(upBtn);
      move.appendChild(downBtn);
      row.appendChild(move);
      listEl.appendChild(row);
    });
  }
  function applyProviderSnapshot(res) {
    if (!res || res.ok === false) return;
    if (Array.isArray(res.providers)) providerPrefsState.providers = res.providers;
    if (Array.isArray(res.order)) providerPrefsState.order = res.order.slice();
    if (res.enabled && typeof res.enabled === "object") providerPrefsState.enabled = Object.assign({}, res.enabled);
    providerPrefsState.preferred = typeof res.preferred === "string" ? res.preferred : "";
    renderProviderSettings();
  }
  function refreshProviderSettings() {
    wireProviderControls();
    if (!window.pywebview || !window.pywebview.api || !window.pywebview.api.get_provider_settings) {
      return Promise.resolve();
    }
    return window.pywebview.api.get_provider_settings().then((res) => {
      applyProviderSnapshot(res);
    }).catch(() => {
    });
  }
  function saveProviderSettings(clearCache) {
    if (!window.pywebview || !window.pywebview.api || !window.pywebview.api.set_provider_settings) {
      setProviderFeedback("Native bridge unavailable in browser mode.", "is-error");
      return;
    }
    const payload = {
      order: providerPrefsState.order.slice(),
      enabled: Object.assign({}, providerPrefsState.enabled),
      preferred: providerPrefsState.preferred || ""
    };
    setProviderFeedback("Saving provider settings…", "is-info");
    window.pywebview.api.set_provider_settings(payload, Boolean(clearCache)).then((res) => {
      if (res && res.ok !== false) {
        applyProviderSnapshot(res);
        setProviderFeedback("Saved! Refetching current track…", "is-success");
        flashOptionFeedback(document.getElementById("provider-prefs-card"), "heal");
      } else {
        setProviderFeedback(res && res.error || "Could not save provider settings.", "is-error");
        flashOptionFeedback(document.getElementById("provider-prefs-card"), "damage");
      }
    }).catch((err) => {
      setProviderFeedback("Save failed: " + (err && err.message ? err.message : err), "is-error");
      flashOptionFeedback(document.getElementById("provider-prefs-card"), "damage");
    });
  }
  function resetProviderSettings() {
    if (!window.pywebview || !window.pywebview.api || !window.pywebview.api.reset_provider_settings) {
      setProviderFeedback("Native bridge unavailable in browser mode.", "is-error");
      return;
    }
    window.pywebview.api.reset_provider_settings().then((res) => {
      if (res && res.ok !== false) {
        applyProviderSnapshot(res);
        setProviderFeedback("Reset to default priority order.", "is-info");
      } else {
        setProviderFeedback(res && res.error || "Could not reset provider settings.", "is-error");
      }
    }).catch(() => {
      setProviderFeedback("Reset failed.", "is-error");
    });
  }
  window.addEventListener("pywebviewready", () => refreshProviderSettings());
  var spicyKeyVisible = false;
  var spicyKeyBusy = false;
  function refreshSpicyApiKey() {
    if (!window.pywebview || !window.pywebview.api || !window.pywebview.api.get_spicy_api_key) {
      return Promise.resolve();
    }
    return window.pywebview.api.get_spicy_api_key().then((res) => {
      applySpicyKeyState(res);
    }).catch(() => {
    });
  }
  function applySpicyKeyState(res) {
    const badge = document.getElementById("spicy-key-badge");
    const status = document.getElementById("spicy-key-status");
    const input = document.getElementById("spicy-key-input");
    if (!badge || !status || !input) return;
    const isSet = Boolean(res && res.set);
    badge.classList.remove("is-connected", "is-warning", "is-error");
    if (isSet) {
      badge.classList.add("is-connected");
      badge.textContent = "Configured";
      status.textContent = res.masked ? res.masked : "Syllable sync active";
      if (!input.dataset.editing && res.key) {
        input.value = res.key;
      }
    } else {
      badge.textContent = "Not configured";
      status.textContent = "Using keyless lyric providers";
      if (!input.dataset.editing) {
        input.value = "";
      }
    }
    syncSettingsGroupSummaries();
  }
  function saveSpicyApiKey() {
    const input = document.getElementById("spicy-key-input");
    if (!input || spicyKeyBusy) return;
    const keyVal = input.value.trim();
    spicyKeyBusy = true;
    setSpicyFeedback("Saving key…", "is-info");
    if (window.pywebview && window.pywebview.api && window.pywebview.api.set_spicy_api_key) {
      window.pywebview.api.set_spicy_api_key(keyVal).then((res) => {
        spicyKeyBusy = false;
        input.dataset.editing = "";
        const keyCard = document.getElementById("spicy-key-card");
        if (res && (res.success === false || res.ok === false || res.error)) {
          setSpicyFeedback(res.error || res.status || "Invalid API key.", "is-error");
          flashOptionFeedback(keyCard, "damage");
        } else if (res && res.verified) {
          setSpicyFeedback(res.status || "Key saved & verified!", "is-success");
          flashOptionFeedback(keyCard, "heal");
        } else if (res && res.key_set) {
          setSpicyFeedback(res.status || "Key saved.", "is-warning");
          flashOptionFeedback(keyCard, "heal");
        } else {
          setSpicyFeedback(res.status || "Key cleared.", "is-info");
          flashOptionFeedback(keyCard, "heal");
        }
        refreshSpicyApiKey();
      }).catch((err) => {
        spicyKeyBusy = false;
        setSpicyFeedback("Failed to save key: " + (err && err.message ? err.message : err), "is-error");
        flashOptionFeedback(document.getElementById("spicy-key-card"), "damage");
      });
    } else {
      spicyKeyBusy = false;
      setSpicyFeedback("Native bridge unavailable in browser mode.", "is-error");
      flashOptionFeedback(document.getElementById("spicy-key-card"), "damage");
    }
  }
  function clearSpicyApiKey() {
    const input = document.getElementById("spicy-key-input");
    if (input) {
      input.value = "";
      input.dataset.editing = "";
    }
    saveSpicyApiKey();
  }
  function toggleSpicyKeyVisibility() {
    const input = document.getElementById("spicy-key-input");
    if (!input) return;
    spicyKeyVisible = !spicyKeyVisible;
    input.type = spicyKeyVisible ? "text" : "password";
  }
  function setSpicyFeedback(text, modifier) {
    const fb = document.getElementById("spicy-key-feedback");
    if (!fb) return;
    fb.className = "spicy-key-feedback visible" + (modifier ? " " + modifier : "");
    fb.textContent = text;
    if (!modifier || modifier === "is-success" || modifier === "is-info") {
      setTimeout(() => {
        if (fb.textContent === text) {
          fb.classList.remove("visible");
        }
      }, 4500);
    }
  }
  function initSpicyKeySettings() {
    const saveBtn = document.getElementById("spicy-key-save");
    const clearBtn = document.getElementById("spicy-key-clear");
    const toggleBtn = document.getElementById("spicy-key-toggle");
    const input = document.getElementById("spicy-key-input");
    if (saveBtn) saveBtn.addEventListener("click", saveSpicyApiKey);
    if (clearBtn) clearBtn.addEventListener("click", clearSpicyApiKey);
    if (toggleBtn) toggleBtn.addEventListener("click", toggleSpicyKeyVisibility);
    if (input) {
      input.addEventListener("input", () => {
        input.dataset.editing = "true";
      });
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          saveSpicyApiKey();
        }
      });
    }
  }
  var settingsLastFocus = null;
  var SP_GROUP_SUMMARY = {
    window: () => settingsGroupStateText("qp-layout-state"),
    "interface-elements": () => Settings.get("cornerAttribution", "1") !== "0" && Settings.get("showTrackCard", "1") !== "0" && Settings.get("showQuickControls", "1") !== "0" && Settings.get("showCountdownChip", "1") !== "0" ? "All On" : "Custom",
    sync: () => settingsGroupStateText("latency-display"),
    lyrics: () => settingsGroupStateText("qp-linesync-state"),
    fonts: () => (faceById(lyricFontName) || { label: "System" }).label,
    "spicy-lyrics-api": () => settingsGroupStateText("spicy-key-badge"),
    // The library's status line is transient by design, so the row counts what
    // the panel would list instead.
    "local-lyrics": () => {
      const entries = ttmlSnapshot && Array.isArray(ttmlSnapshot.entries) ? ttmlSnapshot.entries.length : 0;
      return entries ? entries + (entries === 1 ? " file" : " files") : "";
    },
    motion: () => `${EFFECT_LEVEL_LABELS[beatLevel] || "Subtle"} · ${settingsGroupStateText("qp-motion-style-state")}`,
    "dynamic-typography-lyrics": () => settingsGroupStateText("badge-cust-active-scale"),
    "visuals-particle-systems": () => {
      const sel = document.getElementById("cust-particle-type");
      return sel && sel.options && sel.selectedIndex >= 0 ? sel.options[sel.selectedIndex].text : "";
    },
    "audio-reactive-beat-sync-targets": () => settingsGroupStateText("cust-beatsync-state"),
    "spatial-layout-artwork": () => {
      const sel = document.getElementById("cust-orientation-select");
      return sel && sel.options && sel.selectedIndex >= 0 ? sel.options[sel.selectedIndex].text : "";
    },
    "color-theme-palette": () => {
      const sel = document.getElementById("cust-color-mode-select");
      return sel && sel.options && sel.selectedIndex >= 0 ? sel.options[sel.selectedIndex].text : "";
    }
  };
  function settingsGroupStateText(id) {
    const el = document.getElementById(id);
    return el ? (el.textContent || "").trim() : "";
  }
  function settingsGroupSlug(name) {
    return String(name || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  }
  function settingsGroupNode(slug) {
    return document.querySelector('#qp-body .sp-group[data-group="' + slug + '"]');
  }
  function settingsGroupOpen(slug) {
    return Settings.get("spGroup_" + slug, "1") === "1";
  }
  function applySettingsGroup(slug, open, persist) {
    const group = settingsGroupNode(slug);
    if (!group) return;
    const toggle = group.querySelector(".sp-group-toggle");
    if (toggle) toggle.setAttribute("aria-expanded", open ? "true" : "false");
    if (persist) Settings.set("spGroup_" + slug, open ? "1" : "0");
    const reduced = document.documentElement.classList.contains("reduce-motion");
    if (!persist || reduced) {
      group.classList.remove("is-animating-group", "is-collapsing");
      group.style.height = "";
      group.classList.toggle("collapsed", !open);
      return;
    }
    const isAlreadyTarget = open ? !group.classList.contains("collapsed") && !group.classList.contains("is-collapsing") : group.classList.contains("collapsed") && !group.classList.contains("is-animating-group");
    if (isAlreadyTarget) return;
    if (_sheetAnimState) flushSheetAnimation();
    const title = group.querySelector(".sp-group-title");
    const titleH = title ? title.getBoundingClientRect().height : 32;
    const cs = getComputedStyle(group);
    const borderPad = (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0);
    const curH = group.getBoundingClientRect().height;
    const sheet = document.querySelector(".sp-sheet");
    const startSheetH = sheet ? sheet.getBoundingClientRect().height : 0;
    const maxSheetH = sheet ? parseFloat(getComputedStyle(sheet).maxHeight) || window.innerHeight * 0.88 : window.innerHeight * 0.88;
    const children = [...group.children].filter(
      (el) => el !== title && !el.classList.contains("sp-group-indicator")
    );
    const measureTargetSheetHeight = (wantOpen) => {
      if (!sheet) return startSheetH;
      const prevSheetH = sheet.style.height;
      const prevGroupH = group.style.height;
      const prevCollapsed = group.classList.contains("collapsed");
      sheet.style.height = "auto";
      if (wantOpen) {
        group.classList.remove("collapsed", "is-collapsing");
        group.style.height = "auto";
      } else {
        group.classList.remove("is-animating-group");
        group.classList.add("collapsed");
        group.style.height = "";
      }
      const measured = Math.min(maxSheetH, sheet.getBoundingClientRect().height);
      sheet.style.height = prevSheetH;
      group.style.height = prevGroupH;
      group.classList.toggle("collapsed", prevCollapsed);
      return measured;
    };
    if (open) {
      group.classList.remove("is-collapsing", "collapsed");
      group.style.height = "auto";
      const endH = group.scrollHeight + borderPad;
      const startH = Math.max(titleH + borderPad, curH);
      const targetSheetH = measureTargetSheetHeight(true);
      group.classList.add("is-animating-group");
      group.style.height = `${startH}px`;
      animateSheetHeight(
        startSheetH,
        targetSheetH,
        340,
        (e) => {
          group.style.height = `${(startH + (endH - startH) * e).toFixed(2)}px`;
          const op = Math.min(1, e * 1.25).toFixed(3);
          const dy = ((1 - e) * -8).toFixed(2);
          for (const ch of children) {
            ch.style.opacity = op;
            ch.style.transform = `translate3d(0, ${dy}px, 0)`;
          }
        },
        () => {
          group.classList.remove("is-animating-group");
          group.style.height = "";
          for (const ch of children) {
            ch.style.opacity = "";
            ch.style.transform = "";
          }
        }
      );
    } else {
      group.classList.remove("is-animating-group", "collapsed");
      const startH = curH;
      const targetH = Math.ceil(titleH + borderPad);
      const targetSheetH = measureTargetSheetHeight(false);
      group.classList.add("is-collapsing");
      group.style.height = `${startH}px`;
      animateSheetHeight(
        startSheetH,
        targetSheetH,
        280,
        (e) => {
          group.style.height = `${(startH + (targetH - startH) * e).toFixed(2)}px`;
          const op = Math.max(0, 1 - e * 1.55).toFixed(3);
          const dy = (e * -7).toFixed(2);
          for (const ch of children) {
            ch.style.opacity = op;
            ch.style.transform = `translate3d(0, ${dy}px, 0)`;
          }
        },
        () => {
          group.classList.add("collapsed");
          group.classList.remove("is-collapsing");
          group.style.height = "";
          for (const ch of children) {
            ch.style.opacity = "";
            ch.style.transform = "";
          }
        }
      );
    }
  }
  function toggleSettingsGroup(slug) {
    const group = settingsGroupNode(slug);
    if (group) applySettingsGroup(slug, group.classList.contains("collapsed"), true);
  }
  function syncSettingsGroupSummaries() {
    for (const [slug, read] of Object.entries(SP_GROUP_SUMMARY)) {
      const out = document.getElementById("sp-group-sum-" + slug);
      if (!out) continue;
      const text = read() || "";
      if (out.textContent !== text) out.textContent = text;
    }
  }
  function initSettingsGroups() {
    for (const group of document.querySelectorAll("#qp-body .sp-panel .sp-group")) {
      const title = group.querySelector(".sp-group-title");
      if (!title || group.dataset.group) continue;
      if (group.hasAttribute("data-static")) continue;
      const name = title.textContent.trim();
      const slug = settingsGroupSlug(name);
      if (!slug) continue;
      group.dataset.group = slug;
      group.dataset.groupName = name;
      if (!group.id) group.id = "sp-group-" + slug;
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "sp-group-toggle";
      toggle.setAttribute("aria-expanded", "false");
      toggle.setAttribute("aria-controls", group.id);
      const caret = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      caret.setAttribute("class", "sp-group-caret");
      caret.setAttribute("viewBox", "0 0 24 24");
      caret.setAttribute("fill", "none");
      caret.setAttribute("stroke", "currentColor");
      caret.setAttribute("stroke-width", "2.4");
      caret.setAttribute("stroke-linecap", "round");
      caret.setAttribute("stroke-linejoin", "round");
      caret.setAttribute("aria-hidden", "true");
      const stem = document.createElementNS("http://www.w3.org/2000/svg", "path");
      stem.setAttribute("d", "M9 5l7 7-7 7");
      caret.appendChild(stem);
      const label = document.createElement("span");
      label.className = "sp-group-name";
      label.textContent = name;
      const sum = document.createElement("span");
      sum.className = "sp-group-sum";
      sum.id = "sp-group-sum-" + slug;
      toggle.appendChild(caret);
      toggle.appendChild(label);
      toggle.appendChild(sum);
      toggle.addEventListener("click", (e) => {
        e.stopPropagation();
        toggleSettingsGroup(slug);
      });
      title.textContent = "";
      title.appendChild(toggle);
      applySettingsGroup(slug, settingsGroupOpen(slug), false);
    }
    syncSettingsGroupSummaries();
  }
  var settingsTab = "window";
  var SETTINGS_PILL_BASE_W = 100;
  var _tabPillState = null;
  var _tabPillRects = null;
  var _tabPillResizeObserver = null;
  function _measureSettingsTabRects(strip) {
    if (!strip) return null;
    const rects = {};
    const tabs = strip.querySelectorAll(".sp-tab");
    for (const t of tabs) {
      if (t.offsetWidth > 0) {
        rects[t.dataset.tab] = {
          x: t.offsetLeft,
          w: t.offsetWidth
        };
      }
    }
    return Object.keys(rects).length ? rects : null;
  }
  function syncSettingsTabPill(instant, forceMeasure) {
    const strip = document.getElementById("qp-tabs");
    if (!strip) return;
    const activeTab = strip.querySelector('.sp-tab[aria-selected="true"]');
    if (!activeTab) return;
    let pill = strip.querySelector(".sp-tab-pill");
    if (!pill) {
      pill = document.createElement("div");
      pill.className = "sp-tab-pill";
      pill.style.width = `${SETTINGS_PILL_BASE_W}px`;
      pill.setAttribute("aria-hidden", "true");
      strip.insertBefore(pill, strip.firstChild);
      _tabPillState = {
        x: UIMotion2.createSpring(0, 420, 31, 0.2),
        w: UIMotion2.createSpring(SETTINGS_PILL_BASE_W, 420, 31, 0.2),
        baseW: SETTINGS_PILL_BASE_W,
        raf: 0,
        lastTs: 0,
        placed: false
      };
      if (typeof ResizeObserver !== "undefined" && !_tabPillResizeObserver) {
        _tabPillResizeObserver = new ResizeObserver(() => {
          _tabPillRects = null;
          syncSettingsTabPill(true, true);
        });
        _tabPillResizeObserver.observe(strip);
      }
      window.addEventListener("resize", () => {
        _tabPillRects = null;
        syncSettingsTabPill(true, true);
      }, { passive: true });
    }
    const st = _tabPillState;
    if (forceMeasure || !_tabPillRects) {
      _tabPillRects = _measureSettingsTabRects(strip);
    }
    const target = _tabPillRects && _tabPillRects[activeTab.dataset.tab];
    if (!target) return;
    if (st.baseW !== target.w) {
      st.baseW = target.w;
      pill.style.width = `${target.w.toFixed(2)}px`;
    }
    st.x.target = target.x;
    st.w.target = target.w;
    const paint = () => {
      const scaleX = st.baseW > 0 ? Math.max(0.1, st.w.x / st.baseW) : 1;
      pill.style.transform = `translate3d(${st.x.x.toFixed(2)}px, 0, 0) scaleX(${scaleX.toFixed(4)})`;
    };
    if (instant || !st.placed || UIMotion2.prefersReducedMotion()) {
      st.x.x = st.x.target;
      st.x.v = 0;
      st.w.x = st.w.target;
      st.w.v = 0;
      st.placed = true;
      paint();
      return;
    }
    const tick2 = (ts) => {
      st.raf = 0;
      const minInterval = animFpsMode > 0 ? 1e3 / animFpsMode - 1.5 : 0;
      if (minInterval > 0 && st.lastTs && ts - st.lastTs < minInterval) {
        st.raf = requestAnimationFrame(tick2);
        return;
      }
      const dt = st.lastTs ? Math.min(0.032, Math.max(1e-3, (ts - st.lastTs) / 1e3)) : 0.016;
      st.lastTs = ts;
      let moving = false;
      moving = UIMotion2.stepSpring(st.x, dt) || moving;
      moving = UIMotion2.stepSpring(st.w, dt) || moving;
      paint();
      if (moving) {
        st.raf = requestAnimationFrame(tick2);
      } else {
        st.lastTs = 0;
      }
    };
    if (!st.raf) st.raf = requestAnimationFrame(tick2);
  }
  var _settingsTabDeferRaf = 0;
  function openSettingsTab(id) {
    const strip = document.getElementById("qp-tabs");
    if (!strip) return;
    const tabs = [...strip.querySelectorAll(".sp-tab")];
    const known = tabs.map((t) => t.dataset.tab);
    const prevIdx = known.indexOf(settingsTab);
    const want = known.includes(id) ? id : known[0];
    const nextIdx = known.indexOf(want);
    const dirClass = nextIdx > prevIdx ? "is-enter-right" : nextIdx < prevIdx ? "is-enter-left" : "";
    let enteringPanel = null;
    for (const tab of tabs) {
      const on = tab.dataset.tab === want;
      tab.setAttribute("aria-selected", on ? "true" : "false");
      tab.tabIndex = on ? 0 : -1;
      const panel = document.getElementById("qp-panel-" + tab.dataset.tab);
      if (panel) {
        panel.classList.remove("is-enter-right", "is-enter-left");
        panel.hidden = !on;
        if (on && dirClass) enteringPanel = panel;
      }
    }
    if (enteringPanel && dirClass) {
      requestAnimationFrame(() => {
        if (!enteringPanel.hidden) enteringPanel.classList.add(dirClass);
      });
    }
    settingsTab = want;
    Settings.set("settingsTab", want);
    syncSettingsTabPill(prevIdx === nextIdx, false);
    if (_settingsTabDeferRaf) cancelAnimationFrame(_settingsTabDeferRaf);
    _settingsTabDeferRaf = requestAnimationFrame(() => {
      _settingsTabDeferRaf = 0;
      if (settingsTab !== want) return;
      if (want === "profiles" && window.ProfileManager) {
        window.ProfileManager.renderProfilesPanel();
      } else if (window.toggleSettingsAddProfile) {
        window.toggleSettingsAddProfile(false);
      }
      if (want === "diag") {
        renderCreditsInSettings();
        renderDiagnostics();
      }
      if (want === "customization") {
        syncCustomizationSettingsUI();
      }
      if (want === "lyrics") {
        refreshProviderSettings();
      }
      if (typeof window.syncCustomSelects === "function") {
        window.syncCustomSelects();
      }
    });
  }
  function custColorToHex(colorStr) {
    if (!colorStr || typeof colorStr !== "string") return "#ffffff";
    const trimmed = colorStr.trim();
    if (trimmed.startsWith("#")) {
      if (trimmed.length === 7) return trimmed;
      if (trimmed.length === 4) {
        return "#" + trimmed[1] + trimmed[1] + trimmed[2] + trimmed[2] + trimmed[3] + trimmed[3];
      }
      if (trimmed.length > 7) return trimmed.slice(0, 7);
    }
    const match = trimmed.match(/rgba?\s*\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    if (match) {
      const r = parseInt(match[1], 10).toString(16).padStart(2, "0");
      const g = parseInt(match[2], 10).toString(16).padStart(2, "0");
      const b = parseInt(match[3], 10).toString(16).padStart(2, "0");
      return `#${r}${g}${b}`;
    }
    return "#ffffff";
  }
  function syncCustomizationSettingsUI() {
    if (typeof window.renderCustomizationPanel === "function") {
      window.renderCustomizationPanel();
    }
    const cust = window.customization;
    if (!cust || typeof document === "undefined") return;
    const oriSelect = document.getElementById("cust-orientation-select") || document.getElementById("cust-orientation");
    if (oriSelect) {
      const ori = cust.get("layout.orientation") || "horizontal";
      oriSelect.value = ori;
      if (window.customizationModules && window.customizationModules.typography) {
        window.customizationModules.typography.applyOrientation(ori);
      }
    }
    const shapeSelect = document.getElementById("cust-artwork-shape-select") || document.getElementById("cust-artwork-shape");
    if (shapeSelect) {
      const shape = cust.get("layout.artwork_shape") || "rounded";
      shapeSelect.value = shape;
      if (window.customizationModules && window.customizationModules.artwork) {
        window.customizationModules.artwork.applyShape(shape);
      }
    }
    const artSpinBadge = document.getElementById("cust-artwork-spin-state") || document.getElementById("cust-artspin-state");
    if (artSpinBadge) {
      const spin = Boolean(cust.get("layout.artwork_spin_enabled"));
      artSpinBadge.textContent = spin ? "On" : "Off";
    }
    const partSizeSlider = document.getElementById("slider-cust-particle-size");
    const partSizeBadge = document.getElementById("badge-cust-particle-size");
    if (partSizeSlider) {
      const pSize = Number(cust.get("visuals.particle_size") !== void 0 ? cust.get("visuals.particle_size") : 4);
      partSizeSlider.value = pSize;
      if (partSizeBadge) partSizeBadge.textContent = `${pSize.toFixed(1)}px`;
    }
    const partColorInput = document.getElementById("cust-particle-color");
    if (partColorInput) {
      partColorInput.value = custColorToHex(cust.get("visuals.particle_color") || "#ffffff");
    }
    const stasisBadge = document.getElementById("cust-breakdown-stasis-state") || document.getElementById("cust-stasis-state");
    if (stasisBadge) {
      const stasis = cust.get("visuals.breakdown_stasis_enabled") !== false;
      stasisBadge.textContent = stasis ? "On" : "Off";
    }
    const auroraBadge = document.getElementById("cust-aurora-mesh-state");
    if (auroraBadge) {
      const aurora = cust.get("visuals.aurora_mesh_enabled") !== false;
      auroraBadge.textContent = aurora ? "On" : "Off";
    }
    const ribbonBadge = document.getElementById("cust-visualizer-ribbon-state");
    if (ribbonBadge) {
      const ribbon = Boolean(cust.get("visuals.visualizer_ribbon_enabled"));
      ribbonBadge.textContent = ribbon ? "On" : "Off";
    }
    const stretchBadge = document.getElementById("cust-syllable-stretch-state");
    if (stretchBadge) {
      const stretch = cust.get("lyrics.syllable_stretch_enabled") !== false;
      stretchBadge.textContent = stretch ? "On" : "Off";
    }
    const popBadge = document.getElementById("cust-syllable-pop-state");
    if (popBadge) {
      const pop = cust.get("lyrics.syllable_pop_enabled") !== false;
      popBadge.textContent = pop ? "On" : "Off";
    }
    const bloomBadge = document.getElementById("cust-leading-edge-bloom-state");
    if (bloomBadge) {
      const bloom = cust.get("lyrics.leading_edge_bloom") === true;
      bloomBadge.textContent = bloom ? "On" : "Off";
    }
    const wipeBadge = document.getElementById("cust-gradient-wipe-state");
    if (wipeBadge) {
      const wipe = cust.get("lyrics.gradient_wipe_enabled") !== false;
      wipeBadge.textContent = wipe ? "On" : "Off";
    }
    const dockSelect = document.getElementById("cust-lyrics-dock-select") || document.getElementById("cust-lyrics-dock");
    if (dockSelect) {
      const dock = cust.get("layout.lyrics_dock") || "left";
      dockSelect.value = dock;
      if (window.customizationModules && window.customizationModules.typography) {
        window.customizationModules.typography.applyLyricsDock(dock);
      }
    }
    const offXSlider = document.getElementById("slider-cust-offset-x");
    const offXBadge = document.getElementById("badge-cust-offset-x");
    if (offXSlider) {
      const offX = Math.round(Number(cust.get("layout.lyrics_offset_x") || 0));
      offXSlider.value = offX;
      if (offXBadge) offXBadge.textContent = `${offX > 0 ? "+" : ""}${offX}px`;
    }
    const offYSlider = document.getElementById("slider-cust-offset-y");
    const offYBadge = document.getElementById("badge-cust-offset-y");
    if (offYSlider) {
      const offY = Math.round(Number(cust.get("layout.lyrics_offset_y") || 0));
      offYSlider.value = offY;
      if (offYBadge) offYBadge.textContent = `${offY > 0 ? "+" : ""}${offY}px`;
    }
    const splitDuetBadge = document.getElementById("cust-split-duet-state");
    if (splitDuetBadge) {
      const duet = Boolean(cust.get("layout.split_column_duet"));
      splitDuetBadge.textContent = duet ? "On" : "Off";
    }
    const miniTickerBadge = document.getElementById("cust-mini-ticker-state");
    if (miniTickerBadge) {
      const mini = Boolean(cust.get("layout.mini_ticker_mode"));
      miniTickerBadge.textContent = mini ? "On" : "Off";
    }
    const secondarySlider = document.getElementById("slider-cust-secondary-scale");
    const secondaryBadge = document.getElementById("badge-cust-secondary-scale");
    if (secondarySlider) {
      const secScale = Number(cust.get("lyrics.secondary_scale") !== void 0 ? cust.get("lyrics.secondary_scale") : 0.75);
      const secVal = Math.round(secScale * 100);
      secondarySlider.value = secVal;
      if (secondaryBadge) secondaryBadge.textContent = `${secVal}%`;
    }
    const adlibSlider = document.getElementById("slider-cust-adlib-scale");
    const adlibBadge = document.getElementById("badge-cust-adlib-scale");
    if (adlibSlider) {
      const adScale = Number(cust.get("lyrics.adlib_scale") !== void 0 ? cust.get("lyrics.adlib_scale") : 0.7);
      const adVal = Math.round(adScale * 100);
      adlibSlider.value = adVal;
      if (adlibBadge) adlibBadge.textContent = `${adVal}%`;
    }
    const mainAnimSelect = document.getElementById("cust-main-anim-style");
    if (mainAnimSelect) {
      mainAnimSelect.value = cust.get("lyrics.main_animation_style") || "apple_flow";
    }
    const revealSelect = document.getElementById("cust-highlight-reveal");
    if (revealSelect) {
      revealSelect.value = cust.get("lyrics.highlight_reveal") || "dynamic";
    }
    const settleSlider = document.getElementById("slider-cust-syllable-settle");
    const settleBadge = document.getElementById("badge-cust-syllable-settle");
    if (settleSlider) {
      const settleVal = Math.round(Number(cust.get("lyrics.syllable_settle_ms") || 520));
      settleSlider.value = settleVal;
      if (settleBadge) settleBadge.textContent = `${settleVal}ms`;
    }
    const wordMotionSlider = document.getElementById("slider-cust-word-motion");
    const wordMotionBadge = document.getElementById("badge-cust-word-motion");
    if (wordMotionSlider) {
      const wmVal = Number(cust.get("lyrics.word_motion_intensity") !== void 0 ? cust.get("lyrics.word_motion_intensity") : 1);
      wordMotionSlider.value = wmVal;
      if (wordMotionBadge) wordMotionBadge.textContent = `${wmVal.toFixed(1)}x`;
    }
    const inertiaSelect = document.getElementById("cust-scroll-inertia") || document.getElementById("cust-scroll-inertia-select");
    if (inertiaSelect) {
      const mode = cust.get("lyrics.scroll_inertia_mode") || "springy";
      inertiaSelect.value = mode;
    }
    const colorModeSelect = document.getElementById("cust-color-mode-select");
    if (colorModeSelect) {
      colorModeSelect.value = cust.get("themes.color_mode") || "artwork_adaptive";
    }
    const accentColorInput = document.getElementById("cust-accent-color");
    if (accentColorInput) {
      accentColorInput.value = custColorToHex(cust.get("themes.accent_color") || "#ff3366");
    }
    const glowTintInput = document.getElementById("cust-glow-tint");
    if (glowTintInput) {
      glowTintInput.value = custColorToHex(cust.get("themes.glow_tint") || "#ff3366");
    }
    const themeBgTintInput = document.getElementById("cust-theme-bg-tint");
    if (themeBgTintInput) {
      themeBgTintInput.value = custColorToHex(cust.get("themes.theme_bg_tint") || "rgba(140, 100, 255, 0.20)");
    }
    syncSettingsGroupSummaries();
    if (typeof window.syncCustomSelects === "function") {
      window.syncCustomSelects();
    }
  }
  window.syncCustomizationSettingsUI = syncCustomizationSettingsUI;
  function initSettingsTabs() {
    const strip = document.getElementById("qp-tabs");
    if (!strip) return;
    const tabs = [...strip.querySelectorAll(".sp-tab")];
    tabs.forEach((tab, i) => {
      tab.addEventListener("click", () => openSettingsTab(tab.dataset.tab));
      tab.addEventListener("keydown", (e) => {
        const last = tabs.length - 1;
        let next = null;
        if (e.key === "ArrowRight") next = i === last ? 0 : i + 1;
        else if (e.key === "ArrowLeft") next = i === 0 ? last : i - 1;
        else if (e.key === "Home") next = 0;
        else if (e.key === "End") next = last;
        if (next === null) return;
        e.preventDefault();
        openSettingsTab(tabs[next].dataset.tab);
        tabs[next].focus();
      });
    });
  }
  function settingsRowText(row) {
    return (row.textContent || "").toLowerCase();
  }
  function settingsSearchableRows() {
    const out = [];
    for (const panel of document.querySelectorAll("#qp-body .sp-panel")) {
      for (const group of panel.querySelectorAll(".sp-group")) {
        const title = group.querySelector(".sp-group-title");
        const rows = [...group.children].filter((el) => el.classList.contains("qp-row") || el.classList.contains("ttml-bar") || el.classList.contains("ttml-status") || el.classList.contains("ttml-current") || el.classList.contains("ttml-list") || el.classList.contains("sp-hint") || el.classList.contains("sp-slider-card") || el.classList.contains("spicy-key-card") || el.classList.contains("font-bar") || el.classList.contains("font-list") || el.classList.contains("profile-select-row") || el.classList.contains("profile-settings-card") || el.classList.contains("source-mapping-list") || el.classList.contains("sp-credits-card") || el.classList.contains("cust-preset-bar") || el.classList.contains("cust-live-preview") || el.classList.contains("cust-target-section"));
        const name = group.dataset.groupName || (title ? title.textContent.trim() : "");
        if (rows.length) out.push({ title: name, group, rows });
      }
    }
    return out;
  }
  function markSettingsText(root, query) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const node of nodes) {
      const text = node.nodeValue;
      const at = text.toLowerCase().indexOf(query);
      if (at < 0 || !node.parentNode) continue;
      const mark = document.createElement("span");
      mark.className = "qp-mark";
      mark.textContent = text.slice(at, at + query.length);
      const after = node.splitText(at + query.length);
      node.nodeValue = text.slice(0, at);
      node.parentNode.insertBefore(mark, after);
    }
  }
  var settingsSearchHomes = [];
  function restoreSettingsSearchRows() {
    for (const { group, order } of settingsSearchHomes) {
      for (const row of order) {
        for (const mark of row.querySelectorAll(".qp-mark")) {
          mark.replaceWith(document.createTextNode(mark.textContent));
        }
        row.normalize();
        group.appendChild(row);
      }
    }
    settingsSearchHomes = [];
  }
  function runSettingsSearch(raw) {
    const query = (raw || "").trim().toLowerCase();
    const body = document.getElementById("qp-body");
    const empty = document.getElementById("qp-empty");
    const strip = document.getElementById("qp-tabs");
    const searchRow = document.querySelector(".sp-search");
    if (!body || !strip) return;
    restoreSettingsSearchRows();
    for (const el of body.querySelectorAll(".sp-result")) el.remove();
    if (empty) empty.hidden = true;
    if (searchRow) searchRow.classList.toggle("has-query", query.length > 0);
    if (!query) {
      strip.hidden = false;
      openSettingsTab(settingsTab);
      return;
    }
    strip.hidden = true;
    for (const panel of body.querySelectorAll(".sp-panel")) panel.hidden = true;
    let matches = 0;
    for (const { title, group, rows } of settingsSearchableRows()) {
      const hits = rows.filter((row) => settingsRowText(row).includes(query));
      if (!hits.length) continue;
      matches += hits.length;
      settingsSearchHomes.push({ group, order: [...group.children] });
      const section = document.createElement("section");
      section.className = "sp-group sp-result";
      const heading = document.createElement("h2");
      heading.className = "sp-group-title sp-result-head";
      const headingText = document.createElement("span");
      headingText.textContent = title;
      heading.appendChild(headingText);
      const parentPanel = group.closest(".sp-panel");
      if (parentPanel && parentPanel.id) {
        const tabId = parentPanel.id.replace("qp-panel-", "");
        const tabBtn = document.getElementById("qp-tab-" + tabId);
        if (tabBtn) {
          const srcBadge = document.createElement("span");
          srcBadge.className = "sp-result-source";
          srcBadge.textContent = tabBtn.textContent.trim();
          heading.appendChild(srcBadge);
        }
      }
      section.appendChild(heading);
      for (const row of hits) {
        if (row.classList.contains("sp-credits-card")) {
          markSettingsText(row, query);
        } else {
          const label = row.querySelector(".qp-label");
          if (label && settingsRowText(label).includes(query)) markSettingsText(label, query);
          else markSettingsText(row, query);
        }
        section.appendChild(row);
      }
      body.appendChild(section);
    }
    if (!matches && empty) {
      empty.textContent = "";
      const lead = document.createElement("p");
      lead.textContent = `No settings match “${raw.trim()}”.`;
      const tail = document.createElement("p");
      tail.textContent = "Local .ttml files live under Lyrics.";
      empty.appendChild(lead);
      empty.appendChild(tail);
      empty.hidden = false;
    }
  }
  function initSettingsSearch() {
    const search = document.getElementById("qp-search");
    const clear = document.getElementById("qp-search-clear");
    if (!search) return;
    search.addEventListener("input", () => runSettingsSearch(search.value));
    search.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && search.value) {
        e.stopPropagation();
        search.value = "";
        runSettingsSearch("");
      }
      if (e.key === "ArrowDown") {
        const first = document.querySelector("#qp-body .sp-result .qp-row, #qp-body .sp-result .ttml-act, #qp-body .sp-result .sp-range-slider, #qp-body .sp-result .sp-action-btn, #qp-body .sp-result .paprika-select-trigger, #qp-body .sp-result .sp-custom-select-trigger, #qp-body .sp-result .cust-preset-card");
        if (first) {
          e.preventDefault();
          first.focus();
        }
      }
    });
    if (clear) {
      clear.addEventListener("click", () => {
        search.value = "";
        runSettingsSearch("");
        search.focus();
      });
    }
  }
  function openSettings(open) {
    const panel = document.getElementById("quick-panel");
    if (!panel) return;
    if (!open && panel.contains(document.activeElement)) {
      const opener = settingsLastFocus && document.contains(settingsLastFocus) && !panel.contains(settingsLastFocus) && settingsLastFocus.offsetParent !== null && !settingsLastFocus.closest(".float-art-wrap, .side-art-wrap") ? settingsLastFocus : null;
      if (opener) opener.focus({ preventScroll: true });
      else document.activeElement.blur();
    }
    panel.classList.toggle("open", open);
    panel.setAttribute("aria-hidden", open ? "false" : "true");
    document.body.classList.toggle("settings-open", open);
    if (open && typeof window.concealSidebar === "function") {
      window.concealSidebar();
    }
    if (!open && window.toggleSettingsAddProfile) {
      window.toggleSettingsAddProfile(false);
    }
    applyWindowOpacity();
    const gear = document.getElementById("art-btn-settings");
    if (gear) gear.setAttribute("aria-expanded", open ? "true" : "false");
    const sbGear = document.getElementById("sidebar-btn-settings");
    if (sbGear) {
      sbGear.classList.toggle("active", open);
      sbGear.setAttribute("aria-expanded", open ? "true" : "false");
    }
    if (open) {
      settingsLastFocus = document.activeElement;
      ttmlRemoveArmed = "";
      const search = document.getElementById("qp-search");
      if (search) search.value = "";
      runSettingsSearch("");
      _tabPillRects = null;
      openSettingsTab(settingsTab);
      const runOpenSync = () => {
        refreshTtml();
        refreshSpicyApiKey();
        refreshProviderSettings();
        refreshStartWithWindows();
        refreshUpdateStatus();
        syncSettingsTabPill(true, true);
        if (window.renderModalLatencyFader) {
          window.renderModalLatencyFader();
        }
      };
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(runOpenSync);
      } else {
        runOpenSync();
      }
      const target = panel.querySelector(".sp-close");
      if (target) target.focus();
    } else {
      if (settingsLastFocus && document.contains(settingsLastFocus) && document.activeElement === document.body && !settingsLastFocus.closest(".float-art-wrap, .side-art-wrap")) {
        settingsLastFocus.focus({ preventScroll: true });
      }
      settingsLastFocus = null;
    }
  }
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Tab" || !document.body.classList.contains("settings-open")) return;
    const panel = document.getElementById("quick-panel");
    if (!panel) return;
    const focusables = [...panel.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')].filter((el) => !el.disabled && el.offsetParent !== null);
    if (!focusables.length) return;
    const first = focusables[0], last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  });
  window.openSettings = function(open, tab) {
    openSettings(!!open);
    if (open && tab && typeof openSettingsTab === "function") {
      openSettingsTab(tab);
    }
  };
  window.closeSettings = function() {
    openSettings(false);
  };
  var _startWithWindows = false;
  var _latestUpdateStatus = {
    status: "idle",
    current_version: "",
    latest_version: null,
    update_available: false,
    release_url: "https://github.com/GZomeMain/paprika-lyrics/releases"
  };
  function renderStartWithWindowsState(enabled) {
    _startWithWindows = !!enabled;
    const el = document.getElementById("qp-autostart-state");
    if (el) setValueText(el, _startWithWindows ? "On" : "Off");
  }
  async function refreshStartWithWindows() {
    const api = window.pywebview && window.pywebview.api;
    if (!api || typeof api.get_start_with_windows !== "function") return;
    try {
      const enabled = await api.get_start_with_windows();
      renderStartWithWindowsState(!!enabled);
    } catch (err) {
      console.warn("refreshStartWithWindows failed:", err);
    }
  }
  async function toggleStartWithWindows() {
    const api = window.pywebview && window.pywebview.api;
    const btn = document.getElementById("qp-autostart");
    if (!api || typeof api.set_start_with_windows !== "function") return;
    const next = !_startWithWindows;
    if (btn) btn.disabled = true;
    try {
      const res = await api.set_start_with_windows(next);
      if (res && typeof res.enabled === "boolean") {
        renderStartWithWindowsState(res.enabled);
      } else if (res && res.ok) {
        renderStartWithWindowsState(next);
      }
      if (res && !res.ok && typeof showToast === "function") {
        showToast("Could not update Start with Windows");
      }
    } catch (err) {
      console.warn("toggleStartWithWindows failed:", err);
    } finally {
      if (btn) btn.disabled = false;
    }
  }
  window.toggleStartWithWindows = toggleStartWithWindows;
  function renderUpdateStatus(info) {
    if (!info || typeof info !== "object") return;
    _latestUpdateStatus = Object.assign({}, _latestUpdateStatus, info);
    const verEl = document.getElementById("qp-version-label");
    if (verEl && _latestUpdateStatus.current_version) {
      verEl.textContent = `v${_latestUpdateStatus.current_version}`;
    }
    const badgeEl = document.getElementById("qp-update-badge");
    const stateEl = document.getElementById("qp-update-state");
    const available = !!_latestUpdateStatus.update_available && !!_latestUpdateStatus.latest_version;
    if (badgeEl) {
      if (available) {
        badgeEl.hidden = false;
        badgeEl.textContent = `v${_latestUpdateStatus.latest_version} available`;
      } else {
        badgeEl.hidden = true;
      }
    }
    if (stateEl) {
      const st = _latestUpdateStatus.status;
      if (available) {
        setValueText(stateEl, `Update v${_latestUpdateStatus.latest_version}`);
      } else if (st === "up_to_date") {
        setValueText(stateEl, "Up to date");
      } else if (st === "offline") {
        setValueText(stateEl, "Offline");
      } else if (st === "error") {
        setValueText(stateEl, "Unavailable");
      } else if (st === "checking") {
        setValueText(stateEl, "Checking…");
      } else {
        setValueText(stateEl, "Check");
      }
    }
  }
  window.setUpdateStatus = renderUpdateStatus;
  async function refreshUpdateStatus() {
    const api = window.pywebview && window.pywebview.api;
    if (!api || typeof api.get_update_status !== "function") return;
    try {
      const info = await api.get_update_status();
      renderUpdateStatus(info);
    } catch (err) {
      console.warn("refreshUpdateStatus failed:", err);
    }
  }
  async function checkForUpdates() {
    const api = window.pywebview && window.pywebview.api;
    const btn = document.getElementById("qp-check-updates");
    if (!api || typeof api.check_for_updates !== "function") {
      renderUpdateStatus({ status: "error" });
      return;
    }
    if (btn) btn.disabled = true;
    renderUpdateStatus({ status: "checking" });
    try {
      const info = await api.check_for_updates();
      renderUpdateStatus(info);
    } catch (err) {
      console.warn("checkForUpdates failed:", err);
      renderUpdateStatus({ status: "offline" });
    } finally {
      if (btn) btn.disabled = false;
    }
  }
  window.checkForUpdates = checkForUpdates;
  function openUpdateRelease() {
    const url = _latestUpdateStatus && _latestUpdateStatus.release_url || "https://github.com/GZomeMain/paprika-lyrics/releases";
    if (typeof openExternalUrl === "function") {
      openExternalUrl(url);
    }
  }
  window.openUpdateRelease = openUpdateRelease;
  document.addEventListener("click", (e) => {
    const panel = document.getElementById("quick-panel");
    if (panel && e.target === panel) openSettings(false);
  });
  function toggleSettings(e) {
    if (e) e.stopPropagation();
    const panel = document.getElementById("quick-panel");
    if (!panel) return;
    openSettings(!panel.classList.contains("open"));
  }
  window.toggleSettings = toggleSettings;
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      const openFontMenu = [...document.querySelectorAll(".font-dd-menu")].find((m) => !m.hidden);
      if (openFontMenu) {
        e.preventDefault();
        e.stopPropagation();
        closeAllFontDropdowns(openFontMenu);
        return;
      }
      if (typeof window.closeAllCustomSelects === "function" && window.closeAllCustomSelects({ restoreFocus: true })) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      const openMenu = [...document.querySelectorAll(".sp-custom-select-menu")].find((m) => !m.hidden);
      if (openMenu) {
        e.preventDefault();
        e.stopPropagation();
        openMenu.hidden = true;
        const trig = openMenu.previousElementSibling;
        if (trig) {
          trig.classList.remove("active");
          trig.setAttribute("aria-expanded", "false");
          trig.focus();
        }
        return;
      }
      const qpPopup = document.getElementById("quick-profile-popup");
      if (qpPopup && !qpPopup.hidden) {
        e.preventDefault();
        e.stopPropagation();
        closeQuickProfileMenu();
        return;
      }
      if (document.body.classList.contains("settings-open")) openSettings(false);
      else if (miniMode) setMiniMode(false);
      else if (isFullscreen) toggleFullscreen();
    }
    if (e.key === "F11") {
      e.preventDefault();
      toggleFullscreen();
    }
    if (e.key === "/" && document.body.classList.contains("settings-open")) {
      const field = document.getElementById("qp-search");
      if (field && document.activeElement !== field) {
        e.preventDefault();
        field.focus();
      }
    }
  });
  window.addEventListener("resize", () => {
    if (window.pywebview && window.pywebview.api) return;
    const fsLike = window.innerWidth === window.screen.width && window.innerHeight === window.screen.height;
    if (fsLike !== isFullscreen) setFullscreen(fsLike);
  });
  window.addEventListener("resize", syncLyricsClearance);
  var lyricFitTimer = 0;
  window.addEventListener("resize", () => {
    clearTimeout(lyricFitTimer);
    lyricFitTimer = setTimeout(() => {
      lyricFitTimer = 0;
      fitLyricLines();
      if (activeLineIdx >= 0) scrollToActiveCluster([activeLineIdx]);
    }, 140);
  });
  var lyricFontSize = 30;
  try {
    const saved = localStorage.getItem("lyric_font_size");
    if (saved) lyricFontSize = parseFloat(saved);
  } catch (e) {
  }
  var LYRIC_ALIGNS = ["left", "center", "right"];
  var lyricAlign = "left";
  function applyLyricAlign() {
    document.body.classList.remove("align-left", "align-center", "align-right");
    document.body.classList.add("align-" + lyricAlign);
    Settings.set("align", lyricAlign);
    const st = document.getElementById("qp-align-state");
    if (st) st.textContent = lyricAlign.charAt(0).toUpperCase() + lyricAlign.slice(1);
    wakeRenderLoop();
    if (lyricDom && lyricDom.length) {
      resetAllLines();
      renderProgress(playheadMs + latencyOffsetMs);
    }
  }
  function cycleLyricAlign() {
    const idx = LYRIC_ALIGNS.indexOf(lyricAlign);
    lyricAlign = LYRIC_ALIGNS[(idx + 1) % LYRIC_ALIGNS.length];
    applyLyricAlign();
  }
  function applyZoom(size) {
    wakeRenderLoop();
    lyricFontSize = Math.max(18, Math.min(60, size));
    document.documentElement.style.setProperty("--lyric-zoom", `${lyricFontSize}px`);
    try {
      localStorage.setItem("lyric_font_size", lyricFontSize);
    } catch (e) {
    }
    const typeSlider = document.getElementById("slider-typescale");
    if (typeSlider && parseInt(typeSlider.value, 10) !== lyricFontSize) {
      typeSlider.value = lyricFontSize;
    }
    const typeBadge = document.getElementById("badge-typescale");
    if (typeBadge) setValueText(typeBadge, `${lyricFontSize}px`);
    fitLyricLines();
  }
  var osPrefersReducedMotion = !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  var motionPref = "full";
  try {
    const savedFont = Settings.get("font", null);
    if (savedFont) lyricFontName = savedFont;
    const savedUiFont = Settings.get("uiFont", null);
    if (savedUiFont) uiFontName = savedUiFont;
    const savedSecondaryFont = Settings.get("secondaryFont", null);
    if (savedSecondaryFont) secondaryFontName = savedSecondaryFont;
    showSecondary = Settings.get("secondary", "1") !== "0";
    audioReactiveMode = Settings.get("audio_mode", "lyric-onset") === "audio-reactive" ? "audio-reactive" : "lyric-onset";
    if (audioReactiveMode === "audio-reactive") {
      applyAudioReactiveSetting();
    }
    motionPref = Settings.get("motion", osPrefersReducedMotion ? "reduced" : "full");
    const savedLayout = Settings.get("layout", "compact");
    layoutMode = LAYOUTS.includes(savedLayout) ? savedLayout : "compact";
    const savedAlign = Settings.get("align", "left");
    if (LYRIC_ALIGNS.includes(savedAlign)) lyricAlign = savedAlign;
    const savedMotionStyle = Settings.get("motionStyle", "auto");
    if (MOTION_STYLES.includes(savedMotionStyle)) motionStyle = savedMotionStyle;
    const savedBeatLevel = Settings.get("beatLevel", null);
    beatLevel = parseLevelSetting(savedBeatLevel !== null ? savedBeatLevel : Settings.get("beatMode", "on"));
    beatMode = getLegacyMode(beatLevel);
    const savedChromaLevel = Settings.get("chromaLevel", null);
    chromaLevel = parseLevelSetting(savedChromaLevel !== null ? savedChromaLevel : 2);
    const savedMomentsLevel = Settings.get("momentLevel", null);
    momentLevel = parseLevelSetting(savedMomentsLevel !== null ? savedMomentsLevel : Settings.get("momentsMode", "on"));
    momentsMode = getLegacyMode(momentLevel);
    const savedAmbientLevel = Settings.get("ambientLevel", null);
    ambientLevel = parseLevelSetting(savedAmbientLevel !== null ? savedAmbientLevel : Settings.get("ambientMode", "on"));
    ambientMode = getLegacyMode(ambientLevel);
    const savedTiltLevel = Settings.get("tiltLevel", null);
    tiltLevel = parseLevelSetting(savedTiltLevel !== null ? savedTiltLevel : Settings.get("tiltMode", "on"));
    tiltMode = getLegacyMode(tiltLevel);
    alwaysOnTop = Settings.get("ontop", "0") === "1";
    const savedCardPosition = Settings.get("cardPosition", "left");
    if (CARD_POSITIONS.includes(savedCardPosition)) cardPosition = savedCardPosition;
    const savedHoverFade = Settings.get("hoverFade", "off");
    if (HOVER_FADE_LEVELS.includes(savedHoverFade)) hoverFade = savedHoverFade;
    const savedOpacity = parseInt(Settings.get("opacity", "0"), 10);
    if (Number.isInteger(savedOpacity) && savedOpacity >= 0 && savedOpacity < OPACITY_LEVELS.length) {
      opacityIndex = savedOpacity;
    }
  } catch (e) {
  }
  reducedMotion = motionPref === "reduced";
  _bootingSettings = true;
  refreshFonts().then(() => adoptLegacyFonts()).then(() => {
    applyFont(lyricFontName);
    applyUiFont(uiFontName);
  });
  if (savedLineSync) lineSyncMode = LINESYNC_MODES.includes(savedLineSync) ? savedLineSync : "auto";
  applyZoom(lyricFontSize);
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => fitLyricLines()).catch(() => {
    });
  }
  applyFont(lyricFontName);
  applyUiFont(uiFontName);
  applySecondaryFont(secondaryFontName);
  applyLyricAlign();
  applySecondaryVisibility();
  applyMotionPreference();
  applyLayoutState();
  applyCardPosition();
  applyAlwaysOnTopWhenReady();
  applyCornerAttributionPreference();
  applyTrackCardVisibility();
  applyQuickControlsVisibility();
  applyCountdownChipVisibility();
  initFloatArt();
  if (window.airPipeline) window.airPipeline.init();
  applyAmbientMode();
  applyTiltMode();
  initHoverFade();
  initPointerChrome();
  initWindowDrag();
  initArtTilt();
  initCursorIdle();
  pushHoverFadeSettingWhenReady();
  initSettingsTabs();
  initSettingsGroups();
  initSettingsSearch();
  initSpicyKeySettings();
  _bootingSettings = false;
  syncSettingsPanel();
  openSettingsTab(Settings.get("settingsTab", "window"));
  window.addEventListener("wheel", (e) => {
    if (e.ctrlKey) {
      e.preventDefault();
      const delta = e.deltaY < 0 ? 2 : -2;
      applyZoom(lyricFontSize + delta);
    }
  }, { passive: false });
  var _backdropRenderer = null;
  function getBackdropRenderer() {
    if (_backdropRenderer) return _backdropRenderer;
    const mods = typeof window !== "undefined" ? window.__paprikaModules : null;
    if (!mods || typeof mods.createBackdropRenderer !== "function") return null;
    _backdropRenderer = mods.createBackdropRenderer({
      doc: () => typeof document !== "undefined" ? document : null,
      getCustomization: () => typeof window !== "undefined" ? window.customization : null,
      getAirPipeline: () => typeof window !== "undefined" ? window.airPipeline : null,
      getMeshModule: () => typeof window !== "undefined" ? window.__paprikaModules : null,
      wakeRenderLoop: () => {
        if (typeof wakeRenderLoop === "function") wakeRenderLoop();
      },
      populateBakeSettings: (out) => {
        out.effectiveBgBlurPx = effectiveBgBlurPx;
        out.sliderBgDim = sliderBgDim;
        out.sliderBgContrast = sliderBgContrast;
        out.sliderBgPosterize = sliderBgPosterize;
        out.bgJitter = bgJitter;
      },
      populateMeshStepOpts: (out) => {
        const beatScale = sliderBeat / 100 * (sliderBeatBg / 100);
        out.isPlaying = isPlaying;
        out.reducedMotion = reducedMotion;
        out.beatEnergy = Math.min(1, Math.abs(beatSpringPos) * beatScale);
        out.bgSpeed = sliderBgSpeed / 100;
        out.beatWarp = sliderBeatWarp / 100;
        out.blur = sliderBgBlur;
        out.contrast = sliderBgContrast / 100;
        out.posterize = sliderBgPosterize;
        out.posterizeStyle = posterizeStyle;
      }
    });
    return _backdropRenderer;
  }
  var COVER_BAKE_SIZE2 = _paprikaMods && _paprikaMods.COVER_BAKE_SIZE || 256;
  var COVER_BAKE_PAD2 = _paprikaMods && _paprikaMods.COVER_BAKE_PAD || 32;
  var MESH_SAMPLE_SIZE2 = _paprikaMods && _paprikaMods.MESH_SAMPLE_SIZE || 32;
  function notifyBackdropMeshDirty() {
    const r = getBackdropRenderer();
    if (r) r.notifyBackdropMeshDirty();
  }
  function scheduleCoverRebake() {
    const r = getBackdropRenderer();
    if (r) r.scheduleCoverRebake();
  }
  window.scheduleCoverRebake = scheduleCoverRebake;
  function getBackdropMode() {
    const r = getBackdropRenderer();
    return r ? r.getBackdropMode() : "cover_aurora";
  }
  window.getBackdropMode = getBackdropMode;
  function isMeshActive() {
    const r = getBackdropRenderer();
    return r ? r.isMeshActive() : true;
  }
  function isCoverBlurActive() {
    const r = getBackdropRenderer();
    return r ? r.isCoverBlurActive() : true;
  }
  function syncBackdropMode() {
    const r = getBackdropRenderer();
    if (r) r.syncBackdropMode();
  }
  window.syncBackdropMode = syncBackdropMode;
  var trackArtEl = document.getElementById("track-art");
  var sideArtEl = document.getElementById("side-art");
  var headerArtToken = 0;
  var accentToken = 0;
  function updateHeaderArt(url) {
    if (!trackArtEl || !url) return;
    const token = ++headerArtToken;
    const probe = new Image();
    probe.onload = () => {
      if (token !== headerArtToken) return;
      trackArtEl.src = url;
      trackArtEl.classList.add("visible");
      if (sideArtEl) {
        sideArtEl.src = url;
        sideArtEl.classList.add("visible");
      }
    };
    probe.onerror = () => {
    };
    probe.src = url;
  }
  var ACCENT_GRID = 24;
  var accentCanvas = null;
  function extractAccent(pixels) {
    if (!pixels || !pixels.length) return null;
    const HUE_BUCKETS = 12;
    const weight = new Array(HUE_BUCKETS).fill(0);
    const sum = Array.from({ length: HUE_BUCKETS }, () => [0, 0, 0, 0]);
    let totalR = 0, totalG = 0, totalB = 0, totalCount = 0;
    for (let i = 0; i + 3 < pixels.length; i += 4) {
      if (pixels[i + 3] < 128) continue;
      const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
      totalR += r;
      totalG += g;
      totalB += b;
      totalCount++;
      const max = Math.max(r, g, b), min = Math.min(r, g, b);
      const chroma = max - min;
      if (chroma < 20) continue;
      if (max < 24) continue;
      if (min > 235) continue;
      let hue;
      if (max === r) hue = ((g - b) / chroma + 6) % 6;
      else if (max === g) hue = (b - r) / chroma + 2;
      else hue = (r - g) / chroma + 4;
      const bucket = Math.floor(hue * 60 / (360 / HUE_BUCKETS)) % HUE_BUCKETS;
      weight[bucket] += chroma;
      const s = sum[bucket];
      s[0] += r;
      s[1] += g;
      s[2] += b;
      s[3] += 1;
    }
    let best = -1;
    for (let i = 0; i < HUE_BUCKETS; i++) {
      if (weight[i] > 0 && (best < 0 || weight[i] > weight[best])) best = i;
    }
    if (best >= 0) {
      const s = sum[best];
      return clampAccentToLight({
        r: Math.round(s[0] / s[3]),
        g: Math.round(s[1] / s[3]),
        b: Math.round(s[2] / s[3])
      });
    }
    if (totalCount > 0) {
      return clampAccentToLight({
        r: Math.round(totalR / totalCount),
        g: Math.round(totalG / totalCount),
        b: Math.round(totalB / totalCount)
      });
    }
    return null;
  }
  function clampAccentToLight(rgb) {
    const r = rgb.r / 255, g = rgb.g / 255, b = rgb.b / 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    const l = (max + min) / 2;
    if (l < 0.12) {
      document.documentElement.style.setProperty("--art-glow", "0.06");
      return { r: 24, g: 28, b: 36 };
    }
    const d = max - min;
    let h = 0, s = 0;
    if (d > 0) {
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
      else if (max === g) h = ((b - r) / d + 2) / 6;
      else h = ((r - g) / d + 4) / 6;
    }
    const S = Math.min(0.72, Math.max(0.38, s));
    const L = Math.min(0.7, Math.max(0.44, l));
    document.documentElement.style.setProperty("--art-glow", "0.35");
    const hue2rgb = (p2, q2, t) => {
      if (t < 0) t += 1;
      if (t > 1) t -= 1;
      if (t < 1 / 6) return p2 + (q2 - p2) * 6 * t;
      if (t < 1 / 2) return q2;
      if (t < 2 / 3) return p2 + (q2 - p2) * (2 / 3 - t) * 6;
      return p2;
    };
    const q = L < 0.5 ? L * (1 + S) : L + S - L * S;
    const p = 2 * L - q;
    return {
      r: Math.round(hue2rgb(p, q, h + 1 / 3) * 255),
      g: Math.round(hue2rgb(p, q, h) * 255),
      b: Math.round(hue2rgb(p, q, h - 1 / 3) * 255)
    };
  }
  window.extractAccent = extractAccent;
  function extractPalette(pixels) {
    if (!pixels || !pixels.length) return null;
    const HUE_BUCKETS = 12;
    const rows = ACCENT_GRID;
    const picks = [];
    for (let half = 0; half < 2; half++) {
      const weight = new Array(HUE_BUCKETS).fill(0);
      const sum = Array.from({ length: HUE_BUCKETS }, () => [0, 0, 0, 0]);
      let halfR = 0, halfG = 0, halfB = 0, halfCount = 0;
      for (let y = half * rows / 2; y < (half + 1) * rows / 2; y++) {
        for (let x = 0; x < rows; x++) {
          const i = (y * rows + x) * 4;
          if (i + 3 >= pixels.length) continue;
          if (pixels[i + 3] < 128) continue;
          const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
          halfR += r;
          halfG += g;
          halfB += b;
          halfCount++;
          const max = Math.max(r, g, b), min = Math.min(r, g, b);
          const chroma = max - min;
          if (chroma < 20 || max < 24 || min > 235) continue;
          let hue;
          if (max === r) hue = ((g - b) / chroma + 6) % 6;
          else if (max === g) hue = (b - r) / chroma + 2;
          else hue = (r - g) / chroma + 4;
          const bucket = Math.floor(hue * 60 / (360 / HUE_BUCKETS)) % HUE_BUCKETS;
          weight[bucket] += chroma;
          const s = sum[bucket];
          s[0] += r;
          s[1] += g;
          s[2] += b;
          s[3] += 1;
        }
      }
      let best = -1;
      for (let i = 0; i < HUE_BUCKETS; i++) {
        if (weight[i] > 0 && (best < 0 || weight[i] > weight[best])) best = i;
      }
      if (best >= 0) {
        const s = sum[best];
        picks.push({
          r: Math.round(s[0] / s[3]),
          g: Math.round(s[1] / s[3]),
          b: Math.round(s[2] / s[3])
        });
      } else if (halfCount > 0) {
        picks.push({
          r: Math.round(halfR / halfCount),
          g: Math.round(halfG / halfCount),
          b: Math.round(halfB / halfCount)
        });
      } else {
        picks.push(null);
      }
    }
    return picks;
  }
  window.extractPalette = extractPalette;
  function offsetTintAgainstRegion(rgb, regionLuma) {
    const f = (v) => v / 255;
    const l = 0.2126 * f(rgb.r) + 0.7152 * f(rgb.g) + 0.0722 * f(rgb.b);
    const step = regionLuma < 0.45 ? 0.16 : -0.12;
    const mix = (v) => Math.round(255 * Math.min(1, Math.max(0, f(v) + step)));
    return `rgb(${mix(rgb.r)} ${mix(rgb.g)} ${mix(rgb.b)})`;
  }
  window.offsetTintAgainstRegion = offsetTintAgainstRegion;
  function halfRegionLuma(pixels, half) {
    let total = 0, count = 0;
    for (let y = half * ACCENT_GRID / 2; y < (half + 1) * ACCENT_GRID / 2; y++) {
      for (let x = 0; x < ACCENT_GRID; x++) {
        const i = (y * ACCENT_GRID + x) * 4;
        if (i + 3 >= pixels.length) continue;
        total += (0.2126 * pixels[i] + 0.7152 * pixels[i + 1] + 0.0722 * pixels[i + 2]) / 255;
        count += 1;
      }
    }
    return count ? total / count : 0;
  }
  window.halfRegionLuma = halfRegionLuma;
  function applyCoverAccent(url) {
    if (typeof url !== "string" || !url) return;
    const token = ++accentToken;
    if (!accentCanvas) {
      accentCanvas = document.createElement("canvas");
      accentCanvas.width = ACCENT_GRID;
      accentCanvas.height = ACCENT_GRID;
    }
    const image = new Image();
    image.crossOrigin = "anonymous";
    image.onload = () => {
      if (token !== accentToken) return;
      let rgb = null;
      let tints = null;
      try {
        const ctx = accentCanvas.getContext("2d", { willReadFrequently: true });
        ctx.clearRect(0, 0, ACCENT_GRID, ACCENT_GRID);
        ctx.drawImage(image, 0, 0, ACCENT_GRID, ACCENT_GRID);
        const pixels = ctx.getImageData(0, 0, ACCENT_GRID, ACCENT_GRID).data;
        window._coverPixelGrid = pixels;
        if (window.airPipeline) {
          window.airPipeline.setCoverPixelGrid(pixels);
        }
        rgb = extractAccent(pixels);
        const palette = extractPalette(pixels);
        if (palette && palette.some(Boolean)) {
          tints = palette.map((pick, half) => pick ? offsetTintAgainstRegion(pick, halfRegionLuma(pixels, half)) : null);
        }
      } catch (e) {
        rgb = null;
      }
      if (!rgb) return;
      document.documentElement.style.setProperty("--art-accent", `rgb(${rgb.r} ${rgb.g} ${rgb.b})`);
      const root = document.documentElement;
      if (tints && tints[0]) root.style.setProperty("--mote-a", tints[0]);
      else root.style.removeProperty("--mote-a");
      if (tints && tints[1]) root.style.setProperty("--mote-b", tints[1]);
      else root.style.removeProperty("--mote-b");
      applyMoteTints();
    };
    image.src = url;
  }
  window.applyCoverAccent = applyCoverAccent;
  window.setCoverArt = function(url, isHiRes) {
    const backdrop = document.querySelector(".ambient-backdrop");
    if (isHiRes) updateHeaderArt(url);
    if (!url) {
      ++headerArtToken;
      ++accentToken;
      ++coverLayerToken;
      lastBakedCoverImage = null;
      window._coverPixelGrid = null;
      if (window.airPipeline) {
        window.airPipeline.setCoverPixelGrid(null);
      }
      const root = document.documentElement;
      root.style.removeProperty("--art-accent");
      root.style.removeProperty("--mesh-accent-rgb");
      root.style.removeProperty("--mote-a");
      root.style.removeProperty("--mote-b");
      applyMoteTints();
      const _brClear = getBackdropRenderer();
      if (_brClear) _brClear.clearCoverState();
      if (trackArtEl) trackArtEl.classList.remove("visible");
      if (sideArtEl) sideArtEl.classList.remove("visible");
      return;
    }
    if (!isHiRes) {
      updateHeaderArt(url);
      applyCoverAccent(url);
    } else {
      applyCoverAccent(url);
    }
    if (!backdrop) return;
    const token = ++coverLayerToken;
    const img = new Image();
    let triedWithoutCors = false;
    img.crossOrigin = "anonymous";
    img.onload = () => {
      if (token !== coverLayerToken) return;
      const _brLoad = getBackdropRenderer();
      if (_brLoad) _brLoad.handleCoverImageLoaded(backdrop, img);
    };
    img.onerror = () => {
      if (token !== coverLayerToken) return;
      if (!triedWithoutCors) {
        triedWithoutCors = true;
        img.removeAttribute("crossorigin");
        img.src = url;
      }
    };
    img.src = url;
  };
  function initLatencyRail() {
    const rail = document.getElementById("latency-rail");
    if (!rail) return;
    const tipEl = document.getElementById("sidebar-floating-tooltip");
    let hideTimer = null;
    let revealTimer = null;
    let isDraggingSlider = false;
    let isHoldingStep = false;
    window.sidebarPinned = false;
    window.islandExpanded = Settings.get("sidebarExpanded", "0") === "1";
    const savedIslandTab = Settings.get("sidebarTab", "lyrics");
    window.islandTab = ["lyrics", "window", "hubs"].includes(savedIslandTab) ? savedIslandTab : "lyrics";
    window._activeSidebarTipTarget = null;
    const supportsRaf = typeof window.requestAnimationFrame === "function";
    const prefersReducedMotion2 = UIMotion2.prefersReducedMotion;
    const wingTargetWidth = () => Math.max(180, Math.min(256, (window.innerWidth || 900) - 84));
    const createSpring2 = UIMotion2.createSpring;
    const stepSpring2 = UIMotion2.stepSpring;
    const tabIndexOf = (t) => Math.max(0, ["lyrics", "window", "hubs"].indexOf(t));
    const islandSprings = {
      reveal: createSpring2(0, 300, 27, 15e-4),
      // 0 = tucked at edge, 1 = bloomed out
      expand: createSpring2(window.islandExpanded ? 1 : 0, 275, 25, 15e-4),
      // 0 = slim spine, 1 = studio wing
      tab: createSpring2(tabIndexOf(window.islandTab), 420, 31, 2e-3),
      // 0..2 continuous tab index
      readout: createSpring2(1, 520, 24, 2e-3),
      // elastic micro-pop scale
      tipY: createSpring2(0, 360, 30, 0.15),
      // smooth vertical tooltip glide
      tipAlpha: createSpring2(0, 320, 28, 5e-3)
      // smooth tooltip fade & scale
    };
    let tipDelayTimer = null;
    let tipIsOpen = false;
    let tipHasPos = false;
    let islandRaf = null;
    let islandLastTs = 0;
    if (supportsRaf && rail.classList && typeof rail.classList.add === "function") {
      rail.classList.add("physics-live");
      if (tipEl && tipEl.classList && typeof tipEl.classList.add === "function") {
        tipEl.classList.add("physics-live");
      }
    }
    const paintIslandPhysics = () => {
      const r = islandSprings.reveal.x;
      const rClamped = Math.max(0, Math.min(1, r));
      const e = islandSprings.expand.x;
      const eClamped = Math.max(0, Math.min(1, e));
      const tx = (1 - r) * 86;
      const rScale = 0.92 + rClamped * 0.08 + Math.min(0.035, Math.abs(islandSprings.reveal.v) * 6e-3);
      rail.style.transform = `translate3d(${tx.toFixed(2)}%, 0, 0) scale(${rScale.toFixed(4)})`;
      rail.style.opacity = Math.max(0, Math.min(1, rClamped * 1.15)).toFixed(3);
      rail.style.borderRadius = `${(25 - 3 * eClamped).toFixed(2)}px`;
      if (rail.style) {
        rail.style.pointerEvents = rClamped > 0.35 ? "auto" : "none";
      }
      const wing = document.getElementById("island-wing");
      const maxW = wingTargetWidth();
      if (wing) {
        const w = Math.max(0, e * maxW);
        wing.style.width = `${w.toFixed(2)}px`;
        wing.style.opacity = Math.max(0, Math.min(1, (eClamped - 0.14) / 0.82)).toFixed(3);
        wing.style.borderRightWidth = eClamped > 0.04 ? "1px" : "0px";
      }
      const shell = rail.querySelector ? rail.querySelector(".island-shell") : null;
      if (shell && shell.style) {
        const squash = Math.max(-0.024, Math.min(0.024, islandSprings.expand.v * 75e-4));
        const sy = 1 - Math.abs(squash) * 0.7;
        const sx = 1 + Math.abs(squash) * 0.35;
        shell.style.transform = Math.abs(squash) > 5e-4 ? `scale(${sx.toFixed(4)}, ${sy.toFixed(4)})` : "";
      }
      const chev = rail.querySelector ? rail.querySelector(".island-expand-chev") : null;
      if (chev && chev.style) {
        chev.style.transform = `rotate(${(e * 180).toFixed(2)}deg)`;
      }
      const pill = document.getElementById("island-tab-pill");
      if (pill && pill.style) {
        const pct = islandSprings.tab.x * 100;
        const stretch = 1 + Math.min(0.24, Math.abs(islandSprings.tab.v) * 0.032);
        pill.style.transform = `translate3d(${pct.toFixed(2)}%, 0, 0) scaleX(${stretch.toFixed(4)})`;
      }
      const compactEl = document.getElementById("island-sync-readout");
      if (compactEl && compactEl.style) {
        const s = islandSprings.readout.x;
        compactEl.style.transform = Math.abs(s - 1) > 3e-3 ? `scale(${s.toFixed(4)})` : "";
      }
      if (tipEl && tipEl.style) {
        const a = Math.max(0, Math.min(1, islandSprings.tipAlpha.x));
        const txTip = (1 - a) * 8;
        const scTip = 0.94 + a * 0.06;
        tipEl.style.opacity = a.toFixed(3);
        tipEl.style.transform = `translate3d(${txTip.toFixed(2)}px, calc(${islandSprings.tipY.x.toFixed(2)}px - 50%), 0) scale(${scTip.toFixed(4)})`;
      }
    };
    const snapAllIslandSprings = () => {
      for (const key of Object.keys(islandSprings)) {
        const s = islandSprings[key];
        s.x = s.target;
        s.v = 0;
      }
      paintIslandPhysics();
    };
    const tickIslandPhysics = (ts) => {
      islandRaf = null;
      if (prefersReducedMotion2()) {
        snapAllIslandSprings();
        return;
      }
      const dt = islandLastTs ? Math.min(0.032, Math.max(1e-3, (ts - islandLastTs) / 1e3)) : 0.016;
      islandLastTs = ts;
      let moving = false;
      moving = stepSpring2(islandSprings.reveal, dt) || moving;
      moving = stepSpring2(islandSprings.expand, dt) || moving;
      moving = stepSpring2(islandSprings.tab, dt) || moving;
      moving = stepSpring2(islandSprings.readout, dt) || moving;
      moving = stepSpring2(islandSprings.tipY, dt) || moving;
      moving = stepSpring2(islandSprings.tipAlpha, dt) || moving;
      paintIslandPhysics();
      if (moving) {
        islandRaf = window.requestAnimationFrame(tickIslandPhysics);
      } else {
        islandLastTs = 0;
        if (typeof window.updateSidebarFloatingTip === "function") window.updateSidebarFloatingTip();
      }
    };
    const kickIslandPhysics = () => {
      if (!supportsRaf || prefersReducedMotion2()) {
        snapAllIslandSprings();
        return;
      }
      if (islandRaf === null) {
        islandLastTs = 0;
        islandRaf = window.requestAnimationFrame(tickIslandPhysics);
      }
    };
    const pulseIslandReadout = () => {
      if (!supportsRaf || prefersReducedMotion2()) return;
      islandSprings.readout.x = 1.22;
      islandSprings.readout.v = 0;
      islandSprings.readout.target = 1;
      kickIslandPhysics();
    };
    const formatIslandSync = (ms) => {
      const v = Math.round(ms || 0);
      if (v === 0) return "0";
      const sign = v > 0 ? "+" : "−";
      const abs = Math.abs(v);
      if (abs >= 1e3) {
        const secs = (abs / 1e3).toFixed(1).replace(/\.0$/, "");
        return `${sign}${secs}s`;
      }
      return `${sign}${abs}`;
    };
    const applyIslandTabUI = (tab) => {
      const valid = ["lyrics", "window", "hubs"].includes(tab) ? tab : "lyrics";
      window.islandTab = valid;
      const idx = ["lyrics", "window", "hubs"].indexOf(valid);
      islandSprings.tab.target = idx;
      kickIslandPhysics();
      ["lyrics", "window", "hubs"].forEach((t) => {
        const tabBtn = document.getElementById(`island-tab-${t}`);
        const panel = document.getElementById(`island-panel-${t}`);
        const on = t === valid;
        if (tabBtn) {
          tabBtn.classList.toggle("is-active", on);
          tabBtn.setAttribute("aria-selected", on ? "true" : "false");
        }
        if (panel) panel.hidden = !on;
      });
      if (valid === "hubs" && window.ProfileManager) {
        if (typeof window.ProfileManager.renderQuickSourcesList === "function") window.ProfileManager.renderQuickSourcesList();
        if (typeof window.ProfileManager.renderQuickProfileList === "function") window.ProfileManager.renderQuickProfileList();
      }
    };
    const applyIslandExpandedUI = (expanded) => {
      window.islandExpanded = !!expanded;
      rail.classList.toggle("is-expanded", window.islandExpanded);
      islandSprings.expand.target = window.islandExpanded ? 1 : 0;
      kickIslandPhysics();
      const wing = document.getElementById("island-wing");
      if (wing) wing.setAttribute("aria-hidden", window.islandExpanded ? "false" : "true");
      const expBtn = document.getElementById("sidebar-btn-expand");
      if (expBtn) {
        expBtn.setAttribute("aria-expanded", window.islandExpanded ? "true" : "false");
        expBtn.dataset.tooltip = window.islandExpanded ? "Collapse quick controls" : "Expand quick controls";
        expBtn.setAttribute("aria-label", expBtn.dataset.tooltip);
      }
      if (window.islandExpanded) {
        applyIslandTabUI(window.islandTab);
        if (typeof window.syncIslandControls === "function") window.syncIslandControls();
        if (window.ProfileManager && typeof window.ProfileManager.renderQuickSourcesList === "function") {
          window.ProfileManager.renderQuickSourcesList();
        }
        if (window.ProfileManager && typeof window.ProfileManager.renderQuickProfileList === "function") {
          window.ProfileManager.renderQuickProfileList();
        }
      }
    };
    window.setIslandTab = (tab) => {
      applyIslandTabUI(tab);
      Settings.set("sidebarTab", window.islandTab);
    };
    window.setIslandExpanded = (expanded) => {
      applyIslandExpandedUI(expanded);
      Settings.set("sidebarExpanded", window.islandExpanded ? "1" : "0");
      if (window.islandExpanded && typeof window.revealSidebar === "function") {
        window.revealSidebar();
      }
      if (typeof window.updateSidebarFloatingTip === "function") window.updateSidebarFloatingTip();
    };
    window.toggleIslandExpanded = () => {
      window.setIslandExpanded(!window.islandExpanded);
    };
    window.openIslandHubs = (e) => {
      if (e && typeof e.stopPropagation === "function") e.stopPropagation();
      if (Settings.get("showQuickControls", "1") === "0") return;
      if (window.islandExpanded && window.islandTab === "hubs") {
        window.setIslandExpanded(false);
      } else {
        window.setIslandTab("hubs");
        window.setIslandExpanded(true);
      }
    };
    window.setLyricAlignFromIsland = (align) => {
      if (!LYRIC_ALIGNS.includes(align)) return;
      lyricAlign = align;
      applyLyricAlign();
      if (typeof window.syncIslandControls === "function") window.syncIslandControls();
    };
    window.toggleIslandAddProfile = (e) => {
      if (e && typeof e.stopPropagation === "function") e.stopPropagation();
      const row = document.getElementById("island-inline-add-row");
      const inp = document.getElementById("island-input-new-profile");
      if (!row) return;
      row.hidden = !row.hidden;
      if (!row.hidden && inp) {
        inp.value = "";
        setTimeout(() => inp.focus(), 40);
      }
    };
    window.onIslandAddProfileKeyDown = (e) => {
      if (!e) return;
      if (e.key === "Enter") {
        e.preventDefault();
        window.submitIslandAddProfile(e);
      } else if (e.key === "Escape") {
        e.preventDefault();
        const row = document.getElementById("island-inline-add-row");
        if (row) row.hidden = true;
      }
    };
    window.submitIslandAddProfile = (e) => {
      if (e && typeof e.stopPropagation === "function") e.stopPropagation();
      const inp = document.getElementById("island-input-new-profile");
      const row = document.getElementById("island-inline-add-row");
      const name = inp ? inp.value.trim() : "";
      if (!name) return;
      if (window.ProfileManager && typeof window.ProfileManager.createProfile === "function") {
        window.ProfileManager.createProfile(name);
      }
      if (inp) inp.value = "";
      if (row) row.hidden = true;
    };
    window.syncIslandControls = () => {
      const defPill = document.getElementById("island-pill-default");
      const defState = document.getElementById("island-pill-default-state");
      if (defPill) defPill.classList.toggle("active", !!useDefaultLatency);
      if (defState) defState.textContent = useDefaultLatency ? "On" : "Off";
      const autoPill = document.getElementById("island-pill-auto");
      const autoState = document.getElementById("island-pill-auto-state");
      if (autoPill) autoPill.classList.toggle("active", autoLatency === "on");
      if (autoState) {
        autoState.textContent = autoLatency !== "on" ? "Off" : lastAutoLatencyMs ? `${lastAutoLatencyMs > 0 ? "+" : ""}${lastAutoLatencyMs}` : "On";
      }
      const sbDef = document.getElementById("sidebar-btn-default-latency");
      if (sbDef) {
        sbDef.classList.toggle("active", !!useDefaultLatency);
        sbDef.dataset.tooltip = useDefaultLatency ? "Default offset: On — fixed fallback for fresh tracks" : "Default offset: Off — fresh tracks start at 0ms";
      }
      const sbAuto = document.getElementById("sidebar-btn-auto-latency");
      if (sbAuto) {
        sbAuto.classList.toggle("active", autoLatency === "on");
        const learned = autoLatency === "on" && lastAutoLatencyMs ? ` (${lastAutoLatencyMs > 0 ? "+" : ""}${lastAutoLatencyMs}ms learned)` : "";
        sbAuto.dataset.tooltip = autoLatency === "on" ? `Auto sync: On${learned} — learns player timing error` : "Auto sync: Off — click to learn player timing error";
      }
      const syncFancy = (el, val) => {
        if (!el) return;
        if (parseFloat(el.value) !== parseFloat(val)) el.value = val;
        const mn = parseFloat(el.min), mx = parseFloat(el.max);
        if (typeof el._fancySync === "function" && mx > mn) {
          el._fancySync((parseFloat(val) - mn) / (mx - mn));
        }
      };
      const tSlider = document.getElementById("island-slider-typescale");
      syncFancy(tSlider, lyricFontSize);
      const tBadge = document.getElementById("island-badge-typescale");
      if (tBadge) tBadge.textContent = `${lyricFontSize}px`;
      document.querySelectorAll("[data-island-align]").forEach((btn) => {
        btn.classList.toggle("active", btn.dataset.islandAlign === lyricAlign);
      });
      const transBtn = document.getElementById("sb-toggle-trans");
      const transState = document.getElementById("island-trans-state");
      if (transBtn) transBtn.classList.toggle("active", !!showSecondary);
      if (transState) transState.textContent = showSecondary ? "On" : "Off";
      const lsBtn = document.getElementById("island-btn-linesync");
      const lsState = document.getElementById("island-linesync-state");
      if (lsBtn) lsBtn.classList.toggle("active", lineSyncMode !== "off");
      if (lsState) lsState.textContent = lineSyncMode.charAt(0).toUpperCase() + lineSyncMode.slice(1);
      const blurS = document.getElementById("island-slider-bg-blur");
      const blurB = document.getElementById("island-badge-bg-blur");
      if (typeof sliderBgBlur !== "undefined") syncFancy(blurS, sliderBgBlur);
      if (blurB && typeof sliderBgBlur !== "undefined") blurB.textContent = `${sliderBgBlur}px`;
      const beatS = document.getElementById("island-slider-beat");
      const beatB = document.getElementById("island-badge-beat");
      if (typeof sliderBeat !== "undefined") syncFancy(beatS, sliderBeat);
      if (beatB && typeof sliderBeat !== "undefined") beatB.textContent = sliderBeat === 0 ? "Off" : `${sliderBeat}%`;
      const dimS = document.getElementById("island-slider-bg-dim");
      const dimB = document.getElementById("island-badge-bg-dim");
      if (typeof sliderBgDim !== "undefined") syncFancy(dimS, sliderBgDim);
      if (dimB && typeof sliderBgDim !== "undefined") dimB.textContent = `${sliderBgDim}%`;
      const motionBtn = document.getElementById("island-btn-motion");
      const motionState = document.getElementById("island-motion-state");
      if (motionBtn) motionBtn.classList.toggle("active", !reducedMotion);
      if (motionState) motionState.textContent = reducedMotion ? "Reduced" : "Full";
      const onTopBtn = document.getElementById("sb-toggle-ontop");
      const onTopState = document.getElementById("island-ontop-state");
      if (onTopBtn) onTopBtn.classList.toggle("active", !!alwaysOnTop);
      if (onTopState) onTopState.textContent = alwaysOnTop ? "On" : "Off";
      const ctBtn = document.getElementById("island-btn-clickthrough");
      const ctState = document.getElementById("island-clickthrough-state");
      if (ctBtn) ctBtn.classList.toggle("active", !!clickThrough);
      if (ctState) ctState.textContent = clickThrough ? "On" : "Off";
      const opState = document.getElementById("island-opacity-state");
      if (opState) opState.textContent = OPACITY_LABELS[opacityIndex] || "Off";
      const hfState = document.getElementById("island-hover-fade-state");
      if (hfState) hfState.textContent = HOVER_FADE_LABELS[hoverFade] || "Off";
      const cardOn = Settings.get("showTrackCard", "1") !== "0";
      const cardVisBtn = document.getElementById("island-btn-card-vis");
      const cardVisState = document.getElementById("island-card-vis-state");
      if (cardVisBtn) cardVisBtn.classList.toggle("active", cardOn);
      if (cardVisState) cardVisState.textContent = cardOn ? "Shown" : "Hidden";
      const cardPosState = document.getElementById("island-card-pos-state");
      if (cardPosState) cardPosState.textContent = cardPosition === "center" ? "Center" : "Left";
      const layoutBtn = document.getElementById("sb-toggle-layout");
      const layoutState = document.getElementById("island-layout-state");
      if (layoutBtn) layoutBtn.classList.toggle("active", layoutMode === "split");
      if (layoutState) layoutState.textContent = layoutMode === "compact" ? "Compact" : "Split";
      const fsBtn = document.getElementById("sb-toggle-fs");
      const fsState = document.getElementById("island-fs-state");
      if (fsBtn) fsBtn.classList.toggle("active", !!isFullscreen);
      if (fsState) fsState.textContent = isFullscreen ? "On" : "Off";
    };
    const bindIslandSlider = (id, onInput, onChange) => {
      const el = document.getElementById(id);
      if (!el || typeof el.addEventListener !== "function") return;
      el.addEventListener("input", () => onInput(el.value));
      if (onChange) el.addEventListener("change", () => onChange(el.value));
    };
    bindIslandSlider("island-slider-typescale", (v) => onTypeScaleInput(v));
    bindIslandSlider("island-slider-bg-blur", (v) => onVisualSliderInput("bg-blur", v), (v) => onVisualSliderChange("bg-blur", v));
    bindIslandSlider("island-slider-beat", (v) => onVisualSliderInput("beat", v), (v) => onVisualSliderChange("beat", v));
    bindIslandSlider("island-slider-bg-dim", (v) => onVisualSliderInput("bg-dim", v), (v) => onVisualSliderChange("bg-dim", v));
    applyIslandTabUI(window.islandTab);
    applyIslandExpandedUI(window.islandExpanded);
    const updateTip = (target, immediateShow = false) => {
      if (!tipEl || !target) return;
      const tipText = target.dataset.tooltip || "";
      if (!tipText) {
        hideTip();
        return;
      }
      const rect = target.getBoundingClientRect();
      const railRect = rail.getBoundingClientRect();
      if (rect.bottom < railRect.top || rect.top > railRect.bottom || rect.left > window.innerWidth || rect.right < 0) {
        hideTip();
        return;
      }
      const targetY = rect.top + rect.height / 2;
      tipEl.textContent = tipText;
      tipEl.style.right = `${window.innerWidth - rect.left + 12}px`;
      if (!tipHasPos || !tipIsOpen && islandSprings.tipAlpha.x < 0.04) {
        islandSprings.tipY.x = targetY;
        islandSprings.tipY.v = 0;
        tipHasPos = true;
      }
      islandSprings.tipY.target = targetY;
      if (immediateShow || tipIsOpen) {
        tipIsOpen = true;
        tipEl.classList.add("visible");
        islandSprings.tipAlpha.target = 1;
        kickIslandPhysics();
      }
    };
    const scheduleTip = (target) => {
      clearTimeout(tipDelayTimer);
      tipDelayTimer = null;
      if (!target || !target.dataset.tooltip) {
        hideTip();
        return;
      }
      if (tipIsOpen || islandSprings.tipAlpha.x > 0.15) {
        updateTip(target, true);
        return;
      }
      tipDelayTimer = setTimeout(() => {
        tipDelayTimer = null;
        if (window._activeSidebarTipTarget === target) {
          updateTip(target, true);
        }
      }, 240);
    };
    const hideTip = () => {
      clearTimeout(tipDelayTimer);
      tipDelayTimer = null;
      window._activeSidebarTipTarget = null;
      tipIsOpen = false;
      islandSprings.tipAlpha.target = 0;
      if (tipEl) tipEl.classList.remove("visible");
      kickIslandPhysics();
    };
    window.updateSidebarFloatingTip = () => {
      if (window._activeSidebarTipTarget && tipIsOpen) updateTip(window._activeSidebarTipTarget, true);
    };
    rail.addEventListener("mouseover", (e) => {
      const target = e.target.closest("[data-tooltip]");
      if (!target || !rail.contains(target) || !target.dataset.tooltip) return;
      window._activeSidebarTipTarget = target;
      scheduleTip(target);
    });
    rail.addEventListener("mouseout", (e) => {
      const target = e.target.closest("[data-tooltip]");
      if (target && target === window._activeSidebarTipTarget) {
        if (e.relatedTarget && target.contains(e.relatedTarget)) return;
        hideTip();
      }
    });
    rail.addEventListener("focusin", (e) => {
      const target = e.target.closest("[data-tooltip]");
      if (!target || !rail.contains(target) || !target.dataset.tooltip) return;
      window._activeSidebarTipTarget = target;
      scheduleTip(target);
    });
    rail.addEventListener("focusout", (e) => {
      const target = e.target.closest("[data-tooltip]");
      if (target && target === window._activeSidebarTipTarget) hideTip();
    });
    const innerScrollEl = rail.querySelector(".sidebar-inner") || rail;
    innerScrollEl.addEventListener("scroll", () => {
      if (window._activeSidebarTipTarget) updateTip(window._activeSidebarTipTarget);
    }, { passive: true });
    rail.addEventListener("scroll", () => {
      if (window._activeSidebarTipTarget) updateTip(window._activeSidebarTipTarget);
    }, { capture: true, passive: true });
    const SIDEBAR_MIN_WIDTH = 340;
    const SIDEBAR_MIN_HEIGHT = 400;
    const isWindowTooSmallForSidebar = () => window.innerWidth < SIDEBAR_MIN_WIDTH || window.innerHeight < SIDEBAR_MIN_HEIGHT;
    const isInWindowControlsZone = (e) => {
      if (!e) return false;
      if (e.clientY <= 64 && e.clientX >= window.innerWidth - 110) return true;
      const ctrls = document.querySelector("#app-header .window-controls, .window-controls");
      if (ctrls && typeof ctrls.getBoundingClientRect === "function") {
        const r = ctrls.getBoundingClientRect();
        if (r && r.width > 0 && r.height > 0) {
          const padX = 28;
          const padY = 20;
          if (e.clientX >= r.left - padX && e.clientX <= r.right + padX && e.clientY >= r.top - padY && e.clientY <= r.bottom + padY) {
            return true;
          }
        }
      }
      return false;
    };
    const syncSidebarSizeGuard = () => {
      const tooSmall = isWindowTooSmallForSidebar();
      document.body.classList.toggle("sidebar-disabled-small", tooSmall);
      if (tooSmall) {
        clearTimeout(revealTimer);
        revealTimer = null;
        clearTimeout(hideTimer);
        hideTimer = null;
        hideTip();
        document.body.classList.remove("latency-rail-hot");
        islandSprings.reveal.target = 0;
        kickIslandPhysics();
      }
      return tooSmall;
    };
    syncSidebarSizeGuard();
    window.addEventListener("resize", syncSidebarSizeGuard, { passive: true });
    const reveal = () => {
      if (Settings.get("showQuickControls", "1") === "0") return;
      if (isWindowTooSmallForSidebar()) return;
      clearTimeout(hideTimer);
      hideTimer = null;
      clearTimeout(revealTimer);
      revealTimer = null;
      document.body.classList.add("latency-rail-hot");
      islandSprings.reveal.target = 1;
      kickIslandPhysics();
      if (window.ProfileManager && typeof window.ProfileManager.renderSidebar === "function") {
        window.ProfileManager.renderSidebar();
      }
    };
    const conceal = () => {
      clearTimeout(revealTimer);
      revealTimer = null;
      hideTip();
      const qpPopup = document.getElementById("quick-profile-popup");
      const islandInp = document.getElementById("island-input-new-profile");
      const typingInIsland = islandInp && document.activeElement === islandInp;
      if (window.sidebarPinned || isDraggingSlider || isHoldingStep || typingInIsland || qpPopup && !qpPopup.hidden) return;
      clearTimeout(hideTimer);
      hideTimer = setTimeout(() => {
        const pop = document.getElementById("quick-profile-popup");
        const inp = document.getElementById("island-input-new-profile");
        const typing = inp && document.activeElement === inp;
        if (window.sidebarPinned || isDraggingSlider || isHoldingStep || typing || pop && !pop.hidden) return;
        document.body.classList.remove("latency-rail-hot");
        islandSprings.reveal.target = 0;
        kickIslandPhysics();
        hideTimer = null;
      }, 280);
    };
    const pointerAtEdge = (e) => {
      if (!e || miniMode || document.body.classList.contains("resizing") || document.body.classList.contains("settings-open")) return false;
      if (Settings.get("showQuickControls", "1") === "0") return false;
      if (isWindowTooSmallForSidebar() || isInWindowControlsZone(e)) return false;
      const atEdgeX = e.clientX >= window.innerWidth - 12;
      if (!atEdgeX) return false;
      const rect = rail ? rail.getBoundingClientRect() : null;
      const pad = 20;
      const topBound = Math.max(64, rect && rect.height > 0 ? rect.top - pad : window.innerHeight * 0.5 - 160);
      const bottomBound = Math.min(window.innerHeight - 22, rect && rect.height > 0 ? rect.bottom + pad : window.innerHeight * 0.5 + 160);
      return e.clientY >= topBound && e.clientY <= bottomBound;
    };
    window._pointerAtEdge = pointerAtEdge;
    const isNearRail = (e) => {
      if (!e || Settings.get("showQuickControls", "1") === "0" || isWindowTooSmallForSidebar()) return false;
      const rect = rail ? rail.getBoundingClientRect() : null;
      const pad = 20;
      const topBound = Math.max(64, rect && rect.height > 0 ? rect.top - pad : window.innerHeight * 0.5 - 160);
      const bottomBound = Math.min(window.innerHeight - 22, rect && rect.height > 0 ? rect.bottom + pad : window.innerHeight * 0.5 + 160);
      const fallbackWidth = window.islandExpanded ? 350 : 92;
      const leftBound = rect && rect.left > 0 ? Math.min(rect.left - pad, window.innerWidth - fallbackWidth) : window.innerWidth - fallbackWidth;
      return e.clientX >= leftBound && e.clientY >= topBound && e.clientY <= bottomBound;
    };
    window.addEventListener("mousemove", (e) => {
      if (isWindowTooSmallForSidebar()) {
        if (revealTimer) {
          clearTimeout(revealTimer);
          revealTimer = null;
        }
        return;
      }
      const isOpen = document.body.classList.contains("latency-rail-hot");
      const isHoveringRail = rail && typeof rail.matches === "function" ? rail.matches(":hover") : false;
      if (isOpen) {
        if (isHoveringRail || isNearRail(e) || pointerAtEdge(e) || isDraggingSlider || isHoldingStep) {
          clearTimeout(hideTimer);
          hideTimer = null;
        } else {
          conceal();
        }
      } else {
        if (isInWindowControlsZone(e)) {
          if (revealTimer) {
            clearTimeout(revealTimer);
            revealTimer = null;
          }
          return;
        }
        if (pointerAtEdge(e)) {
          if (!revealTimer) {
            revealTimer = setTimeout(reveal, 60);
          }
        } else {
          if (revealTimer) {
            clearTimeout(revealTimer);
            revealTimer = null;
          }
        }
      }
    }, { passive: true });
    rail.addEventListener("mouseenter", reveal);
    rail.addEventListener("mouseleave", (e) => {
      if (window.sidebarPinned || isDraggingSlider || isHoldingStep) return;
      if (e && (isNearRail(e) || pointerAtEdge(e))) return;
      conceal();
    });
    document.addEventListener("mouseleave", () => {
      if (!window.sidebarPinned && !isDraggingSlider && !isHoldingStep) {
        conceal();
      }
    });
    window.addEventListener("blur", () => {
      if (isDraggingSlider) {
        isDraggingSlider = false;
        const sl = document.getElementById("latency-slider");
        if (sl) sl.classList.remove("dragging");
      }
      if (isHoldingStep) {
        isHoldingStep = false;
      }
      hideTip();
      if (!window.sidebarPinned) {
        clearTimeout(revealTimer);
        revealTimer = null;
        document.body.classList.remove("latency-rail-hot");
        islandSprings.reveal.target = 0;
        kickIslandPhysics();
      }
    });
    window.revealSidebar = reveal;
    window.concealSidebar = () => {
      window.sidebarPinned = false;
      rail.classList.remove("pinned");
      const btn = document.getElementById("sidebar-btn-pin");
      if (btn) btn.classList.remove("active");
      document.body.classList.remove("latency-rail-hot");
      islandSprings.reveal.target = 0;
      kickIslandPhysics();
      hideTip();
    };
    window.toggleSidebarPin = () => {
      if (Settings.get("showQuickControls", "1") === "0") return;
      window.sidebarPinned = !window.sidebarPinned;
      rail.classList.toggle("pinned", window.sidebarPinned);
      const btn = document.getElementById("sidebar-btn-pin");
      if (btn) btn.classList.toggle("active", window.sidebarPinned);
      if (window.sidebarPinned) {
        reveal();
        if (window.showProfileToast) window.showProfileToast("Sidebar pinned open");
      } else {
        if (window.showProfileToast) window.showProfileToast("Sidebar unpinned");
      }
      if (window.ProfileManager && typeof window.ProfileManager.renderSidebar === "function") {
        window.ProfileManager.renderSidebar();
      }
    };
    const minus = document.getElementById("latency-rail-minus");
    const plus = document.getElementById("latency-rail-plus");
    const bindHold = (el, delta) => {
      if (!el) return;
      let repeat = null;
      let lastPointerAt = -Infinity;
      const stop = () => {
        if (repeat !== null) {
          clearTimeout(repeat);
          repeat = null;
        }
        if (isHoldingStep) {
          isHoldingStep = false;
          if (!rail.matches(":hover") && !window.sidebarPinned) {
            conceal();
          }
        }
      };
      const start = (e) => {
        if (e && e.type === "pointerdown") {
          lastPointerAt = Date.now();
        } else if (e && e.type === "mousedown" && Date.now() - lastPointerAt < 500) {
          return;
        }
        if (e && e.pointerType === "mouse" && e.button !== 0) return;
        if (e && e.button && e.button !== 0) return;
        if (e && typeof e.preventDefault === "function") e.preventDefault();
        if (repeat !== null) {
          clearTimeout(repeat);
          repeat = null;
        }
        isHoldingStep = true;
        window.adjustLatency(delta);
        repeat = setTimeout(function tick2() {
          window.adjustLatency(delta);
          repeat = setTimeout(tick2, 90);
        }, 420);
      };
      el.addEventListener("pointerdown", start);
      if (typeof window.PointerEvent === "undefined") {
        el.addEventListener("mousedown", start);
      }
      el.addEventListener("click", (e) => {
        if (e && e.detail === 0) {
          if (typeof e.preventDefault === "function") e.preventDefault();
          window.adjustLatency(delta);
        }
      });
      el.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          window.adjustLatency(delta);
        }
      });
      ["pointerup", "pointercancel", "pointerleave", "mouseup", "mouseleave"].forEach((ev) => el.addEventListener(ev, stop));
      window.addEventListener("pointerup", stop);
      window.addEventListener("mouseup", stop);
      window.addEventListener("blur", stop);
    };
    bindHold(minus, -50);
    bindHold(plus, 50);
    const handleResetLatency = (e) => {
      if (e && typeof e.preventDefault === "function") {
        e.preventDefault();
        e.stopPropagation();
      }
      if (typeof window.resetLatencyToZero === "function") {
        window.resetLatencyToZero();
      } else if (latencyOffsetMs !== 0) {
        window.adjustLatency(-latencyOffsetMs);
      }
      const rst = document.getElementById("sidebar-btn-rst");
      if (rst) {
        rst.classList.remove("active");
        void rst.offsetWidth;
        rst.classList.add("active");
        setTimeout(() => rst.classList.remove("active"), 180);
      }
    };
    const rstBtn = document.getElementById("sidebar-btn-rst");
    if (rstBtn) rstBtn.addEventListener("click", handleResetLatency);
    const slider = document.getElementById("latency-slider");
    if (!slider) return;
    const LAT_MIN = -3e3, LAT_MAX = 3e3;
    const vTrack = slider.querySelector ? slider.querySelector(".latency-slider-track") : null;
    let vSheen = vTrack && vTrack.querySelector ? vTrack.querySelector(".latency-slider-sheen") : null;
    if (vTrack && !vSheen && typeof document.createElement === "function") {
      vSheen = document.createElement("div");
      vSheen.className = "latency-slider-sheen";
      vSheen.setAttribute("aria-hidden", "true");
      vTrack.appendChild(vSheen);
    }
    let _vSyncCur = (Math.max(LAT_MIN, Math.min(LAT_MAX, latencyOffsetMs)) - LAT_MIN) / (LAT_MAX - LAT_MIN);
    let _vSyncTarget = _vSyncCur;
    let _vSyncVel = 0;
    let _vSyncRaf = 0;
    let _vSyncLastTs = 0;
    let _prevVDetent = latencyOffsetMs === 0;
    const paintVerticalSyncBar = (frac) => {
      const h = slider.clientHeight || 98;
      if (!h) return;
      const p = Math.max(0, Math.min(1, frac));
      const thumbY = (1 - p) * h;
      const zeroY = h / 2;
      const top = Math.min(thumbY, zeroY);
      const height = Math.max(2, Math.abs(zeroY - thumbY));
      const fill = document.getElementById("latency-slider-fill");
      const thumb = document.getElementById("latency-slider-thumb");
      if (fill) {
        fill.style.top = top + "px";
        fill.style.height = height + "px";
      }
      if (thumb) {
        thumb.style.top = thumbY + "px";
      }
      if (vSheen && vSheen.style) {
        const speed = Math.min(1, Math.abs(_vSyncVel) * 1.4);
        const lag = Math.max(-16, Math.min(16, _vSyncVel * 5.5));
        const stretch = 0.55 + speed * 0.8;
        vSheen.style.transform = `translate3d(0, ${(thumbY + lag).toFixed(2)}px, 0) scaleY(${stretch.toFixed(3)})`;
        vSheen.style.opacity = isDraggingSlider ? (0.14 + speed * 0.48).toFixed(3) : (speed * 0.6).toFixed(3);
      }
    };
    const vSyncTick = (ts) => {
      _vSyncRaf = 0;
      const minInterval = typeof animFpsMode !== "undefined" && animFpsMode > 0 ? 1e3 / animFpsMode - 1.5 : 0;
      if (minInterval > 0 && _vSyncLastTs && ts - _vSyncLastTs < minInterval) {
        _vSyncRaf = window.requestAnimationFrame(vSyncTick);
        return;
      }
      const dt = Math.min(0.05, _vSyncLastTs ? (ts - _vSyncLastTs) / 1e3 : 0.016);
      _vSyncLastTs = ts;
      const k = isDraggingSlider ? 420 : 250;
      const c = isDraggingSlider ? 38 : 28;
      _vSyncVel += ((_vSyncTarget - _vSyncCur) * k - _vSyncVel * c) * dt;
      _vSyncCur += _vSyncVel * dt;
      if (Math.abs(_vSyncTarget - _vSyncCur) < 8e-4 && Math.abs(_vSyncVel) < 5e-3) {
        _vSyncCur = _vSyncTarget;
        _vSyncVel = 0;
        _vSyncLastTs = 0;
        paintVerticalSyncBar(_vSyncCur);
        return;
      }
      paintVerticalSyncBar(_vSyncCur);
      _vSyncRaf = window.requestAnimationFrame(vSyncTick);
    };
    const kickVerticalSyncBar = () => {
      if (!supportsRaf || prefersReducedMotion2()) {
        _vSyncCur = _vSyncTarget;
        _vSyncVel = 0;
        paintVerticalSyncBar(_vSyncCur);
        return;
      }
      if (!_vSyncRaf) {
        _vSyncLastTs = 0;
        _vSyncRaf = window.requestAnimationFrame(vSyncTick);
      }
    };
    window.renderLatencySlider = function() {
      const clampedLat = Math.max(LAT_MIN, Math.min(LAT_MAX, latencyOffsetMs));
      const txt = `${clampedLat > 0 ? "+" : ""}${clampedLat}ms`;
      const isZero = clampedLat === 0;
      const valEl2 = document.getElementById("latency-rail-value");
      if (valEl2) {
        valEl2.textContent = txt;
      }
      const compactEl = document.getElementById("island-sync-readout");
      if (compactEl) {
        const nextCompact = formatIslandSync(clampedLat);
        const changed = compactEl.textContent !== nextCompact;
        compactEl.textContent = nextCompact;
        compactEl.classList.toggle("is-zero", isZero);
        compactEl.classList.toggle("is-positive", clampedLat > 0);
        compactEl.classList.toggle("is-negative", clampedLat < 0);
        compactEl.title = isZero ? "Synced (0ms)" : `${txt} — click to reset to 0ms`;
        if (changed && !isDraggingSlider) pulseIslandReadout();
      }
      const rstBtnEl = document.getElementById("sidebar-btn-rst");
      if (rstBtnEl) {
        rstBtnEl.classList.toggle("is-zero", isZero);
        rstBtnEl.classList.toggle("is-nonzero", !isZero);
      }
      const zeroChip = document.getElementById("island-btn-sync-zero");
      if (zeroChip) {
        zeroChip.classList.toggle("is-nonzero", !isZero);
        zeroChip.textContent = isZero ? "0ms" : txt;
      }
      const footSync = document.getElementById("island-foot-sync");
      if (footSync) {
        footSync.textContent = isZero ? "Synced" : txt;
      }
      if (isZero && !_prevVDetent && !prefersReducedMotion2()) {
        slider.classList.remove("is-detent-wave");
        void slider.offsetWidth;
        slider.classList.add("is-detent-wave");
        clearTimeout(slider._waveTimer);
        slider._waveTimer = setTimeout(() => slider.classList.remove("is-detent-wave"), 560);
      }
      _prevVDetent = isZero;
      _vSyncTarget = (clampedLat - LAT_MIN) / (LAT_MAX - LAT_MIN);
      kickVerticalSyncBar();
      slider.classList.toggle("zero", Math.abs(clampedLat) < 25);
      slider.classList.toggle("is-negative", clampedLat < -25);
      slider.setAttribute("aria-valuenow", clampedLat);
      slider.setAttribute("aria-valuetext", txt);
    };
    const setFromEvent = (e) => {
      const rect = slider.getBoundingClientRect();
      const frac = Math.max(0, Math.min(1, 1 - (e.clientY - rect.top) / Math.max(1, rect.height)));
      let rawTarget = LAT_MIN + frac * (LAT_MAX - LAT_MIN);
      let target = Math.round(rawTarget / 10) * 10;
      if (Math.abs(target) <= 35) target = 0;
      const clamped = Math.max(LAT_MIN, Math.min(LAT_MAX, target));
      if (clamped !== latencyOffsetMs) {
        window.adjustLatency(clamped - latencyOffsetMs);
      }
    };
    const onDragMove = (e) => {
      if (!isDraggingSlider) return;
      e.preventDefault();
      setFromEvent(e);
    };
    const onDragEnd = (e) => {
      if (!isDraggingSlider) return;
      isDraggingSlider = false;
      slider.classList.remove("dragging");
      if (e && e.pointerId !== void 0 && slider.releasePointerCapture) {
        try {
          slider.releasePointerCapture(e.pointerId);
        } catch (_) {
        }
      }
      window.removeEventListener("pointermove", onDragMove);
      window.removeEventListener("pointerup", onDragEnd);
      window.removeEventListener("pointercancel", onDragEnd);
      window.removeEventListener("mousemove", onDragMove);
      window.removeEventListener("mouseup", onDragEnd);
      slider.removeEventListener("pointermove", onDragMove);
      slider.removeEventListener("pointerup", onDragEnd);
      slider.removeEventListener("pointercancel", onDragEnd);
      slider.removeEventListener("lostpointercapture", onDragEnd);
      updateLatencyUI();
      if (!rail.matches(":hover") && !pointerAtEdge(e) && !window.sidebarPinned) {
        conceal();
      }
    };
    const onDragStart = (e) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      if (e.button && e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      isDraggingSlider = true;
      slider.classList.add("dragging");
      if (e.pointerId !== void 0 && slider.setPointerCapture) {
        try {
          slider.setPointerCapture(e.pointerId);
        } catch (_) {
        }
      }
      setFromEvent(e);
      window.addEventListener("pointermove", onDragMove);
      window.addEventListener("pointerup", onDragEnd);
      window.addEventListener("pointercancel", onDragEnd);
      window.addEventListener("mousemove", onDragMove);
      window.addEventListener("mouseup", onDragEnd);
      slider.addEventListener("pointermove", onDragMove);
      slider.addEventListener("pointerup", onDragEnd);
      slider.addEventListener("pointercancel", onDragEnd);
      slider.addEventListener("lostpointercapture", onDragEnd);
    };
    slider.addEventListener("pointerdown", onDragStart);
    slider.addEventListener("mousedown", onDragStart);
    const sliderCol = slider.closest(".sidebar-sync-slider-col");
    if (sliderCol) {
      sliderCol.addEventListener("pointerdown", onDragStart);
      sliderCol.addEventListener("mousedown", onDragStart);
    }
    slider.addEventListener("wheel", (e) => {
      e.preventDefault();
      const delta = e.deltaY < 0 ? 50 : -50;
      window.adjustLatency(delta);
    }, { passive: false });
    slider.addEventListener("keydown", (e) => {
      if (e.key === "ArrowUp" || e.key === "ArrowRight") {
        e.preventDefault();
        window.adjustLatency(50);
      } else if (e.key === "ArrowDown" || e.key === "ArrowLeft") {
        e.preventDefault();
        window.adjustLatency(-50);
      } else if (e.key === "PageUp") {
        e.preventDefault();
        window.adjustLatency(200);
      } else if (e.key === "PageDown") {
        e.preventDefault();
        window.adjustLatency(-200);
      } else if (e.key === "Home" || e.key === "End" || e.key === "0") {
        e.preventDefault();
        handleResetLatency(e);
      }
    });
    slider.addEventListener("dblclick", handleResetLatency);
    const valEl = document.getElementById("latency-rail-value");
    if (valEl) {
      valEl.addEventListener("dblclick", handleResetLatency);
      valEl.style.cursor = "pointer";
      valEl.title = "Double-click to reset sync to 0ms";
    }
    window.renderLatencySlider();
    paintIslandPhysics();
    window.addEventListener("resize", () => {
      window.renderLatencySlider();
      paintIslandPhysics();
      if (typeof window.updateSidebarFloatingTip === "function") {
        window.updateSidebarFloatingTip();
      }
    });
  }
  initLatencyRail();
  function initModalLatencyFader() {
    const fader = document.getElementById("modal-latency-fader");
    const track = document.getElementById("modal-fader-track");
    const knob = document.getElementById("modal-fader-knob");
    const fill = document.getElementById("modal-fader-fill");
    const channel = document.getElementById("sp-latency-channel");
    if (!fader || !track || !knob) return;
    const LAT_MIN = -3e3, LAT_MAX = 3e3;
    let isDragging = false;
    const isFaderHorizontal = () => true;
    const syncDockInput = document.getElementById("sync-dock-input");
    if (syncDockInput && !syncDockInput.dataset.bound) {
      syncDockInput.dataset.bound = "1";
      const commitDockInput = () => {
        const raw = syncDockInput.value.trim().replace(/ms$/i, "");
        const parsed = Number(raw);
        if (raw === "" || Number.isNaN(parsed) || !Number.isFinite(parsed)) {
          syncDockInput.value = String(latencyOffsetMs);
          flashOptionFeedback(channel || syncDockInput, "damage");
          return;
        }
        const clamped = Math.max(LAT_MIN, Math.min(LAT_MAX, Math.round(parsed)));
        if (clamped !== parsed) {
          flashOptionFeedback(channel || syncDockInput, "damage");
        } else {
          flashOptionFeedback(channel || syncDockInput, "heal");
        }
        if (clamped !== latencyOffsetMs) window.adjustLatency(clamped - latencyOffsetMs);
        syncDockInput.value = String(clamped);
      };
      syncDockInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          commitDockInput();
          syncDockInput.blur();
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          syncDockInput.value = String(latencyOffsetMs);
          syncDockInput.blur();
        }
      });
      syncDockInput.addEventListener("blur", () => {
        if (syncDockInput.dataset.dirty === "1") {
          syncDockInput.dataset.dirty = "";
          commitDockInput();
        } else {
          syncDockInput.value = String(latencyOffsetMs);
        }
      });
      syncDockInput.addEventListener("input", () => {
        syncDockInput.dataset.dirty = "1";
      });
      syncDockInput.addEventListener("focus", () => {
        syncDockInput.select();
      });
    }
    let syncSheen = track.querySelector(".sp-fader-sheen");
    if (!syncSheen) {
      syncSheen = document.createElement("div");
      syncSheen.className = "sp-fader-sheen";
      syncSheen.setAttribute("aria-hidden", "true");
      track.appendChild(syncSheen);
    }
    let _syncCur = (Math.max(LAT_MIN, Math.min(LAT_MAX, latencyOffsetMs)) - LAT_MIN) / (LAT_MAX - LAT_MIN);
    let _syncTarget = _syncCur;
    let _syncVel = 0;
    let _syncRaf = 0;
    let _syncLastTs = 0;
    const paintSyncBar = (frac) => {
      const w = track.clientWidth || 240;
      const p = Math.max(0, Math.min(1, frac));
      const px = p * w;
      if (fill) {
        const startFrac = Math.min(p, 0.5);
        const spanFrac = Math.max(0, Math.abs(p - 0.5));
        fill.style.transform = `translate3d(${(startFrac * 100).toFixed(3)}%, 0, 0) scaleX(${spanFrac.toFixed(4)})`;
      }
      if (knob) {
        const scale = isDragging ? 1.2 : 1;
        knob.style.transform = `translate3d(${px.toFixed(2)}px, -50%, 0) scale(${scale})`;
      }
      if (syncSheen) {
        const speed = Math.min(1, Math.abs(_syncVel) * 1.4);
        const lag = Math.max(-16, Math.min(16, -_syncVel * 5.5));
        const stretch = 0.55 + speed * 0.8;
        syncSheen.style.transform = `translate3d(${(px + lag).toFixed(2)}px, 0, 0) scaleX(${stretch.toFixed(3)})`;
        syncSheen.style.opacity = isDragging ? (0.14 + speed * 0.48).toFixed(3) : (speed * 0.6).toFixed(3);
      }
    };
    const syncTick = (ts) => {
      _syncRaf = 0;
      const minInterval = animFpsMode > 0 ? 1e3 / animFpsMode - 1.5 : 0;
      if (minInterval > 0 && _syncLastTs && ts - _syncLastTs < minInterval) {
        _syncRaf = requestAnimationFrame(syncTick);
        return;
      }
      const dt = Math.min(0.05, _syncLastTs ? (ts - _syncLastTs) / 1e3 : 0.016);
      _syncLastTs = ts;
      const k = isDragging ? 420 : 250;
      const c = isDragging ? 38 : 28;
      _syncVel += ((_syncTarget - _syncCur) * k - _syncVel * c) * dt;
      _syncCur += _syncVel * dt;
      if (Math.abs(_syncTarget - _syncCur) < 8e-4 && Math.abs(_syncVel) < 5e-3) {
        _syncCur = _syncTarget;
        _syncVel = 0;
        _syncLastTs = 0;
        paintSyncBar(_syncCur);
        return;
      }
      paintSyncBar(_syncCur);
      _syncRaf = requestAnimationFrame(syncTick);
    };
    const kickSyncBar = () => {
      if (document.documentElement.classList.contains("reduce-motion")) {
        _syncCur = _syncTarget;
        _syncVel = 0;
        paintSyncBar(_syncCur);
        return;
      }
      if (!_syncRaf) _syncRaf = requestAnimationFrame(syncTick);
    };
    let _prevDetent = latencyOffsetMs === 0;
    window.renderModalLatencyFader = function() {
      const clampedLat = Math.max(LAT_MIN, Math.min(LAT_MAX, latencyOffsetMs));
      const frac = (clampedLat - LAT_MIN) / (LAT_MAX - LAT_MIN);
      const isDetent = Math.abs(clampedLat) === 0;
      fader.setAttribute("aria-valuenow", clampedLat);
      fader.setAttribute("aria-valuetext", `${clampedLat > 0 ? "+" : ""}${clampedLat}ms`);
      fader.classList.toggle("detent-zero", isDetent);
      if (channel) {
        channel.classList.toggle("detent-zero", isDetent);
        channel.classList.toggle("is-positive", clampedLat > 0);
        channel.classList.toggle("is-negative", clampedLat < 0);
      }
      if (isDetent && !_prevDetent && track) {
        track.classList.remove("is-detent-wave");
        void track.offsetWidth;
        track.classList.add("is-detent-wave");
        clearTimeout(track._waveTimer);
        track._waveTimer = setTimeout(() => track.classList.remove("is-detent-wave"), 560);
      }
      _prevDetent = isDetent;
      const displayTag = document.getElementById("latency-display");
      if (displayTag) displayTag.textContent = `${clampedLat > 0 ? "+" : ""}${clampedLat}ms`;
      if (syncDockInput && document.activeElement !== syncDockInput) {
        syncDockInput.value = clampedLat > 0 ? `+${clampedLat}` : String(clampedLat);
      }
      const detentTag = document.getElementById("sp-detent-indicator");
      if (detentTag) {
        detentTag.classList.toggle("active", isDetent);
        const txt = detentTag.querySelector(".sp-detent-text");
        if (txt) txt.textContent = isDetent ? "0ms DETENT" : clampedLat > 0 ? `+${clampedLat}ms` : `${clampedLat}ms`;
      }
      _syncTarget = frac;
      kickSyncBar();
    };
    if (window.ResizeObserver) {
      new ResizeObserver(() => paintSyncBar(_syncCur)).observe(track);
    }
    const setFromPointer = (e) => {
      const isHorizontal = isFaderHorizontal();
      const rect = track.getBoundingClientRect();
      let frac = 0.5;
      if (isHorizontal) {
        frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
      } else {
        frac = Math.max(0, Math.min(1, 1 - (e.clientY - rect.top) / Math.max(1, rect.height)));
      }
      const rawTarget = LAT_MIN + frac * (LAT_MAX - LAT_MIN);
      let target = Math.round(rawTarget / 10) * 10;
      if (Math.abs(target) <= 35) {
        target = 0;
        knob.classList.add("snapping");
        if (fill) fill.classList.add("snapping");
      } else {
        knob.classList.remove("snapping");
        if (fill) fill.classList.remove("snapping");
      }
      const clamped = Math.max(LAT_MIN, Math.min(LAT_MAX, target));
      if (clamped !== latencyOffsetMs) {
        window.adjustLatency(clamped - latencyOffsetMs);
      }
    };
    const onPointerMove = (e) => {
      if (!isDragging) return;
      e.preventDefault();
      setFromPointer(e);
    };
    const onPointerEnd = (e) => {
      if (!isDragging) return;
      isDragging = false;
      fader.classList.remove("dragging");
      knob.classList.remove("snapping");
      if (fill) fill.classList.remove("snapping");
      if (e && e.pointerId !== void 0) {
        try {
          fader.releasePointerCapture(e.pointerId);
        } catch (_) {
        }
      }
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerEnd);
      window.removeEventListener("pointercancel", onPointerEnd);
      window.removeEventListener("mousemove", onPointerMove);
      window.removeEventListener("mouseup", onPointerEnd);
      updateLatencyUI();
    };
    const onPointerStart = (e) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      if (e.button && e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      try {
        fader.focus({ preventScroll: true });
      } catch (_) {
      }
      isDragging = true;
      fader.classList.add("dragging");
      if (e.pointerId !== void 0) {
        try {
          fader.setPointerCapture(e.pointerId);
        } catch (_) {
        }
      }
      setFromPointer(e);
      if (e.pointerId !== void 0) {
        window.addEventListener("pointermove", onPointerMove);
        window.addEventListener("pointerup", onPointerEnd);
        window.addEventListener("pointercancel", onPointerEnd);
      } else {
        window.addEventListener("mousemove", onPointerMove);
        window.addEventListener("mouseup", onPointerEnd);
      }
    };
    if (window.PointerEvent) {
      fader.addEventListener("pointerdown", onPointerStart);
      fader.addEventListener("lostpointercapture", onPointerEnd);
    } else {
      fader.addEventListener("mousedown", onPointerStart);
    }
    fader.addEventListener("wheel", (e) => {
      e.preventDefault();
      let dir = 0;
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        dir = e.deltaX > 0 ? 1 : -1;
      } else if (e.deltaY !== 0) {
        dir = e.deltaY < 0 ? 1 : -1;
      }
      if (dir === 0) return;
      const delta = (e.shiftKey ? 10 : 50) * dir;
      window.adjustLatency(delta);
    }, { passive: false });
    fader.addEventListener("keydown", (e) => {
      const step = e.shiftKey ? 10 : 50;
      if (e.key === "ArrowUp" || e.key === "ArrowRight" || e.key === "+" || e.key === "=") {
        e.preventDefault();
        window.adjustLatency(step);
      } else if (e.key === "ArrowDown" || e.key === "ArrowLeft" || e.key === "-" || e.key === "_") {
        e.preventDefault();
        window.adjustLatency(-step);
      } else if (e.key === "PageUp") {
        e.preventDefault();
        window.adjustLatency(200);
      } else if (e.key === "PageDown") {
        e.preventDefault();
        window.adjustLatency(-200);
      } else if (e.key === "Home" || e.key === "End" || e.key === "0") {
        e.preventDefault();
        resetLatencyToZero();
      }
    });
    fader.addEventListener("dblclick", (e) => {
      e.preventDefault();
      resetLatencyToZero();
    });
    const displayEl = document.getElementById("latency-display");
    if (displayEl) {
      displayEl.addEventListener("click", (e) => {
        e.preventDefault();
        resetLatencyToZero();
      });
      displayEl.addEventListener("dblclick", (e) => {
        e.preventDefault();
        resetLatencyToZero();
      });
      displayEl.style.cursor = "pointer";
      displayEl.title = "Click to reset to 0ms";
    }
    const detentIndicatorEl = document.getElementById("sp-detent-indicator");
    if (detentIndicatorEl) {
      detentIndicatorEl.addEventListener("click", (e) => {
        e.preventDefault();
        resetLatencyToZero();
      });
      detentIndicatorEl.style.cursor = "pointer";
      detentIndicatorEl.title = "Click to reset to 0ms";
    }
    window.renderModalLatencyFader();
    window.addEventListener("resize", () => {
      if (window.renderModalLatencyFader) window.renderModalLatencyFader();
    });
  }
  initModalLatencyFader();
  function initEditableSliderValues() {
    document.querySelectorAll(".sp-slider-card").forEach((card) => {
      const slider = card.querySelector('input[type="range"]');
      const badge = card.querySelector(".sp-slider-badge");
      if (!slider || !badge || badge.dataset.editableInit === "1") return;
      badge.dataset.editableInit = "1";
      const parseUnit = (text) => {
        const m = String(text || "").trim().match(/^[+-]?\d+(?:\.\d+)?(.*)$/);
        return m ? m[1] : "";
      };
      const parseNum = (text) => {
        const m = String(text || "").trim().match(/^[+-]?\d+(?:\.\d+)?/);
        return m ? parseFloat(m[0]) : NaN;
      };
      const min = parseFloat(slider.min);
      const max = parseFloat(slider.max);
      const step = parseFloat(slider.step) || 1;
      const initialUnit = parseUnit(badge.textContent);
      const isScaledPct = initialUnit.trim() === "%" && max <= 1 && min >= 0;
      const wrap = document.createElement("label");
      wrap.className = "sp-num-wrap";
      wrap.title = "Click to type a value";
      const input = document.createElement("input");
      input.type = "text";
      input.inputMode = "decimal";
      input.className = "sp-num-input";
      input.setAttribute("aria-label", (slider.getAttribute("aria-label") || "Value") + " numeric input");
      const unitSpan = document.createElement("span");
      unitSpan.className = "sp-num-unit";
      unitSpan.textContent = initialUnit;
      const syncRangeFill = () => {
        const val = parseFloat(slider.value);
        const pct = !Number.isNaN(val) && max > min ? (val - min) / (max - min) * 100 : 0;
        const clampedPct = Math.max(0, Math.min(100, pct));
        slider.style.setProperty("--range-pct", `${clampedPct}%`);
        if (slider._fancySync) slider._fancySync(clampedPct / 100);
      };
      const syncFromBadge = () => {
        syncRangeFill();
        if (document.activeElement === input) return;
        const txt = badge.textContent.trim();
        const num = parseNum(txt);
        if (txt.toLowerCase() === "off") {
          input.value = "0";
          unitSpan.textContent = initialUnit;
        } else if (!Number.isNaN(num)) {
          input.value = String(num);
          const u = parseUnit(txt);
          if (u) unitSpan.textContent = u;
        } else {
          input.value = txt;
        }
      };
      slider.addEventListener("input", syncRangeFill);
      slider.addEventListener("change", syncRangeFill);
      syncFromBadge();
      badge.classList.add("sr-only");
      wrap.appendChild(input);
      wrap.appendChild(unitSpan);
      badge.parentNode.insertBefore(wrap, badge.nextSibling);
      const observer = new MutationObserver(syncFromBadge);
      observer.observe(badge, { childList: true, characterData: true, subtree: true });
      const commit = () => {
        const raw = input.value.trim();
        const parsed = Number(raw);
        if (raw === "" || Number.isNaN(parsed) || !Number.isFinite(parsed)) {
          syncFromBadge();
          flashOptionFeedback(card, "damage");
          return;
        }
        let targetSliderVal = isScaledPct ? parsed / 100 : parsed;
        const outOfRange = targetSliderVal < min || targetSliderVal > max;
        targetSliderVal = Math.max(min, Math.min(max, targetSliderVal));
        const decimals = (String(step).split(".")[1] || "").length;
        targetSliderVal = Number((Math.round(targetSliderVal / step) * step).toFixed(decimals));
        slider.value = String(targetSliderVal);
        slider.dispatchEvent(new Event("input", { bubbles: true }));
        slider.dispatchEvent(new Event("change", { bubbles: true }));
        syncFromBadge();
        flashOptionFeedback(card, outOfRange ? "damage" : "heal");
      };
      input.addEventListener("focus", () => input.select());
      input.addEventListener("input", () => {
        input.dataset.dirty = "1";
      });
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          input.dataset.dirty = "";
          commit();
          input.blur();
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          input.dataset.dirty = "";
          syncFromBadge();
          input.blur();
        }
      });
      input.addEventListener("blur", () => {
        if (input.dataset.dirty === "1") {
          input.dataset.dirty = "";
          commit();
        } else {
          syncFromBadge();
        }
      });
    });
  }
  initEditableSliderValues();
  function initSettingsGroupIndicators() {
    const ROW_SEL = ".qp-row, .sp-slider-card, .font-dd-row, .source-mapping-row";
    const bindGroup = (group) => {
      if (!group || group.dataset.indicatorBound === "1") return;
      group.dataset.indicatorBound = "1";
      const ind = document.createElement("div");
      ind.className = "sp-group-indicator";
      ind.setAttribute("aria-hidden", "true");
      group.appendChild(ind);
      let y = 0, h = 24, w = 4, sx = 0.25;
      let vy = 0, vh = 0, vw = 0, vsx = 0;
      let ty = 0, th = 24, tw = 4, tsx = 0.25;
      let hasPlaced = false;
      let visible = false;
      let raf = 0;
      let lastTs = 0;
      const writeInd = () => {
        const stretch = Math.min(0.32, Math.abs(vy) / 2400);
        const drawW = Math.max(2.4, w * (1 - stretch));
        ind.style.width = `${drawW.toFixed(2)}px`;
        ind.style.height = `${Math.max(10, h).toFixed(2)}px`;
        ind.style.transform = `translate3d(0, ${y.toFixed(2)}px, 0) scaleX(${Math.max(0.05, sx).toFixed(3)})`;
      };
      const tick2 = (ts) => {
        raf = 0;
        const minInterval = animFpsMode > 0 ? 1e3 / animFpsMode - 1.5 : 0;
        if (minInterval > 0 && lastTs && ts - lastTs < minInterval) {
          raf = requestAnimationFrame(tick2);
          return;
        }
        const dt = Math.min(0.05, lastTs ? (ts - lastTs) / 1e3 : 0.016);
        lastTs = ts;
        const kPos = 190, cPos = 26;
        const kShape = 210, cShape = 24;
        vy += ((ty - y) * kPos - vy * cPos) * dt;
        vh += ((th - h) * kPos - vh * cPos) * dt;
        vw += ((tw - w) * kShape - vw * cShape) * dt;
        vsx += ((tsx - sx) * kShape - vsx * cShape) * dt;
        y += vy * dt;
        h += vh * dt;
        w += vw * dt;
        sx += vsx * dt;
        writeInd();
        const settled = Math.abs(ty - y) < 0.25 && Math.abs(vy) < 1 && Math.abs(th - h) < 0.25 && Math.abs(vh) < 1 && Math.abs(tw - w) < 0.05 && Math.abs(vw) < 0.5 && Math.abs(tsx - sx) < 0.01 && Math.abs(vsx) < 0.08;
        if (!settled) {
          raf = requestAnimationFrame(tick2);
        } else {
          y = ty;
          h = th;
          w = tw;
          sx = tsx;
          vy = 0;
          vh = 0;
          vw = 0;
          vsx = 0;
          lastTs = 0;
          writeInd();
          if (!visible) hasPlaced = false;
        }
      };
      const aimAt = (row, instant) => {
        if (!row || !group.contains(row) || group.classList.contains("collapsed")) return;
        if (row.closest(".sp-sub-card") && row.closest(".sp-sub-section[hidden]")) return;
        const gRect = group.getBoundingClientRect();
        const rRect = row.getBoundingClientRect();
        if (!rRect.height) return;
        const pad = 7;
        const nextY = rRect.top - gRect.top + pad;
        const nextH = Math.max(12, rRect.height - pad * 2);
        const nextW = nextH <= 36 ? 4.8 : 4;
        ty = nextY;
        th = nextH;
        tw = nextW;
        tsx = 1;
        if (instant || document.documentElement.classList.contains("reduce-motion")) {
          y = ty;
          h = th;
          w = tw;
          sx = 1;
          vy = 0;
          vh = 0;
          vw = 0;
          vsx = 0;
          hasPlaced = true;
          writeInd();
        } else if (!hasPlaced) {
          y = ty + nextH * 0.08;
          h = th * 0.72;
          w = 2.6;
          sx = 0.25;
          vy = 0;
          vh = 0;
          vw = 0;
          vsx = 0;
          hasPlaced = true;
          writeInd();
        }
        visible = true;
        ind.classList.add("is-visible");
        if (!raf) raf = requestAnimationFrame(tick2);
      };
      const hide = () => {
        visible = false;
        tsx = 0.2;
        tw = 2.6;
        ind.classList.remove("is-visible");
        if (document.documentElement.classList.contains("reduce-motion")) {
          sx = 0.2;
          hasPlaced = false;
          writeInd();
          return;
        }
        if (hasPlaced && !raf) raf = requestAnimationFrame(tick2);
      };
      group.addEventListener("pointerover", (e) => {
        if (e.target.closest(".sp-group-title")) {
          hide();
          return;
        }
        const row = e.target.closest(ROW_SEL);
        if (row && group.contains(row)) {
          const direct = row.closest(".sp-group > .qp-row, .sp-group > .sp-slider-card, .sp-group > .font-dd-row, .source-mapping-row") || row;
          aimAt(direct, false);
        }
      }, { passive: true });
      group.addEventListener("focusin", (e) => {
        const row = e.target.closest(ROW_SEL);
        if (row && group.contains(row)) aimAt(row, false);
      });
      group.addEventListener("pointerleave", hide);
      group.addEventListener("focusout", (e) => {
        if (!group.contains(e.relatedTarget)) hide();
      });
    };
    document.querySelectorAll("#qp-body .sp-group").forEach(bindGroup);
    const body = document.getElementById("qp-body");
    if (body) {
      new MutationObserver((muts) => {
        for (const m of muts) {
          m.addedNodes.forEach((n) => {
            if (n.nodeType === 1 && n.matches && n.matches(".sp-group")) bindGroup(n);
          });
        }
      }).observe(body, { childList: true });
    }
  }
  initSettingsGroupIndicators();
  function initFancySliders() {
    document.querySelectorAll('.sp-slider-card input[type="range"].sp-range-slider, .island-control input[type="range"].island-range').forEach((slider) => {
      if (slider.dataset.fancyInit === "1") return;
      slider.dataset.fancyInit = "1";
      const min = parseFloat(slider.min);
      const max = parseFloat(slider.max);
      const wrap = document.createElement("div");
      wrap.className = "sp-fancy-slider";
      const track = document.createElement("div");
      track.className = "sp-fancy-track";
      const fill = document.createElement("div");
      fill.className = "sp-fancy-fill";
      const sheen = document.createElement("div");
      sheen.className = "sp-fancy-sheen";
      track.appendChild(fill);
      track.appendChild(sheen);
      const thumb = document.createElement("div");
      thumb.className = "sp-fancy-thumb";
      slider.parentNode.insertBefore(wrap, slider);
      wrap.appendChild(slider);
      wrap.appendChild(track);
      wrap.appendChild(thumb);
      const getTarget = () => {
        const v = parseFloat(slider.value);
        return !Number.isNaN(v) && max > min ? Math.max(0, Math.min(1, (v - min) / (max - min))) : 0;
      };
      let cur = getTarget();
      let target = cur;
      let vel = 0;
      let dragging = false;
      let raf = 0;
      let lastTs = 0;
      let idleTimer = 0;
      const paint = (p) => {
        const w = track.clientWidth || wrap.clientWidth || 0;
        const clamped = Math.max(0, Math.min(1, p));
        fill.style.transform = `scaleX(${clamped.toFixed(4)})`;
        fill.style.setProperty("--slider-energy", clamped.toFixed(3));
        const scale = dragging ? 1.18 : 1;
        if (w > 0) {
          const px = clamped * w;
          thumb.style.transform = `translate3d(${px.toFixed(2)}px, -50%, 0) scale(${scale})`;
          const speed = Math.min(1, Math.abs(vel) * 1.4);
          const lag = Math.max(-18, Math.min(18, -vel * 6));
          const sheenStretch = 0.55 + speed * 0.85;
          sheen.style.transform = `translate3d(${(px + lag).toFixed(2)}px, 0, 0) scaleX(${sheenStretch.toFixed(3)})`;
          sheen.style.opacity = dragging ? (0.18 + speed * 0.52).toFixed(3) : (speed * 0.65).toFixed(3);
        } else {
          thumb.style.transform = `translate3d(0px, -50%, 0) scale(${scale})`;
          sheen.style.opacity = "0";
        }
      };
      const tick2 = (ts) => {
        raf = 0;
        const minInterval = animFpsMode > 0 ? 1e3 / animFpsMode - 1.5 : 0;
        if (minInterval > 0 && lastTs && ts - lastTs < minInterval) {
          raf = requestAnimationFrame(tick2);
          return;
        }
        const dt = Math.min(0.05, lastTs ? (ts - lastTs) / 1e3 : 0.016);
        lastTs = ts;
        const k = dragging ? 420 : 240;
        const c = dragging ? 38 : 28;
        vel += ((target - cur) * k - vel * c) * dt;
        cur += vel * dt;
        if (Math.abs(target - cur) < 8e-4 && Math.abs(vel) < 5e-3) {
          cur = target;
          vel = 0;
          lastTs = 0;
          paint(cur);
          return;
        }
        paint(cur);
        raf = requestAnimationFrame(tick2);
      };
      const kick = () => {
        if (document.documentElement.classList.contains("reduce-motion")) {
          cur = target;
          vel = 0;
          paint(cur);
          return;
        }
        if (!raf) raf = requestAnimationFrame(tick2);
      };
      const wakeActive = () => {
        wrap.classList.add("is-active");
        clearTimeout(idleTimer);
        if (!dragging) {
          idleTimer = setTimeout(() => wrap.classList.remove("is-active"), 480);
        }
      };
      slider._fancySync = (p) => {
        target = Math.max(0, Math.min(1, p));
        kick();
      };
      slider.addEventListener("pointerdown", () => {
        dragging = true;
        wrap.classList.add("is-active");
        clearTimeout(idleTimer);
        paint(cur);
      });
      const endDrag = () => {
        if (!dragging) return;
        dragging = false;
        idleTimer = setTimeout(() => wrap.classList.remove("is-active"), 360);
        kick();
      };
      window.addEventListener("pointerup", endDrag, { passive: true });
      window.addEventListener("pointercancel", endDrag, { passive: true });
      slider.addEventListener("input", () => {
        target = getTarget();
        wakeActive();
        kick();
      });
      slider.addEventListener("change", () => {
        target = getTarget();
        kick();
      });
      if (window.ResizeObserver) {
        new ResizeObserver(() => paint(cur)).observe(track);
      }
      paint(cur);
    });
  }
  initFancySliders();
  syncSettingsPanel();
  if (container) {
    container.addEventListener("wheel", () => {
      userScrolledRecently = true;
      scrollVelocity = 0;
      clearTimeout(userScrollTimer);
      userScrollTimer = setTimeout(() => {
        userScrolledRecently = false;
        wakeRenderLoop();
      }, 2400);
    }, { passive: true });
  }
  function togglePlayback() {
    if (window.pywebview && window.pywebview.api) {
      window.pywebview.api.toggle_playback();
    }
  }
  var toggleSimpMusicPlay = togglePlayback;
  function skipNext() {
    if (window.pywebview && window.pywebview.api && window.pywebview.api.skip_next) {
      window.pywebview.api.skip_next();
    }
  }
  function skipPrevious() {
    if (window.pywebview && window.pywebview.api && window.pywebview.api.skip_previous) {
      window.pywebview.api.skip_previous();
    }
  }
  function formatTime(ms) {
    const totalSec = Math.max(0, Math.floor(ms / 1e3));
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  function formatTimeShort(ms) {
    return formatTime(ms).replace(/^0/, "");
  }
  function updateTimer(ms) {
    const second = Math.max(0, Math.floor(ms / 1e3));
    if (second !== lastDisplayedSecond) {
      lastDisplayedSecond = second;
      updateArtProgress(ms);
      updateSideTransport(ms);
    }
  }
  function updateArtProgress(ms) {
    const second = Math.floor(ms / 1e3);
    const artFill = document.getElementById("art-progress-fill");
    if (artFill && sideTotalMs > 0 && second !== lastArtFillSecond) {
      lastArtFillSecond = second;
      const pct = Math.max(0, Math.min(100, ms / sideTotalMs * 100));
      artFill.style.width = pct.toFixed(2) + "%";
      const thumb = document.getElementById("art-thumb");
      if (thumb) thumb.style.left = pct.toFixed(2) + "%";
    }
    const artNowEl = document.getElementById("art-timer-display");
    if (artNowEl) artNowEl.textContent = formatTimeShort(ms);
  }
  var sideTotalMs = 0;
  var lastSideFillSecond = -1;
  var lastArtFillSecond = -1;
  var seekRollback = null;
  window.setTrackDuration = function(ms) {
    const known = typeof ms === "number" && isFinite(ms) && ms > 0;
    sideTotalMs = known ? ms : 0;
    const totalEl = document.getElementById("side-time-total");
    if (totalEl) totalEl.textContent = known ? formatTime(sideTotalMs).replace(/^0/, "") : "--:--";
    const artDurEl = document.getElementById("art-duration-display");
    if (artDurEl) artDurEl.textContent = known ? formatTimeShort(sideTotalMs) : "--:--";
    document.body.classList.toggle("duration-unknown", !known);
    lastSideFillSecond = -1;
    lastArtFillSecond = -1;
    if (!known) {
      const artFill = document.getElementById("art-progress-fill");
      if (artFill) artFill.style.width = "0%";
      const thumb = document.getElementById("art-thumb");
      if (thumb) thumb.style.left = "0%";
      const sideFill = document.getElementById("side-progress-fill");
      if (sideFill) sideFill.style.width = "0%";
    }
  };
  window.setTransportState = function(state) {
    transportState = state && typeof state === "object" ? state : null;
    if (window.ProfileManager && state) {
      window.ProfileManager.onSourceDetected(state.source, state);
    }
    renderDiagnostics();
  };
  window.transportResult = function(result) {
    const r = result && typeof result === "object" ? result : {};
    const action = r.action || "transport";
    const ok = r.ok !== false;
    const detail = r.detail || "";
    if (ok) {
      transportNotice = `${action}: accepted` + (r.verified === false ? " (unverified — player publishes no timeline)" : "");
    } else {
      transportNotice = `${action}: refused${detail ? " — " + detail : ""}`;
      console.warn("[transport] command failed:", action, detail);
    }
    if (ok && action === "seek") seekRollback = null;
    if (!ok && action === "seek" && seekRollback) {
      const back = seekRollback;
      seekRollback = null;
      playheadMs = back.ms;
      renderMs = back.ms;
      targetDriftMs = 0;
      anchorPosMs = back.ms;
      anchorWallMs = performance.now();
      lastUserSeekAt = -Infinity;
      lastDisplayedSecond = -1;
      lastSideFillSecond = -1;
      lastArtFillSecond = -1;
      resetAllLines();
      lastActiveSig = "";
      updateTimer(back.ms);
      renderProgress(playheadMs + latencyOffsetMs);
    }
    renderDiagnostics();
  };
  function transportSummary() {
    if (!transportState) return "—";
    const parts = [];
    if (transportState.timeline) parts.push("timeline live");
    else parts.push("no timeline from player");
    parts.push(transportState.duration ? "duration known" : "duration unknown");
    return parts.join(" · ");
  }
  function updateSideTransport(ms) {
    if (!document.body.classList.contains("layout-split")) return;
    const nowEl = document.getElementById("side-time-now");
    if (nowEl) nowEl.textContent = formatTime(ms).replace(/^0/, "");
    if (sideTotalMs > 0) {
      const fill = document.getElementById("side-progress-fill");
      if (fill) {
        const pct = Math.max(0, Math.min(100, ms / sideTotalMs * 100));
        const second = Math.floor(ms / 1e3);
        if (second !== lastSideFillSecond) {
          lastSideFillSecond = second;
          fill.style.width = pct.toFixed(2) + "%";
        }
      }
    }
  }
  function seekFromFraction(el, evt, vertical) {
    if (!el || sideTotalMs <= 0) return;
    const rect = el.getBoundingClientRect();
    const frac = vertical ? (rect.bottom - evt.clientY) / Math.max(1, rect.height) : (evt.clientX - rect.left) / Math.max(1, rect.width);
    applySeek(Math.max(0, Math.min(1, frac)) * sideTotalMs);
  }
  function applySeek(targetMs) {
    wakeRenderLoop();
    const artProgress = document.getElementById("art-progress");
    if (artProgress) {
      artProgress.classList.add("no-thumb-slide");
      setTimeout(() => artProgress.classList.remove("no-thumb-slide"), 80);
    }
    seekRollback = { ms: isPlaying ? predictedPlayhead() : playheadMs };
    playheadMs = targetMs;
    renderMs = targetMs;
    targetDriftMs = 0;
    anchorPosMs = targetMs;
    anchorWallMs = performance.now();
    glideUntilMs = 0;
    lastUserSeekAt = performance.now();
    userScrolledRecently = false;
    if (lineCascadeEngine) lineCascadeEngine.clearAll();
    resetAllLines();
    lastActiveSig = "";
    lastDisplayedSecond = -1;
    lastSideFillSecond = -1;
    lastArtFillSecond = -1;
    updateTimer(targetMs);
    renderProgress(playheadMs + latencyOffsetMs);
    if (window.pywebview && window.pywebview.api && window.pywebview.api.seek_position) {
      window.pywebview.api.seek_position(targetMs);
    }
  }
  function initSeekBars() {
    const attach = (el, vertical) => {
      if (!el) return;
      let dragging = false;
      const onMove = (e) => {
        if (!dragging) return;
        e.preventDefault();
        seekFromFraction(el, e, vertical);
      };
      const onUp = () => {
        if (!dragging) return;
        dragging = false;
        document.body.classList.remove("seeking");
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
      el.addEventListener("mousedown", (e) => {
        dragging = true;
        document.body.classList.add("seeking");
        seekFromFraction(el, e, vertical);
        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
      });
    };
    attach(document.getElementById("art-progress"), false);
    attach(document.querySelector(".side-progress-track"), false);
  }
  initSeekBars();
  function updateSpringScroll(deltaMs) {
    if (!container) return true;
    const isVerticalCol = typeof document !== "undefined" && document.documentElement.getAttribute("data-orientation") === "vertical-column";
    if (userScrolledRecently) {
      currentScrollY = isVerticalCol ? container.scrollLeft : container.scrollTop;
      scrollVelocity = 0;
      lastWrittenScrollTop = -1;
      lastWrittenScrollLeft = -1;
      if (lineCascadeEngine) lineCascadeEngine.clearAll();
      return false;
    }
    const inertiaMode = window.customization && typeof window.customization.get === "function" ? window.customization.get("lyrics.scroll_inertia_mode") || "springy" : "springy";
    if ((inertiaMode === "off" || reducedMotion) && lineCascadeEngine) {
      lineCascadeEngine.clearAll();
    }
    let k = SPRING_K;
    let d = SPRING_D;
    if (typeof window !== "undefined" && window.__paprikaModules && typeof window.__paprikaModules.resolveScrollPreset === "function") {
      const scrollPreset = window.__paprikaModules.resolveScrollPreset(inertiaMode);
      k = scrollPreset.k;
      d = scrollPreset.c;
    } else if (inertiaMode === "smooth") {
      k = 78;
      d = 17.66;
    } else if (inertiaMode === "subtle") {
      k = 115;
      d = 21.45;
    } else if (inertiaMode === "off") {
      k = 280;
      d = 33.47;
    }
    const clampedMs = Math.max(0.1, Math.min(deltaMs, 45));
    const steps = clampedMs > 16.67 ? Math.ceil(clampedMs / 16.67) : 1;
    const dt = clampedMs / 1e3 / steps;
    for (let i = 0; i < steps; i++) {
      const displacement = currentScrollY - targetScrollY;
      const springForce = -k * displacement;
      const dampingForce = -d * scrollVelocity;
      const acceleration = (springForce + dampingForce) / SPRING_M;
      scrollVelocity += acceleration * dt;
      currentScrollY += scrollVelocity * dt;
    }
    const finalDisplacement = currentScrollY - targetScrollY;
    const settled = Math.abs(finalDisplacement) < 0.25 && Math.abs(scrollVelocity) < 0.4;
    if (settled) {
      currentScrollY = targetScrollY;
      scrollVelocity = 0;
    }
    const nextScroll = Math.max(0, currentScrollY);
    if (isVerticalCol) {
      if (Math.abs(nextScroll - lastWrittenScrollLeft) > 0.05) {
        container.scrollLeft = nextScroll;
        lastWrittenScrollLeft = nextScroll;
      }
    } else {
      if (Math.abs(nextScroll - lastWrittenScrollTop) > 0.05) {
        container.scrollTop = nextScroll;
        lastWrittenScrollTop = nextScroll;
      }
    }
    return settled;
  }
  function scrollToActiveCluster(indices) {
    if (!indices || indices.length === 0 || !lyricDom || lyricDom.length === 0 || !container) return;
    const firstLine = lyricDom[indices[0]];
    const lastLine = lyricDom[indices[indices.length - 1]];
    if (!firstLine || !lastLine || !firstLine.element || !lastLine.element) return;
    const isVerticalCol = typeof document !== "undefined" && document.documentElement.getAttribute("data-orientation") === "vertical-column";
    if (isVerticalCol) {
      const clusterLeft = firstLine.element.offsetLeft;
      const clusterRight = lastLine.element.offsetLeft + (lastLine.element.offsetWidth || lastLine.element.clientWidth);
      const clusterCenterX = (clusterLeft + clusterRight) / 2;
      const rawTargetX = Math.max(0, clusterCenterX - container.clientWidth / 2);
      const maxScrollX = container.scrollWidth > 0 ? Math.max(0, container.scrollWidth - (container.clientWidth || 0)) : Infinity;
      targetScrollY = Math.min(rawTargetX, maxScrollX);
    } else {
      const lineHeight = firstLine.element.offsetHeight || firstLine.element.clientHeight || 0;
      const lineCenterY = firstLine.element.offsetTop + lineHeight * 0.5;
      const anchorY = container.clientHeight * 0.32;
      const rawActiveScale = window.customization && typeof window.customization.get === "function" ? Number(window.customization.get("lyrics.active_scale")) : NaN;
      const activeScale = Number.isFinite(rawActiveScale) && rawActiveScale >= 1 ? rawActiveScale : 1.08;
      const fadeTop = parseFloat(getComputedStyle(container).getPropertyValue("--lyrics-fade-top")) || 0;
      const scaleExpandTop = Math.max(0, activeScale - 1) * 0.5 * lineHeight;
      const safeTop = Math.min(
        fadeTop + 36 + scaleExpandTop + 4,
        Math.max(fadeTop + 8, container.clientHeight * 0.65)
      );
      const maxTopTargetY = firstLine.element.offsetTop - safeTop;
      const rawTargetY = Math.max(0, Math.min(lineCenterY - anchorY, maxTopTargetY));
      const maxScroll = container.scrollHeight > 0 ? Math.max(0, container.scrollHeight - (container.clientHeight || 0)) : Infinity;
      targetScrollY = Math.min(rawTargetY, maxScroll);
    }
    const primaryIdx = indices[0];
    if (primaryIdx !== activeScrollLineIdx) {
      const prevIdx = activeScrollLineIdx;
      activeScrollLineIdx = primaryIdx;
      if (!beatPlan && audioReactiveMode !== "audio-reactive" && isPlaying && !reducedMotion && sliderBeat > 0 && beatLevel > 0 && prevIdx >= 0) {
        const onsetNow = performance.now();
        if (onsetNow - lastLyricOnsetAt > 180) {
          lastLyricOnsetAt = onsetNow;
          triggerBeatTransient(0.38, false);
        }
      }
      if (lineCascadeEngine) {
        if (isVerticalCol) {
          lineCascadeEngine.clearAll();
        } else {
          const inertiaMode = window.customization && typeof window.customization.get === "function" ? window.customization.get("lyrics.scroll_inertia_mode") || "springy" : "springy";
          if (inertiaMode === "off" || reducedMotion || userScrolledRecently) {
            lineCascadeEngine.clearAll();
          } else {
            lineCascadeEngine.setScrollTarget(
              lyricDom,
              primaryIdx,
              prevIdx,
              targetScrollY,
              currentScrollY,
              { mode: inertiaMode, reducedMotion }
            );
          }
        }
      }
    }
    wakeRenderLoop();
  }
  function updateLineDepthOfField(activeIndices) {
    if (!lyricDom || lyricDom.length === 0) return;
    if (window.customizationModules && window.customizationModules.typography) {
      let activeEl = null;
      let activeRect = null;
      if (window.customizationModules.reactive && activeIndices) {
        const primaryIdx = Array.isArray(activeIndices) ? activeIndices[0] : activeIndices;
        if (primaryIdx !== void 0 && lyricDom[primaryIdx]) {
          activeEl = lyricDom[primaryIdx].element;
          if (activeEl && window.customizationModules.visuals && typeof activeEl.getBoundingClientRect === "function") {
            activeRect = activeEl.getBoundingClientRect();
          }
        }
      }
      if (window.customizationModules.typography.applyDepthOfField(lyricDom, activeIndices)) {
        if (activeEl && window.customizationModules.reactive) {
          window.customizationModules.reactive.setActiveLyricElement(activeEl);
          if (activeRect && activeRect.width > 0 && activeRect.height > 0 && window.customizationModules.visuals) {
            window.customizationModules.visuals.setActiveLyricPosition(activeRect.left + activeRect.width / 2, activeRect.top + activeRect.height / 2);
          }
        }
        return;
      }
    }
    const indices = Array.isArray(activeIndices) ? activeIndices : typeof activeIndices === "number" && activeIndices >= 0 ? [activeIndices] : [];
    for (let i = 0; i < lyricDom.length; i++) {
      const lDom = lyricDom[i];
      if (!lDom || !lDom.element) continue;
      const isActiveLine = indices.includes(i);
      lDom.element.classList.toggle("is-active", isActiveLine);
      lDom.element.tabIndex = isActiveLine ? 0 : -1;
      if (lDom.element.getAttribute("aria-live") !== (indices.includes(i) ? "polite" : null)) {
        if (indices.includes(i)) lDom.element.setAttribute("aria-live", "polite");
        else lDom.element.removeAttribute("aria-live");
      }
      let tier = "far";
      if (indices.length === 0) {
        tier = "idle";
      } else if (indices.includes(i)) {
        tier = "active";
      } else {
        let minDist = Infinity;
        for (let a = 0; a < indices.length; a++) {
          const d = Math.abs(i - indices[a]);
          if (d < minDist) minDist = d;
        }
        tier = minDist === 1 ? "near" : minDist === 2 ? "mid" : "far";
      }
      if (lDom.dofTier === tier) continue;
      lDom.dofTier = tier;
      if (tier === "idle") {
        lDom.element.style.filter = "none";
        lDom.element.style.opacity = "0.35";
        lDom.element.style.transform = "scale(0.965)";
        lDom.element.style.textShadow = "none";
      } else if (tier === "active") {
        lDom.element.style.filter = "none";
        lDom.element.style.opacity = "1";
        lDom.element.style.transform = "scale(1.025) translateX(2px)";
        lDom.element.style.textShadow = "none";
      } else if (tier === "near") {
        lDom.element.style.filter = reducedMotion ? "none" : "blur(1.0px)";
        lDom.element.style.opacity = "0.50";
        lDom.element.style.transform = "scale(0.985)";
        lDom.element.style.textShadow = "none";
      } else if (tier === "mid") {
        lDom.element.style.filter = reducedMotion ? "none" : "blur(2.0px)";
        lDom.element.style.opacity = "0.36";
        lDom.element.style.transform = "scale(0.97)";
        lDom.element.style.textShadow = "none";
      } else {
        lDom.element.style.filter = reducedMotion ? "none" : "blur(3.2px)";
        lDom.element.style.opacity = "0.24";
        lDom.element.style.transform = "scale(0.955)";
        lDom.element.style.textShadow = "none";
      }
    }
  }
  var lastFrameDeltaMs = 16.6;
  function tick() {
    if (typeof document !== "undefined" && document.hidden) {
      renderLoopActive = false;
      return;
    }
    const now = performance.now();
    const delta = now - lastTick;
    lastTick = now;
    lastFrameDeltaMs = delta;
    let springSettled = false;
    try {
      if (isPlaying) {
        let gliding = false;
        let landingGlide = false;
        if (_playbackClock) {
          _playbackClock.anchorPosMs = anchorPosMs;
          _playbackClock.anchorWallMs = anchorWallMs;
          _playbackClock.targetDriftMs = targetDriftMs;
          _playbackClock.glideUntilMs = glideUntilMs;
          const frame = _playbackClock.advanceFrame(delta, now);
          anchorPosMs = _playbackClock.anchorPosMs;
          anchorWallMs = _playbackClock.anchorWallMs;
          targetDriftMs = _playbackClock.targetDriftMs;
          glideUntilMs = _playbackClock.glideUntilMs;
          gliding = frame.gliding;
          landingGlide = frame.landingGlide;
          playheadMs = frame.playheadMs;
        } else {
          playheadMs = predictedPlayhead();
        }
        if (gliding || landingGlide) renderMs = playheadMs;
        else if (playheadMs > renderMs) renderMs = playheadMs;
        updateTimer(playheadMs);
        if (lyrics.length > 0) {
          renderProgress(renderMs + latencyOffsetMs);
        }
        if (window.audioDspClock) {
          const syncedMs = renderMs + latencyOffsetMs;
          window.audioDspClock.recordJitter(syncedMs, delta);
          window.audioDspClock.process(syncedMs, delta);
        }
      }
      springSettled = updateSpringScroll(delta);
      const syllableSpringsSettled = lyricSpringEngine ? lyricSpringEngine.step(delta) : true;
      const actualScrollY = lastWrittenScrollTop >= 0 ? lastWrittenScrollTop : currentScrollY;
      const lineCascadeSettled = lineCascadeEngine ? lineCascadeEngine.step(delta, actualScrollY) : true;
      const beatEnvSettled = updateBeatEnvelope(delta);
      const beatSpringSettled = updateBeatSprings(delta);
      if (window.customizationModules && window.customizationModules.reactive) {
        window.customizationModules.reactive.update(delta);
      }
      if (window.customizationModules && window.customizationModules.artwork) {
        window.customizationModules.artwork.update(delta, isPlaying);
      }
      if (window.airPipeline) window.airPipeline.updateAndRender(delta, now);
      const reactiveSettled = !(window.customizationModules && window.customizationModules.reactive) || window.customizationModules.reactive._allSettled;
      const custArtwork = window.customizationModules && window.customizationModules.artwork;
      const artworkSettled = !custArtwork || !custArtwork._homing && custArtwork.angularVel === 0;
      const _brStep = getBackdropRenderer();
      const meshSettled = _brStep ? _brStep.stepMesh(delta) : true;
      springSettled = springSettled && syllableSpringsSettled && lineCascadeSettled && beatSpringSettled && beatEnvSettled && reactiveSettled && artworkSettled && meshSettled;
    } catch (err) {
      reportRenderLoopError(err);
    }
    if (!isPlaying && springSettled) {
      renderLoopActive = false;
      return;
    }
    requestAnimationFrame(tick);
  }
  var renderLoopErrorLogged = "";
  function reportRenderLoopError(err) {
    const msg = err && (err.stack || err.message) || String(err);
    if (msg === renderLoopErrorLogged) return;
    renderLoopErrorLogged = msg;
    console.error("[paprika] render frame failed; the loop was kept alive:", err);
  }
  function wakeRenderLoop() {
    if (renderLoopActive) return;
    if (typeof document !== "undefined" && document.hidden) return;
    renderLoopActive = true;
    lastTick = performance.now();
    requestAnimationFrame(tick);
  }
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", () => {
      const hidden = Boolean(document.hidden);
      if (window.pywebview && window.pywebview.api && typeof window.pywebview.api.set_window_hidden === "function") {
        try {
          window.pywebview.api.set_window_hidden(hidden);
        } catch (_) {
        }
      }
      if (!hidden) wakeRenderLoop();
    });
  }
  renderLoopActive = true;
  requestAnimationFrame(tick);
  window.showLoading = function(title, artist) {
    wakeRenderLoop();
    const titleEl = document.getElementById("title");
    const artistEl = document.getElementById("artist");
    if (titleEl) titleEl.textContent = title;
    if (artistEl) artistEl.textContent = artist;
    const sideTitleEl = document.getElementById("side-title");
    if (sideTitleEl) sideTitleEl.textContent = title;
    const sideArtistEl = document.getElementById("side-artist");
    if (sideArtistEl) sideArtistEl.textContent = artist;
    glideUntilMs = 0;
    seekRollback = null;
    playheadMs = 0;
    renderMs = 0;
    targetDriftMs = 0;
    anchorPosMs = 0;
    anchorWallMs = performance.now();
    lyricLoadStartedAt = performance.now();
    lastDisplayedSecond = -1;
    lastSideFillSecond = -1;
    lastArtFillSecond = -1;
    updateTimer(0);
    activeLineIdx = -1;
    activeScrollLineIdx = -1;
    lastActiveSig = "";
    if (lyricSpringEngine) lyricSpringEngine.clearAll();
    if (lineCascadeEngine) lineCascadeEngine.clearAll();
    lastRenderEnd = 0;
    lastWrittenScrollTop = -1;
    lastWrittenScrollLeft = -1;
    cachedIntroDotsEl = null;
    cachedIntroDotsDisplay = "";
    lyrics = [];
    lyricDom = [];
    userScrolledRecently = false;
    scrollVelocity = 0;
    currentScrollY = 0;
    targetScrollY = 0;
    beatPlan = null;
    beatBpm = 0;
    stopBeatEngine();
    stopMomentEngine();
    if (window.customizationModules && window.customizationModules.stasis) {
      window.customizationModules.stasis.exitStasis();
    }
    hideGapIndicator();
    currentAttribution = null;
    renderCornerAttribution();
    renderCreditsInSettings();
    if (container) {
      container.scrollTop = 0;
      fadeOutView(() => {
        container.replaceChildren();
        const box = document.createElement("div");
        box.className = "loading-box";
        const spinner = document.createElement("div");
        spinner.className = "loading-spinner";
        const msg = document.createElement("div");
        msg.textContent = "Loading synchronized lyrics...";
        box.appendChild(spinner);
        box.appendChild(msg);
        container.appendChild(box);
        fadeInView();
      });
    }
  };
  var SPACELESS_SCRIPT = /[\u0E00-\u0E7F\u0E80-\u0EFF\u1000-\u109F\u1780-\u17FF\u3040-\u30FF\u31F0-\u31FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/;
  function splitWordSyllables(token) {
    const clean = token.replace(/[^a-zA-Z]/g, "");
    if (clean.length <= 3) {
      return SPACELESS_SCRIPT.test(token) ? Array.from(token) : [token];
    }
    const parts = [];
    const matches = [...token.matchAll(/[^aeiouy]*[aeiouy]+(?:[^aeiouy]+(?=$|[^aeiouy]))?/gi)];
    if (matches.length <= 1) return [token];
    let lastIdx = 0;
    for (let i = 0; i < matches.length - 1; i++) {
      const endIdx = matches[i].index + matches[i][0].length;
      parts.push(token.slice(lastIdx, endIdx));
      lastIdx = endIdx;
    }
    parts.push(token.slice(lastIdx));
    return parts.filter((p) => p.length > 0);
  }
  function prepareLineFallbackWords(line) {
    if (line.words && line.words.length > 0) {
      return line.words;
    }
    const rawTokens = (line.text || "").split(/\s+/).filter((t) => t.length > 0);
    const totalDuration = Math.max(1200, line.endTimeMs - line.startTimeMs);
    const weights = rawTokens.map((w) => {
      const vowels = (w.match(/[aeiouy]/gi) || []).length;
      return Math.max(1, w.length * 0.5 + vowels * 1.5);
    });
    const totalWeight = weights.reduce((a, b) => a + b, 0) || 1;
    let curStart = line.startTimeMs;
    const words = [];
    rawTokens.forEach((token, idx) => {
      const wordDuration = weights[idx] / totalWeight * totalDuration;
      const wordEnd = curStart + wordDuration;
      const subSyllables = splitWordSyllables(token);
      const subDuration = wordDuration / subSyllables.length;
      let sStart = curStart;
      const syllables = subSyllables.map((sText) => {
        const sEnd = sStart + subDuration;
        const sObj = {
          text: sText,
          startTimeMs: sStart,
          endTimeMs: sEnd,
          isExtended: subDuration >= 550
        };
        sStart = sEnd;
        return sObj;
      });
      words.push({
        startTimeMs: curStart,
        endTimeMs: wordEnd,
        text: token,
        syllables
      });
      curStart = wordEnd;
    });
    return words;
  }
  function setCharFill(sylDom, idx, frac) {
    const hc = sylDom.highlightChars[idx];
    if (!hc) return;
    const safe = Number.isFinite(frac) ? frac : 0;
    const f = Math.max(0, Math.min(1, safe));
    const fills = sylDom.charFills || (sylDom.charFills = []);
    const prev = fills[idx];
    if (f >= 1) {
      if (prev !== 1 || hc.classList.contains("letter-fill")) {
        hc.classList.remove("letter-fill");
        hc.style.removeProperty("--lfill");
        fills[idx] = 1;
      }
      return;
    }
    if (prev === void 0 || f === 0 && prev !== 0 || Math.abs(f - prev) >= 5e-3) {
      hc.classList.add("letter-fill");
      hc.style.setProperty("--lfill", `${(f * 100).toFixed(2)}%`);
      fills[idx] = f;
    }
  }
  function setWordPopOpacity(sylDom, opacity) {
    const he = sylDom && sylDom.highlightEl;
    if (!he || !he.style) return;
    const o = Math.max(0, Math.min(1, Number.isFinite(opacity) ? opacity : 0));
    const prev = sylDom.lastPopOpacity;
    if (prev === void 0 || (o === 0 || o === 1) && prev !== o || Math.abs(o - prev) >= 0.02) {
      he.style.opacity = o.toFixed(2);
      sylDom.lastPopOpacity = o;
    }
  }
  function setCharRevealOpacity(sylDom, idx, opacity) {
    const hc = sylDom && sylDom.highlightChars && sylDom.highlightChars[idx];
    if (!hc || !hc.style) return;
    const o = Math.max(0, Math.min(1, Number.isFinite(opacity) ? opacity : 0));
    const ops = sylDom.charRevealOpacities || (sylDom.charRevealOpacities = []);
    const prev = ops[idx];
    if (prev === void 0 || (o === 0 || o === 1) && prev !== o || Math.abs(o - prev) >= 0.02) {
      hc.style.opacity = o.toFixed(2);
      ops[idx] = o;
      sylDom._hasCharRevealOpacity = true;
    }
  }
  function clearRevealInlineStyles(sylDom) {
    if (!sylDom) return;
    if (sylDom.lastPopOpacity !== void 0) {
      sylDom.lastPopOpacity = void 0;
      if (sylDom.highlightEl && sylDom.highlightEl.style) {
        sylDom.highlightEl.style.opacity = "";
      }
    }
    if (sylDom._hasCharRevealOpacity) {
      sylDom._hasCharRevealOpacity = false;
      const ops = sylDom.charRevealOpacities;
      if (ops) ops.length = 0;
      const hChars = sylDom.highlightChars;
      if (hChars) {
        for (let c = 0; c < hChars.length; c++) {
          if (hChars[c] && hChars[c].style) hChars[c].style.opacity = "";
        }
      }
    }
  }
  function buildLineMotion(lDom) {
    if (!lDom || !lDom.words) {
      if (lDom) lDom.motion = null;
      return;
    }
    const items = [];
    for (let wIdx = 0; wIdx < lDom.words.length; wIdx++) {
      const wDom = lDom.words[wIdx];
      for (let sIdx = 0; sIdx < wDom.syllables.length; sIdx++) {
        const sDom = wDom.syllables[sIdx];
        let width = 0;
        try {
          width = sDom.element.getBoundingClientRect().width || 0;
        } catch (e) {
          width = 0;
        }
        if (!(width > 0)) width = Math.max(1, sDom.numChars || 1) * 8;
        items.push({ sDom, width });
      }
    }
    if (items.length === 0) {
      lDom.motion = null;
      return;
    }
    const ts = [];
    const ds = [];
    const push = (t, d) => {
      const lastT = ts.length ? ts[ts.length - 1] : -Infinity;
      const lastD = ds.length ? ds[ds.length - 1] : -Infinity;
      if (t <= lastT + 1e-3) {
        if (d <= lastD + 1e-3) return;
        t = lastT + 1e-3;
      }
      ts.push(t);
      ds.push(d);
    };
    let acc = 0;
    for (let i = 0; i < items.length; i++) {
      const sDom = items[i].sDom;
      const w = items[i].width;
      sDom.motionD0 = acc;
      sDom.motionW = w;
      push(sDom.startTimeMs, acc);
      acc += w;
      push(sDom.endTimeMs, acc);
    }
    const n = ts.length;
    if (n < 2) {
      lDom.motion = null;
      return;
    }
    const delta = new Array(n - 1);
    for (let i = 0; i < n - 1; i++) delta[i] = (ds[i + 1] - ds[i]) / (ts[i + 1] - ts[i]);
    const m = new Array(n);
    m[0] = delta[0];
    m[n - 1] = delta[n - 2];
    for (let i = 1; i < n - 1; i++) {
      if (delta[i - 1] * delta[i] <= 0) {
        m[i] = 0;
        continue;
      }
      m[i] = (delta[i - 1] + delta[i]) / 2;
      const a = m[i] / delta[i - 1];
      const b = m[i] / delta[i];
      const s = a * a + b * b;
      if (s > 9) m[i] = 3 / Math.sqrt(s) * a * delta[i - 1];
    }
    lDom.motion = { ts, ds, m, n, total: acc };
  }
  function lineDistanceAt(motion, ms) {
    const ts = motion.ts, ds = motion.ds, m = motion.m, n = motion.n;
    if (ms <= ts[0]) return ds[0];
    if (ms >= ts[n - 1]) return ds[n - 1];
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = lo + hi >> 1;
      if (ts[mid] <= ms) lo = mid;
      else hi = mid;
    }
    const h = ts[hi] - ts[lo];
    const t = h > 0 ? (ms - ts[lo]) / h : 0;
    const t2 = t * t;
    const t3 = t2 * t;
    return (2 * t3 - 3 * t2 + 1) * ds[lo] + (t3 - 2 * t2 + t) * h * m[lo] + (-2 * t3 + 3 * t2) * ds[hi] + (t3 - t2) * h * m[hi];
  }
  function rebuildLineMotion() {
    for (let i = 0; i < lyricDom.length; i++) {
      const lDom = lyricDom[i];
      if (lDom && lDom.hydrated) buildLineMotion(lDom);
    }
  }
  function hydrateSyllable(sylDom) {
    if (!sylDom || sylDom.hydrated || !sylDom.text) return;
    sylDom.hydrated = true;
    const chars = Array.from(sylDom.text);
    const baseChars = [];
    const highlightChars = [];
    for (let i = 0; i < chars.length; i++) {
      const bChar = document.createElement("span");
      bChar.className = "char-glyph";
      bChar.textContent = chars[i];
      baseChars.push(bChar);
      const hChar = document.createElement("span");
      hChar.className = "char-glyph";
      hChar.textContent = chars[i];
      highlightChars.push(hChar);
    }
    sylDom.baseEl.replaceChildren(...baseChars);
    sylDom.highlightEl.replaceChildren(...highlightChars);
    sylDom.baseChars = baseChars;
    sylDom.highlightChars = highlightChars;
    sylDom.numChars = chars.length;
    const rawLetters = sylDom.pendingLetters;
    if (rawLetters && rawLetters.length === chars.length) {
      sylDom.hasLetters = true;
      sylDom.letters = rawLetters;
      sylDom.element.classList.add("has-letters");
    }
  }
  function hydrateLine(lDom) {
    if (!lDom || lDom.hydrated) return;
    lDom.hydrated = true;
    const durs = [];
    let prevSyl = null;
    for (let wIdx = 0; wIdx < lDom.words.length; wIdx++) {
      const wDom = lDom.words[wIdx];
      const wordSylCount = wDom.syllables.length;
      for (let sIdx = 0; sIdx < wordSylCount; sIdx++) {
        const sDom = wDom.syllables[sIdx];
        hydrateSyllable(sDom);
        sDom.prevSyl = prevSyl;
        sDom.isMultiSyllableWord = wordSylCount > 1;
        sDom.sylIdxInWord = sIdx;
        const rawText = (sDom.text || sDom.element && sDom.element.textContent || "").trim();
        sDom.isPhraseEnd = /[.,?!;:—…]$/.test(rawText);
        prevSyl = sDom;
        if (Number.isFinite(sDom.durationMs) && sDom.durationMs > 0) {
          durs.push(sDom.durationMs);
        }
      }
    }
    if (prevSyl) {
      prevSyl.isPhraseEnd = true;
    }
    lDom.lineSylCount = durs.length;
    if (durs.length > 0) {
      durs.sort((a, b) => a - b);
      const mid = durs.length >> 1;
      lDom.lineMedianDurMs = (durs.length & 1) === 1 ? durs[mid] : (durs[mid - 1] + durs[mid]) / 2;
    } else {
      lDom.lineMedianDurMs = 0;
    }
    buildLineMotion(lDom);
  }
  function detectChorusSections(lines) {
    const counts = /* @__PURE__ */ new Map();
    const norm = (l) => (l.words || []).map((w) => (w.text || "").trim().toLowerCase()).join(" ").replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim();
    for (let i = 0; i < lines.length; i++) {
      const key = norm(lines[i]);
      if (key.length < 8) continue;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    let chorusLines = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const key = norm(line);
      const repeats = counts.get(key) || 0;
      line.isChorus = key.length >= 8 && repeats >= 2;
      const textWords = String(line.text || "").trim().split(/\s+/).filter(Boolean).length;
      const wordCount = Math.max(textWords, (line.words || []).length);
      const durMs = (line.endTimeMs || 0) - (line.startTimeMs || 0);
      line.isAdlib = !line.isStatic && !line.isChorus && !line.isBackground && wordCount > 0 && wordCount <= 2 && repeats < 2 && durMs > 0 && durMs <= 2e3;
      if (line.isChorus) chorusLines++;
    }
    return chorusLines;
  }
  var MOMENT_HOOK_GAP_MS = 3500;
  var MOMENT_HOOK_HOLD_MS = 4e3;
  var MOMENT_MAX_HOLD_MS = 8e3;
  var MOMENT_NEUTRAL_STRENGTH = 0.7;
  function momentHooks(lines, gapMs = MOMENT_HOOK_GAP_MS) {
    const out = [];
    let prev = -1;
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].isChorus) continue;
      const separate = prev < 0 || i - prev >= 3 || (lines[i].startTimeMs || 0) - (lines[prev].endTimeMs || 0) > gapMs;
      if (separate) out.push(i);
      prev = i;
    }
    return out;
  }
  function momentStrengthAt(plan, ms) {
    const runs = plan && plan.runs;
    if (!runs) return MOMENT_NEUTRAL_STRENGTH;
    for (const [start, end, level] of runs) {
      if (ms < start) break;
      if (ms <= end) return Math.max(0, Math.min(1, level));
    }
    return MOMENT_NEUTRAL_STRENGTH;
  }
  function momentStarts(lines, plan) {
    const out = [];
    const phases = plan && plan.phases || [];
    const MIN_MOMENT_SEP_MS = 12e3;
    let lastMomentEnd = -99999;
    for (const phase of phases) {
      if (phase[2] !== "drop") continue;
      const strength = Math.max(0, Math.min(1, phase[3] || 0));
      if (strength < 0.5) continue;
      const startMs = phase[0];
      if (startMs - lastMomentEnd < MIN_MOMENT_SEP_MS) continue;
      const holdMs = Math.min(MOMENT_MAX_HOLD_MS, Math.max(2500, phase[1] - startMs));
      out.push({ ms: startMs, endMs: startMs + holdMs, kind: "drop", strength });
      lastMomentEnd = startMs + holdMs;
    }
    const hookLines = lines || [];
    for (const index of momentHooks(hookLines)) {
      const line = hookLines[index];
      const startMs = line.startTimeMs || 0;
      if (out.some((m) => Math.abs(startMs - m.ms) < MIN_MOMENT_SEP_MS || startMs >= m.ms && startMs <= m.endMs)) continue;
      const hookStrength = momentStrengthAt(plan, startMs);
      if (hookStrength < 0.55) continue;
      const holdMs = plan ? Math.min(MOMENT_MAX_HOLD_MS, Math.max(2e3, 2 * plan.periodMs)) : MOMENT_HOOK_HOLD_MS;
      out.push({ ms: startMs, endMs: startMs + holdMs, kind: "hook", strength: hookStrength });
    }
    out.sort((a, b) => a.ms - b.ms);
    return out;
  }
  function motionScaleFactor() {
    let base = 1;
    switch (motionStyle) {
      case "subtle":
        base = 0.55;
        break;
      case "lively":
        base = 1.5;
        break;
      case "wild":
        base = 2.1;
        break;
      default:
        base = 1;
        break;
    }
    if (window.customization && typeof window.customization.get === "function") {
      const animStyle = window.customization.get("lyrics.main_animation_style") || "apple_flow";
      const intensityRaw = window.customization.get("lyrics.word_motion_intensity");
      const intensity = intensityRaw !== void 0 && intensityRaw !== null ? Number(intensityRaw) : 1;
      let styleMult = 1;
      if (animStyle === "kinetic_bounce") styleMult = 1.35;
      else if (animStyle === "silk_glide") styleMult = 0.72;
      else if (animStyle === "minimal_fade") styleMult = 0;
      return base * styleMult * (Number.isFinite(intensity) ? intensity : 1);
    }
    return base;
  }
  var sectionDrive = 1;
  function updateSectionDrive(ms) {
    if (beatLevel === 0 || reducedMotion || !beatPlan) {
      sectionDrive = 1;
      return;
    }
    const run = beatRunAt(ms);
    const scale = BEAT_LEVEL_SCALES[beatLevel] || 0.75;
    sectionDrive = run ? 0.9 + Math.max(0, Math.min(1, run[2])) * 0.25 * scale : 1;
  }
  function getActiveLyricFontSizePx() {
    const cust = typeof window !== "undefined" && window.customization && typeof window.customization.get === "function" ? window.customization : null;
    const scale = cust ? Number(cust.get("lyrics.font_size_scale")) || 1 : 1;
    let baseZoom = 30;
    if (typeof document !== "undefined" && document.documentElement && typeof getComputedStyle === "function") {
      const raw = getComputedStyle(document.documentElement).getPropertyValue("--lyric-zoom");
      const parsed = parseFloat(raw);
      if (Number.isFinite(parsed) && parsed > 0) baseZoom = parsed;
    }
    const fsMult = isFullscreen ? 1.7 : 1;
    const px = baseZoom * scale * fsMult;
    return Number.isFinite(px) && px > 0 ? px : 36;
  }
  function getSyllableSpringOpts(sylDom, progress, lDom, isLineActive = false) {
    const cust = typeof window !== "undefined" && window.customization && typeof window.customization.get === "function" ? window.customization : null;
    const mainAnimationStyle = cust ? cust.get("lyrics.main_animation_style") || "apple_flow" : "apple_flow";
    const highlightReveal = cust ? cust.get("lyrics.highlight_reveal") || "dynamic" : "dynamic";
    const rawIntensity = cust ? cust.get("lyrics.word_motion_intensity") : 1;
    const wordMotionIntensity = rawIntensity !== void 0 && rawIntensity !== null ? Number(rawIntensity) : 1;
    const rawSettle = cust ? cust.get("lyrics.syllable_settle_ms") : 520;
    const syllableSettleMs = rawSettle !== void 0 && rawSettle !== null ? Number(rawSettle) : 520;
    const syllablePopEnabled = cust ? cust.get("lyrics.syllable_pop_enabled") !== false : true;
    const syllableStretchEnabled = cust ? cust.get("lyrics.syllable_stretch_enabled") !== false : true;
    const fontSizePx = getActiveLyricFontSizePx();
    const lineIdx = lDom && Number.isInteger(lDom.index) ? lDom.index : sylDom && Number.isInteger(sylDom.lineIdx) ? sylDom.lineIdx : void 0;
    const wordIdx = sylDom && Number.isInteger(sylDom.wordIdx) ? sylDom.wordIdx : void 0;
    return {
      durationMs: sylDom && sylDom.durationMs || 250,
      progress: progress !== null ? progress : 0.5,
      fontSizePx,
      lineIdx,
      wordIdx,
      isChorus: Boolean(lDom && lDom.isChorus),
      isBackground: Boolean(lDom && lDom.isBackground),
      isAdlib: Boolean(lDom && lDom.isAdlib),
      isLineActive: Boolean(isLineActive),
      mainAnimationStyle,
      highlightReveal,
      wordMotionIntensity,
      syllableSettleMs,
      syllablePopEnabled,
      syllableStretchEnabled,
      reducedMotion
    };
  }
  function setSyllableState(sylDom, state, fillPct, progress = null, ms = null, lDom = null, isLineActive = false) {
    if (sylDom.state !== state) {
      sylDom.element.classList.remove("future", "singing", "passed");
      sylDom.element.classList.add(state);
      sylDom.element.classList.toggle("has-letters", Boolean(sylDom.hasLetters));
      sylDom.state = state;
    }
    const springOpts = getSyllableSpringOpts(sylDom, progress, lDom, isLineActive);
    const revealMode = pickWordRevealModeFn ? pickWordRevealModeFn({
      durationMs: sylDom.durationMs,
      numChars: sylDom.numChars,
      highlightReveal: springOpts.highlightReveal,
      mainAnimationStyle: springOpts.mainAnimationStyle,
      reducedMotion,
      hasLetters: Boolean(sylDom.hasLetters),
      isLineSync: lineSyncActive,
      isMultiSyllableWord: Boolean(sylDom.isMultiSyllableWord),
      isPhraseEnd: Boolean(sylDom.isPhraseEnd),
      lineIdx: springOpts.lineIdx,
      wordIdx: springOpts.wordIdx,
      prevDurationMs: sylDom.prevSyl ? sylDom.prevSyl.durationMs : void 0,
      lineMedianDurMs: lDom ? lDom.lineMedianDurMs : void 0,
      lineSylCount: lDom ? lDom.lineSylCount : void 0,
      prevRevealMode: sylDom.prevSyl ? sylDom.prevSyl.revealMode : void 0
    }) : "sweep";
    springOpts.revealMode = revealMode;
    if (sylDom.revealMode !== revealMode) {
      if (sylDom.revealMode === "letter-rise" && sylDom._hasCharWave) {
        clearCharWaveTransforms(sylDom);
      } else {
        clearRevealInlineStyles(sylDom);
      }
      sylDom.element.setAttribute("data-reveal", revealMode);
      sylDom.revealMode = revealMode;
    }
    if (revealMode === "sweep" && fillPct !== null) {
      const fill = Math.max(0, Math.min(1, fillPct / 100));
      const prevFill = sylDom.fill;
      if (prevFill === void 0 || (fill === 0 || fill === 1) && prevFill !== fill || Math.abs(fill - prevFill) >= 5e-3) {
        const fillStr = fill.toFixed(4);
        sylDom.highlightEl.style.setProperty("--fill", fillStr);
        sylDom.fill = fill;
      }
    } else if (revealMode === "pop") {
      if (state === "singing") {
        const p = progress !== null ? progress : springOpts.progress;
        const popOp = computeWordPopOpacityFn ? computeWordPopOpacityFn(p) : 1;
        setWordPopOpacity(sylDom, popOp);
      } else if (sylDom.lastPopOpacity !== void 0) {
        sylDom.lastPopOpacity = void 0;
        if (sylDom.highlightEl && sylDom.highlightEl.style) {
          sylDom.highlightEl.style.opacity = "";
        }
      }
    } else if (revealMode === "bloom") {
      if (state === "singing") {
        const p = progress !== null ? progress : springOpts.progress;
        const bloomOp = computeWordBloomOpacityFn ? computeWordBloomOpacityFn(p) : 1;
        setWordPopOpacity(sylDom, bloomOp);
      } else if (sylDom.lastPopOpacity !== void 0) {
        sylDom.lastPopOpacity = void 0;
        if (sylDom.highlightEl && sylDom.highlightEl.style) {
          sylDom.highlightEl.style.opacity = "";
        }
      }
    } else if (revealMode === "letter-rise") {
      if (state === "singing") {
        const p = progress !== null ? progress : springOpts.progress;
        const intensity = Math.max(0, Math.min(2, springOpts.wordMotionIntensity));
        sylDom._hasCharWave = true;
        for (let c = 0; c < sylDom.numChars; c++) {
          const lp = computeLetterRevealProgressFn ? computeLetterRevealProgressFn(c, sylDom.numChars, p) : p;
          setCharRevealOpacity(sylDom, c, lp);
          if (computeLetterRevealLiftFn && intensity > 0 && springOpts.syllableStretchEnabled !== false) {
            const { y, s } = computeLetterRevealLiftFn(
              c,
              sylDom.numChars,
              p,
              springOpts.fontSizePx,
              intensity,
              springOpts.mainAnimationStyle,
              springOpts.lineIdx ?? 0,
              springOpts.wordIdx ?? 0
            );
            const tf = Math.abs(y) > 0.05 || Math.abs(s - 1) > 5e-4 ? `translate3d(0, ${y.toFixed(2)}px, 0) scale(${s.toFixed(4)})` : "";
            if (sylDom.baseChars && sylDom.baseChars[c]) sylDom.baseChars[c].style.transform = tf;
            if (sylDom.highlightChars && sylDom.highlightChars[c]) sylDom.highlightChars[c].style.transform = tf;
          } else if (sylDom._hasCharWave) {
            if (sylDom.baseChars && sylDom.baseChars[c]) sylDom.baseChars[c].style.transform = "";
            if (sylDom.highlightChars && sylDom.highlightChars[c]) sylDom.highlightChars[c].style.transform = "";
          }
        }
      } else if (sylDom._hasCharRevealOpacity || sylDom._hasCharWave) {
        clearCharWaveTransforms(sylDom);
      }
    }
    if (state === "singing" && sylDom.durationMs >= 400 && !sylDom._rippleEmitted && typeof window !== "undefined" && window.customizationModules && window.customizationModules.visuals && window.customizationModules.visuals.options.particleType === "ripples" && typeof window.customizationModules.visuals.emitSustainedNoteRipple === "function") {
      sylDom._rippleEmitted = true;
      window.customizationModules.visuals.emitSustainedNoteRipple(null, null, sylDom.durationMs);
    } else if (state !== "singing" && sylDom._rippleEmitted) {
      sylDom._rippleEmitted = false;
    }
    if (sylDom.hasLetters) {
      if (state === "passed") {
        for (let c = 0; c < sylDom.numChars; c++) setCharFill(sylDom, c, 1);
      } else if (state === "future") {
        for (let c = 0; c < sylDom.numChars; c++) setCharFill(sylDom, c, 0);
      } else if (state === "singing" && typeof ms === "number") {
        for (let c = 0; c < sylDom.numChars; c++) {
          const L = sylDom.letters[c];
          let f;
          if (!L || !Number.isFinite(L.startTimeMs) || !Number.isFinite(L.endTimeMs)) {
            f = (fillPct || 0) / 100;
          } else if (ms >= L.endTimeMs) {
            f = 1;
          } else if (ms <= L.startTimeMs) {
            f = 0;
          } else {
            f = (ms - L.startTimeMs) / (L.endTimeMs - L.startTimeMs);
          }
          setCharFill(sylDom, c, f);
        }
      }
    }
    if (springOpts.mainAnimationStyle === "classic_vibrato" && !reducedMotion && applyLegacySyllableMotionFn) {
      if (lyricSpringEngine) lyricSpringEngine.clearOne(sylDom);
      if (sylDom._hasCharWave || sylDom._hasCharRevealOpacity) clearCharWaveTransforms(sylDom);
      applyLegacySyllableMotionFn(sylDom, state, {
        progress: progress !== null ? progress : springOpts.progress,
        ms,
        lDom,
        amp: motionScaleFactor() * sectionDrive,
        reducedMotion
      });
      return;
    }
    if (clearLegacySyllableTransformsFn && (sylDom._hasLegacyMotion || sylDom.anticipation)) {
      clearLegacySyllableTransformsFn(sylDom);
    }
    if (lyricSpringEngine) {
      lyricSpringEngine.setTarget(sylDom, state, springOpts);
    }
    if (revealMode === "letter-rise" || revealMode === "bloom") return;
    const sustainWeight = computeSustainWeightFn ? computeSustainWeightFn(sylDom.durationMs) : sylDom.durationMs >= 650 ? 1 : 0;
    if (state === "singing" && !reducedMotion && computeCharHoldTransformFn && sustainWeight > 0.05 && sylDom.numChars > 1 && springOpts.mainAnimationStyle !== "minimal_fade" && springOpts.mainAnimationStyle !== "classic_vibrato" && springOpts.wordMotionIntensity > 0) {
      sylDom._hasCharWave = true;
      const p = springOpts.progress;
      const intensity = Math.max(0, Math.min(2, springOpts.wordMotionIntensity));
      const effectId = pickHoldEffectFn ? pickHoldEffectFn(springOpts.lineIdx ?? 0, springOpts.wordIdx ?? 0) : "wave_glide";
      for (let c = 0; c < sylDom.numChars; c++) {
        const { y, s } = computeCharHoldTransformFn(
          effectId,
          c,
          sylDom.numChars,
          p,
          sustainWeight,
          springOpts.fontSizePx,
          intensity
        );
        const tf = Math.abs(y) > 0.05 || Math.abs(s - 1) > 5e-4 ? `translate3d(0, ${y.toFixed(2)}px, 0) scale(${s.toFixed(4)})` : "";
        if (sylDom.baseChars && sylDom.baseChars[c]) sylDom.baseChars[c].style.transform = tf;
        if (sylDom.highlightChars && sylDom.highlightChars[c]) sylDom.highlightChars[c].style.transform = tf;
      }
    } else if (state === "singing" && !reducedMotion && computeCharWaveBumpFn && sustainWeight > 0.05 && sylDom.numChars > 1 && springOpts.mainAnimationStyle !== "minimal_fade" && springOpts.mainAnimationStyle !== "classic_vibrato" && springOpts.wordMotionIntensity > 0) {
      sylDom._hasCharWave = true;
      const p = springOpts.progress;
      const intensity = Math.max(0, Math.min(2, springOpts.wordMotionIntensity));
      for (let c = 0; c < sylDom.numChars; c++) {
        const bump = computeCharWaveBumpFn(c, sylDom.numChars, p, sylDom.durationMs) * intensity;
        const tf = bump > 2e-3 ? `translate3d(0, ${(-0.055 * springOpts.fontSizePx * bump).toFixed(2)}px, 0) scale(${(1 + 0.035 * bump).toFixed(4)})` : "";
        if (sylDom.baseChars && sylDom.baseChars[c]) sylDom.baseChars[c].style.transform = tf;
        if (sylDom.highlightChars && sylDom.highlightChars[c]) sylDom.highlightChars[c].style.transform = tf;
      }
    } else if (sylDom._hasCharWave) {
      clearCharWaveTransforms(sylDom);
    }
  }
  var GAP_MIN_MS2 = _paprikaMods && _paprikaMods.GAP_MIN_MS || 3200;
  var GAP_ARRIVE_MS = 400;
  var GAP_EXIT_MS = 460;
  var _computeInterludeDotsState = _paprikaMods && typeof _paprikaMods.computeInterludeDotsState === "function" ? _paprikaMods.computeInterludeDotsState : null;
  var _shouldShowInterlude = _paprikaMods && typeof _paprikaMods.shouldShowInterlude === "function" ? _paprikaMods.shouldShowInterlude : null;
  var _interludeOut = _paprikaMods && typeof _paprikaMods.createInterludeDotsOutput === "function" ? _paprikaMods.createInterludeDotsOutput() : {
    envelope: 0,
    breath: 1,
    dots: [
      { fill: 0, opacity: 0, scale: 1 },
      { fill: 0, opacity: 0, scale: 1 },
      { fill: 0, opacity: 0, scale: 1 }
    ]
  };
  var gapChip = null;
  var gapChipDots = null;
  var gapSpanMs = 0;
  var gapSpanIdx = -1;
  var gapArrived = false;
  var gapStartMs = 0;
  var gapLastOp = ["", "", ""];
  var gapLastTf = ["", "", ""];
  var gapLastGlow = ["", "", ""];
  var introDotsEls = null;
  var introLastOp = ["", "", ""];
  var introLastTf = ["", "", ""];
  var introLastGlow = ["", "", ""];
  var GAP_CHIP_HTML = '<span class="gap-dot"></span><span class="gap-dot"></span><span class="gap-dot"></span>';
  function applyInterludeDots(dotEls, lastOp, lastTf, progress, elapsedMs, remainingMs, lastGlow) {
    if (!dotEls || dotEls.length < 3 || !_computeInterludeDotsState) return;
    const st = _computeInterludeDotsState(
      {
        progress,
        elapsedMs,
        remainingMs,
        isPlaying,
        reducedMotion
      },
      _interludeOut
    );
    for (let i = 0; i < 3; i++) {
      const el = dotEls[i];
      if (!el || !el.style) continue;
      const d = st.dots[i];
      const opStr = d.opacity.toFixed(3);
      if (lastOp[i] !== opStr) {
        lastOp[i] = opStr;
        el.style.opacity = opStr;
      }
      const scStr = d.scale.toFixed(3);
      const yStr = (d.y || 0).toFixed(2);
      const tfStr = reducedMotion ? "none" : `translate3d(0, ${yStr}px, 0) scale3d(${scStr}, ${scStr}, 1)`;
      if (lastTf[i] !== tfStr) {
        lastTf[i] = tfStr;
        el.style.transform = tfStr;
      }
      if (lastGlow && typeof el.style.setProperty === "function") {
        const glowStr = (d.glow || 0).toFixed(2);
        if (lastGlow[i] !== glowStr) {
          lastGlow[i] = glowStr;
          el.style.setProperty("--dot-glow", glowStr);
        }
      }
    }
  }
  function hideGapIndicator() {
    gapChip = null;
    gapChipDots = null;
    gapSpanMs = 0;
    gapSpanIdx = -1;
    gapArrived = false;
    gapStartMs = 0;
    gapLastOp[0] = gapLastOp[1] = gapLastOp[2] = "";
    gapLastTf[0] = gapLastTf[1] = gapLastTf[2] = "";
    gapLastGlow[0] = gapLastGlow[1] = gapLastGlow[2] = "";
    document.querySelectorAll(".gap-indicator").forEach((el) => el.remove());
    document.body.classList.remove("gap-active");
  }
  function ensureGapChip(nextLineElement) {
    if (Settings.get("showCountdownChip", "1") === "0") return null;
    let el = gapChip && gapChip.isConnected ? gapChip : document.getElementById("gap-indicator");
    const revived = !!el && el !== gapChip;
    const fresh = !el;
    if (fresh) {
      el = document.createElement("div");
      el.id = "gap-indicator";
      el.className = "gap-indicator";
      el.setAttribute("aria-hidden", "true");
      el.innerHTML = GAP_CHIP_HTML;
      gapChip = el;
      gapChipDots = el.querySelectorAll ? Array.from(el.querySelectorAll(".gap-dot")) : null;
      gapLastOp[0] = gapLastOp[1] = gapLastOp[2] = "";
      gapLastTf[0] = gapLastTf[1] = gapLastTf[2] = "";
    } else if (revived) {
      gapChip = el;
      gapChipDots = el.querySelectorAll ? Array.from(el.querySelectorAll(".gap-dot")) : null;
      el.classList.remove("leaving", "arrived", "sizing");
      el.style.height = "";
    } else if (!gapChipDots && el.querySelectorAll) {
      gapChipDots = Array.from(el.querySelectorAll(".gap-dot"));
    }
    const parent = nextLineElement ? nextLineElement.parentNode : null;
    if (parent === container && el.nextElementSibling !== nextLineElement) {
      container.insertBefore(el, nextLineElement);
    } else if (!el.isConnected) {
      container.appendChild(el);
    }
    if (!el.classList.contains("visible")) el.classList.add("visible");
    if (fresh || revived) {
      if (container) document.body.classList.add("gap-active");
      el.style.height = "auto";
      const natural = el.offsetHeight;
      el.classList.add("sizing");
      el.style.transition = "none";
      el.style.height = "0px";
      el.offsetHeight;
      el.style.transition = "";
      el.addEventListener("transitionend", function onGrow(event) {
        if (event.propertyName !== "height") return;
        el.removeEventListener("transitionend", onGrow);
        if (!el.classList.contains("arrived") && !el.classList.contains("leaving")) {
          el.style.height = "";
          el.classList.remove("sizing");
        }
      });
      requestAnimationFrame(() => {
        if (el.isConnected && el.style.height === "0px") {
          el.style.height = `${natural}px`;
        }
      });
    }
    return el;
  }
  function closeGapChip() {
    const el = gapChip;
    gapChip = null;
    gapChipDots = null;
    gapSpanMs = 0;
    gapSpanIdx = -1;
    gapStartMs = 0;
    gapLastOp[0] = gapLastOp[1] = gapLastOp[2] = "";
    gapLastTf[0] = gapLastTf[1] = gapLastTf[2] = "";
    gapLastGlow[0] = gapLastGlow[1] = gapLastGlow[2] = "";
    const arrived = gapArrived;
    gapArrived = false;
    document.body.classList.remove("gap-active");
    if (!el || !el.isConnected) return;
    if (arrived) {
      setTimeout(() => el.remove(), GAP_EXIT_MS);
      return;
    }
    el.classList.remove("sizing");
    el.classList.add("leaving", "sizing");
    el.style.height = "0px";
    setTimeout(() => el.remove(), GAP_EXIT_MS);
  }
  function updateGapIndicator(ms) {
    if (!container) return;
    if (Settings.get("showCountdownChip", "1") === "0") {
      if (gapChip) closeGapChip();
      return;
    }
    if (syncGlideInFlight()) {
      if (gapChip) closeGapChip();
      return;
    }
    const info = _shouldShowInterlude ? _shouldShowInterlude(ms, lyrics, { isPlaying, wasShowing: !!gapChip, gapMinMs: GAP_MIN_MS2 }) : { show: false, kind: "none", nextIdx: -1, elapsedMs: 0, remainingMs: 0, gapLengthMs: 0 };
    if (!info.show || info.kind !== "mid") {
      if (gapChip) closeGapChip();
      return;
    }
    const { nextIdx, remainingMs } = info;
    if (gapChip && gapSpanIdx !== nextIdx) closeGapChip();
    const nextDom = lyricDom[nextIdx];
    const el = ensureGapChip(nextDom && nextDom.element);
    if (!el) return;
    if (gapSpanIdx !== nextIdx || gapSpanMs <= 0) {
      gapSpanIdx = nextIdx;
      gapSpanMs = Math.max(1, remainingMs - GAP_ARRIVE_MS);
      gapStartMs = ms;
      gapArrived = false;
    }
    const progress = Math.min(1, Math.max(0, 1 - (remainingMs - GAP_ARRIVE_MS) / gapSpanMs));
    const elapsedMs = Math.max(0, ms - gapStartMs);
    applyInterludeDots(gapChipDots, gapLastOp, gapLastTf, progress, elapsedMs, remainingMs, gapLastGlow);
    if (!gapArrived && progress >= 1) {
      gapArrived = true;
      el.classList.add("arrived", "sizing");
      el.style.height = "0px";
    }
  }
  function resetLineToFuture(lDom) {
    if (!lDom) return;
    if (lDom.element && lDom.element.classList) lDom.element.classList.remove("is-settling");
    if (lDom.isFuture && !lDom.isPassed) return;
    lDom.isPassed = false;
    lDom.isFuture = true;
    for (let wIdx = 0; wIdx < lDom.words.length; wIdx++) {
      const wDom = lDom.words[wIdx];
      for (let sIdx = 0; sIdx < wDom.syllables.length; sIdx++) {
        const sDom = wDom.syllables[sIdx];
        clearCharWaveTransforms(sDom);
        if (lyricSpringEngine) lyricSpringEngine.clearOne(sDom);
        setSyllableState(sDom, "future", 0, null, null, lDom);
      }
    }
  }
  function resetAllLines() {
    for (let i = 0; i < lyricDom.length; i++) resetLineToFuture(lyricDom[i]);
    lastRenderEnd = 0;
    lastActiveSig = "";
  }
  var LYRIC_FIT_HEADROOM = 0.93;
  var LYRIC_FIT_MIN = 0.05;
  var lyricFitCanvas = null;
  function lyricFitMetrics(ctx, lDom, sizePx, italic, spacingEm) {
    const spaced = "letterSpacing" in ctx;
    ctx.font = `${italic ? "italic " : ""}${ctx.lyricWeight} ${sizePx}px ${ctx.lyricFamily}`;
    if (spaced) ctx.letterSpacing = spacingEm * sizePx + "px";
    const spacePx = ctx.measureText(" ").width || sizePx * 0.25;
    const words = [];
    let widest = 0;
    let totalLine = 0;
    for (const word of lDom && lDom.words || []) {
      let total = 0;
      for (const syl of word.syllables) {
        const text = syl.text || "";
        if (!text) continue;
        const width = ctx.measureText(text).width + (spaced ? 0 : spacingEm * sizePx * Array.from(text).length);
        total += width;
        if (width > widest) widest = width;
      }
      words.push(total);
      totalLine += total + spacePx;
    }
    return { words, widest, totalLineWidth: Math.max(0, totalLine - spacePx) };
  }
  function fitLyricLines() {
    const container2 = document.getElementById("lyrics-container");
    if (!container2 || !lyricDom || !lyricDom.length) return;
    const sample = lyricDom.find((l) => l && l.element && l.element.parentElement === container2);
    if (!sample) return;
    const info = getComputedStyle(sample.element);
    const baseSize = parseFloat(info.fontSize) / (sample.fit || 1);
    const column = sample.element.clientWidth;
    if (!baseSize || !isFinite(baseSize) || !column) return;
    let activeScale = 1.08;
    let activeOffsetX = 2;
    if (window.customization && typeof window.customization.get === "function") {
      activeScale = Number(window.customization.get("lyrics.active_scale") || 1.08);
      activeOffsetX = Number(window.customization.get("lyrics.active_offset_x") || 2);
    } else if (typeof document !== "undefined") {
      const rootStyle = getComputedStyle(document.documentElement);
      const scaleCss = rootStyle.getPropertyValue("--cust-lyrics-active-scale") || rootStyle.getPropertyValue("--cust-lyric-active-scale");
      if (scaleCss) {
        const parsedScale = parseFloat(scaleCss);
        if (parsedScale > 0) activeScale = parsedScale;
      }
      const offCss = getComputedStyle(document.documentElement).getPropertyValue("--cust-lyric-active-offset-x");
      if (offCss) {
        const parsedOff = parseFloat(offCss);
        if (!isNaN(parsedOff)) activeOffsetX = Math.max(0, parsedOff);
      }
    }
    const ctx = lyricFitCanvas || (lyricFitCanvas = document.createElement("canvas").getContext("2d"));
    ctx.lyricFamily = info.fontFamily;
    ctx.lyricWeight = info.fontWeight;
    const spacingEm = 0.01;
    ctx.font = `${info.fontWeight} ${baseSize}px ${info.fontFamily}`;
    if ("letterSpacing" in ctx) ctx.letterSpacing = spacingEm * baseSize + "px";
    const spacePx = ctx.measureText(" ").width || baseSize * 0.25;
    const usable = Math.max(1, column - spacePx - Math.abs(activeOffsetX));
    const effectiveColumn = Math.max(1, usable / Math.max(1, activeScale));
    const typeKey = `${baseSize}|${info.fontFamily}|${info.fontWeight}`;
    for (const lDom of lyricDom) {
      if (!lDom || !lDom.element) continue;
      const sizePx = baseSize * (lDom.isBackground ? 0.72 : 1);
      const lineKey = typeKey + (lDom.isBackground ? "|italic" : "");
      if (lDom.fitKey !== lineKey) {
        lDom.fitMetrics = lyricFitMetrics(ctx, lDom, sizePx, lDom.isBackground, spacingEm);
        lDom.fitKey = lineKey;
      }
      const metrics = lDom.fitMetrics;
      const words = lDom.words || [];
      for (let w = 0; w < words.length; w++) {
        const want = metrics.words[w] > effectiveColumn;
        if (want !== !!words[w].wrapped) {
          words[w].wrapped = want;
          words[w].element.classList.toggle("is-wrapped", want);
        }
      }
      let widestBlock = metrics.widest * activeScale;
      for (let w = 0; w < words.length; w++) {
        if (!words[w].wrapped) {
          const wordW = (metrics.words[w] || 0) * activeScale;
          if (wordW > widestBlock) widestBlock = wordW;
        }
      }
      if (words.length <= 1 && !(words[0] && words[0].wrapped) && metrics.totalLineWidth) {
        const totalW = metrics.totalLineWidth * activeScale;
        if (totalW > widestBlock) widestBlock = totalW;
      }
      const fit = widestBlock > usable ? usable * LYRIC_FIT_HEADROOM / widestBlock : 1;
      const current = lDom.fit || 1;
      if (fit < 1) {
        const wanted = Math.max(LYRIC_FIT_MIN, fit);
        if (Math.abs(current - wanted) > 1e-3) {
          lDom.element.style.setProperty("--line-fit", wanted.toFixed(4));
          lDom.fit = wanted;
        }
      } else if (current !== 1) {
        lDom.element.style.removeProperty("--line-fit");
        lDom.fit = 1;
      }
    }
  }
  window.loadLyrics = function(data, title, artist, sourceName, initialElapsedMs, trackKey, savedLatencyOffset, plan, offsetIsDefault, attribution) {
    currentLyricsSource = sourceName || "";
    if (attribution && typeof attribution === "object") {
      currentAttribution = attribution;
    } else {
      currentAttribution = null;
    }
    renderCreditsInSettings();
    wakeRenderLoop();
    activeScrollLineIdx = -1;
    if (lyricSpringEngine) lyricSpringEngine.clearAll();
    if (lineCascadeEngine) lineCascadeEngine.clearAll();
    lastWrittenScrollTop = -1;
    lastWrittenScrollLeft = -1;
    cachedIntroDotsEl = null;
    cachedIntroDotsDisplay = "";
    try {
      const titleEl = document.getElementById("title");
      const artistEl = document.getElementById("artist");
      if (titleEl) titleEl.textContent = title;
      if (artistEl) artistEl.textContent = artist;
      const sideTitleEl = document.getElementById("side-title");
      if (sideTitleEl) sideTitleEl.textContent = title;
      const sideArtistEl = document.getElementById("side-artist");
      if (sideArtistEl) sideArtistEl.textContent = artist;
      currentTrackKey = trackKey || "";
      currentTrackMeta = { title: title || "", artist: artist || "" };
      if (document.body.classList.contains("settings-open")) refreshTtml();
      currentTrackOffsetIsDefault = !!offsetIsDefault;
      latencyOffsetMs = typeof savedLatencyOffset === "number" && !isNaN(savedLatencyOffset) ? savedLatencyOffset : DEFAULT_LATENCY_MS;
      if (!offsetIsDefault) {
      } else {
        const profLatency = window.ProfileManager && typeof window.ProfileManager.getActiveProfileLatency === "function" ? window.ProfileManager.getActiveProfileLatency() : null;
        if (typeof profLatency === "number") {
          latencyOffsetMs = profLatency;
        } else if (!useDefaultLatency) {
          latencyOffsetMs = 0;
        }
      }
      lastAutoLatencyMs = 0;
      lastAutoTrackKey = "";
      const autoOffset = takeAutoLatency(offsetIsDefault);
      if (typeof autoOffset === "number") {
        latencyOffsetMs = autoOffset;
        lastAutoLatencyMs = autoOffset;
        lastAutoTrackKey = currentTrackKey || "";
      }
      if (window.renderLatencySlider) window.renderLatencySlider();
      syncSettingsPanel();
      glideUntilMs = 0;
      seekRollback = null;
      playheadMs = typeof initialElapsedMs === "number" ? initialElapsedMs : 0;
      renderMs = playheadMs;
      targetDriftMs = 0;
      anchorPosMs = playheadMs;
      anchorWallMs = performance.now();
      lastDisplayedSecond = -1;
      lastSideFillSecond = -1;
      lastArtFillSecond = -1;
      updateTimer(playheadMs);
      activeLineIdx = -1;
      lastActiveSig = "";
      lastRenderEnd = 0;
      userScrolledRecently = false;
      scrollVelocity = 0;
      lyrics = [];
      lyricDom = [];
      hideGapIndicator();
      if (!container) return;
      if (data !== null && data !== void 0 && !Array.isArray(data)) {
        throw new TypeError("Invalid lyrics payload");
      }
      const validLines = Array.isArray(data) ? data.filter((line) => line && typeof line === "object" && (Array.isArray(line.words) || typeof line.text === "string")) : [];
      cancelViewFade();
      container.replaceChildren();
      if (validLines.length === 0) {
        document.body.classList.remove("static-lyrics");
        chorusCount = 0;
        beatPlan = null;
        beatBpm = 0;
        stopBeatEngine();
        stopMomentEngine();
        if (window.customizationModules && window.customizationModules.stasis) {
          window.customizationModules.stasis.exitStasis();
        }
        const box = document.createElement("div");
        box.className = "lyrics-empty";
        const icon = document.createElement("div");
        icon.className = "lyrics-empty-icon";
        const msg = document.createElement("div");
        msg.className = "lyrics-empty-text";
        msg.textContent = "No lyrics available for this track";
        const hint = document.createElement("div");
        hint.className = "lyrics-empty-hint";
        hint.textContent = "The resolver could not find a synced source.";
        box.appendChild(icon);
        box.appendChild(msg);
        box.appendChild(hint);
        container.appendChild(box);
        fadeInView();
        renderCornerAttribution();
        return;
      }
      const isStaticTrack = validLines.length > 0 && validLines.every((l) => Boolean(l && l.isStatic));
      document.body.classList.toggle("static-lyrics", isStaticTrack);
      lyrics = validLines.map((rawLine) => {
        const line = Object.assign({}, rawLine);
        const startMs = Number.isFinite(line.startTimeMs) ? line.startTimeMs : 0;
        const endMs = Number.isFinite(line.endTimeMs) ? line.endTimeMs : startMs + 4e3;
        line.startTimeMs = startMs;
        line.endTimeMs = endMs;
        const rawWords = Array.isArray(line.words) ? line.words : [];
        if (rawWords.length === 0 && typeof line.text === "string" && line.text.trim()) {
          line.words = line.text.trim().split(/\s+/).map((tok) => ({
            text: tok,
            startTimeMs: startMs,
            endTimeMs: endMs,
            syllables: [{ text: tok, startTimeMs: startMs, endTimeMs: endMs }]
          }));
        } else {
          line.words = rawWords.map((w) => {
            const word = w && typeof w === "object" ? Object.assign({}, w) : { text: String(w || "") };
            const wStart = Number.isFinite(word.startTimeMs) ? word.startTimeMs : startMs;
            const wEnd = Number.isFinite(word.endTimeMs) ? word.endTimeMs : endMs;
            word.startTimeMs = wStart;
            word.endTimeMs = wEnd;
            if (!Array.isArray(word.syllables) || word.syllables.length === 0) {
              word.syllables = [{ text: word.text || "", startTimeMs: wStart, endTimeMs: wEnd }];
            }
            return word;
          });
        }
        return line;
      });
      lyrics = data.map((line) => {
        line.words = prepareLineFallbackWords(line);
        const allSyllables = [];
        line.words.forEach((w) => w.syllables.forEach((s) => allSyllables.push(s)));
        for (let k = 0; k < allSyllables.length - 1; k++) {
          const cur = allSyllables[k];
          const next = allSyllables[k + 1];
          const gap = next.startTimeMs - cur.endTimeMs;
          if (gap > 0 && gap <= MAX_GAP_BRIDGE_MS) {
            cur.endTimeMs = next.startTimeMs;
          }
        }
        return line;
      });
      const chorusLineCount = detectChorusSections(lyrics);
      const dotsEl = document.createElement("div");
      dotsEl.className = "intro-dots";
      dotsEl.id = "intro-dots";
      dotsEl.appendChild(document.createElement("span")).className = "dot";
      dotsEl.appendChild(document.createElement("span")).className = "dot";
      dotsEl.appendChild(document.createElement("span")).className = "dot";
      container.appendChild(dotsEl);
      cachedIntroDotsEl = dotsEl;
      cachedIntroDotsDisplay = "";
      introDotsEls = dotsEl.querySelectorAll ? Array.from(dotsEl.querySelectorAll(".dot")) : null;
      introLastOp[0] = introLastOp[1] = introLastOp[2] = "";
      introLastTf[0] = introLastTf[1] = introLastTf[2] = "";
      ensureLyricsDelegation(container);
      lyricDom = lyrics.map((line, lIdx) => {
        const lineDiv = document.createElement("div");
        lineDiv.className = "line" + (line.isBackground ? " backing-vocal" : "") + (line.isChorus ? " is-chorus" : "") + (line.isAdlib ? " is-adlib" : "");
        lineDiv.id = `line-${lIdx}`;
        lineDiv.tabIndex = -1;
        lineDiv.setAttribute("role", "button");
        lineDiv.setAttribute("data-line-idx", String(lIdx));
        const wordsDom = line.words.map((w, wIdx) => {
          const wordSpan = document.createElement("span");
          wordSpan.className = "word-group";
          wordSpan.id = `w-${lIdx}-${wIdx}`;
          const syllablesDom = w.syllables.map((s, sIdx) => {
            const sylSpan = document.createElement("span");
            sylSpan.className = "syllable future";
            sylSpan.id = `s-${lIdx}-${wIdx}-${sIdx}`;
            const baseSpan = document.createElement("span");
            baseSpan.className = "syllable-base";
            baseSpan.textContent = s.text;
            const highlightSpan = document.createElement("span");
            highlightSpan.className = "syllable-highlight";
            highlightSpan.textContent = s.text;
            sylSpan.appendChild(baseSpan);
            sylSpan.appendChild(highlightSpan);
            wordSpan.appendChild(sylSpan);
            const rawLetters = Array.isArray(s.letters) ? s.letters : null;
            return {
              element: sylSpan,
              baseEl: baseSpan,
              highlightEl: highlightSpan,
              baseChars: [],
              highlightChars: [],
              numChars: Array.from(s.text).length,
              state: "future",
              fill: 0,
              lineIdx: lIdx,
              wordIdx: wIdx,
              isExtended: s.isExtended,
              durationMs: Math.max(150, s.endTimeMs - s.startTimeMs || 0),
              startTimeMs: s.startTimeMs,
              endTimeMs: s.endTimeMs,
              motionD0: 0,
              motionW: 0,
              hasLetters: false,
              hydrated: false,
              letters: null,
              pendingLetters: rawLetters,
              text: s.text
            };
          });
          lineDiv.appendChild(wordSpan);
          if (wIdx < line.words.length - 1) {
            const spaceSpan = document.createElement("span");
            spaceSpan.className = "word-space";
            spaceSpan.textContent = " ";
            lineDiv.appendChild(spaceSpan);
          }
          return {
            element: wordSpan,
            syllables: syllablesDom
          };
        });
        if (!line.isBackground) {
          if (line.transliteration) {
            const secRomaji = document.createElement("div");
            secRomaji.className = "line-secondary line-romaji";
            secRomaji.textContent = line.transliteration;
            lineDiv.appendChild(secRomaji);
          }
          if (line.translation && line.translation !== line.transliteration) {
            const secTrans = document.createElement("div");
            secTrans.className = "line-secondary line-trans";
            secTrans.textContent = line.translation;
            lineDiv.appendChild(secTrans);
          }
        }
        container.appendChild(lineDiv);
        const lineDomObj = {
          element: lineDiv,
          index: lIdx,
          isActive: false,
          isPassed: false,
          isFuture: true,
          isChorus: !!line.isChorus,
          isAdlib: !!line.isAdlib,
          isBackground: !!line.isBackground,
          specialsUsed: 0,
          hydrated: false,
          dofTier: null,
          words: wordsDom
        };
        if (window.customizationModules && window.customizationModules.typography) {
          window.customizationModules.typography.onLineCreated(lineDomObj);
        }
        return lineDomObj;
      });
      appendLyricsCredits(container, currentAttribution, sourceName);
      renderCornerAttribution();
      chorusCount = chorusLineCount;
      beatPlan = plan && Array.isArray(plan.runs) && plan.runs.length > 0 ? plan : null;
      beatBpm = beatPlan ? beatPlan.bpm : 0;
      startBeatEngine();
      startMomentEngine();
      applySecondaryVisibility();
      syncLyricsClearance();
      fitLyricLines();
      if (isStaticTrack) {
        container.scrollTop = 0;
        container.scrollLeft = 0;
        renderProgress(playheadMs + latencyOffsetMs);
      } else {
        updateLineDepthOfField([0]);
        renderProgress(playheadMs + latencyOffsetMs);
        if (activeLineIdx >= 0 && lyricDom[activeLineIdx]) {
          scrollToActiveCluster([activeLineIdx]);
          updateLineDepthOfField([activeLineIdx]);
        } else {
          scrollToActiveCluster([0]);
          updateLineDepthOfField(activeLineIdx >= 0 ? [activeLineIdx] : []);
        }
      }
      fadeInView();
      resolveLineSync();
    } catch (err) {
      console.error("Error in loadLyrics:", err);
      if (container) {
        container.replaceChildren();
        const box = document.createElement("div");
        box.className = "lyrics-empty";
        const msg = document.createElement("div");
        msg.className = "lyrics-empty-text";
        msg.textContent = "Unable to display lyrics";
        const hint = document.createElement("div");
        hint.className = "lyrics-empty-hint";
        hint.textContent = "Skip or reload the track to retry.";
        box.appendChild(msg);
        box.appendChild(hint);
        container.appendChild(box);
        fadeInView();
      }
    }
  };
  function activateLineByIndex(lIdx) {
    const line = lyrics[lIdx];
    if (!line) return;
    const targetSeekMs = Math.max(0, line.startTimeMs - latencyOffsetMs);
    glideUntilMs = 0;
    playheadMs = targetSeekMs;
    renderMs = targetSeekMs;
    targetDriftMs = 0;
    anchorPosMs = targetSeekMs;
    anchorWallMs = performance.now();
    lastUserSeekAt = performance.now();
    userScrolledRecently = false;
    if (lineCascadeEngine) lineCascadeEngine.clearAll();
    lastDisplayedSecond = -1;
    lastSideFillSecond = -1;
    lastArtFillSecond = -1;
    resetAllLines();
    activeLineIdx = lIdx;
    lastActiveSig = String(lIdx);
    scrollToActiveCluster([lIdx]);
    updateLineDepthOfField([lIdx]);
    updateTimer(targetSeekMs);
    renderProgress(targetSeekMs + latencyOffsetMs);
    wakeRenderLoop();
    if (window.pywebview && window.pywebview.api) {
      window.pywebview.api.seek_position(targetSeekMs);
    }
  }
  function ensureLyricsDelegation(targetContainer) {
    if (!targetContainer || targetContainer._lyricsDelegationBound) return;
    if (typeof targetContainer.addEventListener !== "function") return;
    targetContainer._lyricsDelegationBound = true;
    targetContainer.addEventListener("click", (e) => {
      const target = e.target;
      const lineEl = target && target.closest ? target.closest(".line") : null;
      if (!lineEl) return;
      const rawIdx = typeof lineEl.getAttribute === "function" ? lineEl.getAttribute("data-line-idx") : null;
      const lIdx = rawIdx !== null ? parseInt(rawIdx, 10) : NaN;
      const line = Number.isFinite(lIdx) ? lyrics[lIdx] : null;
      if (!line || line.isStatic) return;
      const onWord = !!(target.closest && target.closest(".word-group, .line-secondary"));
      if (!onWord) return;
      e.stopPropagation();
      e.preventDefault();
      activateLineByIndex(lIdx);
    });
    targetContainer.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      const target = e.target;
      const lineEl = target && target.closest ? target.closest(".line") : null;
      if (!lineEl) return;
      const rawIdx = typeof lineEl.getAttribute === "function" ? lineEl.getAttribute("data-line-idx") : null;
      const lIdx = rawIdx !== null ? parseInt(rawIdx, 10) : NaN;
      const line = Number.isFinite(lIdx) ? lyrics[lIdx] : null;
      if (!line) return;
      e.stopPropagation();
      e.preventDefault();
      activateLineByIndex(lIdx);
    });
  }
  window.applyTrackBundle = function(bundle) {
    if (!bundle || typeof bundle !== "object") return;
    window.loadLyrics(
      bundle.lines,
      bundle.title,
      bundle.artist,
      bundle.source,
      bundle.elapsedMs,
      bundle.trackKey,
      bundle.savedOffset,
      bundle.beatPlan,
      bundle.offsetIsDefault,
      bundle.attribution
    );
    if (bundle.attribution !== void 0 && typeof window.setAttribution === "function") {
      window.setAttribution(bundle.attribution);
    }
    if (bundle.diagnostics !== void 0 && typeof window.setDiagnostics === "function") {
      window.setDiagnostics(bundle.diagnostics);
    }
    if (bundle.playing !== void 0 && typeof window.setPlaybackState === "function") {
      window.setPlaybackState(Boolean(bundle.playing));
    }
  };
  window.applySecondaryLines = function(trackKey, patches) {
    if (!Array.isArray(patches) || patches.length === 0) return;
    if (trackKey && typeof currentTrackKey === "string" && currentTrackKey && trackKey !== currentTrackKey) {
      return;
    }
    for (let i = 0; i < patches.length; i++) {
      const patch = patches[i];
      if (!patch || typeof patch.index !== "number") continue;
      const idx = patch.index;
      const line = lyrics[idx];
      const domObj = lyricDom[idx];
      if (!line || !domObj || !domObj.element || line.isBackground) continue;
      if (patch.transliteration && typeof patch.transliteration === "string") {
        line.transliteration = patch.transliteration;
        let romEl = domObj.element.querySelector ? domObj.element.querySelector(".line-romaji") : null;
        if (!romEl) {
          romEl = document.createElement("div");
          romEl.className = "line-secondary line-romaji";
          domObj.element.appendChild(romEl);
        }
        romEl.textContent = patch.transliteration;
      }
      if (patch.translation && typeof patch.translation === "string" && patch.translation !== line.transliteration) {
        line.translation = patch.translation;
        let transEl = domObj.element.querySelector ? domObj.element.querySelector(".line-trans") : null;
        if (!transEl) {
          transEl = document.createElement("div");
          transEl.className = "line-secondary line-trans";
          domObj.element.appendChild(transEl);
        }
        transEl.textContent = patch.translation;
      }
    }
    applySecondaryVisibility();
  };
  window.applyAudioFrame = function(frame) {
    if (!frame || typeof frame !== "object") return;
    if (!frame.active || audioReactiveMode !== "audio-reactive") {
      liveAudioFrame.active = false;
      lastLiveAudioFrameAt = 0;
      return;
    }
    const now = performance.now();
    const prevLiveSub = liveAudioFrame.sub || 0;
    const sub = Math.max(0, Math.min(1, Number(frame.sub) || 0));
    const mid = Math.max(0, Math.min(1, Number(frame.mid) || 0));
    const high = Math.max(0, Math.min(1, Number(frame.high) || 0));
    const flux = Math.max(0, Math.min(1, Number(frame.flux) || 0));
    liveAudioFrame = { sub, mid, high, flux, active: true };
    lastLiveAudioFrameAt = now;
    if (reducedMotion || !isPlaying || typeof document !== "undefined" && document.hidden) return;
    if (sliderBeat === 0 || beatLevel === 0) return;
    const strength = Math.min(1, Math.max(sub * 0.85, mid * 0.45 + flux * 0.65));
    beatTargetStrength = strength;
    const strengthStr = strength.toFixed(3);
    if (typeof document !== "undefined" && document.body && document.body.style) {
      setBodyBeatStrength(document.body, strengthStr);
      document.body.classList.toggle("beat-live", strength > 0.12);
    }
    const fluxHit = flux > 0.22;
    const subHit = sub > 0.45 && sub - prevLiveSub > 0.12;
    let isDropHit = false;
    if ((fluxHit || subHit) && now - lastAudioBeatImpulseAt > 130) {
      lastAudioBeatImpulseAt = now;
      const impulse = Math.min(1, Math.max(flux * 0.9 + sub * 0.35, subHit ? sub * 0.72 : 0));
      isDropHit = sub > 0.68 && flux > 0.4;
      triggerBeatTransient(impulse, isDropHit);
    } else if (high > 0.35 && now - lastAudioBeatImpulseAt > 90 && sliderBeat >= 35) {
      subSpringVel = Math.min(1.2, subSpringVel + high * 0.45);
    }
    if (typeof updateLiveAudioMoment === "function") {
      updateLiveAudioMoment(now, sub, mid, high, flux, isDropHit);
    }
    wakeRenderLoop();
  };
  window.setPlaybackState = function(playing) {
    const wasPlaying = isPlaying;
    wakeRenderLoop();
    const now = performance.now();
    if (playing && !isPlaying) {
      anchorPosMs = playheadMs;
      anchorWallMs = now;
      targetDriftMs = 0;
    } else if (!playing && isPlaying) {
      playheadMs = Math.max(predictedPlayhead(), renderMs);
      targetDriftMs = 0;
      anchorPosMs = playheadMs;
      anchorWallMs = now;
    }
    if (playing !== isPlaying) {
      renderMs = playheadMs;
    }
    isPlaying = playing;
    if (isPlaying && !wasPlaying && lyrics.length > 0) {
      renderProgress(playheadMs + latencyOffsetMs);
    }
    if (!isPlaying && wasPlaying) {
      updateTimer(playheadMs);
      if (lyrics.length > 0) {
        renderProgress(playheadMs + latencyOffsetMs);
      }
    }
    if (!isPlaying && gapChip) closeGapChip();
    playBtns.forEach((b) => b.classList.toggle("is-playing", isPlaying));
    document.body.classList.toggle("beat-paused", !isPlaying);
    if (playing !== wasPlaying && window.ProfileManager && typeof window.ProfileManager.renderSidebar === "function") {
      window.ProfileManager.renderSidebar();
    }
    lastTick = now;
  };
  var SEEK_GUARD_MS2 = _paprikaMods && _paprikaMods.SEEK_GUARD_MS || 900;
  var lastUserSeekAt = -Infinity;
  var SYNC_IGNORE_MS2 = _paprikaMods && _paprikaMods.SYNC_IGNORE_MS || 50;
  var SYNC_SNAP_MS2 = _paprikaMods && _paprikaMods.SYNC_SNAP_MS || 1200;
  var SYNC_GLIDE_MS2 = _paprikaMods && _paprikaMods.SYNC_GLIDE_MS || 320;
  var SYNC_GLIDE_TAU_MS2 = _paprikaMods && _paprikaMods.SYNC_GLIDE_TAU_MS || 90;
  window.syncPlayhead = function(ms, mode) {
    if (!_playbackClock) return;
    const now = performance.now();
    _playbackClock.anchorPosMs = anchorPosMs;
    _playbackClock.anchorWallMs = anchorWallMs;
    _playbackClock.targetDriftMs = targetDriftMs;
    _playbackClock.glideUntilMs = glideUntilMs;
    _playbackClock.lastUserSeekAt = lastUserSeekAt;
    const res = _playbackClock.sync(ms, mode, {
      isPlaying,
      playheadMs,
      renderMs,
      now
    });
    if (res.action === "ignore") return;
    anchorPosMs = _playbackClock.anchorPosMs;
    anchorWallMs = _playbackClock.anchorWallMs;
    targetDriftMs = _playbackClock.targetDriftMs;
    glideUntilMs = _playbackClock.glideUntilMs;
    if (res.action === "snap") {
      playheadMs = res.ms;
      renderMs = res.ms;
      if (window.audioDspClock) window.audioDspClock.reset();
      lastDisplayedSecond = -1;
      lastSideFillSecond = -1;
      lastArtFillSecond = -1;
      updateTimer(res.ms);
      if (res.movedBackward) resetAllLines();
      lastActiveSig = "";
      if (lyrics.length > 0) renderProgress(res.ms + latencyOffsetMs);
      wakeRenderLoop();
      return;
    }
    wakeRenderLoop();
    if (res.action === "drift") return;
    playheadMs = res.ms;
    renderMs = res.ms;
    if (window.audioDspClock) window.audioDspClock.reset();
    lastDisplayedSecond = -1;
    lastSideFillSecond = -1;
    lastArtFillSecond = -1;
    updateTimer(res.ms);
    lastActiveSig = "";
    if (lyrics.length > 0) renderProgress(res.ms + latencyOffsetMs);
  };
  function renderProgress(ms) {
    if (!lyrics || lyrics.length === 0 || !lyricDom || lyricDom.length === 0) return;
    const setIntroDotsDisplay = (val) => {
      const el = cachedIntroDotsEl || (cachedIntroDotsEl = document.getElementById("intro-dots"));
      if (el && cachedIntroDotsDisplay !== val) {
        el.style.display = val;
        cachedIntroDotsDisplay = val;
      }
    };
    if (lyrics.every((l) => Boolean(l && l.isStatic))) {
      setIntroDotsDisplay("none");
      updateBeatLive(ms);
      updateMoment(ms);
      return;
    }
    updateGapIndicator(ms);
    updateBeatLive(ms);
    updateMoment(ms);
    updateSectionDrive(ms);
    const isIntro = lyrics.length > 0 && ms < lyrics[0].startTimeMs;
    if (isIntro) {
      const firstStart = lyrics[0].startTimeMs;
      if (firstStart > GAP_MIN_MS2 && Settings.get("showCountdownChip", "1") !== "0") {
        setIntroDotsDisplay("flex");
        const introProgress = Math.min(1, Math.max(0, ms / Math.max(1, firstStart)));
        applyInterludeDots(introDotsEls, introLastOp, introLastTf, introProgress, Math.max(0, ms), Math.max(0, firstStart - ms), introLastGlow);
      } else {
        setIntroDotsDisplay("none");
      }
      if (lastActiveSig !== "-1") {
        resetAllLines();
        lastActiveSig = "-1";
        activeLineIdx = -1;
        scrollToActiveCluster([0]);
        updateLineDepthOfField([]);
      }
      lastRenderEnd = 0;
      return;
    } else {
      setIntroDotsDisplay("none");
    }
    if (window.customizationModules && window.customizationModules.stasis && lyrics.length > 0) {
      let curr = null;
      let next = null;
      for (let i = 0; i < lyrics.length; i++) {
        if (ms >= lyrics[i].startTimeMs && ms < lyrics[i].endTimeMs + 600) {
          curr = lyrics[i];
          next = lyrics[i + 1] || null;
          break;
        }
        if (ms < lyrics[i].startTimeMs) {
          next = lyrics[i];
          curr = lyrics[i - 1] || null;
          break;
        }
      }
      if (curr && next) {
        window.customizationModules.stasis.checkGap(curr, next, ms, lastFrameDeltaMs);
      } else {
        window.customizationModules.stasis.exitStasis();
      }
    }
    const currentActiveIndices = [];
    const leadActiveIndices = [];
    for (let i = 0; i < lyrics.length; i++) {
      const line = lyrics[i];
      if (ms >= line.startTimeMs - 160 && ms < line.endTimeMs + 260) {
        currentActiveIndices.push(i);
        if (!line.isBackground) leadActiveIndices.push(i);
      }
    }
    if (currentActiveIndices.length > 0) {
      const sig = currentActiveIndices.join(",");
      const activeChanged = sig !== lastActiveSig;
      if (activeChanged) {
        lastActiveSig = sig;
        activeLineIdx = currentActiveIndices[0];
        updateLineDepthOfField(currentActiveIndices);
      }
      const scrollAnchorIdx = leadActiveIndices.length > 0 ? leadActiveIndices[leadActiveIndices.length - 1] : currentActiveIndices[currentActiveIndices.length - 1];
      if (scrollAnchorIdx !== activeScrollLineIdx) {
        scrollToActiveCluster([scrollAnchorIdx]);
      }
    }
    const renderStart = Math.max(0, activeLineIdx >= 0 ? activeLineIdx - 2 : 0);
    const renderEnd = activeLineIdx >= 0 ? Math.min(lyrics.length, activeLineIdx + 4) : Math.min(lyrics.length, 6);
    for (let lIdx = renderStart; lIdx < renderEnd; lIdx++) {
      hydrateLine(lyricDom[lIdx]);
    }
    const resetStop = Math.min(lastRenderEnd - 1, lyrics.length - 1);
    for (let lIdx = renderEnd; lIdx <= resetStop; lIdx++) {
      const lDom = lyricDom[lIdx];
      if (lDom && lDom.isPassed) resetLineToFuture(lDom);
    }
    for (let lIdx = 0; lIdx < renderStart; lIdx++) {
      const lDom = lyricDom[lIdx];
      if (lDom && lDom.element && lDom.element.classList) lDom.element.classList.remove("is-settling");
      if (!lDom.isPassed) {
        lDom.isFuture = false;
        for (let wIdx = 0; wIdx < lDom.words.length; wIdx++) {
          const wDom = lDom.words[wIdx];
          for (let sIdx = 0; sIdx < wDom.syllables.length; sIdx++) {
            setSyllableState(wDom.syllables[sIdx], "passed", 100, null, null, lDom);
          }
        }
        lDom.isPassed = true;
      }
    }
    for (let lIdx = renderStart; lIdx < renderEnd; lIdx++) {
      const line = lyrics[lIdx];
      const lDom = lyricDom[lIdx];
      if (!lDom) continue;
      const isLineActive = currentActiveIndices.includes(lIdx);
      if (isLineActive) {
        if (lDom.element && lDom.element.classList) lDom.element.classList.remove("is-settling");
        lDom.isPassed = false;
        lDom.isFuture = false;
        const p = lDom.motion ? lineDistanceAt(lDom.motion, ms) : null;
        for (let wIdx = 0; wIdx < line.words.length; wIdx++) {
          const w = line.words[wIdx];
          const wDom = lDom.words[wIdx];
          for (let sIdx = 0; sIdx < w.syllables.length; sIdx++) {
            const s = w.syllables[sIdx];
            const sDom = wDom.syllables[sIdx];
            const sStart = s.startTimeMs;
            let fillPct;
            if (p !== null && sDom.motionW > 0) {
              fillPct = (p - sDom.motionD0) / sDom.motionW * 100;
            } else {
              const sEnd = s.endTimeMs && s.endTimeMs > sStart ? s.endTimeMs : sStart + 350;
              fillPct = (ms - sStart) / (sEnd - sStart) * 100;
            }
            const fill = Math.max(0, Math.min(100, fillPct));
            if (ms < sStart) {
              setSyllableState(sDom, "future", 0, null, ms, lDom, true);
            } else if (fill >= 100) {
              setSyllableState(sDom, "passed", 100, null, ms, lDom, true);
            } else {
              setSyllableState(sDom, "singing", fill, fill / 100, ms, lDom, true);
            }
          }
        }
      } else if (ms >= line.endTimeMs) {
        const keepSettling = activeLineIdx >= 0 && lIdx === activeLineIdx - 1;
        if (lDom.element && lDom.element.classList) {
          lDom.element.classList.toggle("is-settling", keepSettling);
        }
        if (!lDom.isPassed) {
          lDom.isFuture = false;
          for (let wIdx = 0; wIdx < lDom.words.length; wIdx++) {
            const wDom = lDom.words[wIdx];
            for (let sIdx = 0; sIdx < wDom.syllables.length; sIdx++) {
              setSyllableState(wDom.syllables[sIdx], "passed", 100, null, null, lDom);
            }
          }
          lDom.isPassed = true;
        }
      } else {
        resetLineToFuture(lDom);
      }
    }
    lastRenderEnd = renderEnd;
  }
  window.adjustLatency = function(deltaMs) {
    if (typeof deltaMs !== "number" || isNaN(deltaMs)) return;
    currentTrackOffsetIsDefault = false;
    latencyOffsetMs = Math.max(-3e3, Math.min(3e3, latencyOffsetMs + deltaMs));
    if (lastAutoTrackKey && currentTrackKey && currentTrackKey === lastAutoTrackKey && autoLatencyEligible()) {
      const player = autoLatencyPlayer();
      setAutoTrim(player, getAutoTrim(player) + deltaMs / 2);
    }
    if (window.renderLatencySlider) window.renderLatencySlider();
    updateLatencyUI();
    syncSettingsPanel();
    clearTimeout(latencySaveTimer);
    if (currentTrackKey && window.pywebview && window.pywebview.api) {
      latencySaveTimer = setTimeout(() => {
        window.pywebview.api.save_latency(currentTrackKey, latencyOffsetMs);
      }, 300);
    }
    if (lyrics.length > 0) {
      renderProgress(playheadMs + latencyOffsetMs);
    }
  };
  window.addEventListener("keydown", (e) => {
    const t = e.target;
    const typing = t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable);
    if (typing) return;
    const isBracketLeft = e.ctrlKey && (e.key === "[" || e.key === "{" || e.code === "BracketLeft");
    const isBracketRight = e.ctrlKey && (e.key === "]" || e.key === "}" || e.code === "BracketRight");
    const isZeroReset = e.ctrlKey && (e.key === "0" || e.code === "Digit0" || e.key === "\\" || e.code === "Backslash");
    if (isBracketLeft && !globalHotkeysBound) {
      e.preventDefault();
      window.adjustLatency(-50);
    } else if (isBracketRight && !globalHotkeysBound) {
      e.preventDefault();
      window.adjustLatency(50);
    } else if (isZeroReset) {
      e.preventDefault();
      resetLatencyToZero();
    } else if (e.ctrlKey && e.key === ",") {
      e.preventDefault();
      toggleSettings();
    } else if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === "t" || e.key === "T")) {
      e.preventDefault();
      toggleTranslations();
    }
  });
  (function initResizeHandles() {
    const handles = document.querySelectorAll(".resize-handle");
    if (!handles.length) return;
    const NORMAL_BOUNDS = { minW: 320, maxW: 1400, minH: 380, maxH: 1600 };
    const MINI_BOUNDS = { minW: 320, maxW: 900, minH: 380, maxH: 1200 };
    handles.forEach((handle) => {
      const dir = handle.dataset.dir || "se";
      let dragging = false;
      let startX = 0, startY = 0, startW = 0, startH = 0;
      let pendingW = 0, pendingH = 0;
      let lastW = 0, lastH = 0, lastDispatch = 0, rafId = null;
      const dispatch = () => {
        const api = window.pywebview && window.pywebview.api;
        if (api && api.resize_window) api.resize_window(pendingW, pendingH, dir);
      };
      const onMove = (e) => {
        if (!dragging) return;
        const dx = e.screenX - startX;
        const dy = e.screenY - startY;
        const b = miniMode ? MINI_BOUNDS : NORMAL_BOUNDS;
        if (dir.includes("e")) pendingW = Math.max(b.minW, Math.min(b.maxW, Math.round(startW + dx)));
        if (dir.includes("w")) pendingW = Math.max(b.minW, Math.min(b.maxW, Math.round(startW - dx)));
        if (dir.includes("s")) pendingH = Math.max(b.minH, Math.min(b.maxH, Math.round(startH + dy)));
        if (dir.includes("n")) pendingH = Math.max(b.minH, Math.min(b.maxH, Math.round(startH - dy)));
        if (!rafId) {
          rafId = requestAnimationFrame(() => {
            rafId = null;
            const now = performance.now();
            const changed = Math.abs(pendingW - lastW) >= 4 || Math.abs(pendingH - lastH) >= 4;
            if (!changed || now - lastDispatch < 30) return;
            lastW = pendingW;
            lastH = pendingH;
            lastDispatch = now;
            dispatch();
          });
        }
      };
      const endDrag = () => {
        if (!dragging) return;
        dragging = false;
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", endDrag);
        window.removeEventListener("blur", endDrag);
        document.body.classList.remove("resizing", "resizing-e", "resizing-w", "resizing-s", "resizing-n", "resizing-se", "resizing-sw", "resizing-ne", "resizing-nw");
        dispatch();
        const api = window.pywebview && window.pywebview.api;
        if (api && api.save_window_size) api.save_window_size(pendingW, pendingH);
      };
      handle.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
        dragging = true;
        startX = e.screenX;
        startY = e.screenY;
        startW = window.innerWidth;
        startH = window.innerHeight;
        pendingW = startW;
        pendingH = startH;
        lastW = startW;
        lastH = startH;
        lastDispatch = 0;
        document.body.classList.add("resizing", "resizing-" + dir);
        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", endDrag);
        window.addEventListener("blur", endDrag);
      });
    });
  })();
  var SOURCE_ICONS = {
    spotify: '<svg viewBox="0 0 24 24" width="13" height="13" fill="#1db954"><path d="M12 0C5.4 0 0 5.4 0 12s5.4 12 12 12 12-5.4 12-12S18.66 0 12 0zm5.521 17.34c-.24.359-.66.48-1.021.24-2.82-1.74-6.36-2.101-10.561-1.141-.418.122-.779-.179-.899-.539-.12-.421.18-.78.54-.9 4.56-1.021 8.52-.6 11.64 1.32.42.18.479.659.301 1.02zm1.44-3.3c-.301.42-.841.6-1.262.3-3.239-1.98-8.159-2.58-11.939-1.38-.479.12-1.02-.12-1.14-.6-.12-.48.12-1.021.6-1.141C9.6 9.9 15 10.561 18.72 12.84c.361.181.54.78.241 1.2zm.12-3.36C15.24 8.4 8.82 8.16 5.16 9.301c-.6.179-1.2-.181-1.38-.721-.18-.601.18-1.2.72-1.381 4.26-1.26 11.28-1.02 15.721 1.621.539.3.719 1.02.419 1.56-.299.421-1.02.599-1.559.3z"/></svg>',
    simpmusic: '<svg viewBox="0 0 24 24" width="13" height="13" fill="#ff4081"><path d="M12 3v10.55c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4V7h4V3h-6z"/></svg>',
    youtube: '<svg viewBox="0 0 24 24" width="13" height="13" fill="#ff0000"><path d="M23.498 6.186a3.016 3.016 0 0 0-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 0 0 .502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 0 0 2.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 0 0 2.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z"/></svg>',
    browser: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>',
    vlc: '<svg viewBox="0 0 24 24" width="13" height="13" fill="#ff8800"><path d="M13.2 2.1a1.4 1.4 0 0 0-2.4 0l-2.1 4.2h6.6zm-2.7 5.4-2.1 4.2h7.2l-2.1-4.2zm-2.7 5.4-2.7 5.4h12.4l-2.7-5.4zm-3.3 6.6-1.5 3c-.3.6.1 1.5.9 1.5h16.2c.8 0 1.2-.9.9-1.5l-1.5-3z"/></svg>',
    apple: '<svg viewBox="0 0 24 24" width="13" height="13" fill="#fc3c44"><path d="M18.71 19.5c-.83 1.24-1.71 2.45-3.05 2.47-1.34.03-1.77-.79-3.29-.79-1.53 0-2 .77-3.27.82-1.31.05-2.3-1.32-3.14-2.53C4.25 17 2.94 12.45 4.7 9.39c.87-1.52 2.43-2.48 4.12-2.51 1.28-.02 2.5.87 3.29.87.78 0 2.26-1.07 3.81-.91.65.03 2.47.26 3.64 1.98-.09.06-2.17 1.28-2.15 3.81.03 3.02 2.65 4.03 2.68 4.04-.03.07-.42 1.44-1.38 2.83M15.97 6.84c.64-.78 1.08-1.87.96-2.96-.93.04-2.07.62-2.73 1.4-.58.67-1.09 1.77-.96 2.84 1.04.08 2.1-.5 2.73-1.28z"/></svg>',
    apple_music: '<svg viewBox="0 0 24 24" width="13" height="13" fill="#fc3c44"><path d="M18.71 19.5c-.83 1.24-1.71 2.45-3.05 2.47-1.34.03-1.77-.79-3.29-.79-1.53 0-2 .77-3.27.82-1.31.05-2.3-1.32-3.14-2.53C4.25 17 2.94 12.45 4.7 9.39c.87-1.52 2.43-2.48 4.12-2.51 1.28-.02 2.5.87 3.29.87.78 0 2.26-1.07 3.81-.91.65.03 2.47.26 3.64 1.98-.09.06-2.17 1.28-2.15 3.81.03 3.02 2.65 4.03 2.68 4.04-.03.07-.42 1.44-1.38 2.83M15.97 6.84c.64-.78 1.08-1.87.96-2.96-.93.04-2.07.62-2.73 1.4-.58.67-1.09 1.77-.96 2.84 1.04.08 2.1-.5 2.73-1.28z"/></svg>',
    generic: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>'
  };
  var CANONICAL_SOURCES = [
    { id: "spotify", name: "Spotify", icon: "spotify", dot: "#1db954" },
    { id: "simpmusic", name: "SimpMusic", icon: "simpmusic", dot: "#ff4081" },
    { id: "youtube", name: "YouTube / Browser", icon: "youtube", dot: "#ff0000" },
    { id: "vlc", name: "VLC Media Player", icon: "vlc", dot: "#ff8800" },
    { id: "apple_music", name: "Apple Music", icon: "apple", dot: "#fc3c44" },
    { id: "generic", name: "Other Players", icon: "generic", dot: "#00d2ff" }
  ];
  var BUILTIN_PROFILES = {
    default: {
      id: "default",
      name: "Default",
      isBuiltin: true,
      latencyOffsetMs: 0,
      layout: "compact",
      lyricFont: "system",
      uiFont: "inter",
      beatLevel: 2,
      chromaLevel: 2,
      momentLevel: 2,
      ambientLevel: 2,
      tiltLevel: 2,
      sliderBeat: 45,
      sliderChroma: 30,
      sliderArt: 40,
      sliderParticles: 28,
      sliderParticleOpacity: 80,
      sliderParticleSize: 70,
      sliderMoments: 35,
      sliderTilt: 50,
      sliderBgBlur: 14,
      sliderBgPosterize: 0,
      sliderBgContrast: 128,
      sliderBgDim: 74,
      posterizeStyle: "off",
      bgJitter: false
    },
    vivid: {
      id: "vivid",
      name: "Vivid",
      isBuiltin: true,
      latencyOffsetMs: 0,
      layout: "compact",
      lyricFont: "system",
      uiFont: "inter",
      beatLevel: 4,
      chromaLevel: 3,
      momentLevel: 3,
      ambientLevel: 3,
      tiltLevel: 3,
      sliderBeat: 85,
      sliderChroma: 60,
      sliderArt: 50,
      sliderParticles: 48,
      sliderParticleOpacity: 90,
      sliderParticleSize: 85,
      sliderMoments: 65,
      sliderTilt: 75,
      sliderBgBlur: 10,
      sliderBgPosterize: 75,
      sliderBgContrast: 155,
      sliderBgDim: 82,
      posterizeStyle: "pop"
    },
    minimal: {
      id: "minimal",
      name: "Minimal",
      isBuiltin: true,
      latencyOffsetMs: 0,
      layout: "compact",
      lyricFont: "system",
      uiFont: "inter",
      beatLevel: 1,
      chromaLevel: 0,
      momentLevel: 0,
      ambientLevel: 0,
      tiltLevel: 0,
      sliderBeat: 20,
      sliderChroma: 0,
      sliderArt: 30,
      sliderParticles: 0,
      sliderParticleOpacity: 0,
      sliderParticleSize: 50,
      sliderMoments: 0,
      sliderTilt: 0,
      sliderBgBlur: 32,
      sliderBgPosterize: 0,
      sliderBgContrast: 100,
      sliderBgDim: 65,
      posterizeStyle: "off"
    },
    youtube: {
      id: "youtube",
      name: "YouTube & Web",
      isBuiltin: true,
      latencyOffsetMs: 180,
      layout: "compact",
      lyricFont: "system",
      uiFont: "inter",
      beatLevel: 2,
      chromaLevel: 2,
      momentLevel: 2,
      ambientLevel: 2,
      tiltLevel: 2,
      sliderBeat: 45,
      sliderChroma: 30,
      sliderArt: 40,
      sliderParticles: 28,
      sliderParticleOpacity: 80,
      sliderParticleSize: 70,
      sliderMoments: 35,
      sliderTilt: 50,
      sliderBgBlur: 14,
      sliderBgPosterize: 0,
      sliderBgContrast: 128,
      sliderBgDim: 74,
      posterizeStyle: "off",
      bgJitter: false
    },
    split: {
      id: "split",
      name: "Split Mode",
      isBuiltin: true,
      latencyOffsetMs: 0,
      layout: "split",
      lyricFont: "system",
      uiFont: "inter",
      beatLevel: 2,
      chromaLevel: 2,
      momentLevel: 2,
      ambientLevel: 2,
      tiltLevel: 2,
      sliderBeat: 45,
      sliderChroma: 30,
      sliderArt: 40,
      sliderParticles: 28,
      sliderParticleOpacity: 80,
      sliderParticleSize: 70,
      sliderMoments: 35,
      sliderTilt: 50,
      sliderBgBlur: 14,
      sliderBgPosterize: 55,
      sliderBgContrast: 128,
      sliderBgDim: 74,
      posterizeStyle: "silk"
    }
  };
  var DEFAULT_SOURCE_MAP = {
    "spotify": "default",
    "simpmusic": "default",
    "youtube": "youtube",
    "browser": "youtube",
    "vlc": "default",
    "apple_music": "default",
    "generic": "default"
  };
  var ProfileManager = {
    profiles: {},
    activeProfileId: "default",
    sourceMap: Object.assign({}, DEFAULT_SOURCE_MAP),
    autoSwitch: true,
    currentSource: null,
    availableSources: [],
    lockedSourceKey: null,
    lastAutoSwitchedSourceId: null,
    _saveTimer: null,
    init() {
      const storedProfiles = Settings.get("profiles_data", null);
      if (!storedProfiles) {
        this.profiles = JSON.parse(JSON.stringify(BUILTIN_PROFILES));
        const def = this.profiles.default;
        def.sliderBeat = parseInt(Settings.get("sliderBeat", "45"), 10);
        def.sliderChroma = parseInt(Settings.get("sliderChroma", "30"), 10);
        def.sliderArt = parseInt(Settings.get("sliderArt", "40"), 10);
        def.sliderParticles = parseInt(Settings.get("sliderParticles", "28"), 10);
        def.sliderParticleOpacity = parseInt(Settings.get("sliderParticleOpacity", "80"), 10);
        def.sliderParticleSize = parseInt(Settings.get("sliderParticleSize", "70"), 10);
        def.sliderMoments = parseInt(Settings.get("sliderMoments", "35"), 10);
        def.sliderTilt = parseInt(Settings.get("sliderTilt", "50"), 10);
        def.beatLevel = parseLevelSetting(Settings.get("beatLevel", 2));
        def.chromaLevel = parseLevelSetting(Settings.get("chromaLevel", 2));
        def.momentLevel = parseLevelSetting(Settings.get("momentLevel", 2));
        def.ambientLevel = parseLevelSetting(Settings.get("ambientLevel", 2));
        def.tiltLevel = parseLevelSetting(Settings.get("tiltLevel", 2));
        def.layout = Settings.get("layout", "compact");
        this.save();
      } else {
        try {
          this.profiles = JSON.parse(storedProfiles);
          for (const [k, v] of Object.entries(BUILTIN_PROFILES)) {
            if (!this.profiles[k]) {
              this.profiles[k] = JSON.parse(JSON.stringify(v));
            }
          }
        } catch (e) {
          this.profiles = JSON.parse(JSON.stringify(BUILTIN_PROFILES));
        }
      }
      const savedActive = Settings.get("activeProfileId", "default");
      this.activeProfileId = this.profiles[savedActive] ? savedActive : "default";
      const storedMap = Settings.get("profile_source_map", null);
      if (storedMap) {
        try {
          this.sourceMap = Object.assign({}, DEFAULT_SOURCE_MAP, JSON.parse(storedMap));
        } catch (e) {
          this.sourceMap = Object.assign({}, DEFAULT_SOURCE_MAP);
        }
      } else {
        this.sourceMap = Object.assign({}, DEFAULT_SOURCE_MAP);
      }
      this.autoSwitch = Settings.get("autoSwitchSources", "1") === "1";
      const syncFromBackend = () => {
        const api = window.pywebview && window.pywebview.api;
        if (api && api.get_profiles) {
          api.get_profiles().then((data) => {
            if (data && typeof data === "object" && Object.keys(data).length > 0) {
              if (data.profiles) this.profiles = Object.assign({}, this.profiles, data.profiles);
              if (data.sourceMap) this.sourceMap = Object.assign({}, this.sourceMap, data.sourceMap);
              if (typeof data.autoSwitch === "boolean") this.autoSwitch = data.autoSwitch;
              if (data.activeProfileId && this.profiles[data.activeProfileId]) {
                if (data.activeProfileId !== this.activeProfileId) {
                  this.applyProfile(data.activeProfileId, false);
                } else {
                  this.activeProfileId = data.activeProfileId;
                }
              }
              this.renderPills();
              this.renderProfilesPanel();
            }
          }).catch(() => {
          });
        }
      };
      if (window.pywebview && window.pywebview.api) {
        syncFromBackend();
      } else {
        window.addEventListener("pywebviewready", syncFromBackend);
      }
      this.renderPills();
      this.renderProfilesPanel();
      this.renderSidebar();
    },
    getActiveProfile() {
      return this.profiles[this.activeProfileId] || this.profiles.default || BUILTIN_PROFILES.default;
    },
    getActiveProfileLatency() {
      const prof = this.getActiveProfile();
      return typeof prof.latencyOffsetMs === "number" ? prof.latencyOffsetMs : 0;
    },
    updateActiveProfile(updates) {
      const active = this.getActiveProfile();
      Object.assign(active, updates);
      this.save();
      this.renderPills();
    },
    syncFromCurrentVisuals() {
      this.updateActiveProfile({
        sliderBeat,
        beatLevel,
        sliderChroma,
        chromaLevel,
        sliderArt,
        sliderParticles,
        ambientLevel,
        sliderParticleOpacity,
        sliderParticleSize,
        sliderMoments,
        momentLevel,
        sliderTilt,
        tiltLevel,
        sliderBgBlur,
        sliderBgPosterize,
        sliderBgContrast,
        sliderBgDim,
        posterizeStyle,
        bgJitter
      });
    },
    applyProfile(id, notify = false, reason = "") {
      if (!this.profiles[id]) id = "default";
      this.activeProfileId = id;
      const p = this.profiles[id];
      sliderBeat = p.sliderBeat ?? 45;
      beatLevel = p.beatLevel ?? 2;
      sliderChroma = p.sliderChroma ?? 30;
      chromaLevel = p.chromaLevel ?? 2;
      sliderArt = p.sliderArt ?? 40;
      sliderParticles = p.sliderParticles ?? 28;
      ambientLevel = p.ambientLevel ?? 2;
      sliderParticleOpacity = p.sliderParticleOpacity ?? 80;
      sliderParticleSize = p.sliderParticleSize ?? 70;
      sliderMoments = p.sliderMoments ?? 35;
      momentLevel = p.momentLevel ?? 2;
      sliderTilt = p.sliderTilt ?? 50;
      tiltLevel = p.tiltLevel ?? 2;
      sliderBgBlur = p.sliderBgBlur ?? 14;
      sliderBgPosterize = p.sliderBgPosterize ?? 0;
      sliderBgContrast = p.sliderBgContrast ?? 128;
      sliderBgDim = p.sliderBgDim ?? 74;
      posterizeStyle = p.posterizeStyle ?? "off";
      bgJitter = p.bgJitter ?? false;
      Settings.set("sliderBeat", sliderBeat);
      Settings.set("beatLevel", beatLevel);
      Settings.set("sliderChroma", sliderChroma);
      Settings.set("chromaLevel", chromaLevel);
      Settings.set("sliderArt", sliderArt);
      Settings.set("sliderParticles", sliderParticles);
      Settings.set("ambientLevel", ambientLevel);
      Settings.set("sliderParticleOpacity", sliderParticleOpacity);
      Settings.set("sliderParticleSize", sliderParticleSize);
      Settings.set("sliderMoments", sliderMoments);
      Settings.set("momentLevel", momentLevel);
      Settings.set("sliderTilt", sliderTilt);
      Settings.set("tiltLevel", tiltLevel);
      Settings.set("sliderBgBlur", sliderBgBlur);
      Settings.set("sliderBgPosterize", sliderBgPosterize);
      Settings.set("sliderBgContrast", sliderBgContrast);
      Settings.set("sliderBgDim", sliderBgDim);
      Settings.set("posterizeStyle", posterizeStyle);
      Settings.set("bgJitter", bgJitter ? "on" : "off");
      if (p.layout && LAYOUTS.includes(p.layout)) {
        layoutMode = p.layout;
        applyLayoutState();
      }
      if (p.lyricFont && typeof applyFont === "function") applyFont(p.lyricFont);
      if (p.uiFont && typeof applyUiFont === "function") applyUiFont(p.uiFont);
      if (currentTrackOffsetIsDefault) {
        latencyOffsetMs = typeof p.latencyOffsetMs === "number" ? p.latencyOffsetMs : 0;
        updateLatencyUI();
        if (lyrics.length > 0) {
          renderProgress((isPlaying ? predictedPlayhead() : playheadMs) + latencyOffsetMs);
        }
      }
      if (window.syncVisualSliders) window.syncVisualSliders();
      startBeatEngine();
      startMomentEngine();
      applyAmbientMode();
      applyTiltMode();
      document.documentElement.style.setProperty("--beat-bg-scale", (sliderBeatBg / 100).toFixed(2));
      document.documentElement.style.setProperty("--beat-art-scale", (sliderBeatArt / 100).toFixed(2));
      document.documentElement.style.setProperty("--art-slider-scale", (sliderArt / 100).toFixed(2));
      document.documentElement.style.setProperty("--tilt-amp", String(sliderTilt / 100 * 1.2));
      this.save();
      this.renderPills();
      this.renderProfilesPanel();
      syncSettingsPanel();
      wakeRenderLoop();
      if (notify) {
        showProfileToast(`Profile: ${p.name}${reason ? " • " + reason : ""}`);
      }
    },
    onSourceDetected(source, state) {
      if (state) {
        if (Array.isArray(state.available_sources)) {
          this.availableSources = state.available_sources;
        }
        this.lockedSourceKey = state.locked_source_key || null;
      }
      if (source && typeof source === "object") {
        this.currentSource = source;
      }
      this.renderPills();
      const popup = document.getElementById("quick-profile-popup");
      if (popup && !popup.hidden) {
        this.renderQuickSourcesList();
      }
      if (document.body.classList.contains("settings-open")) {
        this.renderLockDropdown();
      }
      if (this.autoSwitch && !this.lockedSourceKey && source && source.id) {
        const targetProfileId = this.sourceMap[source.id] || this.sourceMap[source.group] || this.sourceMap["generic"];
        if (targetProfileId && targetProfileId !== this.activeProfileId && this.profiles[targetProfileId]) {
          if (this.lastAutoSwitchedSourceId !== source.id) {
            this.lastAutoSwitchedSourceId = source.id;
            this.applyProfile(targetProfileId, true, `Auto-switched for ${source.name}`);
          }
        } else {
          this.lastAutoSwitchedSourceId = source.id;
        }
      }
    },
    switchAndLockSource(sourceKey, sourceName) {
      this.lockedSourceKey = sourceKey;
      const api = window.pywebview && window.pywebview.api;
      if (api && api.lock_source) {
        api.lock_source(sourceKey);
      }
      const matched = this.availableSources.find((s) => s.key === sourceKey || s.app_id === sourceKey);
      if (matched && matched.source) {
        this.currentSource = matched.source;
        if (this.autoSwitch) {
          const targetProf = this.sourceMap[matched.source.id] || this.sourceMap[matched.source.group] || this.sourceMap["generic"];
          if (targetProf && this.profiles[targetProf] && targetProf !== this.activeProfileId) {
            this.applyProfile(targetProf, false);
          }
        }
      }
      this.renderPills();
      this.renderQuickSourcesList();
      this.renderLockDropdown();
      showProfileToast(`Locked to ${sourceName || "player"} (keeps playing even if others play)`);
    },
    unlockSource() {
      this.lockedSourceKey = null;
      const api = window.pywebview && window.pywebview.api;
      if (api && api.unlock_source) {
        api.unlock_source();
      }
      this.renderPills();
      this.renderQuickSourcesList();
      this.renderLockDropdown();
      showProfileToast("Auto-following active music player");
    },
    createProfile(name) {
      name = (name || "").trim();
      if (!name) return;
      const newId = "profile_" + Date.now().toString(36);
      const active = this.getActiveProfile();
      const newProfile = Object.assign({}, active, {
        id: newId,
        name,
        isBuiltin: false
      });
      this.profiles[newId] = newProfile;
      this.applyProfile(newId, true, "Created profile");
      showProfileToast(`Created & activated profile "${name}"`);
      this.renderQuickProfileList();
      this.renderProfilesPanel();
    },
    deleteProfile(id) {
      const p = this.profiles[id];
      if (!p) return;
      if (p.isBuiltin) {
        showProfileToast("Built-in profiles cannot be deleted");
        return;
      }
      delete this.profiles[id];
      for (const src of Object.keys(this.sourceMap)) {
        if (this.sourceMap[src] === id) {
          this.sourceMap[src] = "default";
        }
      }
      if (this.activeProfileId === id) {
        this.applyProfile("default", true, "Fallback after deletion");
      } else {
        this.save();
        this.renderQuickProfileList();
        this.renderProfilesPanel();
      }
      showProfileToast(`Deleted profile "${p.name}"`);
    },
    setSourceMapping(sourceId, profileId) {
      this.sourceMap[sourceId] = profileId;
      if (sourceId === "youtube") {
        this.sourceMap["browser"] = profileId;
      }
      this.save();
      const pName = this.profiles[profileId] ? this.profiles[profileId].name : profileId;
      const sObj = CANONICAL_SOURCES.find((s) => s.id === sourceId);
      showProfileToast(`Mapped ${sObj ? sObj.name : sourceId} → ${pName}`);
    },
    save() {
      Settings.set("profiles_data", JSON.stringify(this.profiles));
      Settings.set("activeProfileId", this.activeProfileId);
      Settings.set("profile_source_map", JSON.stringify(this.sourceMap));
      Settings.set("autoSwitchSources", this.autoSwitch ? "1" : "0");
      if (this._saveTimer) clearTimeout(this._saveTimer);
      this._saveTimer = setTimeout(() => {
        const api = window.pywebview && window.pywebview.api;
        if (api && api.save_profiles) {
          api.save_profiles({
            activeProfileId: this.activeProfileId,
            autoSwitch: this.autoSwitch,
            profiles: this.profiles,
            sourceMap: this.sourceMap
          }).catch(() => {
          });
        }
      }, 500);
    },
    renderSidebar() {
      const src = this.currentSource || {
        id: "generic",
        name: "Media Player",
        icon: "generic"
      };
      const iconSvg = SOURCE_ICONS[src.icon] || SOURCE_ICONS[src.id] || SOURCE_ICONS.generic;
      const isLocked = !!this.lockedSourceKey;
      const sourceCard = document.getElementById("sidebar-current-source");
      const iconEl = document.getElementById("sidebar-source-icon");
      if (iconEl) iconEl.innerHTML = iconSvg;
      if (sourceCard) {
        const trackText = currentTrackMeta && currentTrackMeta.title ? `${currentTrackMeta.title}${currentTrackMeta.artist ? " • " + currentTrackMeta.artist : ""}` : isPlaying ? "Playing audio" : "Waiting for track...";
        sourceCard.dataset.tooltip = `${src.name || "Media Player"} • ${trackText}`;
        sourceCard.classList.toggle("is-locked", isLocked);
      }
      const lockBtn = document.getElementById("sidebar-lock-btn");
      const lockLocked = document.getElementById("sidebar-lock-locked");
      const lockUnlocked = document.getElementById("sidebar-lock-unlocked");
      if (lockBtn) {
        lockBtn.classList.toggle("active", isLocked);
        lockBtn.dataset.tooltip = isLocked ? `Locked: ${src.name || "Player"} (Click to auto-follow)` : `Auto-follow: ${src.name || "Player"} (Click to lock)`;
      }
      if (lockLocked) lockLocked.hidden = !isLocked;
      if (lockUnlocked) lockUnlocked.hidden = isLocked;
      const tTrans = document.getElementById("sb-toggle-trans");
      if (tTrans) {
        tTrans.classList.toggle("active", !!showSecondary);
        tTrans.dataset.tooltip = showSecondary ? "Pronunciation / Romaji: On" : "Pronunciation / Romaji: Off";
      }
      const tLayout = document.getElementById("sb-toggle-layout");
      if (tLayout) {
        const isSplit = layoutMode === "split";
        tLayout.classList.toggle("active", isSplit);
        tLayout.dataset.tooltip = isSplit ? "Layout: Split" : "Layout: Compact";
      }
      const tTop = document.getElementById("sb-toggle-ontop");
      if (tTop) {
        tTop.classList.toggle("active", !!alwaysOnTop);
        tTop.dataset.tooltip = alwaysOnTop ? "Always on Top: On" : "Always on Top: Off";
      }
      const tFs = document.getElementById("sb-toggle-fs");
      if (tFs) {
        tFs.classList.toggle("active", !!isFullscreen);
        tFs.dataset.tooltip = isFullscreen ? "Fullscreen: On (F11)" : "Fullscreen: Off (F11)";
      }
      const pinBtn = document.getElementById("sidebar-btn-pin");
      if (pinBtn) {
        pinBtn.classList.toggle("active", !!window.sidebarPinned);
        pinBtn.dataset.tooltip = window.sidebarPinned ? "Unpin island" : "Pin island open";
      }
      const rail = document.getElementById("latency-rail");
      if (rail) {
        rail.classList.toggle("pinned", !!window.sidebarPinned);
      }
      const footCtx = document.getElementById("island-foot-context");
      if (footCtx) {
        const pObj = this.profiles && this.profiles[this.activeProfileId];
        const pName = pObj ? pObj.name : "Default";
        footCtx.textContent = `${src.name || "Media Player"} · ${pName}`;
      }
      if (typeof window.syncIslandControls === "function") {
        window.syncIslandControls();
      }
      const valEl = document.getElementById("latency-rail-value");
      if (valEl) {
        valEl.textContent = `${latencyOffsetMs > 0 ? "+" : ""}${latencyOffsetMs}ms`;
      }
      if (window.renderLatencySlider) window.renderLatencySlider();
      if (typeof window.updateSidebarFloatingTip === "function") {
        window.updateSidebarFloatingTip();
      }
    },
    renderPills() {
      if (typeof this.renderSidebar === "function") {
        this.renderSidebar();
      }
    },
    renderQuickSourcesList() {
      const autoBtn = document.getElementById("qp-btn-auto-source");
      if (autoBtn) autoBtn.classList.toggle("active", !this.lockedSourceKey);
      const islandAutoBtn = document.getElementById("island-btn-auto-source");
      if (islandAutoBtn) islandAutoBtn.classList.toggle("active", !this.lockedSourceKey);
      const list = this.availableSources && this.availableSources.length > 0 ? this.availableSources : this.currentSource ? [{
        key: this.currentSource.raw_app_id || this.currentSource.id,
        app_id: this.currentSource.raw_app_id || this.currentSource.id,
        title: currentTrackMeta && currentTrackMeta.title || "Active Track",
        artist: currentTrackMeta && currentTrackMeta.artist || "",
        playing: isPlaying,
        source: this.currentSource,
        is_current: true,
        is_locked: !!this.lockedSourceKey
      }] : [];
      const populate = (container2, isIsland) => {
        if (!container2) return;
        container2.innerHTML = "";
        if (list.length === 0) {
          const empty = document.createElement("div");
          empty.className = isIsland ? "island-hub-item" : "qp-source-card";
          empty.style.opacity = "0.6";
          empty.style.cursor = "default";
          empty.innerHTML = isIsland ? `<div class="island-hub-left"><span class="island-hub-icon">${SOURCE_ICONS.generic}</span><div class="island-hub-meta"><span class="island-hub-name">No active player</span><span class="island-hub-sub">Play music to begin</span></div></div>` : `<div class="qp-source-left"><span class="qp-source-icon">${SOURCE_ICONS.generic}</span><div class="qp-source-meta"><span class="qp-source-name">No active player detected</span><span class="qp-source-track">Play audio in Spotify, YouTube, etc.</span></div></div>`;
          container2.appendChild(empty);
          return;
        }
        list.forEach((s) => {
          const card = document.createElement("div");
          const sInfo = s.source || {};
          const sId = sInfo.id || "generic";
          const sIcon = SOURCE_ICONS[sInfo.icon] || SOURCE_ICONS[sId] || SOURCE_ICONS.generic;
          const sName = sInfo.name || s.app_id || "Media Player";
          const isLocked = this.lockedSourceKey && (this.lockedSourceKey === s.key || this.lockedSourceKey === s.app_id || this.lockedSourceKey === sId);
          const isCur = s.is_current || this.currentSource && this.currentSource.id === sId;
          card.className = isIsland ? `island-hub-item ${isCur ? "active" : ""} ${isLocked ? "locked" : ""}` : `qp-source-card ${isCur ? "current" : ""} ${isLocked ? "locked" : ""}`;
          card.onclick = (e) => {
            e.stopPropagation();
            this.switchAndLockSource(s.key, sName);
          };
          const escTrack = s.title ? escapeHtml(s.title + (s.artist ? " • " + s.artist : "")) : s.playing ? "Playing" : "Ready";
          const badgeText = isLocked ? "Locked" : isCur ? "Active" : s.playing ? "Playing" : "Switch";
          card.innerHTML = isIsland ? `<div class="island-hub-left"><span class="island-hub-icon">${sIcon}</span><div class="island-hub-meta"><span class="island-hub-name">${escapeHtml(sName)}</span><span class="island-hub-sub">${escTrack}</span></div></div><span class="island-hub-badge">${badgeText}</span>` : `<div class="qp-source-left"><span class="qp-source-icon">${sIcon}</span><div class="qp-source-meta"><span class="qp-source-name">${escapeHtml(sName)}</span><span class="qp-source-track">${escTrack}</span></div></div><div class="qp-source-status-badge">${isLocked ? "<span>🔒 Locked</span>" : isCur ? "<span>Active</span>" : s.playing ? "<span>▶ Playing</span>" : "<span>Switch</span>"}</div>`;
          container2.appendChild(card);
        });
      };
      populate(document.getElementById("quick-sources-list"), false);
      populate(document.getElementById("island-sources-list"), true);
    },
    renderQuickProfileList() {
      const activeId = this.activeProfileId;
      const populate = (list, isIsland) => {
        if (!list) return;
        list.innerHTML = "";
        Object.values(this.profiles).forEach((prof) => {
          const row = document.createElement("div");
          row.className = isIsland ? `island-hub-item ${prof.id === activeId ? "active" : ""}` : `qp-popup-item ${prof.id === activeId ? "active" : ""}`;
          row.onclick = (e) => {
            e.stopPropagation();
            this.applyProfile(prof.id, true);
            if (!isIsland) closeQuickProfileMenu();
          };
          const nameSpan = document.createElement("span");
          nameSpan.textContent = prof.name;
          nameSpan.style.flex = "1";
          nameSpan.style.minWidth = "0";
          nameSpan.style.overflow = "hidden";
          nameSpan.style.textOverflow = "ellipsis";
          nameSpan.style.whiteSpace = "nowrap";
          row.appendChild(nameSpan);
          if (prof.id === activeId) {
            const check = document.createElement("span");
            check.className = isIsland ? "island-hub-badge" : "qp-popup-item-check";
            check.textContent = "✓";
            row.appendChild(check);
          }
          if (!prof.isBuiltin) {
            const delBtn = document.createElement("button");
            delBtn.type = "button";
            delBtn.className = isIsland ? "island-hub-del" : "qp-profile-del-btn";
            delBtn.innerHTML = "&times;";
            delBtn.title = `Delete "${prof.name}"`;
            delBtn.onclick = (e) => {
              e.stopPropagation();
              deleteProfileById(prof.id, e);
            };
            row.appendChild(delBtn);
          }
          list.appendChild(row);
        });
      };
      populate(document.getElementById("quick-profile-list"), false);
      populate(document.getElementById("island-profile-list"), true);
    },
    renderLockDropdown() {
      const select = document.getElementById("profile-source-lock-select");
      if (!select) return;
      select.innerHTML = '<option value="">Auto-Follow (Active Player)</option>';
      const sources = this.availableSources || [];
      sources.forEach((s) => {
        const opt = document.createElement("option");
        opt.value = s.key;
        const sName = s.source && s.source.name || s.app_id || "Player";
        opt.textContent = `${sName}${s.title ? ": " + s.title : ""}${s.playing ? " (Playing)" : ""}`;
        if (this.lockedSourceKey && (this.lockedSourceKey === s.key || this.lockedSourceKey === s.app_id)) {
          opt.selected = true;
        }
        select.appendChild(opt);
      });
      if (this.lockedSourceKey && !sources.some((s) => s.key === this.lockedSourceKey || s.app_id === this.lockedSourceKey)) {
        const opt = document.createElement("option");
        opt.value = this.lockedSourceKey;
        opt.textContent = `Locked: ${this.lockedSourceKey}`;
        opt.selected = true;
        select.appendChild(opt);
      }
      if (typeof window.syncCustomSelects === "function") window.syncCustomSelects();
    },
    renderProfilesPanel() {
      const select = document.getElementById("profile-select");
      if (!select) return;
      select.innerHTML = "";
      Object.values(this.profiles).forEach((p) => {
        const opt = document.createElement("option");
        opt.value = p.id;
        opt.textContent = p.name + (p.isBuiltin ? " (Built-in)" : "");
        if (p.id === this.activeProfileId) opt.selected = true;
        select.appendChild(opt);
      });
      const active = this.getActiveProfile();
      const delBtn = document.getElementById("btn-delete-profile");
      if (delBtn) {
        delBtn.disabled = !!active.isBuiltin;
        delBtn.style.opacity = active.isBuiltin ? "0.4" : "1";
        delBtn.style.cursor = active.isBuiltin ? "not-allowed" : "pointer";
      }
      const latDisplay = document.getElementById("profile-latency-display");
      if (latDisplay) {
        const lat = active.latencyOffsetMs || 0;
        latDisplay.textContent = `${lat > 0 ? "+" : ""}${lat}ms`;
      }
      const layoutCtrl = document.getElementById("profile-layout-control");
      if (layoutCtrl) {
        const btns = layoutCtrl.querySelectorAll(".seg-btn");
        btns.forEach((b) => {
          const isLayout = b.dataset.layout === (active.layout || "compact");
          b.classList.toggle("active", isLayout);
        });
      }
      const autoToggle = document.getElementById("profile-autoswitch-toggle");
      if (autoToggle) {
        autoToggle.checked = !!this.autoSwitch;
      }
      this.renderLockDropdown();
      const mappingList = document.getElementById("source-mapping-list");
      if (mappingList) {
        mappingList.innerHTML = "";
        CANONICAL_SOURCES.forEach((src) => {
          const row = document.createElement("div");
          row.className = "qp-row qp-static source-mapping-row";
          const info = document.createElement("div");
          info.className = "source-mapping-info";
          info.innerHTML = `
          <span class="source-mapping-icon">${SOURCE_ICONS[src.icon] || SOURCE_ICONS.generic}</span>
          <span class="source-mapping-name">${src.name}</span>
        `;
          const valWrap = document.createElement("div");
          valWrap.className = "qp-val";
          const selWrap = document.createElement("div");
          selWrap.className = "sp-select-wrap";
          const sel = document.createElement("select");
          sel.className = "sp-select";
          sel.onchange = (e) => {
            this.setSourceMapping(src.id, e.target.value);
          };
          const currentMappedProfile = this.sourceMap[src.id] || "default";
          Object.values(this.profiles).forEach((p) => {
            const opt = document.createElement("option");
            opt.value = p.id;
            opt.textContent = p.name;
            if (p.id === currentMappedProfile) opt.selected = true;
            sel.appendChild(opt);
          });
          selWrap.appendChild(sel);
          valWrap.appendChild(selWrap);
          row.appendChild(info);
          row.appendChild(valWrap);
          mappingList.appendChild(row);
        });
      }
      if (typeof initCustomSelects === "function") initCustomSelects();
    }
  };
  function initCustomSelects() {
    if (typeof window.syncCustomSelects === "function") {
      window.syncCustomSelects();
    }
  }
  if (!window._customSelectsGlobalBound) {
    window._customSelectsGlobalBound = true;
    window.addEventListener("click", () => {
      document.querySelectorAll(".sp-custom-select-menu").forEach((m) => {
        m.hidden = true;
        m.previousElementSibling?.classList.remove("active");
        m.previousElementSibling?.setAttribute("aria-expanded", "false");
      });
    });
  }
  window.initCustomSelects = initCustomSelects;
  window.ProfileManager = ProfileManager;
  ProfileManager.init();
  var _qpLastTrigger = null;
  window.toggleQuickProfileMenu = function(e) {
    if (e) e.stopPropagation();
    const popup = document.getElementById("quick-profile-popup");
    if (!popup) return;
    const isOpening = popup.hidden;
    if (isOpening) {
      const target = e && e.currentTarget || document.getElementById("sidebar-current-source") || document.getElementById("source-pill");
      _qpLastTrigger = target || null;
      const addRow = document.getElementById("qp-inline-add-row");
      if (addRow) addRow.hidden = true;
      ProfileManager.renderQuickSourcesList();
      ProfileManager.renderQuickProfileList();
      popup.hidden = false;
      if (target) {
        const rect = target.getBoundingClientRect();
        const popupWidth = popup.offsetWidth || 270;
        const popupHeight = Math.min(popup.offsetHeight || 320, window.innerHeight - 24);
        let left = rect.left;
        let top = rect.bottom + 8;
        if (rect.left > window.innerWidth / 2) {
          left = Math.max(12, rect.left - popupWidth - 10);
          top = Math.max(12, Math.min(rect.top - 12, window.innerHeight - popupHeight - 12));
        } else {
          if (left + popupWidth > window.innerWidth - 12) {
            left = Math.max(12, window.innerWidth - popupWidth - 12);
          }
          if (top + popupHeight > window.innerHeight - 12) {
            top = Math.max(12, window.innerHeight - popupHeight - 12);
          }
        }
        popup.style.left = `${Math.max(12, left)}px`;
        popup.style.top = `${Math.max(12, top)}px`;
      }
      const firstActive = popup.querySelector(".qp-popup-item.active, .qp-popup-item, .qp-popup-close");
      if (firstActive && typeof firstActive.focus === "function") firstActive.focus({ preventScroll: true });
    } else {
      closeQuickProfileMenu();
    }
  };
  window.closeQuickProfileMenu = function() {
    const popup = document.getElementById("quick-profile-popup");
    if (popup) popup.hidden = true;
    if (_qpLastTrigger && document.contains(_qpLastTrigger) && typeof _qpLastTrigger.focus === "function") {
      _qpLastTrigger.focus({ preventScroll: true });
    }
    _qpLastTrigger = null;
  };
  window.openProfilesSettings = function() {
    closeQuickProfileMenu();
    openSettings(true);
    openSettingsTab("profiles");
  };
  window.deleteProfileById = function(id, e) {
    if (e) e.stopPropagation();
    ProfileManager.deleteProfile(id);
  };
  window.toggleQuickAddProfileInput = function(e) {
    if (e) e.stopPropagation();
    const row = document.getElementById("qp-inline-add-row");
    if (!row) return;
    row.hidden = !row.hidden;
    if (!row.hidden) {
      const input = document.getElementById("qp-input-new-profile");
      if (input) {
        input.value = "";
        input.focus();
      }
    }
  };
  window.onQuickAddKeyDown = function(e) {
    if (e.key === "Enter") {
      e.preventDefault();
      submitQuickAddProfile(e);
    } else if (e.key === "Escape") {
      const row = document.getElementById("qp-inline-add-row");
      if (row) row.hidden = true;
    }
  };
  window.submitQuickAddProfile = function(e) {
    if (e) e.stopPropagation();
    const input = document.getElementById("qp-input-new-profile");
    if (!input) return;
    const val = input.value.trim();
    if (val) {
      ProfileManager.createProfile(val);
      input.value = "";
      const row = document.getElementById("qp-inline-add-row");
      if (row) row.hidden = true;
    }
  };
  window.promptNewProfile = function() {
    const row = document.getElementById("settings-inline-create-row");
    if (row) {
      row.hidden = false;
      const input = document.getElementById("settings-new-profile-input");
      if (input) {
        input.value = "";
        input.focus();
      }
    }
  };
  window.toggleSettingsAddProfile = function(show) {
    const row = document.getElementById("settings-inline-create-row");
    if (row) row.hidden = !show;
  };
  window.submitSettingsAddProfile = function() {
    const input = document.getElementById("settings-new-profile-input");
    if (!input) return;
    const val = input.value.trim();
    if (val) {
      ProfileManager.createProfile(val);
      input.value = "";
      window.toggleSettingsAddProfile(false);
    }
  };
  window.onSettingsAddKeyDown = function(e) {
    if (e.key === "Enter") {
      e.preventDefault();
      submitSettingsAddProfile();
    } else if (e.key === "Escape") {
      e.preventDefault();
      toggleSettingsAddProfile(false);
    }
  };
  window.duplicateCurrentProfile = function() {
    const active = ProfileManager.getActiveProfile();
    ProfileManager.createProfile(`${active.name} (Copy)`);
  };
  window.deleteCurrentProfile = function() {
    const active = ProfileManager.getActiveProfile();
    if (active.isBuiltin) {
      showProfileToast("Built-in profiles cannot be deleted");
      return;
    }
    ProfileManager.deleteProfile(active.id);
  };
  window.resetActiveProfileToDefaults = function() {
    const active = ProfileManager.getActiveProfile();
    if (BUILTIN_PROFILES[active.id]) {
      ProfileManager.profiles[active.id] = JSON.parse(JSON.stringify(BUILTIN_PROFILES[active.id]));
      ProfileManager.applyProfile(active.id, true, "Reset to factory defaults");
    } else {
      const def = BUILTIN_PROFILES.default;
      Object.assign(ProfileManager.profiles[active.id], {
        latencyOffsetMs: def.latencyOffsetMs,
        layout: def.layout,
        beatLevel: def.beatLevel,
        chromaLevel: def.chromaLevel,
        momentLevel: def.momentLevel,
        ambientLevel: def.ambientLevel,
        tiltLevel: def.tiltLevel,
        sliderBeat: def.sliderBeat,
        sliderChroma: def.sliderChroma,
        sliderArt: def.sliderArt,
        sliderParticles: def.sliderParticles,
        sliderParticleOpacity: def.sliderParticleOpacity,
        sliderParticleSize: def.sliderParticleSize,
        sliderMoments: def.sliderMoments,
        sliderTilt: def.sliderTilt,
        sliderBgBlur: def.sliderBgBlur ?? 14,
        sliderBgPosterize: def.sliderBgPosterize ?? 0,
        sliderBgContrast: def.sliderBgContrast ?? 128,
        sliderBgDim: def.sliderBgDim ?? 74,
        posterizeStyle: def.posterizeStyle ?? "off",
        bgJitter: def.bgJitter ?? false
      });
      ProfileManager.applyProfile(active.id, true, "Reset values to defaults");
    }
  };
  window.onProfileDropdownChange = function(val) {
    ProfileManager.applyProfile(val, true);
  };
  window.onSourceLockSelectChange = function(val) {
    if (!val) {
      ProfileManager.unlockSource();
    } else {
      const s = ProfileManager.availableSources.find((src) => src.key === val || src.app_id === val);
      const sName = s && s.source && s.source.name || val;
      ProfileManager.switchAndLockSource(val, sName);
    }
  };
  window.unlockSource = function(e) {
    if (e) e.stopPropagation();
    ProfileManager.unlockSource();
  };
  window.adjustProfileLatency = function(delta) {
    const prof = ProfileManager.getActiveProfile();
    const current = prof.latencyOffsetMs || 0;
    const next = Math.max(-2e3, Math.min(2e3, current + delta));
    ProfileManager.updateActiveProfile({ latencyOffsetMs: next });
    ProfileManager.renderProfilesPanel();
    if (currentTrackOffsetIsDefault) {
      latencyOffsetMs = next;
      updateLatencyUI();
      if (lyrics.length > 0) renderProgress((isPlaying ? predictedPlayhead() : playheadMs) + latencyOffsetMs);
    }
  };
  window.setProfileLayout = function(layout) {
    ProfileManager.updateActiveProfile({ layout });
    layoutMode = layout;
    applyLayoutState();
    syncSettingsPanel();
    ProfileManager.renderProfilesPanel();
  };
  window.toggleAutoSwitch = function(enabled) {
    ProfileManager.autoSwitch = !!enabled;
    ProfileManager.save();
    showProfileToast(enabled ? "Auto-switching enabled" : "Auto-switching disabled");
  };
  var toastTimer = null;
  window.showProfileToast = function(msg, duration = 2400) {
    const toast = document.getElementById("profile-toast");
    if (!toast) return;
    toast.textContent = msg;
    toast.classList.add("show");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.classList.remove("show");
      toastTimer = null;
    }, duration);
  };
  document.addEventListener("click", (e) => {
    const popup = document.getElementById("quick-profile-popup");
    if (popup && !popup.hidden && !popup.contains(e.target) && !e.target.closest(".source-pill")) {
      popup.hidden = true;
    }
  });
  window.toggleCurrentSourceLock = function(e) {
    if (e) e.stopPropagation();
    if (ProfileManager.lockedSourceKey) {
      ProfileManager.unlockSource();
    } else {
      const cur = ProfileManager.currentSource;
      let key = cur && cur.raw_app_id || cur && cur.id;
      if (Array.isArray(ProfileManager.availableSources) && ProfileManager.availableSources.length > 0) {
        const activeEntry = ProfileManager.availableSources.find((s) => s.playing) || ProfileManager.availableSources[0];
        if (activeEntry && activeEntry.key) {
          key = activeEntry.key;
        }
      }
      key = key || "media";
      ProfileManager.switchAndLockSource(key, cur && cur.name || "Current Player");
    }
  };
  if (typeof window !== "undefined") {
    Object.assign(window, {
      applyAmbientMode,
      applyFont,
      applySeek,
      applySettingsGroup,
      applyTiltMode,
      applyWindowOpacity,
      clearLyricsCache,
      cycleAmbient,
      cycleAutoLatency,
      cycleBeatMode,
      cycleCardPosition,
      cycleDefaultLatency,
      cycleHoverFade,
      cycleLayout,
      cycleLineSync,
      cycleLyricAlign,
      cycleMoments,
      cycleMotionStyle,
      cycleTilt,
      cycleWindowOpacity,
      importFonts,
      importTtml,
      momentHooks,
      momentStarts,
      openSettingsTab,
      predictedPlayhead,
      refreshFonts,
      refreshTtml,
      renderDiagnostics,
      renderFontPanel,
      renderTtmlPanel,
      reportRenderLoopError,
      rescanTtml,
      resetAllLines,
      resetTilt,
      revealFonts,
      revealTtml,
      runSettingsSearch,
      setFullscreen,
      setMiniBarRevealed,
      setMiniMode,
      setSyllableState,
      settingsGroupOpen,
      skipNext,
      skipPrevious,
      startBeatEngine,
      startMomentEngine,
      syncSettingsPanel,
      tick,
      toggleAlwaysOnTop,
      toggleClickThrough,
      toggleDiagnostics,
      toggleFullscreen,
      toggleMiniMode,
      toggleMotion,
      togglePlayback,
      toggleSimpMusicPlay,
      toggleTranslations,
      updateArtProgress,
      updateLineDepthOfField,
      updateMoment,
      wakeRenderLoop,
      windowAlphaTarget
    });
    Object.defineProperties(window, {
      ACCENT_GRID: { get: () => ACCENT_GRID, configurable: true },
      SOFT_BACK_MAX_MS: { get: () => SOFT_BACK_MAX_MS, configurable: true },
      SYNC_GLIDE_MS: { get: () => SYNC_GLIDE_MS2, configurable: true },
      SYNC_SNAP_MS: { get: () => SYNC_SNAP_MS2, configurable: true },
      airPipeline: { get: () => airPipeline, configurable: true },
      fontFacePromises: { get: () => fontFacePromises, configurable: true },
      fontFaceState: { get: () => fontFaceState, configurable: true },
      tiltRects: { get: () => tiltRects, configurable: true },
      activeLineIdx: { get: () => activeLineIdx, set: (v) => {
        activeLineIdx = v;
      }, configurable: true },
      ambientLevel: { get: () => ambientLevel, set: (v) => {
        ambientLevel = v;
      }, configurable: true },
      anchorPosMs: { get: () => anchorPosMs, set: (v) => {
        anchorPosMs = v;
      }, configurable: true },
      anchorWallMs: { get: () => anchorWallMs, set: (v) => {
        anchorWallMs = v;
      }, configurable: true },
      appliedAlpha: { get: () => appliedAlpha, set: (v) => {
        appliedAlpha = v;
      }, configurable: true },
      beatLevel: { get: () => beatLevel, set: (v) => {
        beatLevel = v;
      }, configurable: true },
      beatPlan: { get: () => beatPlan, set: (v) => {
        beatPlan = v;
      }, configurable: true },
      clickThrough: { get: () => clickThrough, set: (v) => {
        clickThrough = v;
      }, configurable: true },
      currentTrackMeta: { get: () => currentTrackMeta, set: (v) => {
        currentTrackMeta = v;
      }, configurable: true },
      diagnostics: { get: () => diagnostics, set: (v) => {
        diagnostics = v;
      }, configurable: true },
      fontLibrary: { get: () => fontLibrary, set: (v) => {
        fontLibrary = v;
      }, configurable: true },
      fontListSig: { get: () => fontListSig, set: (v) => {
        fontListSig = v;
      }, configurable: true },
      fontStatusText: { get: () => fontStatusText, set: (v) => {
        fontStatusText = v;
      }, configurable: true },
      glideUntilMs: { get: () => glideUntilMs, set: (v) => {
        glideUntilMs = v;
      }, configurable: true },
      hoverFade: { get: () => hoverFade, set: (v) => {
        hoverFade = v;
      }, configurable: true },
      hoverFadeCtrl: { get: () => hoverFadeCtrl, set: (v) => {
        hoverFadeCtrl = v;
      }, configurable: true },
      hoverFadeInside: { get: () => hoverFadeInside, set: (v) => {
        hoverFadeInside = v;
      }, configurable: true },
      isFullscreen: { get: () => isFullscreen, set: (v) => {
        isFullscreen = v;
      }, configurable: true },
      isPlaying: { get: () => isPlaying, set: (v) => {
        isPlaying = v;
      }, configurable: true },
      lastActiveSig: { get: () => lastActiveSig, set: (v) => {
        lastActiveSig = v;
      }, configurable: true },
      lastTick: { get: () => lastTick, set: (v) => {
        lastTick = v;
      }, configurable: true },
      lastUserSeekAt: { get: () => lastUserSeekAt, set: (v) => {
        lastUserSeekAt = v;
      }, configurable: true },
      latencyOffsetMs: { get: () => latencyOffsetMs, set: (v) => {
        latencyOffsetMs = v;
      }, configurable: true },
      lineSyncMode: { get: () => lineSyncMode, set: (v) => {
        lineSyncMode = v;
      }, configurable: true },
      lyricDom: { get: () => lyricDom, set: (v) => {
        lyricDom = v;
      }, configurable: true },
      lyricFontName: { get: () => lyricFontName, set: (v) => {
        lyricFontName = v;
      }, configurable: true },
      lyrics: { get: () => lyrics, set: (v) => {
        lyrics = v;
      }, configurable: true },
      miniMode: { get: () => miniMode, set: (v) => {
        miniMode = v;
      }, configurable: true },
      momentLevel: { get: () => momentLevel, set: (v) => {
        momentLevel = v;
      }, configurable: true },
      momentPlan: { get: () => momentPlan, set: (v) => {
        momentPlan = v;
      }, configurable: true },
      opacityIndex: { get: () => opacityIndex, set: (v) => {
        opacityIndex = v;
      }, configurable: true },
      playheadMs: { get: () => playheadMs, set: (v) => {
        playheadMs = v;
      }, configurable: true },
      renderLoopActive: { get: () => renderLoopActive, set: (v) => {
        renderLoopActive = v;
      }, configurable: true },
      renderMs: { get: () => renderMs, set: (v) => {
        renderMs = v;
      }, configurable: true },
      savedLineSync: { get: () => savedLineSync, set: (v) => {
        savedLineSync = v;
      }, configurable: true },
      sliderParticles: { get: () => sliderParticles, set: (v) => {
        sliderParticles = v;
      }, configurable: true },
      targetDriftMs: { get: () => targetDriftMs, set: (v) => {
        targetDriftMs = v;
      }, configurable: true },
      tiltFrame: { get: () => tiltFrame, set: (v) => {
        tiltFrame = v;
      }, configurable: true },
      tiltLevel: { get: () => tiltLevel, set: (v) => {
        tiltLevel = v;
      }, configurable: true },
      tiltMode: { get: () => tiltMode, set: (v) => {
        tiltMode = v;
      }, configurable: true },
      ttmlSnapshot: { get: () => ttmlSnapshot, set: (v) => {
        ttmlSnapshot = v;
      }, configurable: true }
    });
  }
})();
