// tests/test_customization_modules.js
// Verification suite for Paprika Advanced Customization Modules:
// 1. DynamicTypographyModule (lyrics domain, DoF rendering, syllable/line styling)
// 2. AudioReactiveSyncModule (reactive domain, target registry, synced kinetic motion)
// 3. PluggableParticleEngine (visuals domain, recycled pool, pluggable particle types)
// 4. ui/app.js & ui/index.html integration & fallback integrity

const fs = require('fs');
const path = require('path');
const assert = require('assert');

console.log('=== TEST SUITE: Advanced Customization Modules & App Integration ===\n');

// ---------------------------------------------------------------------------
// 1. Load Modules & Customization Core
// ---------------------------------------------------------------------------
const customizationCore = require('../ui/customization.js');
const modules = require('../ui/customization_modules.js');

const {
  DynamicTypographyModule,
  AudioReactiveSyncModule,
  PluggableParticleEngine,
  RecycledParticlePool
} = modules;

assert(typeof DynamicTypographyModule === 'function', 'DynamicTypographyModule should be a constructor function');
assert(typeof AudioReactiveSyncModule === 'function', 'AudioReactiveSyncModule should be a constructor function');
assert(typeof PluggableParticleEngine === 'function', 'PluggableParticleEngine should be a constructor function');
assert(typeof RecycledParticlePool === 'function', 'RecycledParticlePool should be a constructor function');

console.log('PASS: All customization module classes exported cleanly.');


// ---------------------------------------------------------------------------
// 2. Test DynamicTypographyModule
// ---------------------------------------------------------------------------
console.log('\n--- Test 2: DynamicTypographyModule ---');

const typo = new DynamicTypographyModule(customizationCore);
assert.strictEqual(typo.domain, 'lyrics', 'Typography module must manage domain "lyrics"');
assert(typo.options.activeScale >= 1.0, 'activeScale must be >= 1.0');
assert.strictEqual(typeof typo.options.activeOffsetX, 'number', 'activeOffsetX must be numeric');
assert.strictEqual(typeof typo.options.activeOffsetY, 'number', 'activeOffsetY must be numeric');

// Mock lines for DoF test
function createMockLine(idx) {
  const styles = {};
  const classes = new Set();
  const attrs = {};

  return {
    element: {
      style: {
        setProperty(k, v) { styles[k] = v; },
        getPropertyValue(k) { return styles[k] || ''; },
        set filter(v) { styles.filter = v; },
        get filter() { return styles.filter || ''; },
        set opacity(v) { styles.opacity = v; },
        get opacity() { return styles.opacity || ''; },
        set transform(v) { styles.transform = v; },
        get transform() { return styles.transform || ''; },
        set fontStyle(v) { styles.fontStyle = v; },
        get fontStyle() { return styles.fontStyle || ''; },
        set fontWeight(v) { styles.fontWeight = v; },
        get fontWeight() { return styles.fontWeight || ''; },
        set fontStretch(v) { styles.fontStretch = v; },
        get fontStretch() { return styles.fontStretch || ''; }
      },
      classList: {
        toggle(cls, force) {
          if (force !== undefined) {
            if (force) classes.add(cls);
            else classes.delete(cls);
          } else {
            if (classes.has(cls)) classes.delete(cls);
            else classes.add(cls);
          }
        },
        contains(cls) { return classes.has(cls); }
      },
      setAttribute(k, v) { attrs[k] = v; },
      getAttribute(k) { return attrs[k] || null; },
      removeAttribute(k) { delete attrs[k]; },
      tabIndex: -1
    },
    index: idx,
    dofTier: null,
    isBackground: false,
    isAdlib: false,
    isChorus: false
  };
}

const lines = [0, 1, 2, 3, 4].map(createMockLine);

// Test DoF when line 2 is active
typo.applyDepthOfField(lines, [2]);

assert.strictEqual(lines[2].dofTier, 'active', 'Line 2 must be tier "active"');
assert.strictEqual(lines[1].dofTier, 'near', 'Line 1 must be tier "near"');
assert.strictEqual(lines[3].dofTier, 'near', 'Line 3 must be tier "near"');
assert.strictEqual(lines[0].dofTier, 'mid', 'Line 0 must be tier "mid"');
assert.strictEqual(lines[4].dofTier, 'mid', 'Line 4 must be tier "mid"');

assert(lines[2].element.classList.contains('is-active'), 'Line 2 must have "is-active" class');
assert(!lines[1].element.classList.contains('is-active'), 'Line 1 must not have "is-active" class');
assert(lines[2].element.style.transform.includes('scale('), 'Active line must have scale transform');
assert(lines[2].element.style.transform.includes('--cust-beat-scale'), 'Active line transform must compose --cust-beat-scale');
assert.strictEqual(lines[2].element.style.opacity, '1', 'Active line must have opacity 1');

// Task 1: Schema cleanup (no duplicate camelCase keys) & camelCase lookup compat + unified CSS vars
const lyricsPropKeys = customizationCore.registry.getProperties('lyrics').map(p => p.key);
for (const legacyCamel of ['activeOffsetX', 'activeOffsetY', 'activeWeight', 'fontStretch', 'bevelStroke', 'textShadow', 'backingVocalStyle', 'backingVocalScale', 'adlibStyle', 'adlibScale', 'chorusWeight', 'chorusGlow']) {
  assert(!lyricsPropKeys.includes(legacyCamel), `Duplicate camelCase property "${legacyCamel}" must NOT be registered`);
}
for (const canonicalSnake of ['active_offset_x', 'active_offset_y', 'active_weight', 'font_stretch', 'backing_vocal_style', 'chorus_weight', 'chorus_glow']) {
  assert(lyricsPropKeys.includes(canonicalSnake), `Canonical snake_case property "${canonicalSnake}" must be registered`);
}

// camelCase lookup compatibility in _syncFromCustomization & unified CSS vars
const camelMockCust = {
  get(domain) {
    if (domain === 'lyrics') {
      return {
        activeOffsetX: 6,
        activeOffsetY: -2,
        activeGlow: 18,
        activeGlowColor: '#00e5ff',
        letterSpacing: 2,
        backingVocalStyle: 'normal',
        fontFamilySecondary: 'Georgia, serif',
        variableFontWeightActive: 820
      };
    }
    return {};
  }
};
const camelTypo = new DynamicTypographyModule();
camelTypo.customization = camelMockCust;
camelTypo._syncFromCustomization();
assert.strictEqual(camelTypo.options.activeOffsetX, 6, 'camelCase activeOffsetX must sync');
assert.strictEqual(camelTypo.options.activeOffsetY, -2, 'camelCase activeOffsetY must sync');
assert.strictEqual(camelTypo.options.activeGlow, 18, 'camelCase activeGlow must sync');
assert.strictEqual(camelTypo.options.letterSpacing, '2px', 'numeric letterSpacing must unify to px');
assert.strictEqual(camelTypo.options.backingVocalStyle, 'normal', 'camelCase backingVocalStyle must sync');

const cssTargetMock = {
  style: {
    _props: {},
    setProperty(k, v) { this._props[k] = v; }
  }
};
camelTypo.applyCssVariables(cssTargetMock);
assert.strictEqual(cssTargetMock.style._props['--cust-lyrics-font-family-secondary'], 'Georgia, serif');
assert.strictEqual(cssTargetMock.style._props['--cust-lyrics-active-glow'], '18px');
assert.strictEqual(cssTargetMock.style._props['--cust-lyrics-vf-weight-active'], '820');
assert.strictEqual(cssTargetMock.style._props['--cust-lyrics-active-offset-x'], '6px');
assert.strictEqual(cssTargetMock.style._props['--cust-lyric-active-offset-x'], '6px');

// Task 2: Glow bug fix (activeGlow is already in px, no * 12 multiplier)
const glowLine = createMockLine(0);
camelTypo.applyDepthOfField([glowLine], [0]);
assert.strictEqual(glowLine.element.style.filter, 'drop-shadow(0 0 18px #00e5ff)', 'applyDepthOfField must use opts.activeGlow directly in px without * 12 multiplier');

// Test Idle DoF (empty active indices)
typo.applyDepthOfField(lines, []);
assert.strictEqual(lines[2].dofTier, 'idle', 'Line 2 must become tier "idle" when nothing is singing');
assert(!lines[2].element.classList.contains('is-active'), 'Line 2 must remove "is-active" when idle');

// Test onLineCreated decoration
const bgLine = createMockLine(5);
bgLine.isBackground = true;
typo.onLineCreated(bgLine);
assert.strictEqual(bgLine.element.style.fontStyle, typo.options.backingVocalStyle, 'Backing vocal font style must match options');
assert.strictEqual(bgLine.element.getAttribute('data-tier'), 'backing-vocal', 'Backing vocal data-tier attribute set');

const adlibLine = createMockLine(6);
adlibLine.isAdlib = true;
typo.onLineCreated(adlibLine);
assert.strictEqual(adlibLine.element.getAttribute('data-tier'), 'adlib', 'Ad-lib data-tier attribute set');

const chorusLine = createMockLine(7);
chorusLine.isChorus = true;
typo.onLineCreated(chorusLine);
assert.strictEqual(chorusLine.element.getAttribute('data-tier'), 'chorus', 'Chorus data-tier attribute set');

// Follow-up Bugfix Verification: Timer safety, non-flickering settle, and smooth_extension_reflow
assert(lyricsPropKeys.includes('smooth_extension_reflow'), 'Canonical snake_case property "smooth_extension_reflow" must be registered');
assert.strictEqual(typo.options.smoothExtensionReflow, true, 'smoothExtensionReflow must default to true');

// Helper to create rich mock line/word/syllable DOM tree for reflow & timer tests
function createMockElem(classNames = []) {
  const styles = {};
  const classes = new Set(classNames);
  const attrs = {};
  return {
    children: [],
    parentElement: null,
    style: {
      setProperty(k, v) { styles[k] = String(v); },
      getPropertyValue(k) { return styles[k] || ''; },
      removeProperty(k) { delete styles[k]; },
      set transform(v) { styles.transform = v; },
      get transform() { return styles.transform || ''; },
      set transition(v) { styles.transition = v; },
      get transition() { return styles.transition || ''; },
      set display(v) { styles.display = v; },
      get display() { return styles.display || ''; },
      set transformOrigin(v) { styles.transformOrigin = v; },
      get transformOrigin() { return styles.transformOrigin || ''; }
    },
    classList: {
      add(...cls) { cls.forEach(c => classes.add(c)); },
      remove(...cls) { cls.forEach(c => classes.delete(c)); },
      toggle(cls, force) {
        if (force !== undefined) {
          if (force) classes.add(cls);
          else classes.delete(cls);
        } else {
          if (classes.has(cls)) classes.delete(cls);
          else classes.add(cls);
        }
      },
      contains(cls) { return classes.has(cls); }
    },
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute(k) { return attrs[k] || null; },
    removeAttribute(k) { delete attrs[k]; }
  };
}

// Deterministic timer spy to verify _popTimer, _settleTimer, and _scrollCascadeTimer cancellation
const origSetTimeout = global.setTimeout;
const origClearTimeout = global.clearTimeout;
let nextTimerId = 1;
const activeTimers = new Map();
const clearedTimerIds = [];
global.setTimeout = (fn, ms) => {
  const id = nextTimerId++;
  activeTimers.set(id, { fn, ms });
  return id;
};
global.clearTimeout = (id) => {
  clearedTimerIds.push(id);
  activeTimers.delete(id);
};

try {
  const prevLineObj = createMockLine(0);
  const activeReflowLineEl = createMockElem(['line']);
  const nextLineObj = createMockLine(2);

  const w0El = createMockElem(['word-group']);
  const space0El = createMockElem(['word-space']);
  const w1El = createMockElem(['word-group']);
  const space1El = createMockElem(['word-space']);
  const w2El = createMockElem(['word-group']);

  const syl0El = createMockElem(['syllable', 'future']);
  const syl1El = createMockElem(['syllable', 'future']);
  const syl2El = createMockElem(['syllable', 'future']);

  syl0El.parentElement = w1El;
  syl1El.parentElement = w1El;
  syl2El.parentElement = w1El;
  w1El.children = [syl0El, syl1El, syl2El];

  w0El.parentElement = activeReflowLineEl;
  space0El.parentElement = activeReflowLineEl;
  w1El.parentElement = activeReflowLineEl;
  space1El.parentElement = activeReflowLineEl;
  w2El.parentElement = activeReflowLineEl;
  activeReflowLineEl.children = [w0El, space0El, w1El, space1El, w2El];

  const syl1Dom = {
    element: syl1El,
    startTimeMs: 1000,
    endTimeMs: 2200,
    durationMs: 1200,
    motionW: 80,
    text: 'hold',
    state: 'idle'
  };
  const activeReflowLineObj = {
    element: activeReflowLineEl,
    index: 1,
    dofTier: null,
    words: [
      { element: w0El, syllables: [{ element: createMockElem(['syllable']) }] },
      { element: w1El, syllables: [{ element: syl0El }, syl1Dom, { element: syl2El }] },
      { element: w2El, syllables: [{ element: createMockElem(['syllable']) }] }
    ]
  };
  const reflowLines = [prevLineObj, activeReflowLineObj, nextLineObj];

  // Register _lastLyricDom via applyDepthOfField
  typo.applyDepthOfField(reflowLines, [1]);

  // 1) Left alignment reflow: pushes following items right, leaves preceding untouched
  typo.options.alignment = 'left';
  typo.options.smoothExtensionReflow = true;
  typo.onSyllableActive(syl1Dom, 1200, 1600, activeReflowLineObj);
  assert.strictEqual(w0El.style.transform, '', 'Left alignment must not shift preceding word-group');
  assert.strictEqual(syl0El.style.transform, '', 'Left alignment must not shift preceding sibling syllable');
  assert(w2El.style.transform.startsWith('translate3d(') && !w2El.style.transform.includes('translate3d(-'), 'Left alignment must push following word-group right');
  assert(space1El.style.transform.startsWith('translate3d('), 'Left alignment must push following word-space right');
  assert(syl2El.style.transform.startsWith('translate3d('), 'Left alignment must push following sibling syllable right');
  assert(prevLineObj.element.style.getPropertyValue('--cust-reflow-y').startsWith('-'), 'Prev line must receive negative --cust-reflow-y');
  assert(parseFloat(nextLineObj.element.style.getPropertyValue('--cust-reflow-y')) > 0, 'Next line must receive positive --cust-reflow-y');

  // Settle resets reflow transforms & --cust-reflow-y and preserves display/transformOrigin
  typo.settleSyllable(syl1Dom, activeReflowLineObj);
  assert.strictEqual(w2El.style.transform, '', 'settleSyllable must clear following word-group reflow transform');
  assert.strictEqual(space1El.style.transform, '', 'settleSyllable must clear following word-space reflow transform');
  assert.strictEqual(syl2El.style.transform, '', 'settleSyllable must clear sibling syllable reflow transform');
  assert.strictEqual(prevLineObj.element.style.getPropertyValue('--cust-reflow-y'), '0px', 'settleSyllable must reset prev line --cust-reflow-y to 0px');
  assert.strictEqual(nextLineObj.element.style.getPropertyValue('--cust-reflow-y'), '0px', 'settleSyllable must reset next line --cust-reflow-y to 0px');
  assert(syl1Dom._settleTimer !== null && syl1Dom._settleTimer !== undefined, '_settleTimer must be tracked on sylDom');
  const firstSettleTimerId = syl1Dom._settleTimer;

  // Flush settle timer and verify transformOrigin & display are NOT cleared mid-lifecycle
  activeTimers.get(firstSettleTimerId).fn();
  assert.strictEqual(syl1El.style.transformOrigin, 'left center', 'settleSyllable timer must NOT clear transformOrigin');
  assert.strictEqual(syl1El.style.display, '', 'onSyllableActive/settleSyllable must not flip inline display');

  // 2) Rapid re-entry cancels previous _settleTimer so stale callback never clears transition
  typo.onSyllableActive(syl1Dom, 1200, 1500, activeReflowLineObj);
  typo.settleSyllable(syl1Dom, activeReflowLineObj);
  const pendingSettleId = syl1Dom._settleTimer;
  assert(pendingSettleId !== null);
  typo.onSyllableActive(syl1Dom, 1200, 1550, activeReflowLineObj);
  assert(clearedTimerIds.includes(pendingSettleId), 'Re-entering onSyllableActive must clear pending _settleTimer');
  assert.strictEqual(syl1Dom._settleTimer, null, '_settleTimer reference must be cleared on re-entry');

  // 3) Center & right alignments
  typo.options.alignment = 'center';
  typo.onSyllableActive(syl1Dom, 1200, 1600, activeReflowLineObj);
  assert(w0El.style.transform.includes('translate3d(-'), 'Center alignment must shift preceding word-group left');
  assert(w2El.style.transform.startsWith('translate3d(') && !w2El.style.transform.includes('translate3d(-'), 'Center alignment must shift following word-group right');

  typo.options.alignment = 'right';
  typo.onSyllableActive(syl1Dom, 1200, 1600, activeReflowLineObj);
  assert(w0El.style.transform.includes('translate3d(-'), 'Right alignment must shift preceding word-group left');
  assert.strictEqual(w2El.style.transform, '', 'Right alignment must not shift following word-group');

  // Disabled smoothExtensionReflow clears and skips neighbor offsets
  typo.options.smoothExtensionReflow = false;
  typo.onSyllableActive(syl1Dom, 1200, 1650, activeReflowLineObj);
  assert.strictEqual(w0El.style.transform, '', 'Disabling smoothExtensionReflow must clear neighbor transforms');
  assert.strictEqual(prevLineObj.element.style.getPropertyValue('--cust-reflow-y'), '0px', 'Disabling smoothExtensionReflow must reset --cust-reflow-y');
  typo.settleSyllable(syl1Dom, activeReflowLineObj);
  typo.options.smoothExtensionReflow = true;

  // 4) _popTimer cancellation on rapid re-entry/settle
  const popSylEl = createMockElem(['syllable', 'future']);
  const popSylDom = { element: popSylEl, startTimeMs: 0, endTimeMs: 250, durationMs: 250, state: 'idle' };
  typo.onSyllableActive(popSylDom, 250, 50);
  const firstPopTimer = popSylDom._popTimer;
  assert(firstPopTimer !== null && firstPopTimer !== undefined, '_popTimer must be tracked on sylDom');
  typo.settleSyllable(popSylDom);
  assert(clearedTimerIds.includes(firstPopTimer), 'settleSyllable must clear pending _popTimer');
  assert.strictEqual(popSylDom._popTimer, null);

  // 5) triggerScrollCascade cancels prior _scrollCascadeTimer on rapid line changes
  typo.triggerScrollCascade(1, reflowLines);
  const firstCascadeTimer = activeReflowLineEl._scrollCascadeTimer;
  assert(firstCascadeTimer !== null && firstCascadeTimer !== undefined, '_scrollCascadeTimer must be tracked on line element');
  typo.triggerScrollCascade(1, reflowLines);
  assert(clearedTimerIds.includes(firstCascadeTimer), 'triggerScrollCascade must cancel existing _scrollCascadeTimer before re-applying');
} finally {
  global.setTimeout = origSetTimeout;
  global.clearTimeout = origClearTimeout;
}

console.log('PASS: DynamicTypographyModule DoF tiering, active scaling, timer safety, smooth_extension_reflow, and line decoration verified.');


// ---------------------------------------------------------------------------
// 3. Test AudioReactiveSyncModule
// ---------------------------------------------------------------------------
console.log('\n--- Test 3: AudioReactiveSyncModule ---');

const reactive = new AudioReactiveSyncModule(customizationCore);
assert.strictEqual(reactive.domain, 'reactive', 'AudioReactiveSyncModule must manage domain "reactive"');

// Target Registry verification
assert(reactive.hasTarget('album-art'), 'Default target "album-art" must be registered');
assert(reactive.hasTarget('lyrics-active'), 'Default target "lyrics-active" must be registered');
assert(reactive.hasTarget('controls'), 'Default target "controls" must be registered');
assert(reactive.hasTarget('ambient-bloom'), 'Default target "ambient-bloom" must be registered');
assert(reactive.hasTarget('particle-emitter'), 'Default target "particle-emitter" must be registered');

// Custom target subscription
const customTarget = reactive.subscribeTarget('custom-banner', '#banner', {
  impulseStrength: 1.5,
  actions: ['scale-pulse', 'glow-bloom'],
  maxScale: 0.1
});
assert.strictEqual(reactive.getTarget('custom-banner').impulseStrength, 1.5);
assert(reactive.hasTarget('custom-banner'));
reactive.unsubscribeTarget('custom-banner');
assert(!reactive.hasTarget('custom-banner'), 'Unsubscribe target must cleanly remove from registry');

// Test Beat Trigger & Physics Integration
const artTarget = reactive.getTarget('album-art');
const initialVel = artTarget.scaleVel;
reactive.triggerBeat(1.0, false);
assert(artTarget.scaleVel > initialVel, 'Beat transient must impart positive scale velocity');
assert.strictEqual(artTarget.settled, false, 'Target must be active (unsettled) following beat trigger');

// Physics step update simulation
let totalSteps = 0;
while (!artTarget.settled && totalSteps < 200) {
  reactive.update(16.6);
  totalSteps++;
}
assert(totalSteps < 150, `Spring must settle cleanly within 150 frames, took ${totalSteps}`);
assert.strictEqual(artTarget.settled, true, 'Target must settle to zero velocity and displacement');
assert.strictEqual(artTarget.scaleDisp, 0, 'Target displacement must rest at 0');

// Drop multiplier verification
reactive.triggerBeat(1.0, true);
const dropVel = artTarget.scaleVel;
artTarget.scaleVel = 0;
reactive.triggerBeat(1.0, false);
const regularVel = artTarget.scaleVel;
assert(dropVel > regularVel, 'Drop downbeats must have higher transient velocity than regular beats');

// Task 3: Transform/filter non-collision on lyrics-active via --cust-beat-scale / --cust-beat-tilt-x / --cust-beat-tilt-y
const activeLineObj = createMockLine(10);
typo.applyDepthOfField([activeLineObj], [0]);
const expectedDofTransform = activeLineObj.element.style.transform;
const expectedDofFilter = activeLineObj.element.style.filter;
reactive.setActiveLyricElement(activeLineObj.element);
reactive.triggerBeat(1.2, true);
reactive.update(16.6);
assert.strictEqual(activeLineObj.element.style.transform, expectedDofTransform, 'AudioReactiveSyncModule.update must NOT overwrite el.style.transform on lyrics-active');
assert.strictEqual(activeLineObj.element.style.filter, expectedDofFilter, 'AudioReactiveSyncModule.update must NOT overwrite el.style.filter on lyrics-active');
const beatScaleMid = parseFloat(activeLineObj.element.style.getPropertyValue('--cust-beat-scale'));
assert(beatScaleMid > 1.0, `Expected --cust-beat-scale > 1.0 on beat pulse, got ${beatScaleMid}`);
assert.strictEqual(activeLineObj.element.style.getPropertyValue('--cust-beat-tilt-x'), '0deg');
assert.strictEqual(activeLineObj.element.style.getPropertyValue('--cust-beat-tilt-y'), '0deg');

// Settle lyrics-active and verify beat vars reset cleanly without wiping DoF transform/filter
const lyricsActiveTarget = reactive.getTarget('lyrics-active');
let settleFrames = 0;
while (!lyricsActiveTarget.settled && settleFrames < 200) {
  reactive.update(16.6);
  settleFrames++;
}
assert.strictEqual(lyricsActiveTarget.settled, true);
assert.strictEqual(activeLineObj.element.style.getPropertyValue('--cust-beat-scale'), '1', 'Settled lyrics-active must reset --cust-beat-scale to 1');
assert.strictEqual(activeLineObj.element.style.transform, expectedDofTransform, 'Settled lyrics-active must preserve DoF transform');
assert.strictEqual(activeLineObj.element.style.filter, expectedDofFilter, 'Settled lyrics-active must preserve DoF filter');

console.log('PASS: AudioReactiveSyncModule target registry, beat triggers, non-collision CSS vars, and spring physics verified.');


// ---------------------------------------------------------------------------
// 4. Test PluggableParticleEngine & Zero-Allocation Pool
// ---------------------------------------------------------------------------
console.log('\n--- Test 4: PluggableParticleEngine & Recycled Pool ---');

const particles = new PluggableParticleEngine(customizationCore);
assert.strictEqual(particles.domain, 'visuals', 'PluggableParticleEngine must manage domain "visuals"');

const pool = particles.pool;
assert.strictEqual(pool.capacity, 300, 'RecycledParticlePool capacity must be 300 to match UI slider max');
assert.strictEqual(pool.count, 0, 'Pool initially empty');

// Spawn particles
const p0 = pool.spawn(0, 100, 150, 0.2, -0.3, 8.0, 15000, 200, 220, 255);
const p1 = pool.spawn(1, 200, 250, -0.1, -0.2, 10.0, 16000, 255, 255, 255);
assert.strictEqual(pool.count, 2, 'Pool count must be 2');
assert.strictEqual(pool.active[p0], 1);
assert.strictEqual(pool.x[p0], 100);
assert.strictEqual(pool.y[p0], 150);

// Recycle particle
pool.recycle(p0);
assert.strictEqual(pool.count, 1, 'Pool count must decrease on recycle');
assert.strictEqual(pool.active[p0], 0, 'Slot must be marked inactive');

// Spawning after recycle reuses inactive slot without allocation
const pReused = pool.spawn(2, 300, 350, 0, 0, 50, 1200, 255, 200, 180);
assert.strictEqual(pReused, p0, 'Pool must reuse inactive slot in-place');

// Test pluggable particle types
assert(particles.particleTypes.has('motes'), 'Built-in type "motes" registered');
assert(particles.particleTypes.has('stars'), 'Built-in type "stars" registered');
assert(particles.particleTypes.has('ripples'), 'Built-in type "ripples" registered');
assert(particles.particleTypes.has('bokeh'), 'Built-in type "bokeh" registered');

// Test custom type registration
let customDrawn = false;
particles.registerParticleType('custom-nebula', {
  draw: () => { customDrawn = true; },
  onBeat: (p, i, surge) => { p.beatVy[i] -= surge * 2; }
});
assert(particles.particleTypes.has('custom-nebula'), 'Custom particle type registered');

// Test acoustic ripple emission
const rippleIdx = particles.emitAcousticRipple(150, 150, 80, 255, 200, 150);
assert(rippleIdx >= 0, 'emitAcousticRipple must return valid particle index');
assert.strictEqual(pool.typeId[rippleIdx], particles.particleTypes.get('ripples').id);

// Task 4: Configured particle color & theme color_mode parsing + sustained note ripple throttling
const coloredParticles = new PluggableParticleEngine({
  get(domain) {
    if (domain === 'visuals') return { particle_type: 'motes', particle_color: '#10a0f0', particle_count: 10 };
    if (domain === 'themes') return { color_mode: 'custom', accent_color: '#ff0055', glow_tint: '#00ffcc' };
    return {};
  }
});
assert.strictEqual(coloredParticles._useCustomColor, true);
assert.strictEqual(coloredParticles._tintR, 16);
assert.strictEqual(coloredParticles._tintG, 160);
assert.strictEqual(coloredParticles._tintB, 240);
const cpIdx = coloredParticles.spawnParticle(800, 600, false);
assert(cpIdx >= 0);
assert(Math.abs(coloredParticles.pool.r[cpIdx] - 16) <= 12, 'Spawned particle R must honor configured particle_color');
assert(Math.abs(coloredParticles.pool.g[cpIdx] - 160) <= 12, 'Spawned particle G must honor configured particle_color');
assert(Math.abs(coloredParticles.pool.b[cpIdx] - 240) <= 12, 'Spawned particle B must honor configured particle_color');

// Sustained note ripple gating & throttling
coloredParticles.options.particleType = 'motes';
assert.strictEqual(coloredParticles.emitSustainedNoteRipple(100, 100, 600), -1, 'Sustained ripple must not emit unless particleType === "ripples"');
coloredParticles.options.particleType = 'ripples';
assert.strictEqual(coloredParticles.emitSustainedNoteRipple(100, 100, 250), -1, 'Sustained ripple must not emit for <400ms notes');
const sr1 = coloredParticles.emitSustainedNoteRipple(100, 100, 500);
assert(sr1 >= 0, 'Sustained ripple must emit for >=400ms notes when particleType === "ripples"');
assert.strictEqual(coloredParticles.emitSustainedNoteRipple(100, 100, 500), -1, 'Rapid consecutive sustained note ripples must be throttled');

console.log('PASS: PluggableParticleEngine zero-allocation recycling, color caching, sustained ripples, and pluggable architecture verified.');


// ---------------------------------------------------------------------------
// 5. Test Integration in ui/app.js & ui/index.html
// ---------------------------------------------------------------------------
console.log('\n--- Test 5: Integration Hooks in ui/app.js & ui/index.html ---');

const appJs = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf-8');
const indexHtml = fs.readFileSync(path.join(__dirname, '../ui/index.html'), 'utf-8');

// Assert hooks in app.js
assert(appJs.includes('window.customizationModules.reactive.triggerBeat'), 'app.js must hook into triggerBeatTransient');
assert(appJs.includes('window.customizationModules.reactive.triggerSubBeat'), 'app.js must hook into triggerSubBeatTransient');
assert(appJs.includes('window.customizationModules.typography.applyDepthOfField'), 'app.js must hook into updateLineDepthOfField');
assert(appJs.includes('window.customizationModules.typography.onLineCreated'), 'app.js must hook into line creation');
assert(appJs.includes('window.customizationModules.visuals.attachToAirPipeline'), 'app.js must hook into AirParticlePipeline.init');
assert(appJs.includes('window.customizationModules.visuals.onBeatImpulse'), 'app.js must hook into AirParticlePipeline.onBeatImpulse');
assert(appJs.includes('window.customizationModules.visuals.render'), 'app.js must hook into AirParticlePipeline.updateAndRender');
assert(appJs.includes('window.customizationModules.reactive.update'), 'app.js must hook into tick() for physics');

console.log('PASS: All app.js hook call sites verified.');

// Assert script tags in index.html in correct order
const custJsIdx = indexHtml.indexOf('<script src="customization.js"></script>');
const modsJsIdx = indexHtml.indexOf('<script src="customization_modules.js"></script>');
const appJsIdx = indexHtml.indexOf('<script src="app.js"></script>');

assert(custJsIdx !== -1, 'customization.js script tag must be present in index.html');
assert(modsJsIdx !== -1, 'customization_modules.js script tag must be present in index.html');
assert(appJsIdx !== -1, 'app.js script tag must be present in index.html');

assert(custJsIdx < modsJsIdx, 'customization.js must precede customization_modules.js');
assert(modsJsIdx < appJsIdx, 'customization_modules.js must precede app.js');

console.log('PASS: index.html script tag inclusion and load ordering verified.');

console.log('\n=======================================================');
console.log('ALL CUSTOMIZATION MODULE SUITE TESTS PASSED (100% OK)');
console.log('=======================================================');
