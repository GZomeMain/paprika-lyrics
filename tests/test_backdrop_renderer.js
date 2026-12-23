'use strict';

const assert = require('assert');
const { pathToFileURL } = require('url');
const path = require('path');

console.log('=== TEST SUITE: Backdrop Renderer ES Module ===');

function createMockElement(tagName = 'div') {
  const classes = new Set();
  const attrs = new Map();
  const props = new Map();
  const children = [];
  return {
    tagName: tagName.toUpperCase(),
    width: 0,
    height: 0,
    hidden: false,
    parentNode: null,
    isConnected: true,
    className: '',
    children,
    firstChild: null,
    classList: {
      add(c) { classes.add(c); },
      remove(c) { classes.delete(c); },
      contains(c) { return classes.has(c); },
    },
    style: {
      setProperty(k, v) { props.set(k, String(v)); },
      getPropertyValue(k) { return props.get(k) || ''; },
      removeProperty(k) { props.delete(k); },
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) || null; },
    insertBefore(node) {
      node.parentNode = this;
      children.unshift(node);
      this.firstChild = children[0];
      return node;
    },
    remove() { this.parentNode = null; },
    getContext() {
      return {
        filter: 'none',
        save() {},
        restore() {},
        clearRect() {},
        drawImage() {},
        getImageData() {
          return { data: new Uint8ClampedArray(32 * 32 * 4) };
        },
        putImageData() {},
      };
    },
  };
}

(async () => {
  const modUrl = pathToFileURL(path.join(__dirname, '..', 'frontend', 'src', 'backdrop-renderer.js')).href;
  const {
    createBackdropRenderer,
    COVER_BAKE_SIZE,
    BACKDROP_MODES,
  } = await import(modUrl);

  assert.strictEqual(COVER_BAKE_SIZE, 256);
  assert.deepStrictEqual(BACKDROP_MODES, ['cover_aurora', 'aurora_mesh', 'cover_art']);

  let mode = 'cover_aurora';
  const root = createMockElement('html');
  const backdrop = createMockElement('div');
  const doc = {
    hidden: false,
    documentElement: root,
    querySelector(sel) { return sel === '.ambient-backdrop' ? backdrop : null; },
    createElement(tag) { return createMockElement(tag); },
  };

  let meshSteps = 0;
  let meshLastEnabled = null;
  let meshResetCalls = 0;
  let particleUpdates = 0;
  let wakeCalls = 0;
  let paletteUpdates = 0;
  const pendingRafs = [];

  const mockRenderer = {
    setPalette() { paletteUpdates++; },
    step(_dt, opts) {
      meshSteps++;
      meshLastEnabled = opts.enabled;
      return { settled: true };
    },
    markDirty() {},
    reset() { meshResetCalls++; },
  };

  const mockPalette = {
    base: [10, 12, 20],
    blobs: [[255, 70, 130], [40, 140, 255], [70, 220, 180], [180, 90, 255]],
    accent: [255, 70, 130],
  };

  const renderer = createBackdropRenderer({
    doc,
    getCustomization: () => ({
      get(key) {
        if (key === 'visuals.backdrop_mode') return mode;
        if (key === 'visuals.aurora_mesh_enabled') return mode !== 'cover_art';
        return null;
      },
      getCurrentPresetId: () => 'default',
    }),
    getAirPipeline: () => ({
      updateColors() { particleUpdates++; },
    }),
    meshModule: {
      MESH_SIZE: 128,
      extractMeshPalette() { return mockPalette; },
      createBackdropMeshRenderer() { return mockRenderer; },
    },
    wakeRenderLoop() { wakeCalls++; },
    requestFrame(cb) { pendingRafs.push(cb); return pendingRafs.length; },
    cancelFrame() {},
    setTimeoutFn() {},
    populateBakeSettings(out) {
      out.effectiveBgBlurPx = 14;
      out.sliderBgDim = 74;
      out.sliderBgContrast = 128;
      out.sliderBgPosterize = 0;
      out.bgJitter = false;
    },
    populateMeshStepOpts(out) {
      out.isPlaying = true;
      out.reducedMotion = false;
      out.beatEnergy = 0.25;
      out.bgSpeed = 1;
      out.beatWarp = 0.1;
      out.blur = 14;
      out.contrast = 1.28;
      out.posterize = 0;
      out.posterizeStyle = 'off';
    },
  });

  // 1. Default cover_aurora mode mounts baked 256x256 cover AND activates mesh + palette VFX
  const fakeImg = { complete: true };
  renderer.handleCoverImageLoaded(backdrop, fakeImg);
  assert.strictEqual(renderer.getBackdropMode(), 'cover_aurora');
  assert.strictEqual(renderer.isMeshActive(), true);
  assert.strictEqual(renderer.isCoverBlurActive(), true);
  assert(renderer.getCurrentCoverLayer(), 'cover_aurora must mount baked cover layer');
  assert.strictEqual(renderer.getCurrentCoverLayer().width, 256);
  assert.strictEqual(renderer.getCurrentCoverLayer().height, 256);
  assert.strictEqual(paletteUpdates, 1, 'cover_aurora must update mesh palette');
  assert.strictEqual(root.style.getPropertyValue('--mesh-accent-rgb'), '255, 70, 130');
  assert.strictEqual(root.style.getPropertyValue('--mote-a'), 'rgb(255, 70, 130)');
  assert.strictEqual(root.style.getPropertyValue('--mote-b'), 'rgb(70, 220, 180)');
  assert.strictEqual(particleUpdates, 1, 'airPipeline.updateColors() must be invoked on palette apply');
  console.log('[PASS] cover_aurora mounts 256x256 cover, updates mesh palette, and tints VFX');

  // 2. stepMesh() reuses single options object (zero alloc) and advances mesh while active
  const optsRef1 = renderer.fillMeshStepOpts();
  const optsRef2 = renderer.fillMeshStepOpts();
  assert.strictEqual(optsRef1, optsRef2, 'fillMeshStepOpts must reuse the same options object');
  assert.strictEqual(renderer.stepMesh(41), true);
  assert.strictEqual(meshSteps, 1);
  assert.strictEqual(meshLastEnabled, true);
  console.log('[PASS] stepMesh/fillMeshStepOpts are allocation-free and drive active mesh');

  // 3. Switching to cover_art parks mesh loop (0 steps) and hides canvas
  mode = 'cover_art';
  renderer.syncBackdropMode();
  assert.strictEqual(root.getAttribute('data-backdrop-mode'), 'cover_art');
  assert.strictEqual(root.getAttribute('data-aurora-mesh'), 'false');
  assert.strictEqual(renderer.getMeshCanvas().hidden, true, 'cover_art must hide mesh canvas');
  assert.strictEqual(renderer.stepMesh(41), true);
  assert.strictEqual(meshSteps, 1, 'cover_art must NOT step the mesh renderer');
  console.log('[PASS] cover_art hides mesh canvas and parks mesh loop with zero draws');

  // 4. Switching to aurora_mesh resumes mesh and hides baked cover layer
  mode = 'aurora_mesh';
  renderer.syncBackdropMode();
  assert.strictEqual(root.getAttribute('data-backdrop-mode'), 'aurora_mesh');
  assert.strictEqual(root.getAttribute('data-aurora-mesh'), 'true');
  assert.strictEqual(renderer.getMeshCanvas().hidden, false, 'aurora_mesh must unhide mesh canvas');
  assert.strictEqual(renderer.getCurrentCoverLayer(), null, 'aurora_mesh must hide baked cover layer');
  assert.strictEqual(renderer.stepMesh(41), true);
  assert.strictEqual(meshSteps, 2, 'aurora_mesh must resume stepping mesh renderer');
  console.log('[PASS] aurora_mesh resumes mesh and hides baked cover layer');

  // 5. clearCoverState resets mesh and clears image/layer
  renderer.clearCoverState();
  assert.strictEqual(renderer.getLastBakedCoverImage(), null);
  assert.strictEqual(meshResetCalls, 1);
  assert(wakeCalls > 0);
  console.log('[PASS] clearCoverState resets mesh and clears cover references');

  console.log('ALL BACKDROP RENDERER TESTS PASSED');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
