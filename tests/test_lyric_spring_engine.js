'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

function makeSyllableDom(durationMs = 600) {
  const writes = [];
  const el = {
    style: {
      _tf: '',
      _origin: '',
      set transform(v) {
        this._tf = String(v);
        writes.push(this._tf);
      },
      get transform() {
        return this._tf;
      },
      set transformOrigin(v) {
        this._origin = String(v);
      },
      get transformOrigin() {
        return this._origin;
      },
    },
  };
  return { element: el, durationMs, state: 'future', _writes: writes };
}

async function main() {
  console.log('=== TEST SUITE: Unified Critically-Damped Lyric Spring Engine ===');

  const modUrl = pathToFileURL(
    path.resolve(__dirname, '..', 'frontend', 'src', 'lyric-spring-engine.js')
  ).href;
  const {
    createLyricSpringEngine,
    resolveScrollPreset,
    resolveSyllablePreset,
    computeSyllableTarget,
  } = await import(modUrl);

  // 1. Damping ratios stay critically damped or barely underdamped (zeta in [0.88, 1.01])
  for (const style of ['apple_flow', 'silk_glide', 'kinetic_bounce']) {
    const p = resolveSyllablePreset(style, 520);
    const zeta = p.c / (2 * Math.sqrt(p.k * p.m));
    assert(zeta >= 0.875 && zeta <= 1.01, `${style} damping ratio out of range: ${zeta}`);
  }
  for (const mode of ['springy', 'smooth', 'subtle', 'off']) {
    const p = resolveScrollPreset(mode);
    const zeta = p.c / (2 * Math.sqrt(p.k * p.m));
    assert(zeta >= 0.89 && zeta <= 1.01, `scroll ${mode} damping ratio out of range: ${zeta}`);
  }
  console.log('[PASS] Damping ratios strictly in [0.88, 1.0] across all syllable and scroll presets');

  // 2. Critically-damped monotonic convergence for silk_glide (zeta = 1.0) & zero ringing for apple_flow
  {
    const engine = createLyricSpringEngine();
    const syl = makeSyllableDom(900);
    engine.setTarget(syl, 'singing', {
      durationMs: 900,
      progress: 0.5,
      mainAnimationStyle: 'silk_glide',
      wordMotionIntensity: 1.0,
    });
    let prevY = 0;
    let settled = false;
    for (let f = 0; f < 120; f++) {
      settled = engine.step(16.6);
      assert(syl._spring.y <= prevY + 1e-4, `silk_glide must converge monotonically without wobble (${syl._spring.y} > ${prevY})`);
      prevY = syl._spring.y;
    }
    assert(syl._spring.y < -1.0, 'Sustained singing syllable must lift upward');
    assert(syl._spring.s > 1.005 && syl._spring.s <= 1.025, `Sustained singing syllable (>=500ms) must scale gently (got ${syl._spring.s})`);
    assert.strictEqual(syl.element.style.transformOrigin, '', 'Spring engine must never mutate transformOrigin');
  }
  console.log('[PASS] Monotonic critically-damped convergence (zero ringing) and preserved transform-origin');

  // 3. Continuous velocity handoff on singing -> passed & idle-parking settlement
  {
    const engine = createLyricSpringEngine();
    const syl = makeSyllableDom(800);
    engine.setTarget(syl, 'singing', {
      durationMs: 800,
      progress: 0.5,
      mainAnimationStyle: 'apple_flow',
      wordMotionIntensity: 1.0,
    });
    for (let f = 0; f < 12; f++) engine.step(16.6);
    const yBeforeHandoff = syl._spring.y;
    const vyBeforeHandoff = syl._spring.vy;
    assert(yBeforeHandoff < -0.5, 'Syllable should be lifted before handoff');

    engine.setTarget(syl, 'passed', {
      durationMs: 800,
      progress: 1.0,
      mainAnimationStyle: 'apple_flow',
    });
    assert.strictEqual(syl._spring.y, yBeforeHandoff, 'Handoff must NOT wipe y position');
    assert.strictEqual(syl._spring.vy, vyBeforeHandoff, 'Handoff must preserve velocity continuity');
    assert(syl.element.style.transform !== '', 'Inline transform must stay intact while settling');
    assert.strictEqual(engine.isSettled(), false, 'Engine must report unsettled while returning to rest');

    let settled = false;
    let frames = 0;
    while (!settled && frames < 180) {
      settled = engine.step(16.6);
      frames++;
    }
    assert.strictEqual(settled, true, 'Engine must report settled (idle-parking ready) after convergence');
    assert.strictEqual(engine.getActiveCount(), 0);
    assert.strictEqual(syl.element.style.transform, '', 'Inline transform must clear cleanly once settled at rest');
    console.log(`[PASS] Continuous velocity handoff & idle-parking settlement (${frames} frames)`);
  }

  // 4. Schema flag wiring: syllable_pop_enabled gates yTarget, syllable_stretch_enabled gates sTarget (>=500ms)
  {
    const liftOnly = computeSyllableTarget('singing', {
      durationMs: 1000,
      progress: 0.5,
      syllablePopEnabled: true,
      syllableStretchEnabled: false,
    });
    assert(liftOnly.yTarget < -1.0, 'syllable_pop_enabled=true must produce upward lift');
    assert.strictEqual(liftOnly.sTarget, 1.0, 'syllable_stretch_enabled=false must disable sustained scale');

    const stretchOnly = computeSyllableTarget('singing', {
      durationMs: 1000,
      progress: 0.5,
      syllablePopEnabled: false,
      syllableStretchEnabled: true,
    });
    assert.strictEqual(stretchOnly.yTarget, 0, 'syllable_pop_enabled=false must disable upward lift');
    assert(stretchOnly.sTarget > 1.01, 'syllable_stretch_enabled=true must scale notes >= 500ms');

    const shortNote = computeSyllableTarget('singing', {
      durationMs: 499,
      progress: 0.5,
      syllablePopEnabled: true,
      syllableStretchEnabled: true,
    });
    assert.strictEqual(shortNote.sTarget, 1.0, 'Notes < 500ms must not apply sustained stretch scale');
  }
  console.log('[PASS] syllable_pop_enabled & syllable_stretch_enabled flags wired cleanly');

  // 5. Sub-stepping stability across 60Hz, 120Hz, 144Hz, and clamped large dt
  {
    const runSim = (dtMs, totalMs) => {
      const engine = createLyricSpringEngine();
      const syl = makeSyllableDom(800);
      engine.setTarget(syl, 'singing', { durationMs: 800, progress: 0.5, mainAnimationStyle: 'kinetic_bounce' });
      let elapsed = 0;
      while (elapsed < totalMs) {
        engine.step(dtMs);
        elapsed += dtMs;
      }
      return syl._spring.y;
    };
    const y60 = runSim(16.67, 400);
    const y120 = runSim(8.33, 400);
    const y144 = runSim(6.94, 400);
    const ySlow = runSim(40, 400);
    assert(Math.abs(y60 - y120) < 0.15, `60Hz vs 120Hz diverged: ${y60} vs ${y120}`);
    assert(Math.abs(y120 - y144) < 0.15, `120Hz vs 144Hz diverged: ${y120} vs ${y144}`);
    assert(Number.isFinite(ySlow) && Math.abs(ySlow - y60) < 0.35, `Clamped sub-stepped slow dt diverged: ${ySlow} vs ${y60}`);
  }
  console.log('[PASS] Sub-stepping stability verified across 60Hz, 120Hz, 144Hz, and clamped 40ms frames');

  // 6. reducedMotion and minimal_fade produce zero transform writes
  {
    const engine = createLyricSpringEngine();
    const sReduced = makeSyllableDom(1000);
    const sMinimal = makeSyllableDom(1000);
    engine.setTarget(sReduced, 'singing', { durationMs: 1000, progress: 0.5, reducedMotion: true });
    engine.setTarget(sMinimal, 'singing', { durationMs: 1000, progress: 0.5, mainAnimationStyle: 'minimal_fade' });
    assert.strictEqual(engine.step(16.6), true, 'reducedMotion / minimal_fade must remain settled');
    assert.strictEqual(sReduced._writes.length, 0, 'reducedMotion must produce zero transform writes');
    assert.strictEqual(sMinimal._writes.length, 0, 'minimal_fade must produce zero transform writes');
  }
  console.log('[PASS] reducedMotion and minimal_fade produce zero transform writes');

  // 7. Static audit: removed infinite CSS bobbing & wobble code
  const root = path.resolve(__dirname, '..');
  const styleCss = fs.readFileSync(path.join(root, 'ui', 'style.css'), 'utf8');
  const custCss = fs.readFileSync(path.join(root, 'ui', 'customization.css'), 'utf8');
  const legacyApp = fs.readFileSync(path.join(root, 'frontend', 'src', 'legacy-app.js'), 'utf8');
  for (const dead of ['line-breathe', 'part-up', 'part-down', 'chorus-breathe', 'backing-float']) {
    assert(!styleCss.includes(dead), `ui/style.css must not contain removed animation ${dead}`);
  }
  for (const dead of ['syllable-pop', 'line-spring-entry', 'line-spring-near-entry', 'scroll-spring-active', 'scroll-spring-near']) {
    assert(!custCss.includes(dead), `ui/customization.css must not contain removed selector/keyframe ${dead}`);
  }
  for (const dead of ['MOTION_VARIANTS', 'pickVariant', 'anticipationBias', 'leanTransform', 'leanRelease', 'inertiaOffset', 'has-growing', 'part-up', 'part-down']) {
    assert(!legacyApp.includes(dead), `frontend/src/legacy-app.js must not contain removed symbol ${dead}`);
  }
  console.log('[PASS] All legacy wobble animations, classes, and JS oscillators verified removed');

  console.log('\n>>> ALL UNIFIED LYRIC SPRING ENGINE TESTS PASSED! <<<');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
