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
  let scaleCalls = 0;
  let rotateCalls = 0;
  let lastStopCount = 0;
  let linearGradCalls = 0;
  const ctx = {
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    set fillStyle(v) { lastFillStyle = v; },
    get fillStyle() { return lastFillStyle; },
    createRadialGradient() {
      let stops = 0;
      return {
        addColorStop() {
          stops++;
          lastStopCount = stops;
        },
      };
    },
    createLinearGradient() {
      linearGradCalls++;
      return { addColorStop() {} };
    },
    save() {},
    restore() {},
    translate() {},
    rotate() { rotateCalls++; },
    scale() { scaleCalls++; },
    fillRect() { fillRectCalls++; },
  };
  const canvas = {
    width: 0,
    height: 0,
    getContext() { return ctx; },
    getFillRectCalls() { return fillRectCalls; },
    getScaleCalls() { return scaleCalls; },
    getRotateCalls() { return rotateCalls; },
    getLastStopCount() { return lastStopCount; },
    getLinearGradCalls() { return linearGradCalls; },
    resetCounts() { fillRectCalls = 0; scaleCalls = 0; rotateCalls = 0; lastStopCount = 0; linearGradCalls = 0; },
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
    pickAccentColor,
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
    assert(l >= 0.19 && l <= 0.60, `Vivid cover blob ${idx} lightness (${l.toFixed(3)}) must be in [0.20, 0.58]`);
    assert(s >= 0.27 && s <= 0.91, `Vivid cover blob ${idx} saturation (${s.toFixed(3)}) should stay vibrant`);
  });
  assert(Array.isArray(vividPal.accent) && vividPal.accent.length === 3, 'extractMeshPalette() must return RGB accent highlight');
  console.log('[PASS] extractMeshPalette() enforces deep base, vibrant blobs (L <= 0.60), and accent highlight');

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

  // 5. hidden / disabled park immediately with 0 draws, no internal vignette, and resume cleanly
  assert.strictEqual(canvas.getLinearGradCalls(), 0, 'Internal dark vignette (createLinearGradient) must be removed');
  const disStep = renderer.step(100, { isPlaying: true, enabled: false, hidden: false, reducedMotion: false });
  assert.strictEqual(disStep.drew, false);
  assert.strictEqual(disStep.settled, true);
  const hidStep = renderer.step(100, { isPlaying: true, enabled: true, hidden: true, reducedMotion: false });
  assert.strictEqual(hidStep.drew, false);
  assert.strictEqual(hidStep.settled, true);
  const resumeStep = renderer.step(50, { isPlaying: true, enabled: true, hidden: false, reducedMotion: false });
  assert.strictEqual(resumeStep.drew, true, 'Renderer must resume drawing when switching back from cover_art');
  console.log('[PASS] No internal vignette; hidden/disabled park with 0 draws and resume cleanly');

  // 5b. pickAccentColor() & applyMeshAccentAndParticles() propagate palette to beat bloom & particles
  const accent = pickAccentColor([
    [30, 30, 35],
    [255, 60, 140],
    [40, 45, 50],
  ]);
  assert.deepStrictEqual(accent, [255, 60, 140], 'pickAccentColor should pick the highest-chroma blob');

  const fs = require('fs');
  const vm = require('vm');
  const rendererSrc = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'src', 'backdrop-renderer.js'), 'utf8');
  const fnStart = rendererSrc.indexOf('function applyMeshAccentAndParticles(palette)');
  const fnEnd = rendererSrc.indexOf('function sampleAndApplyMeshPalette(image)', fnStart);
  assert(fnStart >= 0 && fnEnd > fnStart, 'applyMeshAccentAndParticles must exist in backdrop-renderer.js');
  const rootProps = new Map();
  let particleUpdateCalls = 0;
  const paletteSandbox = {
    getDoc: () => ({
      documentElement: {
        style: { setProperty(k, v) { rootProps.set(k, v); } },
      },
    }),
    getAirPipeline: () => ({ updateColors() { particleUpdateCalls++; } }),
  };
  vm.createContext(paletteSandbox);
  vm.runInContext(rendererSrc.slice(fnStart, fnEnd), paletteSandbox);
  paletteSandbox.applyMeshAccentAndParticles({
    accent: [255, 60, 140],
    blobs: [[255, 60, 140], [40, 120, 255], [60, 230, 190], [200, 100, 255]],
  });
  assert.strictEqual(rootProps.get('--mesh-accent-rgb'), '255, 60, 140');
  assert.strictEqual(rootProps.get('--mote-a'), 'rgb(255, 60, 140)');
  assert.strictEqual(rootProps.get('--mote-b'), 'rgb(60, 230, 190)');
  assert.strictEqual(particleUpdateCalls, 1, 'airPipeline.updateColors() must be called on palette change');
  console.log('[PASS] Palette accent propagates to --mesh-accent-rgb, --mote-a/--mote-b, and airPipeline.updateColors()');

  // 6. bgSpeed: 0 halts orbital drift while bgSpeed: 2 doubles it
  const spCanvas = createMockCanvas();
  const spRenderer = createBackdropMeshRenderer(spCanvas);
  spRenderer.step(50, { isPlaying: true, bgSpeed: 0 });
  const p0 = spRenderer.getPhase();
  assert.strictEqual(p0, 0, 'bgSpeed: 0 must halt orbital drift');

  spRenderer.step(100, { isPlaying: true, bgSpeed: 1 });
  const p1Delta = spRenderer.getPhase() - p0;
  assert(p1Delta > 0, 'bgSpeed: 1 should advance orbital phase');

  const beforeDouble = spRenderer.getPhase();
  spRenderer.step(100, { isPlaying: true, bgSpeed: 2 });
  const p2Delta = spRenderer.getPhase() - beforeDouble;
  assert(
    Math.abs(p2Delta / p1Delta - 2) < 0.05,
    `bgSpeed: 2 delta (${p2Delta.toFixed(4)}) should be ~2x bgSpeed: 1 (${p1Delta.toFixed(4)})`,
  );
  console.log('[PASS] bgSpeed: 0 halts drift and bgSpeed: 2 doubles it');

  // 7. contrast, blur, posterize / posterizeStyle, beatEnergy & beatWarp alter output
  const fxCanvas = createMockCanvas();
  const fxRenderer = createBackdropMeshRenderer(fxCanvas);
  fxRenderer.setPalette(vividPal, { immediate: true });

  fxRenderer.step(50, { isPlaying: true, blur: 0, contrast: 0.8, posterize: 0, posterizeStyle: 'off', beatEnergy: 0, beatWarp: 0 });
  const stLow = { ...fxRenderer.getLastRenderState() };
  assert.strictEqual(stLow.posterizeBands, 0);
  assert.strictEqual(stLow.warpActive, false);
  assert.strictEqual(fxCanvas.getScaleCalls(), 0);

  fxRenderer.step(50, { isPlaying: true, blur: 60, contrast: 1.8, posterize: 100, posterizeStyle: 'graphic', beatEnergy: 1.0, beatWarp: 0.8 });
  const stHigh = fxRenderer.getLastRenderState();
  assert(stHigh.radiusScale > stLow.radiusScale * 1.5, 'Higher blur + beatEnergy must widen blob radiusScale');
  assert.notStrictEqual(stHigh.baseColor, stLow.baseColor, 'Contrast must measurably alter rendered base RGB');
  assert(stHigh.posterizeBands >= 3 && stHigh.stopCount > 3, 'Posterize must quantize radial gradient into contour stops');
  assert.strictEqual(stHigh.warpActive, true, 'beatWarp > 0 must enable warp transform');
  assert(fxCanvas.getScaleCalls() > 0, 'beatWarp > 0 must invoke ctx.scale');
  assert(fxCanvas.getRotateCalls() > 0, 'beatWarp > 0 must invoke ctx.rotate for liquid ribbon distortion');

  // Beat movement & warp surge phase even when bgSpeed is 0
  const beatSurgeCanvas = createMockCanvas();
  const beatSurgeRenderer = createBackdropMeshRenderer(beatSurgeCanvas);
  beatSurgeRenderer.step(100, { isPlaying: true, bgSpeed: 0, beatEnergy: 0.8, beatWarp: 0 });
  assert(beatSurgeRenderer.getPhase() > 0.1, 'beatEnergy > 0 must surge mesh phase even when bgSpeed is 0');
  const phaseAfterBeat = beatSurgeRenderer.getPhase();
  beatSurgeRenderer.step(100, { isPlaying: true, bgSpeed: 0, beatEnergy: 0, beatWarp: 0.8 });
  assert(beatSurgeRenderer.getPhase() > phaseAfterBeat, 'beatWarp > 0 must advance warp phase even when bgSpeed is 0');
  console.log('[PASS] contrast, blur, posterize, beatEnergy, and beatWarp measurably alter output');

  // 8. markDirty() triggers 1 immediate redraw when paused or under reducedMotion, then parks again
  const mdPausedCanvas = createMockCanvas();
  const mdPaused = createBackdropMeshRenderer(mdPausedCanvas);
  mdPaused.step(50, { isPlaying: false, reducedMotion: false });
  const mdCalls0 = mdPausedCanvas.getFillRectCalls();
  assert.strictEqual(mdPaused.step(50, { isPlaying: false, reducedMotion: false }).drew, false, 'Paused should be parked');
  mdPaused.markDirty();
  const mdRes = mdPaused.step(0, { isPlaying: false, reducedMotion: false });
  assert.strictEqual(mdRes.drew, true, 'markDirty() must force 1 immediate draw while paused');
  assert.strictEqual(mdRes.settled, true, 'markDirty() paused draw should immediately re-settle');
  assert(mdPausedCanvas.getFillRectCalls() > mdCalls0);
  assert.strictEqual(mdPaused.step(50, { isPlaying: false, reducedMotion: false }).drew, false, 'Should park again after dirty draw');

  mdPaused.markDirty();
  const mdRm = mdPaused.step(0, { isPlaying: true, reducedMotion: true });
  assert.strictEqual(mdRm.drew, true, 'markDirty() must force 1 draw under reducedMotion');
  assert.strictEqual(mdRm.settled, true);
  assert.strictEqual(mdPaused.step(50, { isPlaying: true, reducedMotion: true }).drew, false, 'Should re-park under reducedMotion');
  console.log('[PASS] markDirty() triggers 1 immediate redraw while paused or reducedMotion, then parks');

  renderer.dispose();
  assert.strictEqual(canvas.width, 0);
  assert.strictEqual(canvas.height, 0);
  console.log('>>> ALL BACKDROP MESH TESTS PASSED! <<<');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
