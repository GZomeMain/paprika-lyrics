/**
 * Pure, DOM-free playback clock & drift-correction engine.
 *
 * Manages wall-clock-anchored playhead interpolation, soft drift decay,
 * bounded seek glides, hard snaps, pause/resume anchoring, playback-rate
 * scaling, and pre-seek echo suppression.
 */

export const SEEK_GUARD_MS = 900;
export const SYNC_IGNORE_MS = 50;
export const SYNC_SNAP_MS = 1200;
export const SYNC_GLIDE_MS = 320;
export const SYNC_GLIDE_TAU_MS = 90;
export const SYNC_SOFT_TAU_MS = 250;
export const SYNC_JUMP_THRESHOLD_MS = 600;

/**
 * Creates a playback clock instance with an injectable monotonic clock.
 *
 * @param {{ now?: () => number }} [opts]
 */
export function createPlaybackClock(opts = {}) {
  const nowFn = typeof opts.now === 'function'
    ? opts.now
    : () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now());

  let anchorPosMs = 0;
  let anchorWallMs = 0;
  let targetDriftMs = 0;
  let glideUntilMs = 0;
  let lastUserSeekAt = -Infinity;
  let playbackRate = 1.0;

  function predictedPlayhead(now) {
    const ts = typeof now === 'number' ? now : nowFn();
    return anchorPosMs + (ts - anchorWallMs) * playbackRate + targetDriftMs;
  }

  function isGlideInFlight(now) {
    const ts = typeof now === 'number' ? now : nowFn();
    return glideUntilMs > 0 && ts < glideUntilMs;
  }

  function anchor(ms, now) {
    const ts = typeof now === 'number' ? now : nowFn();
    anchorPosMs = Number.isFinite(ms) ? ms : 0;
    anchorWallMs = ts;
    targetDriftMs = 0;
    glideUntilMs = 0;
  }

  function markUserSeek(ms, now) {
    const ts = typeof now === 'number' ? now : nowFn();
    lastUserSeekAt = ts;
    anchor(ms, ts);
  }

  function setPlaybackRate(rate, now) {
    const nextRate = Number.isFinite(rate) && rate > 0 ? rate : 1.0;
    const ts = typeof now === 'number' ? now : nowFn();
    const cur = predictedPlayhead(ts);
    anchorPosMs = cur;
    anchorWallMs = ts;
    targetDriftMs = 0;
    glideUntilMs = 0;
    playbackRate = nextRate;
  }

  /**
   * Advances drift smoothing for a single animation frame while playing.
   * Returns the updated predicted playhead and glide state.
   *
   * @param {number} deltaMs
   * @param {number} [now]
   */
  function advanceFrame(deltaMs, now) {
    const ts = typeof now === 'number' ? now : nowFn();
    const gliding = isGlideInFlight(ts);
    let landingGlide = false;
    if (glideUntilMs > 0 && !gliding) {
      anchorPosMs += targetDriftMs;
      targetDriftMs = 0;
      glideUntilMs = 0;
      landingGlide = true;
    }
    if (Math.abs(targetDriftMs) > 1) {
      const tau = gliding ? SYNC_GLIDE_TAU_MS : SYNC_SOFT_TAU_MS;
      const dt = Number.isFinite(deltaMs) && deltaMs > 0 ? deltaMs : 0;
      targetDriftMs -= targetDriftMs * Math.min(1, dt / tau);
    } else {
      targetDriftMs = 0;
    }
    return {
      playheadMs: predictedPlayhead(ts),
      gliding,
      landingGlide,
    };
  }

  /**
   * Reconciles a bridge playhead report against the clock state.
   *
   * @param {number} ms
   * @param {string} [mode] - 'snap' | 'glide' | 'soft' | 'hold'
   * @param {{ isPlaying?: boolean, playheadMs?: number, renderMs?: number, now?: number }} [ctx]
   */
  function sync(ms, mode, ctx = {}) {
    if (typeof ms !== 'number' || Number.isNaN(ms)) {
      return { action: 'ignore', ms: 0, movedBackward: false };
    }
    if (mode === 'hold') {
      return { action: 'ignore', ms, movedBackward: false };
    }

    const ts = typeof ctx.now === 'number' ? ctx.now : nowFn();
    if (ts - lastUserSeekAt < SEEK_GUARD_MS) {
      return { action: 'ignore', ms, movedBackward: false };
    }

    const isPlaying = Boolean(ctx.isPlaying);
    const currentPlayhead = typeof ctx.playheadMs === 'number' ? ctx.playheadMs : 0;
    const currentRender = typeof ctx.renderMs === 'number' ? ctx.renderMs : currentPlayhead;
    const predicted = isPlaying ? predictedPlayhead(ts) : currentPlayhead;
    const diff = ms - predicted;

    if (!isPlaying && diff < 0 && Math.abs(diff) < SYNC_SNAP_MS) {
      return { action: 'ignore', ms, movedBackward: false };
    }

    const isProgression = mode === 'snap' || (mode !== 'glide' && Math.abs(diff) > SYNC_JUMP_THRESHOLD_MS);
    if (isProgression) {
      const movedBackward = ms < currentRender;
      anchor(ms, ts);
      return { action: 'snap', ms, movedBackward };
    }

    const glide = mode === 'glide';
    if (!glide && Math.abs(diff) < SYNC_IGNORE_MS) {
      return { action: 'ignore', ms, movedBackward: false };
    }

    if (isPlaying) {
      const cur = predictedPlayhead(ts);
      anchorPosMs = ms;
      anchorWallMs = ts;
      targetDriftMs = cur - ms;
      if (glide) glideUntilMs = ts + SYNC_GLIDE_MS;
      return { action: 'drift', ms, movedBackward: false };
    }

    glideUntilMs = 0;
    targetDriftMs = 0;
    return { action: 'paused-set', ms, movedBackward: false };
  }

  function reset(now) {
    anchor(0, now);
    lastUserSeekAt = -Infinity;
    playbackRate = 1.0;
  }

  return {
    predictedPlayhead,
    isGlideInFlight,
    anchor,
    markUserSeek,
    setPlaybackRate,
    advanceFrame,
    sync,
    reset,
    get anchorPosMs() { return anchorPosMs; },
    set anchorPosMs(v) { anchorPosMs = v; },
    get anchorWallMs() { return anchorWallMs; },
    set anchorWallMs(v) { anchorWallMs = v; },
    get targetDriftMs() { return targetDriftMs; },
    set targetDriftMs(v) { targetDriftMs = v; },
    get glideUntilMs() { return glideUntilMs; },
    set glideUntilMs(v) { glideUntilMs = v; },
    get lastUserSeekAt() { return lastUserSeekAt; },
    set lastUserSeekAt(v) { lastUserSeekAt = v; },
    get playbackRate() { return playbackRate; },
    set playbackRate(v) { playbackRate = Number.isFinite(v) && v > 0 ? v : 1.0; },
  };
}
