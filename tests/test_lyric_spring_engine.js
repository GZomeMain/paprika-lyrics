'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

function makeSyllableDom(durationMs = 600) {
  const writes = [];
  const props = {};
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
      setProperty(k, v) {
        props[k] = String(v);
      },
      getPropertyValue(k) {
        return props[k] || '';
      },
      removeProperty(k) {
        delete props[k];
      },
    },
  };
  return { element: el, durationMs, state: 'future', _writes: writes, _props: props };
}

function makeLineDom(index) {
  const el = {
    style: {
      _translate: '',
      _transform: '',
      set translate(v) { this._translate = String(v); },
      get translate() { return this._translate; },
      set transform(v) { this._transform = String(v); },
      get transform() { return this._transform; },
    },
  };
  return { index, element: el };
}

async function main() {
  console.log('=== TEST SUITE: Expressive Unified Lyric Spring & Cascade Engine ===');

  const modUrl = pathToFileURL(
    path.resolve(__dirname, '..', 'frontend', 'src', 'lyric-spring-engine.js')
  ).href;
  const {
    createLyricSpringEngine,
    createLineCascadeEngine,
    computeCharWaveBump,
    resolveScrollPreset,
    resolveSyllablePreset,
    computeSyllableTarget,
  } = await import(modUrl);

  // 1. Damping ratios match calibrated feel
  {
    const apple = resolveSyllablePreset('apple_flow', 520);
    const silk = resolveSyllablePreset('silk_glide', 520);
    const bounce = resolveSyllablePreset('kinetic_bounce', 520);
    const zeta = (p) => p.c / (2 * Math.sqrt(p.k * p.m));
    assert(zeta(apple) >= 0.87 && zeta(apple) <= 0.89, `apple_flow zeta out of range: ${zeta(apple)}`);
    assert(zeta(silk) >= 0.99 && zeta(silk) <= 1.01, `silk_glide zeta out of range: ${zeta(silk)}`);
    assert(zeta(bounce) >= 0.71 && zeta(bounce) <= 0.73, `kinetic_bounce zeta out of range: ${zeta(bounce)}`);
    for (const mode of ['springy', 'smooth', 'subtle', 'off']) {
      const p = resolveScrollPreset(mode);
      const z = zeta(p);
      assert(z >= 0.89 && z <= 1.01, `scroll ${mode} zeta out of range: ${z}`);
    }
  }
  console.log('[PASS] Syllable & scroll damping ratios verified (apple_flow 0.88, silk_glide 1.00, kinetic_bounce 0.72)');

  // 2. Font-proportional lift & single-shot onset kinetic impulse
  {
    const t36 = computeSyllableTarget('singing', { durationMs: 300, fontSizePx: 36, mainAnimationStyle: 'apple_flow' });
    const t51 = computeSyllableTarget('singing', { durationMs: 300, fontSizePx: 51, mainAnimationStyle: 'apple_flow' });
    assert(t36.yTarget <= -3.5 && t36.yTarget >= -4.5, `36px short lift expected ~-3.6..-4.2px, got ${t36.yTarget}`);
    assert(t51.yTarget < t36.yTarget * 1.35, `51px lift must scale proportionally with font size (${t51.yTarget} vs ${t36.yTarget})`);

    const engine = createLyricSpringEngine();
    const syl = makeSyllableDom(300);
    engine.setTarget(syl, 'singing', {
      durationMs: 300,
      fontSizePx: 36,
      mainAnimationStyle: 'apple_flow',
      syllablePopEnabled: true,
    });
    assert(syl._spring.vy < -30, `Onset impulse must kick vy upward immediately (got ${syl._spring.vy})`);
    const vyAfterOnset = syl._spring.vy;
    engine.setTarget(syl, 'singing', {
      durationMs: 300,
      fontSizePx: 36,
      mainAnimationStyle: 'apple_flow',
      syllablePopEnabled: true,
    });
    assert.strictEqual(syl._spring.vy, vyAfterOnset, 'Repeated singing frames must NOT re-inject onset impulse');
    assert.strictEqual(syl.element.style.transformOrigin, '', 'Spring engine must never mutate transformOrigin');
  }
  console.log('[PASS] Font-proportional lift & single-shot onset kinetic impulse verified');

  // 3. Normal-word tactile scale, sustained-note swell (>=550ms), and +15% chorus boost
  {
    const normal = computeSyllableTarget('singing', {
      durationMs: 300,
      progress: 0.5,
      fontSizePx: 36,
      mainAnimationStyle: 'apple_flow',
      syllablePopEnabled: true,
      syllableStretchEnabled: true,
    });
    assert(Math.abs(normal.sTarget - 1.04) < 0.002, `Normal apple_flow scale expected 1.04, got ${normal.sTarget}`);

    const held = computeSyllableTarget('singing', {
      durationMs: 1500,
      progress: 0.5,
      fontSizePx: 36,
      mainAnimationStyle: 'apple_flow',
      syllablePopEnabled: true,
      syllableStretchEnabled: true,
      isChorus: false,
    });
    const heldChorus = computeSyllableTarget('singing', {
      durationMs: 1500,
      progress: 0.5,
      fontSizePx: 36,
      mainAnimationStyle: 'apple_flow',
      syllablePopEnabled: true,
      syllableStretchEnabled: true,
      isChorus: true,
    });
    assert(held.sTarget >= 1.085 && held.sTarget <= 1.095, `Held apple_flow scale expected ~1.09, got ${held.sTarget}`);
    assert(heldChorus.sTarget > held.sTarget, 'Chorus held note must boost scale above verse held note');
    const boostRatio = (heldChorus.sTarget - 1) / (held.sTarget - 1);
    assert(Math.abs(boostRatio - 1.15) < 0.01, `Chorus boost ratio expected 1.15, got ${boostRatio}`);

    // Flags gate lift/normal vs stretch
    const stretchOff = computeSyllableTarget('singing', {
      durationMs: 1500,
      progress: 0.5,
      syllablePopEnabled: false,
      syllableStretchEnabled: true,
    });
    assert.strictEqual(stretchOff.yTarget, 0, 'syllable_pop_enabled=false disables lift');
    assert(stretchOff.sTarget > 1.07, 'syllable_stretch_enabled=true still swells held notes');

    const popOnly = computeSyllableTarget('singing', {
      durationMs: 1500,
      progress: 0.5,
      syllablePopEnabled: true,
      syllableStretchEnabled: false,
    });
    assert(popOnly.yTarget < -3.0, 'syllable_pop_enabled=true enables lift');
    assert(Math.abs(popOnly.sTarget - 1.04) < 0.002, 'syllable_stretch_enabled=false caps scale at normal pop scale');
  }
  console.log('[PASS] Normal-word tactile scale, sustained swell (>=550ms), and +15% chorus boost verified');

  // 4. Velocity continuity, --syl-energy glow bloom, and idle-parking settlement
  {
    const engine = createLyricSpringEngine();
    const syl = makeSyllableDom(900);
    engine.setTarget(syl, 'singing', {
      durationMs: 900,
      progress: 0.5,
      fontSizePx: 36,
      mainAnimationStyle: 'apple_flow',
    });
    for (let f = 0; f < 10; f++) engine.step(16.6);
    const yBefore = syl._spring.y;
    const vyBefore = syl._spring.vy;
    const energy = parseFloat(syl._props['--syl-energy']);
    assert(energy > 0.2 && energy <= 1.0, `Expected positive --syl-energy during singing, got ${energy}`);

    engine.setTarget(syl, 'passed', { durationMs: 900, progress: 1.0, fontSizePx: 36, mainAnimationStyle: 'apple_flow' });
    assert.strictEqual(syl._spring.y, yBefore, 'singing -> passed must NOT wipe y');
    assert.strictEqual(syl._spring.vy, vyBefore, 'singing -> passed must preserve vy');

    let settled = false;
    let frames = 0;
    while (!settled && frames < 180) {
      settled = engine.step(16.6);
      frames++;
    }
    assert.strictEqual(settled, true, 'Syllable spring must settle for idle parking');
    assert.strictEqual(syl.element.style.transform, '', 'Transform must clear at rest');
    assert.strictEqual(syl._props['--syl-energy'], undefined, '--syl-energy must clear at rest');
    console.log(`[PASS] Continuous handoff, --syl-energy bloom & cleanup, and idle-parking (${frames} frames)`);
  }

  // 5. Sub-stepping stability across 60Hz, 120Hz, 144Hz, and clamped 40ms frames
  {
    const runSim = (dtMs, totalMs) => {
      const engine = createLyricSpringEngine();
      const syl = makeSyllableDom(800);
      engine.setTarget(syl, 'singing', { durationMs: 800, progress: 0.5, fontSizePx: 36, mainAnimationStyle: 'kinetic_bounce' });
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
    assert(Math.abs(y60 - y120) < 0.25, `60Hz vs 120Hz diverged: ${y60} vs ${y120}`);
    assert(Math.abs(y120 - y144) < 0.25, `120Hz vs 144Hz diverged: ${y120} vs ${y144}`);
    assert(Number.isFinite(ySlow) && Math.abs(ySlow - y60) < 0.6, `Slow dt diverged: ${ySlow} vs ${y60}`);
  }
  console.log('[PASS] Sub-stepping stability verified across 60Hz, 120Hz, 144Hz, and clamped 40ms frames');

  // 6. Per-line staggered cascade engine: continuous velocity impulse (no frame-0 jump), translate-only ownership
  {
    const cascade = createLineCascadeEngine();
    const lines = [0, 1, 2, 3, 4, 5, 6, 7].map(makeLineDom);
    cascade.trigger(lines, 1, 2, { mode: 'springy', reducedMotion: false });
    assert.strictEqual(lines[2]._cascade.y, 0, 'Frame-0 trigger must NOT teleport y');
    assert.strictEqual(lines[4]._cascade.y, 0, 'Staggered line must start at y=0');
    assert(lines[4]._cascade.delayMs > lines[2]._cascade.delayMs, 'Lower lines must have larger stagger delay');

    let peakY = 0;
    let settled = false;
    let frames = 0;
    while (!settled && frames < 180) {
      settled = cascade.step(16.6);
      if (Math.abs(lines[2]._cascade.y) > peakY) peakY = Math.abs(lines[2]._cascade.y);
      assert.strictEqual(lines[2].element.style.transform, '', 'Cascade must NEVER touch style.transform');
      frames++;
    }
    assert(peakY >= 14 && peakY <= 22, `Springy cascade peak displacement expected ~18px, got ${peakY.toFixed(2)}px`);
    assert.strictEqual(settled, true, 'Line cascade must settle for idle parking');
    assert.strictEqual(lines[2].element.style.translate, '', 'Settled line must clear style.translate');
    console.log(`[PASS] Line cascade velocity impulse (peak ${peakY.toFixed(1)}px), translate-only ownership, and settle (${frames} frames)`);
  }

  // 7. Single-pass Gaussian char wave bump peaks at progress and fades to 0 at boundaries
  {
    assert.strictEqual(computeCharWaveBump(0, 6, 0), 0, 'Bump must be 0 at progress=0');
    assert.strictEqual(computeCharWaveBump(5, 6, 1), 0, 'Bump must be 0 at progress=1');
    const center = computeCharWaveBump(2, 5, 0.5);
    const edge = computeCharWaveBump(0, 5, 0.5);
    assert(center > 0.9, `Center glyph bump at progress=0.5 expected >0.9, got ${center}`);
    assert(center > edge * 4, `Gaussian bump must focus around progress (${center} vs ${edge})`);
  }
  console.log('[PASS] Single-pass Gaussian held-note char wave verified');

  // 8. reducedMotion and minimal_fade produce zero transform writes
  {
    const engine = createLyricSpringEngine();
    const sReduced = makeSyllableDom(1000);
    const sMinimal = makeSyllableDom(1000);
    engine.setTarget(sReduced, 'singing', { durationMs: 1000, progress: 0.5, fontSizePx: 36, reducedMotion: true });
    engine.setTarget(sMinimal, 'singing', { durationMs: 1000, progress: 0.5, fontSizePx: 36, mainAnimationStyle: 'minimal_fade' });
    assert.strictEqual(engine.step(16.6), true);
    assert.strictEqual(sReduced._writes.length, 0);
    assert.strictEqual(sMinimal._writes.length, 0);
  }
  console.log('[PASS] reducedMotion and minimal_fade produce zero transform writes');

  // 9. Static audit: zero legacy wobble CSS/JS restored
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
  console.log('[PASS] Zero legacy wobble animations, classes, or JS oscillators present');

  console.log('\n>>> ALL EXPRESSIVE LYRIC SPRING & CASCADE ENGINE TESTS PASSED! <<<');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
