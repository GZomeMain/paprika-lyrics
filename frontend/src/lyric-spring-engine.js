// @ts-check
/**
 * Unified Critically-Damped Spring Engine for Paprika Lyrics.
 *
 * Pure ES module with zero top-level `window`/`document` access so it can be
 * imported directly in Node unit tests as well as bundled by esbuild into `ui/app.js`.
 *
 * Owns ONLY `.syllable` `style.transform` (`translate3d(0, y, 0) scale(s)`) with
 * CSS `transition: none` and `transform-origin: bottom center`.
 */

export const SYLLABLE_SPRING_PRESETS = {
  apple_flow: { k: 260, c: 30.6, yMin: -1.5, yMax: -2.6, sPeakMax: 1.035 },
  silk_glide: { k: 180, c: 26.83, yMin: -1.5, yMax: -2.2, sPeakMax: 1.025 },
  kinetic_bounce: { k: 340, c: 32.45, yMin: -1.8, yMax: -3.0, sPeakMax: 1.05 },
  minimal_fade: { k: 0, c: 0, yMin: 0, yMax: 0, sPeakMax: 1.0 },
};

export const SCROLL_SPRING_PRESETS = {
  springy: { k: 190, c: 24.8 },
  smooth: { k: 120, c: 21.91 },
  subtle: { k: 160, c: 25.3 },
  off: { k: 360, c: 37.95 },
};

export const SPRING_MASS = 1.0;
export const MAX_DT_MS = 45;
export const SUBSTEP_THRESHOLD_MS = 16.67;

export const Y_SETTLE_EPS = 0.02;
export const VY_SETTLE_EPS = 0.1;
export const S_SETTLE_EPS = 0.0005;
export const VS_SETTLE_EPS = 0.005;

export const SUSTAIN_MIN_DURATION_MS = 500;
export const BASELINE_SETTLE_MS = 520;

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
 * @returns {{ style: string, k: number, c: number, m: number, yMin: number, yMax: number, sPeakMax: number }}
 */
export function resolveSyllablePreset(style = 'apple_flow', settleMs = BASELINE_SETTLE_MS) {
  const key = (style && Object.prototype.hasOwnProperty.call(SYLLABLE_SPRING_PRESETS, style))
    ? style
    : 'apple_flow';
  const base = SYLLABLE_SPRING_PRESETS[key];
  if (key === 'minimal_fade') {
    return { style: key, k: 0, c: 0, m: SPRING_MASS, yMin: 0, yMax: 0, sPeakMax: 1.0 };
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
    yMin: base.yMin,
    yMax: base.yMax,
    sPeakMax: base.sPeakMax,
  };
}

/**
 * Computes the steady target (y, s) for a syllable without any sine oscillation,
 * rotation, or horizontal drift.
 * @param {string} state - 'future' | 'singing' | 'passed'
 * @param {object} opts
 * @param {number} [opts.durationMs=250]
 * @param {number} [opts.progress=0]
 * @param {string} [opts.mainAnimationStyle='apple_flow']
 * @param {number} [opts.wordMotionIntensity=1.0]
 * @param {number} [opts.syllableSettleMs=520]
 * @param {boolean} [opts.syllablePopEnabled=true] - gates singing lift (yTarget)
 * @param {boolean} [opts.syllableStretchEnabled=true] - gates sustained-note scale (sTarget)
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
  const dur = (typeof opts.durationMs === 'number' && Number.isFinite(opts.durationMs))
    ? opts.durationMs
    : 250;
  const durFactor = clamp((dur - 120) / 880, 0, 1);

  const popEnabled = opts.syllablePopEnabled !== false;
  const yTarget = popEnabled
    ? (preset.yMin + (preset.yMax - preset.yMin) * durFactor) * intensity
    : 0;

  let sTarget = 1.0;
  const stretchEnabled = opts.syllableStretchEnabled !== false;
  if (stretchEnabled && dur >= SUSTAIN_MIN_DURATION_MS) {
    const p = clamp(typeof opts.progress === 'number' ? opts.progress : 0, 0, 1);
    // Smooth monotonic-up, smooth-release envelope over progress (zero sine wobble).
    const attackEnd = 0.35;
    const releaseStart = 0.72;
    let env = 1.0;
    if (p < attackEnd) {
      const t = p / attackEnd;
      env = t * t * (3 - 2 * t);
    } else if (p > releaseStart) {
      const t = (p - releaseStart) / (1 - releaseStart);
      env = 1 - t * t * (3 - 2 * t);
    }
    const sustainFactor = clamp((dur - SUSTAIN_MIN_DURATION_MS) / 1100, 0.25, 1);
    const maxBonus = (preset.sPeakMax - 1.0) * sustainFactor * intensity;
    sTarget = 1.0 + maxBonus * env;
  }

  return { yTarget, sTarget };
}

/**
 * Formats a syllable transform string using GPU translate3d + uniform scale.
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
   * Ensures a pooled spring state object exists on `sylDom`.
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
        k: 260,
        c: 30.6,
        lastTf: '',
      };
    }
    return sylDom._spring;
  }

  /**
   * Updates the target for a syllable based on playback state & customization options.
   * Preserves velocity continuity across `singing -> passed`.
   * @param {any} sylDom
   * @param {string} state
   * @param {object} [opts]
   */
  function setTarget(sylDom, state, opts = {}) {
    if (!sylDom || !sylDom.element) return;
    const style = opts.mainAnimationStyle || 'apple_flow';
    const rawIntensity = typeof opts.wordMotionIntensity === 'number' ? opts.wordMotionIntensity : 1.0;
    const intensity = Number.isFinite(rawIntensity) ? clamp(rawIntensity, 0, 2.0) : 1.0;

    if (opts.reducedMotion || style === 'minimal_fade' || intensity <= 0) {
      if (sylDom._spring) {
        const st = sylDom._spring;
        st.y = 0;
        st.vy = 0;
        st.yTarget = 0;
        st.s = 1.0;
        st.vs = 0;
        st.sTarget = 1.0;
        if (st.lastTf !== '') {
          st.lastTf = '';
          if (sylDom.element.style) sylDom.element.style.transform = '';
        }
        active.delete(sylDom);
      }
      return;
    }

    const { yTarget, sTarget } = computeSyllableTarget(state, opts);
    const hasExisting = Boolean(sylDom._spring && active.has(sylDom));
    if (!hasExisting && yTarget === 0 && sTarget === 1.0) {
      return;
    }

    const st = ensureState(sylDom);
    const preset = resolveSyllablePreset(style, opts.syllableSettleMs);
    st.k = preset.k;
    st.c = preset.c;
    st.yTarget = yTarget;
    st.sTarget = sTarget;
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
    const steps = clampedMs > SUBSTEP_THRESHOLD_MS ? Math.ceil(clampedMs / SUBSTEP_THRESHOLD_MS) : 1;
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
        if (st.lastTf !== '') {
          st.lastTf = '';
          el.style.transform = '';
        }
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
        if (st.lastTf !== '') {
          st.lastTf = '';
          el.style.transform = '';
        }
        active.delete(sylDom);
        continue;
      }

      const tf = formatTransform(st.y, st.s);
      if (tf !== st.lastTf) {
        st.lastTf = tf;
        el.style.transform = tf;
      }
    }

    return active.size === 0;
  }

  /**
   * Immediately snaps and clears all active syllable springs (used on track load,
   * hard seek, or reduced motion toggle).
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
        st.lastTf = '';
      }
      if (sylDom && sylDom.element && sylDom.element.style) {
        sylDom.element.style.transform = '';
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
      if (st.lastTf !== '') {
        st.lastTf = '';
        if (sylDom.element && sylDom.element.style) sylDom.element.style.transform = '';
      }
    }
    active.delete(sylDom);
  }

  function getActiveCount() {
    return active.size;
  }

  function isSettled() {
    return active.size === 0;
  }

  return {
    setTarget,
    step,
    clearAll,
    clearOne,
    getActiveCount,
    isSettled,
  };
}
