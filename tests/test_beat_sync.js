'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const vm = require('vm');

console.log('=== TEST SUITE: Beat Sync (Audio loopback + Lyric onset) ===');

const legacyPath = path.resolve(__dirname, '..', 'frontend', 'src', 'legacy-app.js');
const legacySrc = fs.readFileSync(legacyPath, 'utf8');

function extractSlice(startMarker, endMarker) {
  const start = legacySrc.indexOf(startMarker);
  assert(start >= 0, `Could not find start marker: ${startMarker}`);
  const end = legacySrc.indexOf(endMarker, start);
  assert(end >= 0, `Could not find end marker: ${endMarker}`);
  return legacySrc.slice(start, end);
}

const audioStateBlock = extractSlice(
  'let audioReactiveMode =',
  'function applySecondaryVisibility()'
);
const beatEngineBlock = extractSlice(
  'let beatPlan = null;',
  '// Critically Damped Spring Physics'
);
const applyAudioBlock = extractSlice(
  'window.applyAudioFrame = function(frame) {',
  'window.setPlaybackState = function(playing) {'
);
const scrollOnsetBlock = extractSlice(
  '  const primaryIdx = indices[0];',
  '  wakeRenderLoop();'
);

function createBeatSandbox() {
  const classes = new Set();
  const props = new Map();
  const body = {
    classList: {
      add(c) { classes.add(c); },
      remove(c) { classes.delete(c); },
      toggle(c, force) {
        if (force === undefined) {
          if (classes.has(c)) classes.delete(c);
          else classes.add(c);
        } else if (force) {
          classes.add(c);
        } else {
          classes.delete(c);
        }
      },
      contains(c) { return classes.has(c); },
    },
    style: {
      setProperty(k, v) { props.set(k, String(v)); },
      getPropertyValue(k) { return props.get(k) || ''; },
      removeProperty(k) { props.delete(k); },
    },
  };

  let nowMs = 1000;
  const transients = [];
  const wakeCalls = { count: 0 };

  const sandbox = {
    Math,
    Number,
    Array,
    Object,
    Boolean,
    String,
    Promise,
    performance: { now: () => nowMs },
    document: {
      hidden: false,
      body,
    },
    Settings: { set() {}, get(_k, d) { return d; } },
    syncSettingsPanel() {},
    wakeRenderLoop() { wakeCalls.count += 1; },
    triggerBeatTransient(strength, isDrop) {
      transients.push({ strength, isDrop, at: nowMs });
    },
    isPlaying: true,
    reducedMotion: false,
    sliderBeat: 80,
    beatLevel: 2,
    activeScrollLineIdx: -1,
    subSpringVel: 0,
    lineCascadeEngine: null,
    isVerticalCol: false,
    userScrolledRecently: false,
    lyricDom: [],
    targetScrollY: 0,
    currentScrollY: 0,
    advanceTime(ms) { nowMs += ms; },
    setTime(ms) { nowMs = ms; },
    getTransients() { return transients; },
    clearTransients() { transients.length = 0; },
    getBeatStrength() { return props.get('--beat-strength') || ''; },
    hasBeatLive() { return classes.has('beat-live'); },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);

  vm.runInContext(
    `${audioStateBlock}\n${beatEngineBlock}\n${applyAudioBlock}\n` +
    `function runScrollOnset(indices) {\n${scrollOnsetBlock}\n}\n`,
    sandbox,
    { filename: 'beat-sync-slice.js' }
  );

  return sandbox;
}

// 1. Live audio-reactive freshness preserves body.beat-live & --beat-strength,
//    and releases cleanly once stale (> 600ms).
{
  const s = createBeatSandbox();
  vm.runInContext(`audioReactiveMode = 'audio-reactive'; beatPlan = null;`, s);

  s.applyAudioFrame({ sub: 0.7, mid: 0.3, high: 0.1, flux: 0.4, active: true });
  assert.strictEqual(s.hasBeatLive(), true, 'Expected body.beat-live to be active on live audio frame');
  const liveStrength = parseFloat(s.getBeatStrength());
  assert(liveStrength > 0.5, `Expected --beat-strength > 0.5, got ${liveStrength}`);

  // Still fresh at +300ms: updateBeatLive and updateBeatEnvelope must NOT clobber state.
  s.advanceTime(300);
  vm.runInContext('updateBeatLive(5000); updateBeatEnvelope(16.6);', s);
  assert.strictEqual(s.hasBeatLive(), true, 'updateBeatLive/Envelope must not clear beat-live while fresh');
  assert.strictEqual(parseFloat(s.getBeatStrength()), liveStrength, 'updateBeatLive/Envelope must not zero --beat-strength while fresh');

  // Past staleness window (+650ms total): must clear liveAudioFrame.active and fall back cleanly.
  s.advanceTime(350);
  vm.runInContext('updateBeatLive(5650);', s);
  assert.strictEqual(vm.runInContext('liveAudioFrame.active', s), false, 'Stale liveAudioFrame must deactivate');
  assert.strictEqual(s.hasBeatLive(), false, 'Stale live audio without beatPlan must clear body.beat-live');
  assert.strictEqual(s.getBeatStrength(), '0', 'Stale live audio without beatPlan must zero --beat-strength');
  console.log('[PASS] Live audio freshness preserves state and falls back cleanly when stale');
}

// 2. Sub-bass transient triggers on sharp low-end jump even when flux is muted (0).
{
  const s = createBeatSandbox();
  vm.runInContext(`audioReactiveMode = 'audio-reactive';`, s);

  s.applyAudioFrame({ sub: 0.10, mid: 0.10, high: 0.05, flux: 0.0, active: true });
  assert.strictEqual(s.getTransients().length, 0, 'Low baseline frame should not fire transient');

  s.advanceTime(200);
  s.applyAudioFrame({ sub: 0.65, mid: 0.15, high: 0.05, flux: 0.0, active: true });
  assert.strictEqual(s.getTransients().length, 1, 'Sharp sub jump with 0 flux must trigger transient');
  assert(
    s.getTransients()[0].strength >= 0.4,
    `Expected meaningful sub transient impulse >= 0.4, got ${s.getTransients()[0].strength}`
  );

  // Within 130ms cooldown: no duplicate trigger even if both flux and sub spike.
  s.advanceTime(50);
  s.applyAudioFrame({ sub: 0.90, mid: 0.40, high: 0.20, flux: 0.8, active: true });
  assert.strictEqual(s.getTransients().length, 1, 'Cooldown must suppress duplicate transient inside 130ms');
  console.log('[PASS] Sub-bass transient fires with zero flux and respects cooldown');
}

// 3. Lyric onset emits gentler fallback pulses when beatPlan is missing
//    (respecting 180ms cooldown) and outside high-energy runs when beatPlan exists.
{
  const s = createBeatSandbox();
  vm.runInContext(`audioReactiveMode = 'lyric-onset'; beatPlan = null; activeScrollLineIdx = 0;`, s);

  // Missing beatPlan: line advance triggers gentle 0.38 transient.
  s.advanceTime(250);
  vm.runInContext('runScrollOnset([1]);', s);
  assert.strictEqual(s.getTransients().length, 1, 'Line advance without beatPlan should emit onset pulse');
  assert.strictEqual(s.getTransients()[0].strength, 0.38, 'Fallback onset pulse should be gentle (0.38)');
  assert.strictEqual(s.getTransients()[0].isDrop, false, 'Fallback onset pulse should not be a drop');

  // Rapid line flip within 180ms cooldown must be suppressed.
  s.advanceTime(60);
  vm.runInContext('runScrollOnset([2]);', s);
  assert.strictEqual(s.getTransients().length, 1, 'Rapid line flips must not over-pulse within 180ms');

  // Outside cooldown: next line flip pulses again.
  s.advanceTime(200);
  vm.runInContext('runScrollOnset([3]);', s);
  assert.strictEqual(s.getTransients().length, 2, 'Line flip after cooldown should emit onset pulse');

  // With beatPlan present, outside any high-energy run: groove fallback engages gently.
  vm.runInContext(`
    beatPlan = { bpm: 120, periodMs: 500, phaseMs: 0, runs: [[10000, 20000, 0.8]], phases: [] };
    activeScrollLineIdx = 2;
    updateBeatLive(2000);
  `, s);
  assert.strictEqual(s.hasBeatLive(), true, 'Lyric onset groove fallback should enable beat-live outside high-energy runs');
  const grooveTarget = vm.runInContext('beatTargetStrength', s);
  assert(grooveTarget > 0 && grooveTarget < 0.4, `Expected gentle groove target in (0, 0.4), got ${grooveTarget}`);
  console.log('[PASS] Lyric onset emits gentle fallback pulses with and without beatPlan');
}

console.log('ALL BEAT SYNC TESTS PASSED');
