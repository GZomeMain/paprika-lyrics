'use strict';

const assert = require('assert');
const { pathToFileURL } = require('url');
const path = require('path');

console.log('=== TEST SUITE: Playback Clock ES Module ===');

(async () => {
  const modUrl = pathToFileURL(path.join(__dirname, '..', 'frontend', 'src', 'playback-clock.js')).href;
  const {
    createPlaybackClock,
    SEEK_GUARD_MS,
    SYNC_GLIDE_MS,
    SYNC_SNAP_MS,
  } = await import(modUrl);

  let nowMs = 1000;
  const clock = createPlaybackClock({ now: () => nowMs });

  // 1. Steady 1x interpolation
  clock.anchor(5000, nowMs);
  assert.strictEqual(clock.predictedPlayhead(), 5000);
  nowMs += 250;
  assert.strictEqual(clock.predictedPlayhead(), 5250, 'Steady 1x playback should advance by elapsed wall time');
  console.log('[PASS] Steady 1x interpolation');

  // 2. 'hold' is ignored and never drags predicted playhead backward
  const holdRes = clock.sync(1000, 'hold', { isPlaying: true, playheadMs: 5250, renderMs: 5250 });
  assert.strictEqual(holdRes.action, 'ignore');
  assert.strictEqual(clock.predictedPlayhead(), 5250);
  console.log('[PASS] Hold reports ignored cleanly');

  // 3. Soft drift correction decays smoothly over frames
  const softRes = clock.sync(5450, 'soft', { isPlaying: true, playheadMs: 5250, renderMs: 5250 });
  assert.strictEqual(softRes.action, 'drift');
  assert.strictEqual(clock.targetDriftMs, -200);
  const f1 = clock.advanceFrame(100, nowMs);
  assert(Math.abs(clock.targetDriftMs) < 200 && Math.abs(clock.targetDriftMs) > 0, 'Soft drift should decay exponentially');
  assert(Number.isFinite(f1.playheadMs));
  console.log('[PASS] Soft drift exponential decay');

  // 4. Glide window lands residual drift cleanly when window closes
  const glideRes = clock.sync(5800, 'glide', { isPlaying: true, playheadMs: 5300, renderMs: 5300 });
  assert.strictEqual(glideRes.action, 'drift');
  assert.strictEqual(clock.isGlideInFlight(nowMs), true);
  nowMs += SYNC_GLIDE_MS + 10;
  const landed = clock.advanceFrame(16, nowMs);
  assert.strictEqual(landed.landingGlide, true, 'Closing glide window should flag landingGlide');
  assert.strictEqual(clock.targetDriftMs, 0, 'Residual drift must be cleared on glide landing');
  assert.strictEqual(clock.isGlideInFlight(nowMs), false);
  console.log('[PASS] Glide window and residual landing');

  // 5. Hard snap on large jump or explicit 'snap' mode
  const snapRes = clock.sync(2000, 'snap', { isPlaying: true, playheadMs: 6000, renderMs: 6000 });
  assert.strictEqual(snapRes.action, 'snap');
  assert.strictEqual(snapRes.movedBackward, true);
  assert.strictEqual(clock.anchorPosMs, 2000);
  assert.strictEqual(clock.targetDriftMs, 0);
  console.log('[PASS] Hard snap detects backward jump');

  // 6. SEEK_GUARD_MS suppresses pre-seek echoes
  clock.markUserSeek(12000, nowMs);
  nowMs += 200;
  const echoRes = clock.sync(2100, 'snap', { isPlaying: true, playheadMs: 12200, renderMs: 12200 });
  assert.strictEqual(echoRes.action, 'ignore', 'Pre-seek echo within SEEK_GUARD_MS must be ignored');
  nowMs += SEEK_GUARD_MS;
  const afterGuard = clock.sync(15000, 'snap', { isPlaying: true, playheadMs: 12200 + SEEK_GUARD_MS, renderMs: 12200 });
  assert.strictEqual(afterGuard.action, 'snap', 'Report after SEEK_GUARD_MS should be accepted');
  console.log('[PASS] SEEK_GUARD_MS suppresses stale echoes');

  // 7. Paused state rejects small backward skew (< SYNC_SNAP_MS)
  const pauseBack = clock.sync(15000 - (SYNC_SNAP_MS - 100), 'soft', {
    isPlaying: false,
    playheadMs: 15000,
    renderMs: 15000,
  });
  assert.strictEqual(pauseBack.action, 'ignore', 'Small backward report while paused must be ignored');
  const pauseForward = clock.sync(15200, 'soft', {
    isPlaying: false,
    playheadMs: 15000,
    renderMs: 15000,
  });
  assert.strictEqual(pauseForward.action, 'paused-set', 'Forward paused report should update cleanly');
  console.log('[PASS] Paused state guards backward skew');

  // 8. Playback rate change preserves continuity without jumping
  clock.anchor(10000, nowMs);
  nowMs += 100;
  clock.setPlaybackRate(1.5, nowMs);
  assert.strictEqual(clock.predictedPlayhead(nowMs), 10100, 'Rate change must preserve exact position');
  nowMs += 200;
  assert.strictEqual(clock.predictedPlayhead(nowMs), 10400, '1.5x rate should advance 300ms over 200ms wall time');
  console.log('[PASS] Playback rate scaling preserves continuity');

  // 9. Track reset clears all state
  clock.reset(nowMs);
  assert.strictEqual(clock.anchorPosMs, 0);
  assert.strictEqual(clock.targetDriftMs, 0);
  assert.strictEqual(clock.glideUntilMs, 0);
  assert.strictEqual(clock.playbackRate, 1.0);
  assert.strictEqual(clock.lastUserSeekAt, -Infinity);
  console.log('[PASS] Track switch reset clears all state');

  console.log('ALL PLAYBACK CLOCK TESTS PASSED');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
