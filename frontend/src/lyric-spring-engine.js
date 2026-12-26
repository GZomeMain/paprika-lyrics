// @ts-check
/**
 * Unified Expressive Spring Engine for Paprika Lyrics (Apple Music / AMLL feel).
 *
 * Pure ES module with zero top-level `window`/`document` access so it can be
 * imported directly in Node unit tests as well as bundled by esbuild into `ui/app.js`.
 *
 * Ownership:
 * - Syllable spring owns ONLY `.syllable` `style.transform` (`translate3d(0, y, 0) scale(s)`)
 *   and `--syl-energy` (continuous glow bloom), keeping `transform-origin: bottom center`.
 * - Line cascade engine owns ONLY `.line` standalone CSS `style.translate` (`0 Ypx`),
 *   never touching `style.transform` (owned by DoF).
 * - Pure helper `computeCharWaveBump()` drives a subtle single-pass Gaussian swell on held notes.
 */

export const SYLLABLE_SPRING_PRESETS = {
  apple_flow: {
    k: 115,
    c: 20.5, // zeta ~= 0.96
    yRestRatio: -0.055,
    yHeldRatio: -0.095,
    onsetImpulseRatio: 0,
    sNormal: 1.018,
    sPassedActive: 1.012,
    sPeakMax: 1.06,
  },
  silk_glide: {
    k: 85,
    c: 18.44, // zeta = 1.00
    yRestRatio: -0.045,
    yHeldRatio: -0.08,
    onsetImpulseRatio: 0,
    sNormal: 1.014,
    sPassedActive: 1.012,
    sPeakMax: 1.045,
  },
  kinetic_bounce: {
    k: 175,
    c: 21.7, // zeta ~= 0.82
    yRestRatio: -0.07,
    yHeldRatio: -0.115,
    onsetImpulseRatio: 0.25,
    sNormal: 1.024,
    sPassedActive: 1.012,
    sPeakMax: 1.08,
  },
  minimal_fade: {
    k: 0,
    c: 0,
    yRestRatio: 0,
    yHeldRatio: 0,
    onsetImpulseRatio: 0,
    sNormal: 1.0,
    sPassedActive: 1.0,
    sPeakMax: 1.0,
  },
};

export const SCROLL_SPRING_PRESETS = {
  springy: { k: 105, c: 19.45 }, // zeta ~= 0.95
  smooth: { k: 78, c: 17.66 },   // zeta = 1.00
  subtle: { k: 115, c: 21.45 },  // zeta = 1.00
  off: { k: 280, c: 33.47 },     // zeta = 1.00
};

// Per-line staggered scroll-position spring presets (AMLL-style, zero backward jerk).
// Matches SCROLL_SPRING_PRESETS so each line glides on the same critically-damped curve.
export const LINE_CASCADE_PRESETS = {
  springy: { k: 105, c: 19.45, staggerMs: 48 }, // zeta ~= 0.95
  smooth: { k: 78, c: 17.66, staggerMs: 38 },   // zeta = 1.00
  subtle: { k: 115, c: 21.45, staggerMs: 24 },  // zeta = 1.00
  off: { k: 0, c: 0, staggerMs: 0 },
};

export const SPRING_MASS = 1.0;
export const MAX_DT_MS = 45;
export const SUBSTEP_THRESHOLD_MS = 16.67;

export const X_SETTLE_EPS = 0.02;
export const VX_SETTLE_EPS = 0.1;
export const Y_SETTLE_EPS = 0.02;
export const VY_SETTLE_EPS = 0.1;
export const S_SETTLE_EPS = 0.0005;
export const VS_SETTLE_EPS = 0.005;
export const E_SETTLE_EPS = 0.005;
export const VE_SETTLE_EPS = 0.02;

export const LINE_Y_SETTLE_EPS = 0.08;
export const LINE_VY_SETTLE_EPS = 0.5;

export const DEFAULT_FONT_SIZE_PX = 36;
export const SUSTAIN_MIN_DURATION_MS = 260;
export const SUSTAIN_MAX_DURATION_MS = 780;
export const FAST_MIN_DURATION_MS = 140;
export const FAST_MAX_DURATION_MS = 320;
export const CHAR_WAVE_SIGMA = 0.22;
export const BASELINE_SETTLE_MS = 520;
export const CHORUS_SWELL_BOOST = 1.15;
export const PASSED_ACTIVE_ENERGY = 0.42;

export const WORD_ACCENTS = {
  center_swell:  { id: 'center_swell',  liftMult: 1.00, scaleMult: 1.15, speedMult: 1.00, glowMult: 1.00, xRatio: 0 },
  pure_halo:     { id: 'pure_halo',     liftMult: 0.25, scaleMult: 1.55, speedMult: 0.95, glowMult: 1.35, xRatio: 0 },
  glide_forward: { id: 'glide_forward', liftMult: 0.65, scaleMult: 1.05, speedMult: 1.00, glowMult: 1.00, xRatio: 0.045 },
  weighted_rise: { id: 'weighted_rise', liftMult: 1.25, scaleMult: 1.10, speedMult: 1.30, glowMult: 1.05, xRatio: 0 },
};

export const HOLD_EFFECT_IDS = ['wave_glide', 'center_bloom', 'staircase_lift', 'shimmer_swell'];

/**
 * Deterministic unsigned 32-bit hash for a `(lineIdx, wordIdx)` pair.
 * All syllables within the same word share the same hash so motion stays cohesive.
 * @param {number} lineIdx
 * @param {number} wordIdx
 * @param {number} [salt=0]
 * @returns {number}
 */
function hashWordKey(lineIdx, wordIdx, salt = 0) {
  const l = (typeof lineIdx === 'number' && Number.isFinite(lineIdx)) ? (lineIdx | 0) : 0;
  const w = (typeof wordIdx === 'number' && Number.isFinite(wordIdx)) ? (wordIdx | 0) : 0;
  let h = (l * 374761393 + w * 668265263 + (salt | 0) * 1442695041) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h = h ^ (h >>> 16);
  return h >>> 0;
}

/**
 * Deterministically picks one of 4 contrasting zero-wobble word archetypes for
 * `(lineIdx, wordIdx)` and applies vocal-tier modulation.
 * @param {number} lineIdx
 * @param {number} wordIdx
 * @param {object} [ctx]
 * @param {boolean} [ctx.isChorus=false]
 * @param {boolean} [ctx.isBackground=false]
 * @param {boolean} [ctx.isAdlib=false]
 * @param {boolean} [ctx.isAccented=false]
 * @returns {{ id: string, liftMult: number, scaleMult: number, speedMult: number, glowMult: number, xRatio: number }}
 */
export function pickWordAccent(lineIdx, wordIdx, ctx = {}) {
  const h = hashWordKey(lineIdx, wordIdx, 0) % 100;
  let key;
  if (wordIdx === 0 || ctx.isAccented) {
    key = h < 45 ? 'weighted_rise' : (h < 70 ? 'center_swell' : (h < 88 ? 'pure_halo' : 'glide_forward'));
  } else {
    key = h < 35 ? 'center_swell' : (h < 60 ? 'pure_halo' : (h < 80 ? 'glide_forward' : 'weighted_rise'));
  }
  const base = WORD_ACCENTS[key];
  let liftMult = base.liftMult;
  let scaleMult = base.scaleMult;
  let speedMult = base.speedMult;
  let glowMult = base.glowMult;
  let xRatio = base.xRatio;

  if (ctx.isBackground || ctx.isAdlib) {
    liftMult *= 0.65;
    speedMult *= 0.70;
    glowMult *= 0.80;
    xRatio *= 0.50;
  } else if (ctx.isChorus) {
    liftMult *= 1.15;
    scaleMult *= 1.15;
    glowMult *= 1.15;
  }

  return { id: base.id, liftMult, scaleMult, speedMult, glowMult, xRatio };
}

/**
 * Deterministically rotates through the 4 single-pass held-note character effects
 * across `(lineIdx, wordIdx)` without repeating the same effect back-to-back.
 * @param {number} lineIdx
 * @param {number} wordIdx
 * @returns {string}
 */
export function pickHoldEffect(lineIdx, wordIdx) {
  const l = (typeof lineIdx === 'number' && Number.isFinite(lineIdx)) ? (lineIdx | 0) : 0;
  const w = (typeof wordIdx === 'number' && Number.isFinite(wordIdx)) ? (wordIdx | 0) : 0;
  const n = HOLD_EFFECT_IDS.length;
  // Even lines start in {0, 2} and odd lines in {1, 3} (impossible for consecutive lines to repeat).
  // Per-line coprime stride (1 or 3) guarantees consecutive words never repeat either.
  const start = ((l & 1) === 0 ? 0 : 1) + (hashWordKey(l, 0, 17) & 1) * 2;
  const stride = (l & 1) === 0 ? 1 : 3;
  const idx = (start + ((w % n) + n) % n * stride) % n;
  return HOLD_EFFECT_IDS[idx];
}

/**
 * Continuous smoothstep sustain weight (0 for <=350ms, ramps smoothly to 1 at 950ms).
 * Replaces hard binary duration cliffs for held-note scale & char wave.
 * @param {number} [durationMs=250]
 * @returns {number}
 */
export function computeSustainWeight(durationMs = 250) {
  const dur = (typeof durationMs === 'number' && Number.isFinite(durationMs)) ? durationMs : 250;
  return smoothstep(SUSTAIN_MIN_DURATION_MS, SUSTAIN_MAX_DURATION_MS, dur);
}

/**
 * Continuous smoothstep fast weight (1 for <=140ms, ramps smoothly to 0 at 320ms).
 * @param {number} [durationMs=250]
 * @returns {number}
 */
export function computeFastWeight(durationMs = 250) {
  const dur = (typeof durationMs === 'number' && Number.isFinite(durationMs)) ? durationMs : 250;
  return 1 - smoothstep(FAST_MIN_DURATION_MS, FAST_MAX_DURATION_MS, dur);
}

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
 * Resolves syllable spring constants scaled by `syllable_settle_ms` and optional
 * `durationMs` (`fastWeight` speeds up rapid-fire syllables via `speedMult = 1 + 0.45 * fastWeight`)
 * while preserving the exact damping ratio (zeta = c / (2 * sqrt(k * m))).
 * @param {string} [style='apple_flow']
 * @param {number} [settleMs=520]
 * @param {number} [durationMs]
 */
export function resolveSyllablePreset(style = 'apple_flow', settleMs = BASELINE_SETTLE_MS, durationMs) {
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
      yRestRatio: 0,
      yHeldRatio: 0,
      onsetImpulseRatio: 0,
      sNormal: 1.0,
      sPassedActive: 1.0,
      sPeakMax: 1.0,
    };
  }
  const safeSettle = (typeof settleMs === 'number' && Number.isFinite(settleMs) && settleMs > 0)
    ? settleMs
    : BASELINE_SETTLE_MS;
  const baseF = clamp(BASELINE_SETTLE_MS / safeSettle, 0.55, 1.8);
  const fastWeight = (typeof durationMs === 'number' && Number.isFinite(durationMs))
    ? computeFastWeight(durationMs)
    : 0;
  const speedMult = 1 + 0.45 * fastWeight;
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
    sPeakMax: base.sPeakMax,
  };
}

/**
 * Computes the target (y, s, e) for a syllable so sung and passed syllables
 * on the active line ride ONE continuous left-to-right elevated wave plane.
 * @param {string} state - 'future' | 'singing' | 'passed'
 * @param {object} [opts]
 * @param {number} [opts.durationMs=250]
 * @param {number} [opts.progress=0]
 * @param {number} [opts.fontSizePx=36]
 * @param {boolean} [opts.isChorus=false]
 * @param {boolean} [opts.isBackground=false]
 * @param {boolean} [opts.isAdlib=false]
 * @param {boolean} [opts.isAccented=false]
 * @param {number} [opts.lineIdx]
 * @param {number} [opts.wordIdx]
 * @param {boolean} [opts.isLineActive=false]
 * @param {string} [opts.mainAnimationStyle='apple_flow']
 * @param {number} [opts.wordMotionIntensity=1.0]
 * @param {number} [opts.syllableSettleMs=520]
 * @param {boolean} [opts.syllablePopEnabled=true] - gates elevation & normal scale
 * @param {boolean} [opts.syllableStretchEnabled=true] - gates sustained-note swell (>=550ms)
 * @param {boolean} [opts.reducedMotion=false]
 * @returns {{ xTarget: number, yTarget: number, sTarget: number, eTarget: number }}
 */
export function computeSyllableTarget(state, opts = {}) {
  if (opts.reducedMotion) {
    return { xTarget: 0, yTarget: 0, sTarget: 1.0, eTarget: 0 };
  }
  const style = opts.mainAnimationStyle || 'apple_flow';
  if (style === 'minimal_fade') {
    return { xTarget: 0, yTarget: 0, sTarget: 1.0, eTarget: 0 };
  }
  const rawIntensity = typeof opts.wordMotionIntensity === 'number' ? opts.wordMotionIntensity : 1.0;
  const intensity = Number.isFinite(rawIntensity) ? clamp(rawIntensity, 0, 2.0) : 1.0;
  if (intensity <= 0) {
    return { xTarget: 0, yTarget: 0, sTarget: 1.0, eTarget: 0 };
  }

  const preset = resolveSyllablePreset(style, opts.syllableSettleMs);
  const fontSize = safeFontSize(opts.fontSizePx);
  const popEnabled = opts.syllablePopEnabled !== false;
  const stretchEnabled = opts.syllableStretchEnabled !== false;
  const dur = (typeof opts.durationMs === 'number' && Number.isFinite(opts.durationMs))
    ? opts.durationMs
    : 250;

  if (state === 'future') {
    return { xTarget: 0, yTarget: 0, sTarget: 1.0, eTarget: 0 };
  }

  if (state === 'passed') {
    return {
      xTarget: 0,
      yTarget: 0,
      sTarget: 1.0,
      eTarget: opts.isLineActive ? PASSED_ACTIVE_ENERGY : 0,
    };
  }

  const hasWordKey = Number.isInteger(opts.lineIdx) && Number.isInteger(opts.wordIdx);
  const accent = hasWordKey
    ? pickWordAccent(/** @type {number} */ (opts.lineIdx), /** @type {number} */ (opts.wordIdx), {
        isChorus: Boolean(opts.isChorus),
        isBackground: Boolean(opts.isBackground),
        isAdlib: Boolean(opts.isAdlib),
        isAccented: Boolean(opts.isAccented),
      })
    : null;
  const liftMult = accent ? accent.liftMult : 1.0;
  const scaleMult = accent ? accent.scaleMult : 1.0;
  const glowMult = accent ? accent.glowMult : 1.0;
  const xRatio = accent ? accent.xRatio : 0;
  const chorusBoost = (!accent && opts.isChorus) ? CHORUS_SWELL_BOOST : 1.0;

  // state === 'singing': continuous duration-blended onset & held-note wave.
  const p = clamp(typeof opts.progress === 'number' ? opts.progress : 0, 0, 1);
  const fastWeight = computeFastWeight(dur);
  const sustainWeight = computeSustainWeight(dur);
  const rampEnd = 0.45 - 0.20 * fastWeight;
  const rise = smoothstep(0, rampEnd, p);

  let xTarget = popEnabled ? (xRatio * fontSize * intensity * rise) : 0;
  const restY = popEnabled ? (preset.yRestRatio * fontSize * intensity * liftMult) : 0;
  let yTarget = (restY * rise) || 0;

  const normalScale = popEnabled ? (1.0 + (preset.sNormal - 1.0) * intensity * scaleMult) : 1.0;
  let sTarget = 1.0 + (normalScale - 1.0) * rise;

  let eTarget = clamp((0.35 + 0.65 * rise) * glowMult, 0, 1);

  if (stretchEnabled && sustainWeight > 0) {
    let heldEnv = 1.0;
    if (p < 0.35) heldEnv = smoothstep(0, 0.35, p);
    else if (p > 0.70) heldEnv = 1.0 - smoothstep(0.70, 1.0, p);

    if (popEnabled) {
      const heldExtraY = (preset.yHeldRatio - preset.yRestRatio) * fontSize * sustainWeight * intensity * liftMult;
      yTarget += heldExtraY * heldEnv;
    }

    const peakBonus = (preset.sPeakMax - 1.0) * sustainWeight * chorusBoost * intensity * scaleMult;
    const sustainScale = 1.0 + peakBonus * heldEnv;
    sTarget = Math.max(sTarget, sustainScale);

    eTarget = clamp(Math.max(eTarget, (0.6 + 0.4 * heldEnv * sustainWeight * chorusBoost) * glowMult), 0, 1);
  }

  // Smoothly blend held/normal targets into baseline x = 0, s = 1.0 over the final 30%
  // so the transition into `passed` (xTarget = 0, yTarget = 0, sTarget = 1.0) is seamless.
  if (p > 0.70 && opts.isLineActive) {
    const tail = smoothstep(0.70, 1.0, p);
    sTarget = sTarget + (1.0 - sTarget) * tail;
    xTarget = xTarget * (1.0 - tail);
  }

  return { xTarget: xTarget || 0, yTarget, sTarget, eTarget };
}

/**
 * Pure single-pass Gaussian traveling bump centered at `progress` (0..1) for
 * held-note character motion. Uses a Hann envelope (`sin(p*PI)^2`) so both value
 * and slope are zero at `p = 0` and `p = 1`, and optionally scales by
 * `computeSustainWeight(durationMs)` to eliminate hard duration cliffs.
 * @param {number} charIdx
 * @param {number} numChars
 * @param {number} progress
 * @param {number} [durationMs]
 * @returns {number} Normalized bump amplitude in [0, 1].
 */
export function computeCharWaveBump(charIdx, numChars, progress, durationMs) {
  if (numChars <= 1) return 0;
  const p = clamp(progress, 0, 1);
  if (p <= 0 || p >= 1) return 0;
  const s = Math.sin(p * Math.PI);
  const env = s * s;
  if (env <= 0) return 0;
  const sustainW = (typeof durationMs === 'number' && Number.isFinite(durationMs))
    ? computeSustainWeight(durationMs)
    : 1;
  if (sustainW <= 0) return 0;
  const norm = charIdx / (numChars - 1);
  const dist = norm - p;
  return Math.exp(-(dist * dist) / (2 * CHAR_WAVE_SIGMA * CHAR_WAVE_SIGMA)) * env * sustainW;
}

/**
 * Pure single-pass held-note per-character transform with zero wall-clock wobble,
 * zero rotation, and zero horizontal drift. All 4 effects share the Hann boundary
 * envelope `sin(p * PI)^2` so value and slope are exactly zero at `p = 0` and `p = 1`.
 * @param {string} effectId - 'wave_glide' | 'center_bloom' | 'staircase_lift' | 'shimmer_swell'
 * @param {number} charIdx
 * @param {number} numChars
 * @param {number} progress
 * @param {number} sustainWeight
 * @param {number} [fontSizePx=36]
 * @param {number} [intensity=1.0]
 * @returns {{ y: number, s: number }}
 */
export function computeCharHoldTransform(effectId, charIdx, numChars, progress, sustainWeight, fontSizePx = DEFAULT_FONT_SIZE_PX, intensity = 1.0) {
  if (numChars <= 1) return { y: 0, s: 1.0 };
  const p = clamp(typeof progress === 'number' ? progress : 0, 0, 1);
  if (p <= 0 || p >= 1) return { y: 0, s: 1.0 };
  const sustainW = (typeof sustainWeight === 'number' && Number.isFinite(sustainWeight))
    ? clamp(sustainWeight, 0, 1)
    : 0;
  if (sustainW <= 0) return { y: 0, s: 1.0 };
  const safeInt = (typeof intensity === 'number' && Number.isFinite(intensity))
    ? clamp(intensity, 0, 2.0)
    : 1.0;
  if (safeInt <= 0) return { y: 0, s: 1.0 };

  const sinP = Math.sin(p * Math.PI);
  const env = sinP * sinP;
  if (env <= 0) return { y: 0, s: 1.0 };

  const fontSize = safeFontSize(fontSizePx);
  const u = charIdx / (numChars - 1);
  const amp = env * sustainW * safeInt;

  if (effectId === 'center_bloom') {
    const t = 2 * u - 1;
    const arch = 1 - t * t;
    const w = arch * amp;
    return { y: -0.055 * fontSize * w, s: 1.0 + 0.045 * w };
  }

  if (effectId === 'staircase_lift') {
    const local = smoothstep(u * 0.55, u * 0.55 + 0.35, p) * (1 - smoothstep(0.75, 1.0, p));
    const w = local * amp;
    return { y: -0.06 * fontSize * w, s: 1.0 + 0.03 * w };
  }

  if (effectId === 'shimmer_swell') {
    const dist = u - p;
    const g = Math.exp(-(dist * dist) / (2 * CHAR_WAVE_SIGMA * CHAR_WAVE_SIGMA));
    const w = g * amp;
    return { y: -0.018 * fontSize * w, s: 1.0 + 0.055 * w };
  }

  // Default: 'wave_glide' (existing Gaussian traveling swell)
  const dist = u - p;
  const g = Math.exp(-(dist * dist) / (2 * CHAR_WAVE_SIGMA * CHAR_WAVE_SIGMA));
  const w = g * amp;
  return { y: -0.055 * fontSize * w, s: 1.0 + 0.035 * w };
}

/**
 * @param {number} x
 * @param {number} y
 * @param {number} s
 * @returns {string}
 */
function formatTransform(x, y, s) {
  return `translate3d(${x.toFixed(3)}px, ${y.toFixed(3)}px, 0) scale(${s.toFixed(4)})`;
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
        x: 0,
        vx: 0,
        xTarget: 0,
        y: 0,
        vy: 0,
        yTarget: 0,
        s: 1.0,
        vs: 0,
        sTarget: 1.0,
        e: 0,
        ve: 0,
        eTarget: 0,
        k: 115,
        c: 20.5,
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
   * Updates the target for a syllable based on playback state & active-line wave plane.
   * Preserves continuous velocity across `future -> singing -> passed(active) -> passed(inactive)`.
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
        st.x = 0;
        st.vx = 0;
        st.xTarget = 0;
        st.y = 0;
        st.vy = 0;
        st.yTarget = 0;
        st.s = 1.0;
        st.vs = 0;
        st.sTarget = 1.0;
        st.e = 0;
        st.ve = 0;
        st.eTarget = 0;
        st.prevState = state;
        clearElementStyles(sylDom.element, st);
        active.delete(sylDom);
      }
      return;
    }

    const { xTarget, yTarget, sTarget, eTarget } = computeSyllableTarget(state, opts);
    const hasExisting = Boolean(sylDom._spring && active.has(sylDom));
    if (!hasExisting && xTarget === 0 && yTarget === 0 && sTarget === 1.0 && eTarget === 0) {
      if (sylDom._spring) {
        const st = sylDom._spring;
        const atRest = st.x === 0 && st.y === 0 && st.s === 1.0 && st.e === 0;
        st.prevState = state;
        if (atRest) return;
      } else {
        return;
      }
    }

    const st = ensureState(sylDom);
    const preset = resolveSyllablePreset(style, opts.syllableSettleMs, opts.durationMs);
    let speedMult = 1.0;
    if (state === 'passed') {
      speedMult = 0.80;
    } else if (Number.isInteger(opts.lineIdx) && Number.isInteger(opts.wordIdx)) {
      const accent = pickWordAccent(/** @type {number} */ (opts.lineIdx), /** @type {number} */ (opts.wordIdx), {
        isChorus: Boolean(opts.isChorus),
        isBackground: Boolean(opts.isBackground),
        isAdlib: Boolean(opts.isAdlib),
        isAccented: Boolean(opts.isAccented),
      });
      speedMult = accent.speedMult;
    }
    const prevState = st.prevState;
    st.k = preset.k * speedMult * speedMult;
    st.c = preset.c * speedMult;
    st.fontSizePx = fontSize;
    st.xTarget = xTarget;
    st.yTarget = yTarget;
    st.sTarget = sTarget;
    st.eTarget = eTarget;

    // Onset velocity kick is 0 for apple_flow & silk_glide; tiny nudge only for kinetic_bounce.
    if (preset.onsetImpulseRatio > 0 && prevState !== 'singing' && state === 'singing' && opts.syllablePopEnabled !== false) {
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
        st.x = 0;
        st.vx = 0;
        st.y = 0;
        st.vy = 0;
        st.s = 1.0;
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

        const ae = -k * (st.e - st.eTarget) - c * st.ve;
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

      if (xSettled && ySettled && sSettled && eSettled &&
          st.xTarget === 0 && st.yTarget === 0 && st.sTarget === 1.0 && st.eTarget === 0) {
        clearElementStyles(el, st);
        active.delete(sylDom);
        continue;
      }

      const tf = formatTransform(st.x, st.y, st.s);
      if (tf !== st.lastTf) {
        st.lastTf = tf;
        el.style.transform = tf;
      }

      // Continuous spring-driven glow bloom energy (0..1), quantized to 2 decimals.
      const energyStr = clamp(st.e, 0, 1).toFixed(2);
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
        st.x = 0;
        st.vx = 0;
        st.xTarget = 0;
        st.y = 0;
        st.vy = 0;
        st.yTarget = 0;
        st.s = 1.0;
        st.vs = 0;
        st.sTarget = 1.0;
        st.e = 0;
        st.ve = 0;
        st.eTarget = 0;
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
      st.x = 0;
      st.vx = 0;
      st.xTarget = 0;
      st.y = 0;
      st.vy = 0;
      st.yTarget = 0;
      st.s = 1.0;
      st.vs = 0;
      st.sTarget = 1.0;
      st.e = 0;
      st.ve = 0;
      st.eTarget = 0;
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
 * Pooled JS per-line staggered scroll-position spring engine (Apple Music / AMLL feel).
 * Owns ONLY each `.line`'s standalone CSS `style.translate` property (`0 Ypx`).
 *
 * Each visible line maintains its own scalar spring `{ y, vy, targetY, delayMs }`
 * in scroll-Y space. On every frame:
 *   offset = baseScrollY - line.y
 * Visually:
 *   offsetTop - baseScrollY + (baseScrollY - line.y) === offsetTop - line.y
 * So each line stays anchored during its stagger delay and glides monotonically
 * into place with zero backward jerk and full velocity continuity on re-targeting.
 */
export function createLineCascadeEngine() {
  /** @type {Set<any>} */
  const active = new Set();

  /**
   * @param {any} lDom
   * @param {number} initialY
   */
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
        lastTranslate: '',
      };
    }
    return lDom._cascade;
  }

  /**
   * Sets a staggered scroll-Y target across visible lines (`activeIdx - 3` .. `activeIdx + 7`).
   * Newly tracked lines initialize to `baseScrollY` (zero frame-0 jump); already-tracked
   * lines keep their current `y` and `vy` for seamless velocity continuity.
   * @param {any[]} lyricDom
   * @param {number} activeIdx
   * @param {number} prevIdx
   * @param {number} targetScrollY
   * @param {number} baseScrollY
   * @param {object} [opts]
   * @param {string} [opts.mode='springy']
   * @param {boolean} [opts.reducedMotion=false]
   */
  function setScrollTarget(lyricDom, activeIdx, prevIdx, targetScrollY, baseScrollY, opts = {}) {
    if (!lyricDom || lyricDom.length === 0 || typeof activeIdx !== 'number' || activeIdx < 0) return;
    const mode = opts.mode || 'springy';
    if (opts.reducedMotion || mode === 'off') {
      clearAll();
      return;
    }
    const preset = (Object.prototype.hasOwnProperty.call(LINE_CASCADE_PRESETS, mode))
      ? LINE_CASCADE_PRESETS[mode]
      : LINE_CASCADE_PRESETS.springy;
    if (preset.k <= 0) {
      clearAll();
      return;
    }

    const safeTarget = Number.isFinite(targetScrollY) ? Math.max(0, targetScrollY) : 0;
    const safeBase = Number.isFinite(baseScrollY) ? Math.max(0, baseScrollY) : 0;
    const isBackward = typeof prevIdx === 'number' && prevIdx >= 0 && activeIdx < prevIdx;
    const startIdx = Math.max(0, activeIdx - 3);
    const endIdx = Math.min(lyricDom.length - 1, activeIdx + 7);
    const exitStepMs = Math.round(preset.staggerMs * 0.6);

    for (let i = startIdx; i <= endIdx; i++) {
      const lDom = lyricDom[i];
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
          delayMs = i < activeIdx
            ? Math.min(2, activeIdx - i) * exitStepMs
            : Math.min(6, i - activeIdx) * preset.staggerMs;
        } else {
          delayMs = i > activeIdx
            ? Math.min(6, i - activeIdx) * preset.staggerMs
            : Math.min(2, activeIdx - i) * exitStepMs;
        }
      }

      st.k = preset.k;
      st.c = preset.c;
      if (delayMs === 0) {
        st.targetY = safeTarget;
        st.pendingTargetY = safeTarget;
        st.delayMs = 0;
      } else {
        // Queue the new target behind delayMs while leaving st.targetY, st.y, and st.vy
        // untouched so already-moving lines never freeze mid-air and snap.
        st.pendingTargetY = safeTarget;
        st.delayMs = delayMs;
      }
      if (lDom.element.style) lDom.element.style.willChange = 'translate';
      active.add(lDom);
    }
  }

  /**
   * Steps all active per-line scroll springs by `deltaMs` (clamped & sub-stepped),
   * applying the relative offset `baseScrollY - line.y` as `style.translate`.
   * Returns `true` when all lines have settled and cleared `style.translate`.
   * @param {number} deltaMs
   * @param {number} [baseScrollY=0]
   * @returns {boolean}
   */
  function step(deltaMs, baseScrollY = 0) {
    if (active.size === 0) return true;

    const safeBase = Number.isFinite(baseScrollY) ? baseScrollY : 0;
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

      const lineSettled = st.delayMs <= 0 &&
        st.targetY === st.pendingTargetY &&
        Math.abs(st.y - st.targetY) < LINE_Y_SETTLE_EPS &&
        Math.abs(st.vy) < LINE_VY_SETTLE_EPS;
      if (lineSettled) {
        st.y = st.targetY;
        st.vy = 0;
      }

      const rawOffset = safeBase - st.y;
      const offset = clamp(rawOffset, -180, 180);

      if (lineSettled && Math.abs(rawOffset) < LINE_Y_SETTLE_EPS) {
        if (st.lastTranslate !== '') {
          st.lastTranslate = '';
          el.style.translate = '';
        }
        el.style.willChange = '';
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

  /**
   * Immediately snaps and clears all active line cascade translations.
   */
  function clearAll() {
    for (const lDom of active) {
      const st = lDom._cascade;
      if (st) {
        st.y = st.targetY;
        st.pendingTargetY = st.targetY;
        st.vy = 0;
        st.delayMs = 0;
        st.lastTranslate = '';
      }
      if (lDom && lDom.element && lDom.element.style) {
        lDom.element.style.translate = '';
        lDom.element.style.willChange = '';
      }
    }
    active.clear();
  }

  return {
    setScrollTarget,
    step,
    clearAll,
    getActiveCount: () => active.size,
    isSettled: () => active.size === 0,
  };
}
