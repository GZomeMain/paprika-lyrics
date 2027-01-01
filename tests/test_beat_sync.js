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
const momentEngineBlock = extractSlice(
  'function momentAt(ms) {',
  '// Room air: GPU Particle Simulation Canvas'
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
    sliderMoments: 65,
    momentLevel: 2,
    sliderParticles: 28,
    sliderChroma: 0,
    miniMode: false,
    beatSpringPos: 0,
    momentPlan: null,
    momentIndex: 0,
    momentLast: null,
    momentsFired: { total: 0, drop: 0, hook: 0 },
    MOMENT_MAX_HOLD_MS: 8000,
    syncGlideInFlight: () => false,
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
    getMomentStrength() { return props.get('--moment-strength') || ''; },
    hasMomentLive() { return classes.has('moment-live'); },
    hasMomentAttack() { return classes.has('moment-attack'); },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);

  vm.runInContext(
    `${audioStateBlock}\n${beatEngineBlock}\n${momentEngineBlock}\n${applyAudioBlock}\n` +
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

// 4. Beat-locked Big Moments: live audio drop detection, quiet hook gating, beat coupling & early breakdown release
{
  const s = createBeatSandbox();
  vm.runInContext(`audioReactiveMode = 'audio-reactive'; beatPlan = null; sliderMoments = 80;`, s);

  // Calm verse baseline (~1.5s) -> should NOT trigger a live moment
  for (let i = 0; i < 40; i++) {
    s.advanceTime(33);
    s.applyAudioFrame({ sub: 0.14, mid: 0.16, high: 0.10, flux: 0.06, active: true });
  }
  vm.runInContext('updateMoment(15000);', s);
  assert.strictEqual(s.hasMomentLive(), false, 'Calm verse must not trigger a Big Moment');

  // Quiet acoustic lyric hook while live audio is quiet -> suppressed
  vm.runInContext(`momentPlan = [{ ms: 14000, endMs: 18000, kind: 'hook', strength: 0.7 }]; updateMoment(15000);`, s);
  assert.strictEqual(s.hasMomentLive(), false, 'Quiet acoustic lyric repeat must be suppressed when live audio energy is low');

  // Real bass/flux drop hits -> fires beat-locked live drop immediately
  for (let i = 0; i < 4; i++) {
    s.advanceTime(33);
    s.applyAudioFrame({ sub: 0.85, mid: 0.55, high: 0.35, flux: 0.65, active: true });
  }
  s.advanceTime(200);
  vm.runInContext('beatSpringPos = 0.0; updateMoment(15500);', s);
  assert.strictEqual(s.hasMomentLive(), true, 'Real bass/flux drop must activate body.moment-live');
  assert.strictEqual(s.hasMomentAttack(), true, 'Drop onset must set body.moment-attack');
  const restMomentStr = parseFloat(s.getMomentStrength());
  vm.runInContext('beatSpringPos = 0.9; updateMoment(15520);', s);
  const peakMomentStr = parseFloat(s.getMomentStrength());
  assert(peakMomentStr > restMomentStr, `Big Moment strength must breathe with beatSpringPos (${peakMomentStr} > ${restMomentStr})`);

  // Sudden quiet breakdown releases live moment early instead of hanging for 4.8s
  s.advanceTime(700);
  for (let i = 0; i < 20; i++) {
    s.advanceTime(33);
    s.applyAudioFrame({ sub: 0.05, mid: 0.06, high: 0.04, flux: 0.02, active: true });
  }
  s.advanceTime(550);
  s.applyAudioFrame({ sub: 0.05, mid: 0.06, high: 0.04, flux: 0.02, active: true });
  vm.runInContext('updateMoment(17500);', s);
  assert.strictEqual(s.hasMomentLive(), false, 'Sudden quiet breakdown must release live Big Moment early');
  console.log('[PASS] Beat-locked Big Moments: live drop detection, quiet hook gating, beat coupling & early breakdown release verified');
}

console.log('ALL BEAT SYNC TESTS PASSED');
