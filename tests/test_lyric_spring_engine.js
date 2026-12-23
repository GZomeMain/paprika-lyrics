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
  console.log('=== TEST SUITE: Apple Music Elevation Wave, Continuous Bloom & Cascade ===');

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

  // 1. Damping ratios match fluid Apple Music feel
  {
    const apple = resolveSyllablePreset('apple_flow', 520);
    const silk = resolveSyllablePreset('silk_glide', 520);
    const bounce = resolveSyllablePreset('kinetic_bounce', 520);
    const zeta = (p) => p.c / (2 * Math.sqrt(p.k * p.m));
    assert(zeta(apple) >= 0.94 && zeta(apple) <= 0.97, `apple_flow zeta out of range: ${zeta(apple)}`);
    assert(zeta(silk) >= 0.99 && zeta(silk) <= 1.01, `silk_glide zeta out of range: ${zeta(silk)}`);
    assert(zeta(bounce) >= 0.80 && zeta(bounce) <= 0.84, `kinetic_bounce zeta out of range: ${zeta(bounce)}`);
    for (const mode of ['springy', 'smooth', 'subtle', 'off']) {
      const p = resolveScrollPreset(mode);
      const z = zeta(p);
      assert(z >= 0.94 && z <= 1.01, `scroll ${mode} zeta out of range: ${z}`);
    }
  }
  console.log('[PASS] Syllable & scroll damping ratios verified (apple_flow 0.96, silk_glide 1.00, kinetic_bounce 0.82)');

  // 2. Zero popcorn onset kick on apple_flow / silk_glide; tiny nudge on kinetic_bounce
  {
    const engine = createLyricSpringEngine();
    const sApple = makeSyllableDom(300);
    const sSilk = makeSyllableDom(300);
    const sBounce = makeSyllableDom(300);
    engine.setTarget(sApple, 'singing', { durationMs: 300, progress: 0, fontSizePx: 36, mainAnimationStyle: 'apple_flow', isLineActive: true });
    engine.setTarget(sSilk, 'singing', { durationMs: 300, progress: 0, fontSizePx: 36, mainAnimationStyle: 'silk_glide', isLineActive: true });
    engine.setTarget(sBounce, 'singing', { durationMs: 300, progress: 0, fontSizePx: 36, mainAnimationStyle: 'kinetic_bounce', isLineActive: true });
    assert.strictEqual(sApple._spring.vy, 0, 'apple_flow must have zero onset velocity kick');
    assert.strictEqual(sSilk._spring.vy, 0, 'silk_glide must have zero onset velocity kick');
    assert(sBounce._spring.vy < 0 && sBounce._spring.vy > -12, `kinetic_bounce onset kick must be tiny, got ${sBounce._spring.vy}`);
    assert.strictEqual(sApple._spring.yTarget, 0, 'At progress=0 singing must start at y=0 (rises with wipe)');
  }
  console.log('[PASS] Zero popcorn onset jump on apple_flow/silk_glide and wipe-locked rising onset');

  // 3. Elevated wave plane: passed stays lifted while isLineActive=true, settles to 0 when false
  {
    const engine = createLyricSpringEngine();
    const syl = makeSyllableDom(400);
    engine.setTarget(syl, 'singing', {
      durationMs: 400,
      progress: 0.6,
      fontSizePx: 36,
      mainAnimationStyle: 'apple_flow',
      isLineActive: true,
    });
    for (let f = 0; f < 30; f++) engine.step(16.6);
    assert(syl._spring.y < -1.2, `Singing syllable should lift softly, got ${syl._spring.y}`);

    const yBefore = syl._spring.y;
    const eBefore = syl._spring.e;
    assert(eBefore > 0.4, `Expected continuous glow energy during singing, got ${eBefore}`);

    // Transition to passed on active line: stays on elevated plane with warm lingering glow
    engine.setTarget(syl, 'passed', {
      durationMs: 400,
      progress: 1.0,
      fontSizePx: 36,
      mainAnimationStyle: 'apple_flow',
      isLineActive: true,
    });
    assert.strictEqual(syl._spring.y, yBefore, 'singing -> passed must NOT wipe y');
    assert.strictEqual(syl._spring.e, eBefore, 'singing -> passed must NOT snap --syl-energy');
    assert(Math.abs(syl._spring.yTarget - (-0.055 * 36)) < 0.01, 'Active passed syllable must hold yRestActive');
    assert(Math.abs(syl._spring.sTarget - 1.012) < 0.001, 'Active passed syllable must hold s=1.012');
    assert(Math.abs(syl._spring.eTarget - 0.42) < 0.001, 'Active passed syllable must linger at e=0.42');

    // Line becomes inactive: settles smoothly to rest (0, 1.0, 0)
    engine.setTarget(syl, 'passed', {
      durationMs: 400,
      progress: 1.0,
      fontSizePx: 36,
      mainAnimationStyle: 'apple_flow',
      isLineActive: false,
    });
    assert.strictEqual(syl._spring.yTarget, 0);
    assert.strictEqual(syl._spring.sTarget, 1.0);
    assert.strictEqual(syl._spring.eTarget, 0);

    let settled = false;
    let frames = 0;
    while (!settled && frames < 240) {
      settled = engine.step(16.6);
      frames++;
    }
    assert.strictEqual(settled, true, 'Syllable spring must settle for idle parking when line becomes inactive');
    assert.strictEqual(syl.element.style.transform, '', 'Transform must clear at rest');
    assert.strictEqual(syl._props['--syl-energy'], undefined, '--syl-energy must clear at rest');
    console.log(`[PASS] Active elevated wave plane, continuous bloom decay, and idle-parking (${frames} frames)`);
  }

  // 4. Held-note lift/scale + chorus boost & schema flag gating
  {
    const held = computeSyllableTarget('singing', {
      durationMs: 1500,
      progress: 0.5,
      fontSizePx: 36,
      mainAnimationStyle: 'apple_flow',
      isLineActive: true,
      isChorus: false,
    });
    const heldChorus = computeSyllableTarget('singing', {
      durationMs: 1500,
      progress: 0.5,
      fontSizePx: 36,
      mainAnimationStyle: 'apple_flow',
      isLineActive: true,
      isChorus: true,
    });
    assert(held.yTarget < -3.0 && held.yTarget > -3.6, `Held 36px lift expected ~-3.42px, got ${held.yTarget}`);
    assert(held.sTarget >= 1.055 && held.sTarget <= 1.065, `Held apple_flow scale expected ~1.06, got ${held.sTarget}`);
    assert(heldChorus.sTarget > held.sTarget, 'Chorus held note must boost scale');

    const popOff = computeSyllableTarget('singing', {
      durationMs: 1500,
      progress: 0.5,
      syllablePopEnabled: false,
      syllableStretchEnabled: true,
      isLineActive: true,
    });
    assert.strictEqual(popOff.yTarget, 0, 'syllable_pop_enabled=false disables lift');
    assert(popOff.sTarget > 1.04, 'syllable_stretch_enabled=true still swells held notes');
  }
  console.log('[PASS] Held-note lift/scale, chorus boost, and schema flag gating verified');

  // 5. Cushioned per-line staggered cascade (peak ~12px springy, translate-only ownership)
  {
    const cascade = createLineCascadeEngine();
    const lines = [0, 1, 2, 3, 4, 5, 6, 7].map(makeLineDom);
    cascade.trigger(lines, 1, 2, { mode: 'springy', reducedMotion: false });
    assert.strictEqual(lines[2]._cascade.y, 0, 'Frame-0 trigger must NOT teleport y');
    assert(lines[4]._cascade.delayMs > lines[2]._cascade.delayMs, 'Lower lines must stagger behind');

    let peakY = 0;
    let settled = false;
    let frames = 0;
    while (!settled && frames < 240) {
      settled = cascade.step(16.6);
      if (Math.abs(lines[2]._cascade.y) > peakY) peakY = Math.abs(lines[2]._cascade.y);
      assert.strictEqual(lines[2].element.style.transform, '', 'Cascade must NEVER touch style.transform');
      frames++;
    }
    assert(peakY >= 9 && peakY <= 15, `Springy cascade peak displacement expected ~12px, got ${peakY.toFixed(2)}px`);
    assert.strictEqual(settled, true);
    assert.strictEqual(lines[2].element.style.translate, '');
    console.log(`[PASS] Cushioned line cascade (peak ${peakY.toFixed(1)}px), translate-only ownership, and settle (${frames} frames)`);
  }

  // 6. Single-pass Gaussian char wave bump peaks at progress and fades to 0 at boundaries
  {
    assert.strictEqual(computeCharWaveBump(0, 6, 0), 0);
    assert.strictEqual(computeCharWaveBump(5, 6, 1), 0);
    const center = computeCharWaveBump(2, 5, 0.5);
    const edge = computeCharWaveBump(0, 5, 0.5);
    assert(center > 0.9 && center > edge * 4);
  }
  console.log('[PASS] Single-pass Gaussian held-note char wave verified');

  // 7. reducedMotion and minimal_fade produce zero transform writes
  {
    const engine = createLyricSpringEngine();
    const sReduced = makeSyllableDom(1000);
    const sMinimal = makeSyllableDom(1000);
    engine.setTarget(sReduced, 'singing', { durationMs: 1000, progress: 0.5, fontSizePx: 36, reducedMotion: true, isLineActive: true });
    engine.setTarget(sMinimal, 'singing', { durationMs: 1000, progress: 0.5, fontSizePx: 36, mainAnimationStyle: 'minimal_fade', isLineActive: true });
    assert.strictEqual(engine.step(16.6), true);
    assert.strictEqual(sReduced._writes.length, 0);
    assert.strictEqual(sMinimal._writes.length, 0);
  }
  console.log('[PASS] reducedMotion and minimal_fade produce zero transform writes');

  // 8. Static audit: zero legacy wobble CSS/JS & smooth 0.48s line transition
  const root = path.resolve(__dirname, '..');
  const styleCss = fs.readFileSync(path.join(root, 'ui', 'style.css'), 'utf8');
  const custCss = fs.readFileSync(path.join(root, 'ui', 'customization.css'), 'utf8');
  const legacyApp = fs.readFileSync(path.join(root, 'frontend', 'src', 'legacy-app.js'), 'utf8');
  assert(custCss.includes('transform 0.48s cubic-bezier(0.22, 1, 0.36, 1)'), 'Line transition must be 0.48s eased');
  for (const dead of ['line-breathe', 'part-up', 'part-down', 'chorus-breathe', 'backing-float']) {
    assert(!styleCss.includes(dead), `ui/style.css must not contain removed animation ${dead}`);
  }
  for (const dead of ['syllable-pop', 'line-spring-entry', 'line-spring-near-entry', 'scroll-spring-active', 'scroll-spring-near']) {
    assert(!custCss.includes(dead), `ui/customization.css must not contain removed selector/keyframe ${dead}`);
  }
  for (const dead of ['MOTION_VARIANTS', 'pickVariant', 'anticipationBias', 'leanTransform', 'leanRelease', 'inertiaOffset', 'has-growing', 'part-up', 'part-down']) {
    assert(!legacyApp.includes(dead), `frontend/src/legacy-app.js must not contain removed symbol ${dead}`);
  }
  console.log('[PASS] Smooth 0.48s line transition & zero legacy wobble code verified');

  console.log('\n>>> ALL APPLE MUSIC ELEVATION WAVE & CASCADE TESTS PASSED! <<<');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
