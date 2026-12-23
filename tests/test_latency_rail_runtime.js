const fs = require('fs');
const path = require('path');
const assert = require('assert');
const vm = require('vm');

console.log('=== TEST SUITE: Latency Rail Runtime & Reset Verification ===');

// Setup mock browser environment
const domListeners = new Map();
const elements = new Map();

function createMockElement(id, tagName = 'div') {
  const el = {
    id,
    tagName: tagName.toUpperCase(),
    classList: {
      _classes: new Set(),
      add(c) { this._classes.add(c); },
      remove(c) { this._classes.delete(c); },
      toggle(c, force) {
        if (force === undefined) {
          if (this._classes.has(c)) this._classes.delete(c);
          else this._classes.add(c);
        } else if (force) {
          this._classes.add(c);
        } else {
          this._classes.delete(c);
        }
      },
      contains(c) { return this._classes.has(c); }
    },
    style: {
      setProperty: () => {},
      removeProperty: () => {},
      getPropertyValue: () => ''
    },
    attributes: {},
    setAttribute(k, v) { this.attributes[k] = String(v); },
    getAttribute(k) { return this.attributes[k]; },
    textContent: '',
    children: [],
    scrollTop: 0,
    scrollLeft: 0,
    offsetTop: 0,
    clientHeight: 100,
    clientWidth: 20,
    offsetWidth: 20,
    offsetHeight: 100,
    appendChild(child) {
      if (child) {
        child.parentNode = this;
        child.parentElement = this;
        this.children.push(child);
      }
      return child;
    },
    insertBefore(child, ref) { return this.appendChild(child); },
    replaceChildren(...nodes) {
      this.children = [];
      nodes.forEach(n => this.appendChild(n));
    },
    remove() {},
    removeAttribute(k) { delete this.attributes[k]; },
    getContext() {
      return { font: '', measureText: (t) => ({ width: String(t || '').length * 10 }) };
    },
    getBoundingClientRect() {
      return { top: 100, bottom: 200, left: 10, right: 30, height: 100, width: 20 };
    },
    closest(selector) {
      if (selector === '.sidebar-sync-slider-col') {
        return createMockElement('slider-col');
      }
      return null;
    },
    matches(selector) { return false; },
    querySelector(selector) { return null; },
    querySelectorAll(selector) { return []; },
    addEventListener(event, handler) {
      if (!this._events) this._events = {};
      if (!this._events[event]) this._events[event] = [];
      this._events[event].push(handler);
    },
    removeEventListener(event, handler) {
      if (!this._events || !this._events[event]) return;
      this._events[event] = this._events[event].filter(h => h !== handler);
    },
    dispatchEvent(event) {
      const type = event.type || event;
      if (this._events && this._events[type]) {
        this._events[type].forEach(h => h(event));
      }
    }
  };
  elements.set(id, el);
  return el;
}

// Ensure elements required by initLatencyRail exist
createMockElement('latency-rail');
createMockElement('sidebar-floating-tooltip');
createMockElement('latency-rail-minus');
createMockElement('latency-rail-plus');
createMockElement('sidebar-btn-rst');
createMockElement('latency-slider');
createMockElement('latency-slider-fill');
createMockElement('latency-slider-thumb');
createMockElement('latency-rail-value');
createMockElement('modal-latency-fader');
createMockElement('modal-fader-track');
createMockElement('modal-fader-knob');
createMockElement('modal-fader-fill');
createMockElement('sp-latency-channel');
createMockElement('sp-detent-indicator');
createMockElement('latency-display');
createMockElement('qp-latency');
createMockElement('lyrics-container');

const windowListeners = {};
const mockWindow = {
  innerWidth: 800,
  innerHeight: 600,
  PointerEvent: function PointerEvent() {},
  addEventListener(event, handler) {
    if (!windowListeners[event]) windowListeners[event] = [];
    windowListeners[event].push(handler);
  },
  removeEventListener(event, handler) {
    if (!windowListeners[event]) return;
    windowListeners[event] = windowListeners[event].filter(h => h !== handler);
  },
  matchMedia: () => ({ matches: false }),
  setTimeout,
  clearTimeout,
  requestAnimationFrame: (cb) => setTimeout(cb, 0),
  getComputedStyle: () => ({
    paddingLeft: '28px',
    paddingRight: '32px',
    fontSize: '30px',
    fontFamily: 'Inter',
    fontWeight: '700',
    letterSpacing: '0px',
    getPropertyValue: () => ''
  })
};

const docElement = createMockElement('html', 'html');
docElement.style.setProperty = () => {};
docElement.style.getPropertyValue = () => '';

const mockDocument = {
  documentElement: docElement,
  body: createMockElement('body', 'body'),
  getElementById(id) {
    return elements.get(id) || null;
  },
  querySelector(sel) {
    if (sel.startsWith('#')) return elements.get(sel.slice(1)) || null;
    return null;
  },
  querySelectorAll() { return []; },
  createElement: (tag) => createMockElement('created-' + Math.random(), tag),
  addEventListener() {},
  removeEventListener() {}
};

// Create sandbox
const sandbox = {
  window: mockWindow,
  document: mockDocument,
  setTimeout,
  clearTimeout,
  requestAnimationFrame: (cb) => setTimeout(cb, 0),
  cancelAnimationFrame: (id) => clearTimeout(id),
  getComputedStyle: mockWindow.getComputedStyle,
  console,
  Math,
  parseInt,
  parseFloat,
  isNaN,
  Array,
  Object,
  String,
  Number,
  Boolean,
  Date,
  Set,
  Map,
  JSON,
  performance: { now: () => Date.now() },
  localStorage: {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {}
  }
};
sandbox.global = sandbox;
sandbox.window.window = mockWindow;
sandbox.window.document = mockDocument;
sandbox.window.performance = sandbox.performance;
sandbox.window.localStorage = sandbox.localStorage;

const code = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'src', 'legacy-app.js'), 'utf8');
const clockSrc = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'src', 'playback-clock.js'), 'utf8')
  .replace(/export\s+/g, '');

// Run the script in VM context
console.log('1. Executing ui/app.js in VM...');
let errorOccurred = null;
try {
  vm.createContext(sandbox);
  vm.runInContext(
    `window.__paprikaModules = (() => { ${clockSrc}\n return { createPlaybackClock, SEEK_GUARD_MS, SYNC_IGNORE_MS, SYNC_SNAP_MS, SYNC_GLIDE_MS, SYNC_GLIDE_TAU_MS }; })();`,
    sandbox
  );
  vm.runInContext(code, sandbox);
} catch (err) {
  errorOccurred = err;
}

assert.strictEqual(errorOccurred, null, `Script crashed on load: ${errorOccurred ? errorOccurred.stack : ''}`);
console.log('[PASS] ui/app.js executed without throwing any ReferenceError or TDZ crash!');

// 2. Verify window.renderLatencySlider is defined
assert.strictEqual(typeof sandbox.window.renderLatencySlider, 'function', 'window.renderLatencySlider must be a function');
console.log('[PASS] window.renderLatencySlider is properly registered on window');

// 3. Verify initial state (+800ms) is rendered
const valEl = elements.get('latency-rail-value');
assert.strictEqual(valEl.textContent, '+800ms', 'Default latency should display +800ms before reset');
console.log('[PASS] Default latency displays +800ms on startup');

// 4. Test clicking RST button
console.log('2. Testing RST button click...');
const rstBtn = elements.get('sidebar-btn-rst');
assert(rstBtn._events && rstBtn._events['click'], 'RST button must have click listener attached');
rstBtn.dispatchEvent({ type: 'click', preventDefault() {}, stopPropagation() {} });

function getLatencyOffset() {
  return vm.runInContext('latencyOffsetMs', sandbox);
}

assert.strictEqual(getLatencyOffset(), 0, 'latencyOffsetMs must be reset to 0 after clicking RST');
assert.strictEqual(valEl.textContent, '0ms', `latency readout must display 0ms after RST, got ${valEl.textContent}`);
console.log('[PASS] RST button successfully reset latency to 0ms');

// 5. Test + / - nudge buttons
console.log('3. Testing + / - nudge buttons...');
const plusBtn = elements.get('latency-rail-plus');
const minusBtn = elements.get('latency-rail-minus');
assert(plusBtn._events && plusBtn._events['pointerdown'], 'plus button must have pointerdown handler');
assert(minusBtn._events && minusBtn._events['pointerdown'], 'minus button must have pointerdown handler');

plusBtn.dispatchEvent({ type: 'pointerdown', pointerType: 'mouse', button: 0, preventDefault() {} });
assert.strictEqual(getLatencyOffset(), 50, 'Latency should increase by +50ms');
assert.strictEqual(valEl.textContent, '+50ms', 'Readout should show +50ms');

minusBtn.dispatchEvent({ type: 'pointerdown', pointerType: 'mouse', button: 0, preventDefault() {} });
assert.strictEqual(getLatencyOffset(), 0, 'Latency should decrease back to 0ms');
assert.strictEqual(valEl.textContent, '0ms', 'Readout should show 0ms');
console.log('[PASS] Plus and Minus nudge buttons adjust latency correctly');

// 7. Test double click on slider to reset to 0
console.log('5. Testing double click on slider...');
sandbox.window.adjustLatency(350);
assert.strictEqual(getLatencyOffset(), 350);
const slider = elements.get('latency-slider');
assert(slider._events && slider._events['dblclick'], 'slider must have dblclick handler');
slider.dispatchEvent({ type: 'dblclick', preventDefault() {}, stopPropagation() {} });
assert.strictEqual(getLatencyOffset(), 0, 'Double clicking slider must reset latency to 0ms');
assert.strictEqual(valEl.textContent, '0ms');
console.log('[PASS] Double clicking slider successfully resets latency to 0ms');

// 8. Test double click on value display to reset to 0
console.log('6. Testing double click on value display...');
sandbox.window.adjustLatency(-200);
assert.strictEqual(getLatencyOffset(), -200);
assert.strictEqual(valEl.textContent, '-200ms');
valEl.dispatchEvent({ type: 'dblclick', preventDefault() {}, stopPropagation() {} });
assert.strictEqual(getLatencyOffset(), 0, 'Double clicking readout must reset latency to 0ms');
assert.strictEqual(valEl.textContent, '0ms');
console.log('[PASS] Double clicking value readout successfully resets latency to 0ms');

// 9. Test dragging slider with 0ms magnetic snap
console.log('7. Testing dragging slider and magnetic detent snap...');
// clientY = 150 is the exact center (0ms).
// clientY = 150.3 -> frac = 1 - 50.3/100 = 0.497 -> rawTarget = -18ms -> snaps to 0ms (< 35ms)
slider.dispatchEvent({
  type: 'pointerdown',
  pointerType: 'mouse',
  button: 0,
  clientY: 150.3,
  preventDefault() {},
  stopPropagation() {}
});
assert.strictEqual(getLatencyOffset(), 0, 'Dragging near center should magnetically snap to 0ms');
console.log('[PASS] Magnetic detent snap at 0ms functions during slider drag');

// Dragging higher up (clientY = 120 -> frac = 1 - (120-100)/100 = 0.8 -> target = -3000 + 0.8 * 6000 = +1800ms)
slider.dispatchEvent({
  type: 'pointerdown',
  pointerType: 'mouse',
  button: 0,
  clientY: 120,
  preventDefault() {},
  stopPropagation() {}
});
assert.strictEqual(getLatencyOffset(), 1800, 'Dragging to clientY 120 should yield +1800ms');
assert.strictEqual(valEl.textContent, '+1800ms');
console.log('[PASS] Slider drag correctly calculates and updates latency in real-time');

// Release drag
if (windowListeners['pointerup']) {
  windowListeners['pointerup'].forEach(h => h({ type: 'pointerup', preventDefault() {} }));
}

// 10. Regression C7: pointerdown + click/mousedown does not triple-fire; detail===0 & Enter work
console.log('8. Testing C7 bindHold deduplication & keyboard activation...');
sandbox.window.adjustLatency(-getLatencyOffset()); // reset to 0
plusBtn.dispatchEvent({ type: 'pointerdown', pointerType: 'mouse', button: 0, preventDefault() {} });
plusBtn.dispatchEvent({ type: 'mousedown', button: 0, preventDefault() {} });
plusBtn.dispatchEvent({ type: 'click', detail: 1, preventDefault() {} });
if (windowListeners['pointerup']) {
  windowListeners['pointerup'].forEach(h => h({ type: 'pointerup', preventDefault() {} }));
}
assert.strictEqual(getLatencyOffset(), 50, 'Single pointer click must only advance +50ms once');
plusBtn.dispatchEvent({ type: 'click', detail: 0, preventDefault() {} });
assert.strictEqual(getLatencyOffset(), 100, 'Assistive/programmatic click (detail===0) must still activate +50ms');
plusBtn.dispatchEvent({ type: 'keydown', key: 'Enter', preventDefault() {} });
assert.strictEqual(getLatencyOffset(), 150, 'Keyboard Enter must still activate +50ms');
sandbox.window.adjustLatency(-getLatencyOffset());

// 11. Regression C8: globalHotkeysBound suppresses in-window Ctrl+[ / Ctrl+]
console.log('9. Testing C8 globalHotkeysBound keydown guard...');
vm.runInContext('globalHotkeysBound = true;', sandbox);
(windowListeners['keydown'] || []).forEach(h => h({
  ctrlKey: true, key: ']', code: 'BracketRight', target: { tagName: 'BODY' }, preventDefault() {}
}));
assert.strictEqual(getLatencyOffset(), 0, 'Focused Ctrl+] must not double-fire when globalHotkeysBound is true');
vm.runInContext('globalHotkeysBound = false;', sandbox);
(windowListeners['keydown'] || []).forEach(h => h({
  ctrlKey: true, key: ']', code: 'BracketRight', target: { tagName: 'BODY' }, preventDefault() {}
}));
assert.strictEqual(getLatencyOffset(), 50, 'Focused Ctrl+] must step +50ms when globalHotkeysBound is false');
sandbox.window.adjustLatency(-getLatencyOffset());

// 12. Regression C9: syncPlayhead preserves glide mode for diffs > 600ms
console.log('10. Testing C9 syncPlayhead glide mode > 600ms...');
sandbox.window.setPlaybackState(true);
sandbox.window.syncPlayhead(1000, 'snap');
sandbox.window.syncPlayhead(5000, 'glide');
const glideEnd = vm.runInContext('glideUntilMs', sandbox);
assert(glideEnd > 0, 'syncPlayhead(..., "glide") > 600ms must enter glide instead of snapping');
sandbox.window.setPlaybackState(false);

// 13. Regression C10: loadLyrics preserves mid-track active DoF & cleanly handles 0ms intro load
console.log('11. Testing C10 mid-track and 0ms loadLyrics DoF...');
const sampleLines = [
  { startTimeMs: 500, endTimeMs: 1500, text: 'Line one', words: [{ text: 'Line', startTimeMs: 500, endTimeMs: 1000, syllables: [{ text: 'Line', startTimeMs: 500, endTimeMs: 1000 }] }] },
  { startTimeMs: 1600, endTimeMs: 3000, text: 'Line two', words: [{ text: 'Line', startTimeMs: 1600, endTimeMs: 2500, syllables: [{ text: 'Line', startTimeMs: 1600, endTimeMs: 2500 }] }] },
];
sandbox.window.loadLyrics(JSON.parse(JSON.stringify(sampleLines)), 'Song', 'Artist', 'Spicy', 2000, 'k1', 0, null, true);
const midDofTier = vm.runInContext('lyricDom[1] && lyricDom[1].dofTier', sandbox);
const midIsActive = vm.runInContext('lyricDom[1] && lyricDom[1].element.classList.contains("is-active")', sandbox);
assert.strictEqual(midDofTier, 'active', 'Mid-track loadLyrics must keep active line DoF tier active');
assert.strictEqual(midIsActive, true, 'Mid-track loadLyrics must keep .is-active class on active line');

sandbox.window.loadLyrics(JSON.parse(JSON.stringify(sampleLines)), 'Song', 'Artist', 'Spicy', 0, 'k2', 0, null, true);
const introDofTier = vm.runInContext('lyricDom[0] && lyricDom[0].dofTier', sandbox);
assert.strictEqual(introDofTier, 'idle', '0ms intro loadLyrics must cleanly initialize DoF tier to idle');

// --- Phase 2 regression tests (H14, H15) ---
vm.runInContext(`
  glideUntilMs = performance.now() + 500;
  seekRollback = { fromMs: 1000, untilMs: performance.now() + 500 };
  beatPlan = { bpm: 120, beats: [1000, 1500] };
`, sandbox);
sandbox.window.showLoading('Next Track', 'Next Artist');
assert.strictEqual(vm.runInContext('glideUntilMs', sandbox), 0, 'showLoading must reset glideUntilMs');
assert.strictEqual(vm.runInContext('seekRollback', sandbox), null, 'showLoading must reset seekRollback');
assert.strictEqual(vm.runInContext('beatPlan', sandbox), null, 'showLoading must clear beatPlan');

vm.runInContext('beatPlan = { bpm: 110, beats: [500] };', sandbox);
sandbox.window.loadLyrics([], 'Empty', 'Artist', 'None', 0, 'k_empty', 0, null, false);
assert.strictEqual(vm.runInContext('beatPlan', sandbox), null, 'empty loadLyrics must clear stale beatPlan');

const tokensBeforeNull = vm.runInContext('({ h: headerArtToken, a: accentToken })', sandbox);
sandbox.window.setCoverArt(null);
const tokensAfterNull = vm.runInContext('({ h: headerArtToken, a: accentToken })', sandbox);
assert.ok(tokensAfterNull.h > tokensBeforeNull.h, 'setCoverArt(null) must bump headerArtToken');
assert.ok(tokensAfterNull.a > tokensBeforeNull.a, 'setCoverArt(null) must bump accentToken');

// --- Phase 4 regression tests (H16, H17, M11) ---
const validProfileFonts = vm.runInContext(
  'Object.values(BUILTIN_PROFILES).every(p => BUILTIN_FACES.some(f => f.id === p.lyricFont && f.lyricId) && BUILTIN_FACES.some(f => f.id === p.uiFont && f.uiId))',
  sandbox
);
assert.strictEqual(validProfileFonts, true, 'H16: all BUILTIN_PROFILES font IDs must match valid BUILTIN_FACES');

sandbox.window.loadLyrics(JSON.parse(JSON.stringify(sampleLines)), 'Valid', 'Artist', 'Spicy', 0, 'k_valid', 0, null, false);
const countBeforeBad = vm.runInContext('lyricDom.length', sandbox);
assert.strictEqual(countBeforeBad, 2);
sandbox.window.loadLyrics({ malformed: true }, 'Bad', 'Artist', 'Spicy', 0, 'k_bad', 0, null, false);
const lyricsEl = elements.get('lyrics-container');
assert.strictEqual(lyricsEl.children.length, 1, 'H17: malformed loadLyrics must render a fallback container');
assert.strictEqual(lyricsEl.children[0].className, 'lyrics-empty', 'H17: fallback must use .lyrics-empty');
assert.strictEqual(
  lyricsEl.children[0].children[0].textContent,
  'Unable to display lyrics',
  'H17: malformed loadLyrics must render safe error message'
);

vm.runInContext('beatPlan = { bpm: 120 }; diagnosticsLog = [{ ms: 0, text: "ok" }]; renderDiagnostics();', sandbox);
assert.strictEqual(
  vm.runInContext('escapeHtml("<script>\\"test\\"&\'")', sandbox),
  '&lt;script&gt;&quot;test&quot;&amp;&#039;',
  'M11: escapeHtml must neutralize HTML metacharacters'
);

console.log('\n>>> ALL RUNTIME LATENCY RAIL & RESET TESTS PASSED! <<<');
