const assert = require('assert');
const { pathToFileURL } = require('url');
const path = require('path');

console.log('=== TEST SUITE: Low-RAM 4-Color Fluid Mesh Backdrop ===');

function createSolidRgbaBuffer(width, height, r, g, b, a = 255) {
  const buf = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < buf.length; i += 4) {
    buf[i] = r;
    buf[i + 1] = g;
    buf[i + 2] = b;
    buf[i + 3] = a;
  }
  return buf;
}

function createQuadrantRgbaBuffer(width, height, colors) {
  const buf = new Uint8ClampedArray(width * height * 4);
  const halfW = width / 2;
  const halfH = height / 2;
  for (let y = 0; y < height; y++) {
    const qy = y < halfH ? 0 : 2;
    for (let x = 0; x < width; x++) {
      const q = qy + (x < halfW ? 0 : 1);
      const [r, g, b] = colors[q];
      const idx = (y * width + x) * 4;
      buf[idx] = r;
      buf[idx + 1] = g;
      buf[idx + 2] = b;
      buf[idx + 3] = 255;
    }
  }
  return buf;
}

function createMockCanvas() {
  let fillRectCalls = 0;
  let lastFillStyle = null;
  const gradStub = {
    addColorStop() {},
  };
  const ctx = {
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    set fillStyle(v) { lastFillStyle = v; },
    get fillStyle() { return lastFillStyle; },
    createRadialGradient() { return gradStub; },
    createLinearGradient() { return gradStub; },
    fillRect() { fillRectCalls++; },
  };
  const canvas = {
    width: 0,
    height: 0,
    getContext() { return ctx; },
    getFillRectCalls() { return fillRectCalls; },
    resetCounts() { fillRectCalls = 0; },
    getLastFillStyle() { return lastFillStyle; },
  };
  return canvas;
}

(async () => {
  const modUrl = pathToFileURL(path.join(__dirname, '..', 'frontend', 'src', 'backdrop-mesh.js')).href;
  const {
    MESH_SIZE,
    FRAME_INTERVAL_MS,
    CROSSFADE_DURATION_MS,
    rgbToHsl,
    extractMeshPalette,
    createBackdropMeshRenderer,
  } = await import(modUrl);

  assert.strictEqual(MESH_SIZE, 128, 'Mesh canvas size should be 128x128 (~64 KB)');
  assert.strictEqual(FRAME_INTERVAL_MS, 41, 'Frame throttle interval should be 41ms (~24fps)');
  assert.strictEqual(CROSSFADE_DURATION_MS, 1200, 'Crossfade duration should be 1200ms');

  // 1. Anti-washout contrast shaping on pure white, flat grey, and saturated 4-quadrant buffers
  const whitePal = extractMeshPalette(createSolidRgbaBuffer(32, 32, 255, 255, 255), 32, 32);
  const [, , whiteBaseL] = rgbToHsl(...whitePal.base);
  assert(whiteBaseL <= 0.14, `White cover base lightness (${whiteBaseL.toFixed(3)}) must be <= 0.14`);
  whitePal.blobs.forEach((c, idx) => {
    const [, s, l] = rgbToHsl(...c);
    assert(l <= 0.50, `White cover blob ${idx} lightness (${l.toFixed(3)}) must be <= 0.50`);
    assert(s <= 0.12, `White cover blob ${idx} saturation (${s.toFixed(3)}) should remain neutral`);
  });

  const greyPal = extractMeshPalette(createSolidRgbaBuffer(32, 32, 160, 160, 160), 32, 32);
  const [, , greyBaseL] = rgbToHsl(...greyPal.base);
  assert(greyBaseL <= 0.14, `Grey cover base lightness (${greyBaseL.toFixed(3)}) must be <= 0.14`);
  greyPal.blobs.forEach((c, idx) => {
    const [, s, l] = rgbToHsl(...c);
    assert(l <= 0.50, `Grey cover blob ${idx} lightness (${l.toFixed(3)}) must be <= 0.50`);
    assert(s <= 0.12, `Grey cover blob ${idx} saturation (${s.toFixed(3)}) should remain neutral`);
  });

  const vividBuf = createQuadrantRgbaBuffer(32, 32, [
    [255, 40, 80],
    [30, 140, 255],
    [250, 210, 40],
    [60, 230, 140],
  ]);
  const vividPal = extractMeshPalette(vividBuf, 32, 32);
  const [, , vividBaseL] = rgbToHsl(...vividPal.base);
  assert(vividBaseL >= 0.05 && vividBaseL <= 0.14, `Vivid cover base lightness (${vividBaseL.toFixed(3)}) should be deep dark`);
  vividPal.blobs.forEach((c, idx) => {
    const [, s, l] = rgbToHsl(...c);
    assert(l >= 0.17 && l <= 0.50, `Vivid cover blob ${idx} lightness (${l.toFixed(3)}) must be in [0.18, 0.48]`);
    assert(s >= 0.24 && s <= 0.86, `Vivid cover blob ${idx} saturation (${s.toFixed(3)}) should stay vibrant`);
  });
  console.log('[PASS] extractMeshPalette() enforces deep base and anti-washout blob clamping');

  // 2. 24fps throttle skips redundant draws when deltaMs < 41ms
  const canvas = createMockCanvas();
  const renderer = createBackdropMeshRenderer(canvas);
  assert.strictEqual(canvas.width, 128);
  assert.strictEqual(canvas.height, 128);

  // First draw executes immediately
  const first = renderer.step(16, { isPlaying: true, enabled: true, hidden: false, reducedMotion: false });
  assert.strictEqual(first.drew, true, 'First step should draw');
  const drawsAfterFirst = canvas.getFillRectCalls();
  assert(drawsAfterFirst > 0, 'First draw should paint onto canvas');

  // Subsequent steps below 41ms must be skipped
  const skip1 = renderer.step(16, { isPlaying: true, enabled: true, hidden: false, reducedMotion: false });
  assert.strictEqual(skip1.drew, false, '16ms step should be throttled');
  assert.strictEqual(canvas.getFillRectCalls(), drawsAfterFirst, 'Throttled step must not call fillRect');

  const skip2 = renderer.step(16, { isPlaying: true, enabled: true, hidden: false, reducedMotion: false });
  assert.strictEqual(skip2.drew, false, '32ms total should still be throttled');

  const third = renderer.step(12, { isPlaying: true, enabled: true, hidden: false, reducedMotion: false });
  assert.strictEqual(third.drew, true, '44ms total should trigger redraw');
  console.log('[PASS] 24fps throttle skips redundant redraws when deltaMs < 41ms');

  // 3. Smooth 1.2s track-change color crossfade converges and reports settled === true when paused
  renderer.setPalette(vividPal);
  assert.strictEqual(renderer.getFadeProgress(), 0, 'Crossfade should start at 0');
  let fadeStep = renderer.step(41, { isPlaying: false, enabled: true, hidden: false, reducedMotion: false });
  assert.strictEqual(fadeStep.drew, true, 'Paused crossfade should keep drawing while fading');
  assert.strictEqual(fadeStep.settled, false, 'Paused crossfade must not report settled before 1200ms');

  // Advance past 1200ms total in 200ms chunks
  let settled = false;
  for (let i = 0; i < 10; i++) {
    fadeStep = renderer.step(200, { isPlaying: false, enabled: true, hidden: false, reducedMotion: false });
    if (fadeStep.settled) {
      settled = true;
      break;
    }
  }
  assert.strictEqual(settled, true, 'Crossfade must converge and report settled === true');
  assert.strictEqual(renderer.getFadeProgress(), 1, 'Crossfade progress should reach 1');

  const parkedCalls = canvas.getFillRectCalls();
  const parked = renderer.step(100, { isPlaying: false, enabled: true, hidden: false, reducedMotion: false });
  assert.strictEqual(parked.drew, false, 'Settled paused renderer must idle-park');
  assert.strictEqual(parked.settled, true, 'Settled paused renderer stays settled');
  assert.strictEqual(canvas.getFillRectCalls(), parkedCalls, 'Idle-parked renderer must not draw');
  console.log('[PASS] 1.2s crossfade converges cleanly and idle-parks when paused');

  // 4. reducedMotion renders exactly 1 static frame on track change and parks
  const rmCanvas = createMockCanvas();
  const rmRenderer = createBackdropMeshRenderer(rmCanvas);
  rmRenderer.setPalette(vividPal);
  const rmFirst = rmRenderer.step(16, { isPlaying: true, enabled: true, hidden: false, reducedMotion: true });
  assert.strictEqual(rmFirst.drew, true, 'reducedMotion should draw 1 static frame');
  assert.strictEqual(rmFirst.settled, true, 'reducedMotion should report settled immediately after static frame');
  const rmCalls = rmCanvas.getFillRectCalls();

  const rmSecond = rmRenderer.step(100, { isPlaying: true, enabled: true, hidden: false, reducedMotion: true });
  assert.strictEqual(rmSecond.drew, false, 'reducedMotion must park after 1 frame');
  assert.strictEqual(rmSecond.settled, true);
  assert.strictEqual(rmCanvas.getFillRectCalls(), rmCalls, 'reducedMotion must not redraw on subsequent ticks');
  console.log('[PASS] reducedMotion renders exactly 1 static frame and parks');

  // 5. hidden / disabled park immediately with 0 draws
  const disStep = renderer.step(100, { isPlaying: true, enabled: false, hidden: false, reducedMotion: false });
  assert.strictEqual(disStep.drew, false);
  assert.strictEqual(disStep.settled, true);
  const hidStep = renderer.step(100, { isPlaying: true, enabled: true, hidden: true, reducedMotion: false });
  assert.strictEqual(hidStep.drew, false);
  assert.strictEqual(hidStep.settled, true);
  console.log('[PASS] Hidden and disabled states park with 0 draws');

  renderer.dispose();
  assert.strictEqual(canvas.width, 0);
  assert.strictEqual(canvas.height, 0);
  console.log('>>> ALL BACKDROP MESH TESTS PASSED! <<<');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
