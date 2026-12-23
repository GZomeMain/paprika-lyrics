// @ts-check
/**
 * Isolated Legacy Dynamic Lyric Motion Engine ("Classic Dynamic (Legacy)").
 *
 * Extracted verbatim from commit `1d9d51b` (`frontend/src/legacy-app.js`) so users
 * can opt into the classic per-syllable rotating motion pool (`classic_vibrato`)
 * without polluting the unified spring engine (`apple_flow` / `silk_glide` /
 * `kinetic_bounce` / `minimal_fade`).
 *
 * Pure ES module with zero top-level `window`/`document` access.
 */

export const ANTICIPATION_MS = 480;
export const ANTICIPATION_LIFT_PX = 0.9;
export const ANTICIPATION_GROWTH = 0.012;

/**
 * @param {number} b
 * @param {number} amp
 * @returns {string}
 */
export function leanTransform(b, amp) {
  if (!(b > 0)) return '';
  return `translate3d(0, ${(-ANTICIPATION_LIFT_PX * b * amp).toFixed(2)}px, 0) ` +
         `scale(${(1 + ANTICIPATION_GROWTH * b * amp).toFixed(3)})`;
}

/**
 * Quadratic anticipation bias (0..1) inside the final ANTICIPATION_MS before startTimeMs.
 * @param {any} sylDom
 * @param {number | null | undefined} ms
 * @returns {number}
 */
export function anticipationBias(sylDom, ms) {
  const start = sylDom && sylDom.startTimeMs;
  if (!(start > 0) || typeof ms !== 'number') return 0;
  const lead = start - ms;
  if (lead <= 0 || lead > ANTICIPATION_MS) return 0;
  return (1 - lead / ANTICIPATION_MS) ** 2;
}

/**
 * Smoothly releases carried anticipation lean during the singing window.
 * @param {any} sylDom
 * @param {number | null | undefined} ms
 * @param {number} dur
 * @param {number} [amp=1]
 * @returns {string}
 */
export function leanRelease(sylDom, ms, dur, amp = 1) {
  if (!sylDom || !(sylDom.leanCarry > 0) || typeof ms !== 'number') return '';
  const windowMs = Math.min(ANTICIPATION_MS, Math.max(1, dur * 0.9));
  const released = 1 - Math.max(0, ms - sylDom.startTimeMs) / windowMs;
  return leanTransform(sylDom.leanCarry * Math.max(0, Math.min(1, released)), Math.min(1, amp));
}

export const MOTION_VARIANTS = {
  normal: [
    { id: 'lift',    f: (c) => ({ y: Math.sin(c.t / 270) * 0.9 * c.e - c.e * 1.1, r: Math.sin(c.t / 270) * 0.45 * c.e }) },
    { id: 'hop',     f: (c) => { const b = Math.sin(Math.min(1, c.p * 1.7) * Math.PI); return { y: -b * 1.4 * c.e - c.e * 0.4, s: 1 + b * 0.018 * c.e }; }, special: true, grows: true },
    { id: 'tilt',    f: (c) => ({ r: Math.sin(c.t / 300) * 0.7 * c.e, y: -c.e * 0.7, s: 1 + Math.sin(c.t / 300) * 0.008 * c.e }) },
    { id: 'breathe', f: (c) => ({ s: 1 + Math.sin(c.p * Math.PI) * 0.035 * c.e, y: -c.e * 0.9 }), grows: true },
    { id: 'drift',   f: (c) => ({ x: Math.sin(c.t / 340) * 1.2 * c.e, y: -c.e * 0.7 }) },
    { id: 'bob',     f: (c) => ({ y: Math.sin(c.t / 230) * 1.0 * c.e - c.e * 0.9 }) },
    { id: 'swell',   f: (c) => ({ s: 1 + (0.35 + 0.65 * c.p) * 0.028 * c.e, y: -c.e * 1.0 }), special: true, grows: true },
    { id: 'lean',    f: (c) => ({ r: Math.sin(c.p * Math.PI) * 0.6 * c.e, y: -c.e * 0.9, x: (0.5 - c.p) * 0.8 * c.e }), special: true },
    { id: 'tide',    f: (c) => ({ x: Math.sin(c.p * Math.PI) * 0.9 * c.e, y: -Math.sin(c.p * Math.PI) * 0.8 * c.e }) },
    { id: 'knee',    f: (c) => { const b = Math.exp(-c.p * 3.2); return { y: -(1 - b) * 1.1 * c.e, s: 1 - b * 0.01 * c.e }; } },
    { id: 'swaylo',  f: (c) => ({ y: Math.sin(c.t / 310 + c.parity * 1.6) * 0.9 * c.e - c.e * 0.5, s: 1 + Math.sin(c.t / 310) * 0.006 * c.e }) },
    { id: 'swellSoft', grows: true, f: (c) => ({ s: 1 + Math.sin(Math.min(1, c.p * 1.3) * Math.PI) * 0.03 * c.e, y: -Math.sin(c.p * Math.PI) * 0.7 * c.e }) },
  ],
  fast: [
    { id: 'tick',   f: (c) => { const b = 1 - Math.min(1, c.p * 2.2); return { y: -b * 1.1 * c.e, s: 1 + b * 0.02 * c.e }; } },
    { id: 'snap',   f: (c) => { const b = Math.exp(-c.p * 4.5); return { s: 1 + b * 0.024 * c.e, y: -b * 0.5 * c.e }; }, special: true, grows: true },
    { id: 'flick',  f: (c) => { const b = Math.exp(-c.p * 4); return { x: -b * 1.0 * c.e }; }, special: true },
    { id: 'blip',   f: (c) => ({ y: Math.sin(Math.min(1, c.p * 1.4) * Math.PI) * -0.9 * c.e, s: 1 + Math.sin(c.p * Math.PI) * 0.012 * c.e }), grows: true },
    { id: 'skim',   f: (c) => ({ y: -c.e * 0.7 }) },
    { id: 'jitter', f: (c) => ({ y: Math.sin(c.t / 90) * 0.8 * c.e - c.e * 0.5, s: 1 + Math.sin(c.t / 90) * 0.008 * c.e }) },
    { id: 'pat',    f: (c) => { const b = Math.exp(-c.p * 3.6); return { y: -b * 0.9 * c.e, s: 1 + b * 0.014 * c.e }; } },
    { id: 'skip',   f: (c) => { const b = Math.sin(Math.min(1, c.p * 2) * Math.PI); return { y: -b * 1.0 * c.e, x: (c.parity ? 1 : -1) * b * 0.5 * c.e }; } },
    { id: 'glide2', f: (c) => ({ x: Math.sin(c.t / 150) * 0.7 * c.e, y: -c.e * 0.5 }) },
  ],
  hold: [
    { id: 'wave', chars: true, special: true, grows: true,
      f: (c) => ({ y: -c.e * 1.5, s: 1 + c.e * 0.012 }),
      fc: (c) => ({ y: -c.e * 1.1 + Math.sin(c.p * Math.PI * 2 * 1.6 - c.k * 0.7) * c.e * 1.2 }) },
    { id: 'ripple', chars: true, special: true, grows: true,
      f: (c) => ({ y: -c.e * 1.0 }),
      fc: (c) => { const wave = Math.sin((c.p * 2 - 0.5) * Math.PI - c.k * 0.9); return { s: 1 + wave * 0.022 * c.e, y: -wave * 0.6 * c.e }; } },
    { id: 'bloom', special: true, grows: true, f: (c) => ({ s: 1 + Math.sin(c.p * Math.PI) * 0.04 * c.e, y: -c.e * 1.3 }) },
    { id: 'ladder', chars: true, special: true,
      f: () => ({}),
      fc: (c) => { const local = Math.max(0, Math.min(1, (c.p - c.k / Math.max(1, c.n) * 0.55) * 3)); return { y: -local * 1.8 * c.e, s: 1 + local * 0.018 * c.e }; } },
    { id: 'swing', f: (c) => ({ r: Math.sin(c.p * Math.PI * 2 * 0.85) * 0.8 * c.e, y: -c.e * 1.2, x: Math.sin(c.p * Math.PI * 2 * 0.85) * 0.7 * c.e }) },
    { id: 'xwave', chars: true, special: true,
      f: () => ({}),
      fc: (c) => ({ x: Math.sin(c.p * Math.PI * 2 * 1.3 - c.k * 0.8) * 1.3 * c.e }) },
    { id: 'float', f: (c) => ({ y: -c.e * 1.5 + Math.sin(c.p * Math.PI * 2) * 0.8 * c.e }) },
    { id: 'shimmer', chars: true,
      f: (c) => ({ y: -Math.sin(c.p * Math.PI) * 1.2 * c.e }),
      fc: (c) => ({ s: 1 + Math.sin(c.p * Math.PI * 2 * 1.2 - c.k * 0.55) * 0.014 * c.e }) },
    { id: 'surge', grows: true, f: (c) => { const b = Math.sin(Math.min(1, c.p * 1.35) * Math.PI); return { y: -b * 1.9 * c.e, s: 1 + b * 0.016 * c.e }; } },
    { id: 'cradle', chars: true,
      f: (c) => ({ y: -Math.sin(c.p * Math.PI) * 1.3 * c.e }),
      fc: (c) => ({ y: -Math.abs(Math.sin(c.p * Math.PI - c.k * 0.7)) * 0.9 * c.e }) },
  ],
  backing: [
    { id: 'ghost',  f: (c) => ({ y: Math.sin(c.t / 420) * 0.7 * c.e - c.e * 0.6, s: 1 + Math.sin(c.t / 420) * 0.006 * c.e }) },
    { id: 'echo',   f: (c) => ({ x: Math.sin(c.t / 560) * 1.0 * c.e, y: -c.e * 0.5 }) },
    { id: 'hum',    f: (c) => ({ s: 1 + Math.sin(c.p * Math.PI) * 0.032 * c.e }) },
    { id: 'veil',   f: (c) => ({ y: -c.e * 0.6, s: 1 - c.e * 0.012 }) },
    { id: 'hush',   f: (c) => ({ y: -c.e * 0.45, s: 1 - Math.sin(c.p * Math.PI) * 0.018 * c.e }) },
    { id: 'runnel', f: (c) => ({ x: Math.sin(c.p * Math.PI) * 1.1 * c.e, y: -c.e * 0.4, s: 1 + c.e * 0.008 }) },
  ],
  chorus: [
    { id: 'chorusLeap', special: true, grows: true, f: (c) => { const b = Math.sin(Math.min(1, c.p * 1.5) * Math.PI); return { y: -b * 2.0 * c.e, s: 1 + b * 0.03 * c.e, r: Math.sin(c.p * Math.PI) * 0.5 * c.e }; } },
    { id: 'chorusBeat', special: true, grows: true, f: (c) => { const beat = Math.sin(c.t / 240); return { s: 1 + beat * 0.016 * c.e, y: -Math.abs(beat) * 1.1 * c.e }; } },
    { id: 'chorusSweep', chars: true, special: true,
      f: (c) => ({ y: -c.e * 1.5 }),
      fc: (c) => { const local = Math.max(0, Math.min(1, (c.p - c.k / Math.max(1, c.n) * 0.6) * 2.6)); return { y: -local * 2.6 * c.e, s: 1 + local * 0.03 * c.e }; } },
    { id: 'chorusRipple', chars: true, special: true, grows: true,
      f: (c) => ({ s: 1 + c.e * 0.012 }),
      fc: (c) => { const wave = Math.sin((c.p * 2.2 - 0.6) * Math.PI - c.k * 0.85); return { s: 1 + wave * 0.035 * c.e, y: -wave * 0.9 * c.e }; } },
    { id: 'chorusTilt', special: true, f: (c) => ({ r: (c.parity ? 0.6 : -0.6) * c.e * (0.6 + 0.4 * Math.sin(c.p * Math.PI)), y: -c.e * 1.6, s: 1 + c.e * 0.018 }) },
    { id: 'chorusSwell', special: true, grows: true, f: (c) => ({ s: 1 + (0.3 + 0.7 * c.p) * 0.042 * c.e, y: -c.e * 1.5, x: Math.sin(c.p * Math.PI) * 0.9 * c.e }) },
    { id: 'chorusArc', special: true, grows: true, f: (c) => { const b = Math.sin(c.p * Math.PI); return { y: -b * 1.8 * c.e, s: 1 + b * 0.022 * c.e, x: (c.parity ? 1 : -1) * b * 0.4 * c.e }; } },
    { id: 'chorusRing', chars: true, special: true,
      f: (c) => ({ y: -c.e * 1.4 }),
      fc: (c) => { const local = Math.max(0, Math.min(1, c.p * 1.6 - c.k * 0.25)); return { y: -Math.sin(local * Math.PI) * 1.4 * c.e, s: 1 + c.e * 0.01 }; } },
  ],
  chorusHold: [
    { id: 'chorusChant', chars: true, special: true,
      f: (c) => ({ y: -c.e * 1.5 }),
      fc: (c) => ({ y: -c.e * 1.1, s: 1 + c.e * 0.012 }) },
    { id: 'chorusWaveBig', chars: true, special: true, grows: true,
      f: (c) => ({ y: -c.e * 1.5 }),
      fc: (c) => ({ y: -c.e * 1.5 + Math.sin(c.p * Math.PI * 2 * 2.0 - c.k * 0.9) * c.e * 1.9 }) },
    { id: 'chorusChime', chars: true, special: true,
      f: (c) => ({ y: -c.e * 1.5 }),
      fc: (c) => ({ s: 1 + Math.sin(c.p * Math.PI * 2 * 1.5 - c.k * 0.75) * 0.02 * c.e, y: -c.e * 0.4 }) },
    { id: 'chorusSway', special: true, f: (c) => ({ x: Math.sin(c.p * Math.PI * 2) * 0.9 * c.e, y: -c.e * 1.4, s: 1 + Math.sin(c.p * Math.PI) * 0.012 * c.e }) },
  ],
  adlib: [
    { id: 'sigh',    f: (c) => ({ y: (0.4 + c.p * 0.9) * c.e - c.e * 0.3, s: 1 - c.p * 0.02 * c.e }) },
    { id: 'coo',     f: (c) => ({ y: -Math.sin(c.p * Math.PI) * 1.6 * c.e, s: 1 + Math.sin(c.p * Math.PI) * 0.018 * c.e }) },
    { id: 'dodge',   f: (c) => ({ x: (c.parity ? 1 : -1) * Math.sin(c.p * Math.PI) * 1.2 * c.e }) },
    { id: 'peek',    f: (c) => ({ y: -(1 - Math.min(1, c.p * 2)) * 1.4 * c.e, s: 1 + (1 - Math.min(1, c.p * 2)) * 0.015 * c.e }) },
    { id: 'murmur',  f: (c) => ({ y: Math.sin(c.t / 180) * 0.7 * c.e - c.e * 0.5, x: Math.cos(c.t / 260) * 0.6 * c.e }) },
    { id: 'swaylet', f: (c) => ({ r: (c.parity ? 1 : -1) * Math.sin(c.p * Math.PI) * 0.5 * c.e, y: -c.e * 0.6 }) },
    { id: 'flicker', f: (c) => ({ s: 1 + Math.sin(Math.min(1, c.p * 2.4) * Math.PI) * 0.022 * c.e, y: -c.e * 0.6 }), special: true },
    { id: 'wisp',    f: (c) => ({ y: -c.e * 0.5, s: 1 + c.e * 0.012, x: Math.sin(c.p * Math.PI) * 0.7 * c.e }) },
    { id: 'nudge',   f: (c) => ({ x: (c.parity ? -1 : 1) * Math.sin(Math.min(1, c.p * 1.6) * Math.PI) * 0.9 * c.e }) },
    { id: 'settle',  f: (c) => { const b = Math.exp(-c.p * 2.6); return { s: 1 - b * 0.018 * c.e, y: -Math.sin(c.p * Math.PI) * 0.5 * c.e }; } },
  ],
};

export const QUIET_FALLBACKS = {
  normal: 'lift',
  fast: 'tick',
  hold: 'float',
  chorus: 'chorusBeat',
  chorusHold: 'chorusChant',
  adlib: 'coo',
  backing: 'ghost',
};

/**
 * @param {any} sylDom
 * @param {any} lDom
 */
export function variantPoolFor(sylDom, lDom) {
  const dur = (sylDom && sylDom.durationMs) || 250;
  const chorus = !!(lDom && lDom.isChorus);
  if (lDom && lDom.isBackground) return MOTION_VARIANTS.backing;
  if (chorus && dur >= 1000) return MOTION_VARIANTS.chorusHold;
  if (chorus) return MOTION_VARIANTS.chorus;
  if (dur >= 1000) return MOTION_VARIANTS.hold;
  if (dur <= 200) return MOTION_VARIANTS.fast;
  if (lDom && lDom.isAdlib) return MOTION_VARIANTS.adlib;
  return MOTION_VARIANTS.normal;
}

/**
 * Deterministic per-syllable variant pick with per-line spotlight budget.
 * @param {any} lDom
 * @param {any} sylDom
 * @param {number} sIdx
 */
export function pickVariant(lDom, sylDom, sIdx) {
  const pool = variantPoolFor(sylDom, lDom);
  if (!pool || pool.length === 0) return null;
  const poolName = pool === MOTION_VARIANTS.normal ? 'normal'
    : pool === MOTION_VARIANTS.fast ? 'fast'
    : pool === MOTION_VARIANTS.hold ? 'hold'
    : pool === MOTION_VARIANTS.backing ? 'backing'
    : pool === MOTION_VARIANTS.chorus ? 'chorus'
    : pool === MOTION_VARIANTS.chorusHold ? 'chorusHold'
    : 'adlib';

  const lineIdx = (lDom && lDom.index) || 0;
  const idx = (Math.max(0, sIdx) + lineIdx * 3) % pool.length;
  let v = pool[idx];

  const lineSylCount = (lDom && Array.isArray(lDom.words))
    ? lDom.words.reduce((a, w) => a + (w && Array.isArray(w.syllables) ? w.syllables.length : 0), 0)
    : 1;
  const budget = Math.min(3, Math.max(1, Math.round(lineSylCount / 7)));
  const specialsBefore = (lDom && lDom.specialsUsed) || 0;

  if (v.special && specialsBefore >= budget && !(lDom && lDom.isChorus)) {
    const quietPool = pool.filter((x) => !x.special);
    if (quietPool.length > 0) {
      const startIdx = Math.max(0, quietPool.findIndex((x) => x.id === QUIET_FALLBACKS[poolName]));
      v = quietPool[(startIdx + ((lDom && lDom.quietCursor) || 0)) % quietPool.length];
      if (lDom) lDom.quietCursor = (lDom.quietCursor || 0) + 1;
    }
  } else if (v.special && specialsBefore < budget && lDom) {
    lDom.specialsUsed = specialsBefore + 1;
  }

  return v;
}

const _ctx = {
  e: 0,
  e0: 0,
  p: 0.5,
  t: 0,
  d: 250,
  k: 0,
  n: 1,
  parity: 0,
};

/**
 * Clears all inline transforms and anticipation state written by legacy motion.
 * @param {any} sylDom
 */
export function clearLegacySyllableTransforms(sylDom) {
  if (!sylDom) return;
  if (sylDom.baseEl && sylDom.baseEl.style && sylDom.baseEl.style.transform) {
    sylDom.baseEl.style.transform = '';
  }
  if (sylDom.highlightEl && sylDom.highlightEl.style && sylDom.highlightEl.style.transform) {
    sylDom.highlightEl.style.transform = '';
  }
  if (sylDom.numChars > 0) {
    for (let c = 0; c < sylDom.numChars; c++) {
      if (sylDom.baseChars && sylDom.baseChars[c] && sylDom.baseChars[c].style && sylDom.baseChars[c].style.transform) {
        sylDom.baseChars[c].style.transform = '';
      }
      if (sylDom.highlightChars && sylDom.highlightChars[c] && sylDom.highlightChars[c].style && sylDom.highlightChars[c].style.transform) {
        sylDom.highlightChars[c].style.transform = '';
      }
    }
  }
  sylDom.anticipation = '';
  sylDom.leanBias = 0;
  sylDom.leanCarry = 0;
  sylDom._hasLegacyMotion = false;
}

/**
 * Applies Classic Dynamic (Legacy) per-syllable layer and per-char transforms.
 * @param {any} sylDom
 * @param {string} state - 'future' | 'singing' | 'passed'
 * @param {object} [opts]
 * @param {number | null} [opts.progress=null]
 * @param {number | null} [opts.ms=null]
 * @param {any} [opts.lDom=null]
 * @param {number} [opts.amp=1]
 * @param {boolean} [opts.reducedMotion=false]
 */
export function applyLegacySyllableMotion(sylDom, state, opts = {}) {
  if (!sylDom) return;
  if (opts.reducedMotion) {
    if (sylDom._hasLegacyMotion || sylDom.anticipation) {
      clearLegacySyllableTransforms(sylDom);
    }
    return;
  }

  const ms = typeof opts.ms === 'number' ? opts.ms : null;
  const amp = (typeof opts.amp === 'number' && Number.isFinite(opts.amp)) ? Math.max(0, Math.min(2, opts.amp)) : 1;
  const lDom = opts.lDom || null;

  if (state === 'passed') {
    if (sylDom._hasLegacyMotion || sylDom.anticipation) {
      clearLegacySyllableTransforms(sylDom);
    }
    return;
  }

  if (state === 'future') {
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

  // state === 'singing'
  if (sylDom._legacyPrevState !== 'singing') {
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

  const p = opts.progress !== null && opts.progress !== undefined ? opts.progress : 0.5;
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
    return parts.length ? parts.join(' ') : '';
  };

  const variant = sylDom.variant;
  if (!variant) return;

  const lean = leanRelease(sylDom, ms, dur, amp);
  const motion = buildTransform(variant.f(_ctx));
  const layerTransform = lean && motion ? `${lean} ${motion}` : (lean || motion);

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
