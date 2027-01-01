'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { pathToFileURL } = require('url');

const rootDir = path.resolve(__dirname, '..');
const bundlePath = path.join(rootDir, 'ui', 'app.js');

async function main() {
  console.log('=== TEST SUITE: Modular Frontend Bundle & IPC Contracts ===');

  // 1. Verify compiled ui/app.js exists and executes cleanly in VM
  assert(fs.existsSync(bundlePath), 'ui/app.js compiled bundle must exist');
  const bundleCode = fs.readFileSync(bundlePath, 'utf8');

  const elements = new Map();
  const makeEl = (id) => ({
    id,
    textContent: '',
    innerHTML: '',
    value: '0',
    style: { setProperty() {}, removeProperty() {}, getPropertyValue: () => '' },
    dataset: {},
    hidden: false,
    classList: {
      add() {}, remove() {}, toggle() {}, contains: () => false,
    },
    setAttribute() {},
    getAttribute: () => null,
    addEventListener() {},
    removeEventListener() {},
    appendChild() {},
    replaceChildren() {},
    insertAdjacentHTML() {},
    contains: () => false,
    remove() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    getBoundingClientRect: () => ({ top: 0, left: 0, right: 100, bottom: 100, width: 100, height: 100 }),
    getContext: () => ({
      save() {}, restore() {}, scale() {}, clearRect() {}, fillRect() {},
      beginPath() {}, arc() {}, fill() {}, drawImage() {},
      createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
      getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
      putImageData() {},
    }),
  });

  const store = new Map();
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };

  const sandbox = {
    console,
    Math,
    Date,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Set,
    JSON,
    Promise,
    Error,
    RegExp,
    Uint8ClampedArray,
    Float32Array,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    performance: { now: () => 1000 },
    localStorage,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    CSS: { supports: () => false },
    ResizeObserver: class { observe() {} disconnect() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    FontFace: class { load() { return Promise.resolve(this); } },
    Image: class {},
    addEventListener() {},
    removeEventListener() {},
    document: {
      hidden: false,
      activeElement: null,
      body: makeEl('body'),
      documentElement: makeEl('html'),
      fonts: { ready: Promise.resolve(), add() {}, delete() {} },
      getElementById: (id) => {
        if (!elements.has(id)) elements.set(id, makeEl(id));
        return elements.get(id);
      },
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: (tag) => makeEl(tag),
      createElementNS: (_ns, tag) => makeEl(tag),
      addEventListener() {},
      removeEventListener() {},
      contains: () => false,
    },
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;

  const ctx = vm.createContext(sandbox);
  for (const scriptName of ['customization.js', 'customization_modules.js']) {
    const scriptPath = path.join(rootDir, 'ui', scriptName);
    if (fs.existsSync(scriptPath)) {
      vm.runInContext(fs.readFileSync(scriptPath, 'utf8'), ctx, { filename: `ui/${scriptName}` });
    }
  }
  vm.runInContext(bundleCode, ctx, { filename: 'ui/app.js' });
  console.log('[PASS] Compiled ui/app.js executes cleanly with zero TDZ/ReferenceErrors');

  // 2. Import ES modules directly and verify exports
  const ipcMod = await import(pathToFileURL(path.join(rootDir, 'frontend/src/ipc.js')).href);
  const settingsMod = await import(pathToFileURL(path.join(rootDir, 'frontend/src/settings-store.js')).href);
  const motionMod = await import(pathToFileURL(path.join(rootDir, 'frontend/src/ui-motion.js')).href);

  // 3. Verify EVERY Python -> JS window.* IPC contract exists on compiled bundle window
  const check = ipcMod.verifyInboundContracts(sandbox);
  assert.strictEqual(
    check.ok,
    true,
    `Missing Python->JS IPC entrypoints on window: ${check.missing.join(', ')}`
  );
  assert(ipcMod.HOST_IPC_ENTRYPOINTS.includes('applySecondaryLines'), 'HOST_IPC_ENTRYPOINTS must include applySecondaryLines');
  assert(ipcMod.HOST_IPC_ENTRYPOINTS.includes('applyAudioFrame'), 'HOST_IPC_ENTRYPOINTS must include applyAudioFrame');
  assert.strictEqual(typeof sandbox.applySecondaryLines, 'function', 'window.applySecondaryLines must be registered');
  assert.strictEqual(typeof sandbox.applyAudioFrame, 'function', 'window.applyAudioFrame must be registered');
  assert.strictEqual(typeof sandbox.toggleAudioReactiveMode, 'function', 'window.toggleAudioReactiveMode must be registered');
  console.log(`[PASS] All ${ipcMod.HOST_IPC_ENTRYPOINTS.length} Python->JS window.* IPC entrypoints verified on compiled bundle`);

  // 3b. Verify EVERY inline HTML handler call in ui/index.html is exposed on window in bundled ui/app.js
  const html = fs.readFileSync(path.join(rootDir, 'ui', 'index.html'), 'utf8');
  const jsKeywordsAndBuiltins = new Set([
    'if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'typeof', 'void',
    'Number', 'String', 'Boolean', 'parseInt', 'parseFloat', 'isNaN', 'isFinite',
    'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
  ]);
  const inlineHandlers = new Set();
  for (const m of html.matchAll(/\bon(?:click|change|input|keydown|keyup|mousedown|mouseup|submit|focus|blur|dblclick)\s*=\s*"([^"]*)"/g)) {
    for (const c of m[1].matchAll(/(?<![.\w$])([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g)) {
      if (!jsKeywordsAndBuiltins.has(c[1])) inlineHandlers.add(c[1]);
    }
  }
  assert(inlineHandlers.size > 0, 'Expected to find inline HTML handlers in ui/index.html');
  const missingInline = [...inlineHandlers].filter((name) => typeof sandbox[name] !== 'function');
  assert.strictEqual(
    missingInline.length,
    0,
    `Inline HTML handlers missing from window.* in bundled ui/app.js: ${missingInline.join(', ')}`
  );
  console.log(`[PASS] All ${inlineHandlers.size} inline HTML handler functions exposed on window`);

  // 4. Verify all 4 performance invariants remain present in compiled bundle
  assert(bundleCode.includes('COVER_BAKE_SIZE = 256'), '256x256 offscreen cover bake invariant missing');
  assert(bundleCode.includes('this.dpr = 1'), '1.0 DPR canvas cap invariant missing');
  assert(bundleCode.includes('document.hidden'), 'document.hidden tick() parking invariant missing');
  assert(bundleCode.includes('ensureLyricsDelegation'), 'delegated #lyrics-container invariant missing');
  console.log('[PASS] All 4 performance invariants preserved in compiled ui/app.js');

  // 5. Verify Settings reconciliation helpers (double-scale fix, blur override, dim inversion, alignment)
  assert.strictEqual(settingsMod.resolveEffectiveBgBlur(14, 20, false), 14, 'Boot default must not override legacy blur');
  assert.strictEqual(settingsMod.resolveEffectiveBgBlur(14, 32, true), 32, 'Explicit custom blur must win');
  assert(Math.abs(settingsMod.scrimDimToBrightness(0.4) - 0.6) < 1e-6, 'Scrim dim 0.4 must map to 0.6 brightness');
  assert.strictEqual(settingsMod.scrimDimToBrightness(1.0), 0.2, 'Brightness must clamp at 0.2 floor');

  const doubleScaled = settingsMod.repairDoubleScaledFontSize(45, 1.5);
  assert.strictEqual(doubleScaled.repaired, true, 'Should detect historical double-scaled font size');
  assert.strictEqual(doubleScaled.legacyFontSizePx, 45);
  assert.strictEqual(doubleScaled.customFontScale, 1.0);

  const untouched = settingsMod.repairDoubleScaledFontSize(45, 1.2);
  assert.strictEqual(untouched.repaired, false, 'Should preserve intentional custom scale');
  assert.strictEqual(untouched.customFontScale, 1.2);

  assert.strictEqual(settingsMod.resolveLyricAlignment('center', 'left', false), 'center');
  assert.strictEqual(settingsMod.resolveLyricAlignment('center', 'right', true), 'right');
  console.log('[PASS] Unified settings reconciliation helpers verified');

  // 6. Verify UIMotion spring convergence
  const spring = motionMod.createSpring(0, 145, 23);
  spring.target = 1;
  let moving = true;
  for (let i = 0; i < 240 && moving; i++) {
    moving = motionMod.stepSpring(spring, 1 / 60);
  }
  assert.strictEqual(moving, false, 'Spring must settle cleanly');
  assert.strictEqual(spring.x, 1, 'Spring must snap to target when settled');
  console.log('[PASS] UIMotion damped-spring module verified');

  // 7. Verify ui/app.js exposes __paprikaModules and UIMotion
  assert(sandbox.__paprikaModules && sandbox.__paprikaModules.ipc, '__paprikaModules.ipc missing on window');
  assert(sandbox.UIMotion && typeof sandbox.UIMotion.createSpring === 'function', 'window.UIMotion missing');
  console.log('[PASS] Modular runtime namespace verified on window');

  console.log('\n>>> ALL MODULAR FRONTEND & IPC CONTRACT TESTS PASSED! <<<');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
