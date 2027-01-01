/**
 * Pure, DOM-free math engine for Apple Music / AMLL-style 3 progressive
 * breathing instrumental interlude dots.
 *
 * Zero browser globals and zero per-frame allocations when callers pass
 * a reusable `out` object.
 */

export const GAP_MIN_MS = 3200;
export const INTERLUDE_ENTER_MS = 320;
export const INTERLUDE_COLLAPSE_MS = 400;
export const INTERLUDE_BREATHE_PERIOD_MS = 2200;
export const INTERLUDE_DOT_PHASE_STEP = 0.85;

/**
 * Cubic Hermite smoothstep mapping x from [edge0, edge1] into [0, 1].
 *
 * @param {number} edge0
 * @param {number} edge1
 * @param {number} x
 * @returns {number}
 */
export function smoothstep(edge0, edge1, x) {
  if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * Creates a reusable output object for `computeInterludeDotsState`.
 */
export function createInterludeDotsOutput() {
  return {
    envelope: 0,
    breath: 1,
    dots: [
      { fill: 0, opacity: 0, scale: 1, y: 0, glow: 0 },
      { fill: 0, opacity: 0, scale: 1, y: 0, glow: 0 },
      { fill: 0, opacity: 0, scale: 1, y: 0, glow: 0 },
    ],
  };
}

/**
 * Computes per-dot fill, opacity, and scale for an instrumental interlude.
 *
 * - Dot 1 ramps smoothly across progress [0.00, 0.36]
 * - Dot 2 ramps smoothly across progress [0.32, 0.68]
 * - Dot 3 ramps smoothly across progress [0.64, 1.00]
 * - `reducedMotion`: progressive opacity fill only; `scale` pinned to `1.0`
 *   and `breath` pinned to `1.0`.
 * - `isPlaying === false`: freezes breathing at the current `elapsedMs` phase
 *   rather than snapping to `1.0`.
 *
 * @param {{
 *   progress?: number,
 *   elapsedMs?: number,
 *   remainingMs?: number,
 *   isPlaying?: boolean,
 *   reducedMotion?: boolean,
 * }} input
 * @param {ReturnType<typeof createInterludeDotsOutput>} [out]
 */
export function computeInterludeDotsState(input = {}, out = createInterludeDotsOutput()) {
  const p = Math.max(0, Math.min(1, Number(input.progress) || 0));
  const elapsedMs = Math.max(0, Number(input.elapsedMs) || 0);
  const remainingMs = Math.max(0, input.remainingMs === undefined ? Infinity : Number(input.remainingMs));
  const reducedMotion = Boolean(input.reducedMotion);

  const enterEnv = smoothstep(0, INTERLUDE_ENTER_MS, elapsedMs);
  const exitEnv = Number.isFinite(remainingMs)
    ? smoothstep(0, INTERLUDE_COLLAPSE_MS, remainingMs)
    : 1;
  const envelope = enterEnv * exitEnv;

  // Under reducedMotion, disable breathing oscillation and pin scale to 1.0.
  // When paused, preserve the breathing phase at the frozen elapsedMs.
  const waveAngle = (2 * Math.PI * elapsedMs) / INTERLUDE_BREATHE_PERIOD_MS;
  const breath = reducedMotion
    ? 1.0
    : 0.93 + 0.07 * Math.sin(waveAngle);

  // Subtle anticipatory swell right before the vocal line enters.
  const finalPulse = (!reducedMotion && Number.isFinite(remainingMs) && remainingMs > INTERLUDE_COLLAPSE_MS && remainingMs < 950)
    ? Math.sin(smoothstep(950, INTERLUDE_COLLAPSE_MS, remainingMs) * Math.PI) * 0.14
    : 0;

  const ranges = DOT_RANGES;
  for (let i = 0; i < 3; i++) {
    const fill = smoothstep(ranges[i][0], ranges[i][1], p);
    const dot = out.dots[i];
    const dotWave = reducedMotion ? 0 : Math.sin(waveAngle - i * INTERLUDE_DOT_PHASE_STEP);
    const activeSwell = reducedMotion ? 0 : Math.sin(fill * Math.PI) * 0.12;
    dot.fill = fill;
    dot.opacity = (0.24 + 0.74 * fill) * envelope;
    dot.scale = reducedMotion
      ? 1.0
      : (0.82 + 0.28 * fill + activeSwell + finalPulse) * (0.93 + 0.07 * dotWave) * (0.82 + 0.18 * envelope);
    dot.y = reducedMotion
      ? 0
      : (-3.2 * dotWave * (0.45 + 0.55 * fill) * envelope);
    dot.glow = fill * (0.68 + 0.32 * (0.5 + 0.5 * dotWave)) * envelope;
  }

  out.envelope = envelope;
  out.breath = breath;
  return out;
}

const DOT_RANGES = [
  [0.00, 0.36],
  [0.32, 0.68],
  [0.64, 1.00],
];

/**
 * Determines whether an instrumental interlude should show at playhead `ms`,
 * distinguishing intro gaps (before line 0) from mid-song gaps.
 *
 * @param {number} ms
 * @param {Array<{ startTimeMs: number, endTimeMs: number }>} lyrics
 * @param {{ isPlaying?: boolean, wasShowing?: boolean, gapMinMs?: number }} [opts]
 */
export function shouldShowInterlude(ms, lyrics, opts = {}) {
  const gapMinMs = typeof opts.gapMinMs === 'number' ? opts.gapMinMs : GAP_MIN_MS;
  const wasShowing = Boolean(opts.wasShowing);
  if (!Array.isArray(lyrics) || lyrics.length === 0) {
    return { show: false, kind: 'none', nextIdx: -1, elapsedMs: 0, remainingMs: 0, gapLengthMs: 0 };
  }

  let nextIdx = -1;
  let singing = false;
  for (let i = 0; i < lyrics.length; i++) {
    const line = lyrics[i];
    if (ms >= line.startTimeMs - 160 && ms < line.endTimeMs + 260) singing = true;
    if (nextIdx === -1 && line.startTimeMs > ms) nextIdx = i;
    if (nextIdx !== -1 && line.startTimeMs - 160 > ms) break;
  }

  if (singing || nextIdx < 0) {
    return { show: false, kind: 'none', nextIdx, elapsedMs: 0, remainingMs: 0, gapLengthMs: 0 };
  }

  const remainingMs = Math.max(0, lyrics[nextIdx].startTimeMs - ms);
  if (nextIdx === 0) {
    const gapLengthMs = lyrics[0].startTimeMs;
    const show = gapLengthMs > gapMinMs && (wasShowing || remainingMs > 0);
    return {
      show,
      kind: show ? 'intro' : 'none',
      nextIdx: 0,
      elapsedMs: Math.max(0, ms),
      remainingMs,
      gapLengthMs,
    };
  }

  const gapStartMs = lyrics[nextIdx - 1].endTimeMs + 260;
  const gapLengthMs = lyrics[nextIdx].startTimeMs - gapStartMs;
  const elapsedMs = Math.max(0, ms - gapStartMs);
  const show = gapLengthMs > gapMinMs && (wasShowing || remainingMs > gapMinMs);
  return {
    show,
    kind: show ? 'mid' : 'none',
    nextIdx,
    elapsedMs,
    remainingMs,
    gapLengthMs,
  };
}
