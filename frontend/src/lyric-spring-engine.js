// @ts-check
/**
 * Unified Expressive Spring Engine for Paprika Lyrics.
 *
 * Pure ES module with zero top-level `window`/`document` access so it can be
 * imported directly in Node unit tests as well as bundled by esbuild into `ui/app.js`.
 *
 * Ownership:
 * - Syllable spring owns ONLY `.syllable` `style.transform` (`translate3d(0, y, 0) scale(s)`)
 *   and `--syl-energy` (glow bloom), keeping `transform-origin: bottom center`.
 * - Line cascade engine owns ONLY `.line` standalone CSS `style.translate` (`0 Ypx`),
 *   never touching `style.transform` (owned by DoF).
 * - Pure helper `computeCharWaveBump()` drives a single-pass Gaussian swell on held notes.
 */

export const SYLLABLE_SPRING_PRESETS = {
  apple_flow: {
    k: 280,
    c: 29.45, // zeta ~= 0.88
    yMinRatio: -0.10,
    yMaxRatio: -0.15,
    onsetImpulseRatio: 1.2,
    sNormal: 1.04,
    sPeakMax: 1.09,
  },
  silk_glide: {
    k: 190,
    c: 27.57, // zeta = 1.00
    yMinRatio: -0.08,
    yMaxRatio: -0.12,
    onsetImpulseRatio: 0.5,
    sNormal: 1.025,
    sPeakMax: 1.065,
  },
  kinetic_bounce: {
    k: 320,
    c: 25.76, // zeta ~= 0.72 (single crisp elastic settle)
    yMinRatio: -0.12,
    yMaxRatio: -0.18,
    onsetImpulseRatio: 2.0,
    sNormal: 1.06,
    sPeakMax: 1.12,
  },
  minimal_fade: {
    k: 0,
    c: 0,
    yMinRatio: 0,
    yMaxRatio: 0,
    onsetImpulseRatio: 0,
    sNormal: 1.0,
    sPeakMax: 1.0,
  },
};

export const SCROLL_SPRING_PRESETS = {
  springy: { k: 190, c: 24.8 },
  smooth: { k: 120, c: 21.91 },
  subtle: { k: 160, c: 25.3 },
  off: { k: 360, c: 37.95 },
};

// Staggered per-line cascade presets using continuous velocity impulses (zero frame-0 jump).
// baseVel tuned so peak displacement from rest reaches ~18px (springy), ~12px (smooth), ~7px (subtle).
export const LINE_CASCADE_PRESETS = {
  springy: { k: 200, c: 26.02, staggerMs: 48, baseVel: 820 }, // zeta ~= 0.92, peak ~= 18px
  smooth: { k: 135, c: 23.24, staggerMs: 38, baseVel: 460 },  // zeta = 1.00, peak ~= 12px
  subtle: { k: 175, c: 26.46, staggerMs: 24, baseVel: 315 },  // zeta = 1.00, peak ~= 7px
  off: { k: 0, c: 0, staggerMs: 0, baseVel: 0 },
};

export const SPRING_MASS = 1.0;
export const MAX_DT_MS = 45;
export const SUBSTEP_THRESHOLD_MS = 16.67;

export const Y_SETTLE_EPS = 0.02;
export const VY_SETTLE_EPS = 0.1;
export const S_SETTLE_EPS = 0.0005;
export const VS_SETTLE_EPS = 0.005;

export const LINE_Y_SETTLE_EPS = 0.08;
export const LINE_VY_SETTLE_EPS = 0.5;

export const DEFAULT_FONT_SIZE_PX = 36;
export const SUSTAIN_MIN_DURATION_MS = 550;
export const CHAR_WAVE_MIN_DURATION_MS = 650;
export const CHAR_WAVE_SIGMA = 0.22;
export const BASELINE_SETTLE_MS = 520;
export const CHORUS_SWELL_BOOST = 1.15;

/**
 * @param {number} val
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clamp(val, min, max) {
  return val < min ? min : (val > max ? max : val);
}

/**
 * @param {number} edge0
 * @param {number} edge1
 * @param {number} x
 * @returns {number}
 */
function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / Math.max(1e-6, edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * @param {number} [fontSizePx]
 * @returns {number}
 */
function safeFontSize(fontSizePx) {
  return (typeof fontSizePx === 'number' && Number.isFinite(fontSizePx) && fontSizePx > 0)
    ? fontSizePx
    : DEFAULT_FONT_SIZE_PX;
}

/**
 * Resolves critically-damped (or near-critically-damped) scroll spring constants.
 * @param {string} [mode='springy']
 * @returns {{ k: number, c: number, m: number }}
 */
export function resolveScrollPreset(mode = 'springy') {
  const key = (mode && Object.prototype.hasOwnProperty.call(SCROLL_SPRING_PRESETS, mode))
    ? mode
    : 'springy';
  const preset = SCROLL_SPRING_PRESETS[key];
  return { k: preset.k, c: preset.c, m: SPRING_MASS };
}

/**
 * Resolves syllable spring constants scaled by `syllable_settle_ms` while
 * preserving the exact damping ratio (zeta = c / (2 * sqrt(k * m))).
 * @param {string} [style='apple_flow']
 * @param {number} [settleMs=520]
 */
export function resolveSyllablePreset(style = 'apple_flow', settleMs = BASELINE_SETTLE_MS) {
  const key = (style && Object.prototype.hasOwnProperty.call(SYLLABLE_SPRING_PRESETS, style))
    ? style
    : 'apple_flow';
  const base = SYLLABLE_SPRING_PRESETS[key];
  if (key === 'minimal_fade') {
    return {
      style: key,
      k: 0,
      c: 0,
      m: SPRING_MASS,
      yMinRatio: 0,
      yMaxRatio: 0,
      onsetImpulseRatio: 0,
      sNormal: 1.0,
      sPeakMax: 1.0,
    };
  }
  const safeSettle = (typeof settleMs === 'number' && Number.isFinite(settleMs) && settleMs > 0)
    ? settleMs
    : BASELINE_SETTLE_MS;
  const f = clamp(BASELINE_SETTLE_MS / safeSettle, 0.55, 1.8);
  return {
    style: key,
    k: base.k * f * f,
    c: base.c * f,
    m: SPRING_MASS,
    yMinRatio: base.yMinRatio,
    yMaxRatio: base.yMaxRatio,
    onsetImpulseRatio: base.onsetImpulseRatio,
    sNormal: base.sNormal,
    sPeakMax: base.sPeakMax,
  };
}

/**
 * Computes the steady target (y, s) for a syllable without any sine oscillation,
 * rotation, or horizontal drift.
 * @param {string} state - 'future' | 'singing' | 'passed'
 * @param {object} [opts]
 * @param {number} [opts.durationMs=250]
 * @param {number} [opts.progress=0]
 * @param {number} [opts.fontSizePx=36]
 * @param {boolean} [opts.isChorus=false]
 * @param {string} [opts.mainAnimationStyle='apple_flow']
 * @param {number} [opts.wordMotionIntensity=1.0]
 * @param {number} [opts.syllableSettleMs=520]
 * @param {boolean} [opts.syllablePopEnabled=true] - gates singing lift & normal scale
 * @param {boolean} [opts.syllableStretchEnabled=true] - gates sustained-note swell (>=550ms)
 * @param {boolean} [opts.reducedMotion=false]
 * @returns {{ yTarget: number, sTarget: number }}
 */
export function computeSyllableTarget(state, opts = {}) {
  if (state !== 'singing' || opts.reducedMotion) {
    return { yTarget: 0, sTarget: 1.0 };
  }
  const style = opts.mainAnimationStyle || 'apple_flow';
  if (style === 'minimal_fade') {
    return { yTarget: 0, sTarget: 1.0 };
  }
  const rawIntensity = typeof opts.wordMotionIntensity === 'number' ? opts.wordMotionIntensity : 1.0;
  const intensity = Number.isFinite(rawIntensity) ? clamp(rawIntensity, 0, 2.0) : 1.0;
  if (intensity <= 0) {
    return { yTarget: 0, sTarget: 1.0 };
  }

  const preset = resolveSyllablePreset(style, opts.syllableSettleMs);
  const fontSize = safeFontSize(opts.fontSizePx);
  const dur = (typeof opts.durationMs === 'number' && Number.isFinite(opts.durationMs))
    ? opts.durationMs
    : 250;
  const durFactor = clamp((dur - 120) / 880, 0, 1);

  const popEnabled = opts.syllablePopEnabled !== false;
  const yRatio = preset.yMinRatio + (preset.yMaxRatio - preset.yMinRatio) * durFactor;
  const yTarget = popEnabled ? (yRatio * fontSize * intensity) : 0;

  let sTarget = 1.0;
  const normalScale = popEnabled
    ? (1.0 + (preset.sNormal - 1.0) * intensity)
    : 1.0;

  const stretchEnabled = opts.syllableStretchEnabled !== false;
  if (stretchEnabled && dur >= SUSTAIN_MIN_DURATION_MS) {
    const p = clamp(typeof opts.progress === 'number' ? opts.progress : 0, 0, 1);
    // Smooth monotonic-up, smooth-release Hermite envelope (zero sine wobble).
    let env = 1.0;
    if (p < 0.35) {
      env = smoothstep(0, 0.35, p);
    } else if (p > 0.72) {
      env = 1.0 - smoothstep(0.72, 1.0, p);
    }
    const sustainFactor = clamp((dur - SUSTAIN_MIN_DURATION_MS) / 950, 0.35, 1.0);
    const chorusBoost = opts.isChorus ? CHORUS_SWELL_BOOST : 1.0;
    const peakBonus = (preset.sPeakMax - 1.0) * sustainFactor * chorusBoost * intensity;
    const sustainScale = 1.0 + peakBonus * env;
    // Never dip below the normal tactile scale mid-envelope if pop is enabled.
    sTarget = Math.max(normalScale, sustainScale);
  } else {
    sTarget = normalScale;
  }

  return { yTarget, sTarget };
}

/**
 * Pure single-pass Gaussian traveling bump centered at `progress` (0..1) for
 * held-note character motion (`durationMs >= 650ms`). Smoothly fades at 0 and 1.
 * @param {number} charIdx
 * @param {number} numChars
 * @param {number} progress
 * @returns {number} Normalized bump amplitude in [0, 1].
 */
export function computeCharWaveBump(charIdx, numChars, progress) {
  if (numChars <= 1) return 0;
  const p = clamp(progress, 0, 1);
  const env = smoothstep(0, 0.15, p) * (1 - smoothstep(0.85, 1.0, p));
  if (env <= 0) return 0;
  const norm = charIdx / (numChars - 1);
  const dist = norm - p;
  return Math.exp(-(dist * dist) / (2 * CHAR_WAVE_SIGMA * CHAR_WAVE_SIGMA)) * env;
}

/**
 * @param {number} y
 * @param {number} s
 * @returns {string}
 */
function formatTransform(y, s) {
  return `translate3d(0, ${y.toFixed(3)}px, 0) scale(${s.toFixed(4)})`;
}

/**
 * Creates a pooled, zero-allocation lyric syllable spring engine instance.
 */
export function createLyricSpringEngine() {
  /** @type {Set<any>} */
  const active = new Set();

  /**
   * @param {any} sylDom
   */
  function ensureState(sylDom) {
    if (!sylDom._spring) {
      sylDom._spring = {
        y: 0,
        vy: 0,
        yTarget: 0,
        s: 1.0,
        vs: 0,
        sTarget: 1.0,
        k: 280,
        c: 29.45,
        fontSizePx: DEFAULT_FONT_SIZE_PX,
        prevState: 'future',
        lastTf: '',
        lastEnergy: '',
      };
    }
    return sylDom._spring;
  }

  /**
   * @param {any} el
   * @param {any} st
   */
  function clearElementStyles(el, st) {
    if (!el || !el.style) return;
    if (st.lastTf !== '') {
      st.lastTf = '';
      el.style.transform = '';
    }
    if (st.lastEnergy !== '') {
      st.lastEnergy = '';
      if (typeof el.style.removeProperty === 'function') {
        el.style.removeProperty('--syl-energy');
      }
    }
  }

  /**
   * Updates the target for a syllable based on playback state & customization options.
   * Fires a single onset kinetic velocity impulse on `future -> singing`, and preserves
   * velocity continuity across `singing -> passed`.
   * @param {any} sylDom
   * @param {string} state
   * @param {object} [opts]
   */
  function setTarget(sylDom, state, opts = {}) {
    if (!sylDom || !sylDom.element) return;
    const style = opts.mainAnimationStyle || 'apple_flow';
    const rawIntensity = typeof opts.wordMotionIntensity === 'number' ? opts.wordMotionIntensity : 1.0;
    const intensity = Number.isFinite(rawIntensity) ? clamp(rawIntensity, 0, 2.0) : 1.0;
    const fontSize = safeFontSize(opts.fontSizePx);

    if (opts.reducedMotion || style === 'minimal_fade' || intensity <= 0) {
      if (sylDom._spring) {
        const st = sylDom._spring;
        st.y = 0;
        st.vy = 0;
        st.yTarget = 0;
        st.s = 1.0;
        st.vs = 0;
        st.sTarget = 1.0;
        st.prevState = state;
        clearElementStyles(sylDom.element, st);
        active.delete(sylDom);
      }
      return;
    }

    const { yTarget, sTarget } = computeSyllableTarget(state, opts);
    const hasExisting = Boolean(sylDom._spring && active.has(sylDom));
    if (!hasExisting && yTarget === 0 && sTarget === 1.0) {
      if (sylDom._spring) sylDom._spring.prevState = state;
      return;
    }

    const st = ensureState(sylDom);
    const preset = resolveSyllablePreset(style, opts.syllableSettleMs);
    const prevState = st.prevState;
    st.k = preset.k;
    st.c = preset.c;
    st.fontSizePx = fontSize;
    st.yTarget = yTarget;
    st.sTarget = sTarget;

    // Single-shot onset kinetic impulse on future -> singing transition.
    if (prevState !== 'singing' && state === 'singing' && opts.syllablePopEnabled !== false) {
      st.vy -= preset.onsetImpulseRatio * fontSize * intensity;
    }
    st.prevState = state;
    active.add(sylDom);
  }

  /**
   * Advances all active syllable springs by `deltaMs` (clamped & sub-stepped).
   * Returns `true` when all springs have settled (safe for idle parking).
   * @param {number} deltaMs
   * @returns {boolean}
   */
  function step(deltaMs) {
    if (active.size === 0) return true;

    const clampedMs = clamp(
      (typeof deltaMs === 'number' && Number.isFinite(deltaMs) && deltaMs > 0) ? deltaMs : 16.6,
      0.1,
      MAX_DT_MS
    );
    const steps = clampedMs > 8.33 ? Math.ceil(clampedMs / 8.33) : 1;
    const h = (clampedMs / 1000) / steps;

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
        st.y = 0;
        st.vy = 0;
        st.s = 1.0;
        st.vs = 0;
        clearElementStyles(el, st);
        active.delete(sylDom);
        continue;
      }

      for (let i = 0; i < steps; i++) {
        const ay = -k * (st.y - st.yTarget) - c * st.vy;
        st.vy += ay * h;
        st.y += st.vy * h;

        const as = -k * (st.s - st.sTarget) - c * st.vs;
        st.vs += as * h;
        st.s += st.vs * h;
      }

      const ySettled = Math.abs(st.y - st.yTarget) < Y_SETTLE_EPS && Math.abs(st.vy) < VY_SETTLE_EPS;
      const sSettled = Math.abs(st.s - st.sTarget) < S_SETTLE_EPS && Math.abs(st.vs) < VS_SETTLE_EPS;

      if (ySettled) {
        st.y = st.yTarget;
        st.vy = 0;
      }
      if (sSettled) {
        st.s = st.sTarget;
        st.vs = 0;
      }

      if (ySettled && sSettled && st.yTarget === 0 && st.sTarget === 1.0) {
        clearElementStyles(el, st);
        active.delete(sylDom);
        continue;
      }

      const tf = formatTransform(st.y, st.s);
      if (tf !== st.lastTf) {
        st.lastTf = tf;
        el.style.transform = tf;
      }

      // Spring-driven glow bloom energy (0..1), quantized to 2 decimals.
      const liftNorm = Math.abs(st.y) / Math.max(1, 0.14 * st.fontSizePx);
      const scaleNorm = Math.max(0, st.s - 1.0) / 0.09;
      const energyStr = clamp(Math.max(liftNorm, scaleNorm), 0, 1).toFixed(2);
      if (energyStr !== st.lastEnergy && typeof el.style.setProperty === 'function') {
        st.lastEnergy = energyStr;
        el.style.setProperty('--syl-energy', energyStr);
      }
    }

    return active.size === 0;
  }

  /**
   * Immediately snaps and clears all active syllable springs.
   */
  function clearAll() {
    for (const sylDom of active) {
      const st = sylDom._spring;
      if (st) {
        st.y = 0;
        st.vy = 0;
        st.yTarget = 0;
        st.s = 1.0;
        st.vs = 0;
        st.sTarget = 1.0;
        st.prevState = 'future';
        clearElementStyles(sylDom && sylDom.element, st);
      }
    }
    active.clear();
  }

  /**
   * Immediately clears a single syllable spring (e.g. hard line reset).
   * @param {any} sylDom
   */
  function clearOne(sylDom) {
    if (!sylDom) return;
    if (sylDom._spring) {
      const st = sylDom._spring;
      st.y = 0;
      st.vy = 0;
      st.yTarget = 0;
      st.s = 1.0;
      st.vs = 0;
      st.sTarget = 1.0;
      st.prevState = 'future';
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
    isSettled: () => active.size === 0,
  };
}

/**
 * Pooled JS per-line staggered cascade engine (Apple Music / AMLL signature).
 * Owns ONLY each `.line`'s standalone CSS `style.translate` property (`0 Ypx`).
 * Keeps `y` continuous from its current value and fires a staggered velocity impulse
 * once each line's `delayMs` elapses (zero frame-0 teleport/jump).
 */
export function createLineCascadeEngine() {
  /** @type {Set<any>} */
  const active = new Set();

  /**
   * @param {any} lDom
   */
  function ensureState(lDom) {
    if (!lDom._cascade) {
      lDom._cascade = {
        y: 0,
        vy: 0,
        k: 200,
        c: 26.02,
        delayMs: 0,
        pendingVel: 0,
        lastTranslate: '',
      };
    }
    return lDom._cascade;
  }

  /**
   * Triggers a staggered directional velocity impulse across visible lines around `activeIdx`.
   * @param {any[]} lyricDom
   * @param {number} prevIdx
   * @param {number} activeIdx
   * @param {object} [opts]
   * @param {string} [opts.mode='springy']
   * @param {boolean} [opts.reducedMotion=false]
   */
  function trigger(lyricDom, prevIdx, activeIdx, opts = {}) {
    if (!lyricDom || lyricDom.length === 0 || typeof activeIdx !== 'number' || activeIdx < 0) return;
    const mode = opts.mode || 'springy';
    if (opts.reducedMotion || mode === 'off') return;
    const preset = (Object.prototype.hasOwnProperty.call(LINE_CASCADE_PRESETS, mode))
      ? LINE_CASCADE_PRESETS[mode]
      : LINE_CASCADE_PRESETS.springy;
    if (preset.k <= 0 || preset.baseVel <= 0) return;

    const sign = (typeof prevIdx === 'number' && prevIdx >= 0 && activeIdx < prevIdx) ? -1 : 1;
    const startIdx = Math.max(0, activeIdx - 2);
    const endIdx = Math.min(lyricDom.length - 1, activeIdx + 6);

    for (let i = startIdx; i <= endIdx; i++) {
      const lDom = lyricDom[i];
      if (!lDom || !lDom.element) continue;
      const st = ensureState(lDom);
      const dist = Math.abs(i - activeIdx);
      const falloff = clamp(1 - dist * 0.11, 0.25, 1.0);
      const delayMs = Math.max(0, (i - activeIdx + 1)) * preset.staggerMs;

      st.k = preset.k;
      st.c = preset.c;
      st.delayMs = delayMs;
      st.pendingVel = sign * preset.baseVel * falloff;
      active.add(lDom);
    }
  }

  /**
   * Steps all active line cascade springs by `deltaMs` (clamped & sub-stepped).
   * Returns `true` when all lines have settled and cleared `style.translate`.
   * @param {number} deltaMs
   * @returns {boolean}
   */
  function step(deltaMs) {
    if (active.size === 0) return true;

    const clampedMs = clamp(
      (typeof deltaMs === 'number' && Number.isFinite(deltaMs) && deltaMs > 0) ? deltaMs : 16.6,
      0.1,
      MAX_DT_MS
    );
    const steps = clampedMs > 8.33 ? Math.ceil(clampedMs / 8.33) : 1;
    const h = (clampedMs / 1000) / steps;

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
          st.vy += st.pendingVel;
          st.pendingVel = 0;
        }
      } else if (st.pendingVel !== 0) {
        st.vy += st.pendingVel;
        st.pendingVel = 0;
      }

      for (let i = 0; i < steps; i++) {
        const a = -st.k * st.y - st.c * st.vy;
        st.vy += a * h;
        st.y += st.vy * h;
      }

      const settled = st.delayMs <= 0 && st.pendingVel === 0 &&
        Math.abs(st.y) < LINE_Y_SETTLE_EPS && Math.abs(st.vy) < LINE_VY_SETTLE_EPS;
      if (settled) {
        st.y = 0;
        st.vy = 0;
        if (st.lastTranslate !== '') {
          st.lastTranslate = '';
          el.style.translate = '';
        }
        active.delete(lDom);
        continue;
      }

      const next = `0 ${st.y.toFixed(2)}px`;
      if (next !== st.lastTranslate) {
        st.lastTranslate = next;
        el.style.translate = next;
      }
    }

    return active.size === 0;
  }

  /**
   * Immediately snaps and clears all active line cascade translations.
   */
  function clearAll() {
    for (const lDom of active) {
      const st = lDom._cascade;
      if (st) {
        st.y = 0;
        st.vy = 0;
        st.delayMs = 0;
        st.pendingVel = 0;
        st.lastTranslate = '';
      }
      if (lDom && lDom.element && lDom.element.style) {
        lDom.element.style.translate = '';
      }
    }
    active.clear();
  }

  return {
    trigger,
    step,
    clearAll,
    getActiveCount: () => active.size,
    isSettled: () => active.size === 0,
  };
}
