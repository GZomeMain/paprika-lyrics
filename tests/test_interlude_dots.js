'use strict';

const assert = require('assert');
const { pathToFileURL } = require('url');
const path = require('path');

console.log('=== TEST SUITE: Apple Music / AMLL 3-Dot Interlude ===');

(async () => {
  const modUrl = pathToFileURL(path.join(__dirname, '..', 'frontend', 'src', 'interlude-dots.js')).href;
  const {
    GAP_MIN_MS,
    INTERLUDE_ENTER_MS,
    INTERLUDE_COLLAPSE_MS,
    createInterludeDotsOutput,
    computeInterludeDotsState,
    shouldShowInterlude,
  } = await import(modUrl);

  const out = createInterludeDotsOutput();

  // 1. Progressive activation: Dot 1 -> Dot 2 -> Dot 3 across 0, 0.2, 0.5, 0.8, 1.0
  const st0 = computeInterludeDotsState({ progress: 0.0, elapsedMs: 1000, remainingMs: 5000, isPlaying: true }, out);
  assert.strictEqual(st0, out, 'Must reuse caller-supplied out object (zero allocations)');
  assert.strictEqual(st0.dots[0].fill, 0);
  assert.strictEqual(st0.dots[1].fill, 0);
  assert.strictEqual(st0.dots[2].fill, 0);

  const st2 = computeInterludeDotsState({ progress: 0.2, elapsedMs: 1000, remainingMs: 5000, isPlaying: true }, out);
  assert(st2.dots[0].fill > 0.5, 'At 0.2, Dot 1 must be ramping up');
  assert.strictEqual(st2.dots[1].fill, 0, 'At 0.2, Dot 2 must still be muted');
  assert.strictEqual(st2.dots[2].fill, 0, 'At 0.2, Dot 3 must still be muted');

  const st5 = computeInterludeDotsState({ progress: 0.5, elapsedMs: 1000, remainingMs: 5000, isPlaying: true }, out);
  assert.strictEqual(st5.dots[0].fill, 1, 'At 0.5, Dot 1 must be full');
  assert(st5.dots[1].fill > 0.4 && st5.dots[1].fill < 0.6, 'At 0.5, Dot 2 must be mid-ramp');
  assert.strictEqual(st5.dots[2].fill, 0, 'At 0.5, Dot 3 must still be muted');

  const st8 = computeInterludeDotsState({ progress: 0.8, elapsedMs: 1000, remainingMs: 5000, isPlaying: true }, out);
  assert.strictEqual(st8.dots[0].fill, 1);
  assert.strictEqual(st8.dots[1].fill, 1);
  assert(st8.dots[2].fill > 0.3 && st8.dots[2].fill < 0.7, 'At 0.8, Dot 3 must be ramping');

  const st10 = computeInterludeDotsState({ progress: 1.0, elapsedMs: 1000, remainingMs: 5000, isPlaying: true }, out);
  assert.strictEqual(st10.dots[0].fill, 1);
  assert.strictEqual(st10.dots[1].fill, 1);
  assert.strictEqual(st10.dots[2].fill, 1);
  console.log('[PASS] Progressive Dot 1 -> Dot 2 -> Dot 3 activation verified');

  // 2. Entrance ramp and end-of-gap collapse envelope
  const entering = computeInterludeDotsState({ progress: 0.1, elapsedMs: INTERLUDE_ENTER_MS * 0.25, remainingMs: 5000, isPlaying: true }, out);
  assert(entering.envelope > 0 && entering.envelope < 0.5, 'Entrance ramp should smoothly fade in');

  const collapsing = computeInterludeDotsState({ progress: 0.98, elapsedMs: 4000, remainingMs: INTERLUDE_COLLAPSE_MS * 0.3, isPlaying: true }, out);
  assert(collapsing.envelope > 0 && collapsing.envelope < 0.5, 'Final <400ms must smoothly collapse envelope');
  const ended = computeInterludeDotsState({ progress: 1.0, elapsedMs: 4000, remainingMs: 0, isPlaying: true }, out);
  assert.strictEqual(ended.envelope, 0, 'At remainingMs=0 envelope must be 0');
  console.log('[PASS] Entrance ramp and end-of-gap collapse envelope verified');

  // 3. Paused freezes breathing at current elapsedMs phase (does NOT snap to 1.0)
  const playingPhase = computeInterludeDotsState({ progress: 0.5, elapsedMs: 2400, remainingMs: 4000, isPlaying: true }, createInterludeDotsOutput());
  const pausedPhase = computeInterludeDotsState({ progress: 0.5, elapsedMs: 2400, remainingMs: 4000, isPlaying: false }, createInterludeDotsOutput());
  assert.strictEqual(pausedPhase.breath, playingPhase.breath, 'Paused state must freeze breathing at current phase');
  assert.notStrictEqual(pausedPhase.breath, 1.0, 'Paused breathing at trough phase must not snap to 1.0');
  console.log('[PASS] Paused state freezes breathing at current elapsedMs phase');

  // 4. reducedMotion pins scale to 1.0, y to 0, and breath to 1.0 while keeping progressive opacity fill
  const rm = computeInterludeDotsState({ progress: 0.5, elapsedMs: 800, remainingMs: 4000, isPlaying: true, reducedMotion: true }, out);
  assert.strictEqual(rm.breath, 1.0, 'reducedMotion must disable breathing oscillation');
  for (let i = 0; i < 3; i++) {
    assert.strictEqual(rm.dots[i].scale, 1.0, `reducedMotion must pin dot ${i} scale to 1.0`);
    assert.strictEqual(rm.dots[i].y, 0, `reducedMotion must pin dot ${i} y to 0`);
  }
  assert(rm.dots[0].opacity > rm.dots[1].opacity && rm.dots[1].opacity > rm.dots[2].opacity, 'reducedMotion must keep progressive opacity fill');

  // 4b. Normal motion produces staggered traveling wave y and progressive halo glow
  const anim = computeInterludeDotsState({ progress: 0.65, elapsedMs: 900, remainingMs: 3000, isPlaying: true, reducedMotion: false }, out);
  assert(anim.dots[0].y !== anim.dots[1].y || anim.dots[1].y !== anim.dots[2].y, 'Dots must animate in staggered wave phase, not lockstep');
  assert(anim.dots[0].glow > 0.4 && anim.dots[2].glow < anim.dots[0].glow, 'Filled dots must emit stronger halo glow than unfilled dots');
  console.log('[PASS] reducedMotion pins scale=1.0/y=0 and normal mode drives staggered wave + halo glow');

  // 5. Gap threshold checks (intro vs mid-song vs short pause)
  const lyrics = [
    { startTimeMs: 5000, endTimeMs: 8000 },
    { startTimeMs: 10000, endTimeMs: 13000 }, // 1740ms gap (short -> must NOT show)
    { startTimeMs: 20000, endTimeMs: 23000 }, // 6740ms gap (long -> must show)
  ];
  assert.strictEqual(shouldShowInterlude(1000, lyrics).kind, 'intro', 'Long intro before line 0 must show as intro');
  assert.strictEqual(shouldShowInterlude(8500, lyrics).show, false, 'Short mid-song gap (<= GAP_MIN_MS) must stay hidden');
  const mid = shouldShowInterlude(14000, lyrics, { gapMinMs: GAP_MIN_MS });
  assert.strictEqual(mid.show, true);
  assert.strictEqual(mid.kind, 'mid');
  assert.strictEqual(mid.nextIdx, 2);
  console.log('[PASS] Interlude gap threshold distinguishes intro, short pause, and mid-song gaps');

  console.log('ALL INTERLUDE DOTS TESTS PASSED');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
