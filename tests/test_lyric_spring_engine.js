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
    computeCharHoldTransform,
    pickWordAccent,
    pickHoldEffect,
    HOLD_EFFECT_IDS,
    computeSustainWeight,
    computeFastWeight,
    resolveScrollPreset,
    resolveSyllablePreset,
    computeSyllableTarget,
  } = await import(modUrl);
  const legacyMotionUrl = pathToFileURL(
    path.resolve(__dirname, '..', 'frontend', 'src', 'legacy-lyric-motion.js')
  ).href;
  const {
    applyLegacySyllableMotion,
    clearLegacySyllableTransforms,
  } = await import(legacyMotionUrl);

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

    // Transition to passed on active line: settles gently back to baseline with warm lingering glow
    const kSinging = syl._spring.k;
    const cSinging = syl._spring.c;
    const zeta = (k, c) => c / (2 * Math.sqrt(k));
    const zetaSinging = zeta(kSinging, cSinging);
    engine.setTarget(syl, 'passed', {
      durationMs: 400,
      progress: 1.0,
      fontSizePx: 36,
      mainAnimationStyle: 'apple_flow',
      isLineActive: true,
    });
    assert.strictEqual(syl._spring.y, yBefore, 'singing -> passed must NOT wipe y');
    assert.strictEqual(syl._spring.e, eBefore, 'singing -> passed must NOT snap --syl-energy');
    assert.strictEqual(syl._spring.yTarget, 0, 'Active passed syllable must settle back to y=0');
    assert.strictEqual(syl._spring.sTarget, 1.0, 'Active passed syllable must settle back to s=1.0');
    assert(Math.abs(syl._spring.eTarget - 0.42) < 0.001, 'Active passed syllable must linger at e=0.42');
    assert(Math.abs(syl._spring.k - kSinging * 0.64) < 0.01, 'passed must scale k by 0.80^2 = 0.64');
    assert(Math.abs(syl._spring.c - cSinging * 0.80) < 0.01, 'passed must scale c by 0.80');
    assert(Math.abs(zeta(syl._spring.k, syl._spring.c) - zetaSinging) < 0.0001, 'passed settleMult must preserve exact zeta');

    // Final-30% singing tail blends sTarget smoothly toward 1.0 (not sPassedActive=1.012)
    const tailEnd = computeSyllableTarget('singing', {
      durationMs: 600,
      progress: 1.0,
      fontSizePx: 36,
      mainAnimationStyle: 'apple_flow',
      isLineActive: true,
    });
    assert(Math.abs(tailEnd.sTarget - 1.0) < 0.0001, `Final singing tail must blend to s=1.0, got ${tailEnd.sTarget}`);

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

  // 5. True AMLL-style per-line staggered scroll springs (zero backward jerk, stagger ordering, continuity, settle)
  {
    const cascade = createLineCascadeEngine();
    const lines = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(makeLineDom);
    const baseStart = 100;
    const targetEnd = 220;
    const deltaMs = 16;

    // 5a. Initial setScrollTarget initializes y=baseScrollY (zero frame-0 jump) and sets directional stagger delays
    cascade.setScrollTarget(lines, 2, 1, targetEnd, baseStart, { mode: 'springy', reducedMotion: false });
    assert.strictEqual(lines[2]._cascade.y, baseStart, 'Active line must initialize to baseScrollY (zero jump)');
    assert.strictEqual(lines[2]._cascade.delayMs, 0, 'Active line delayMs must be 0');
    assert.strictEqual(lines[3]._cascade.delayMs, 48, 'activeIdx+1 must trail by 48ms (springy)');
    assert.strictEqual(lines[4]._cascade.delayMs, 96, 'activeIdx+2 must trail by 96ms (springy)');
    assert.strictEqual(lines[1]._cascade.delayMs, Math.round(48 * 0.6), 'activeIdx-1 must use 0.6x exit stagger');

    // Verify smooth preset uses 38ms and subtle uses 24ms
    {
      const cSmooth = createLineCascadeEngine();
      const lSmooth = [0, 1, 2, 3, 4].map(makeLineDom);
      cSmooth.setScrollTarget(lSmooth, 1, 0, 100, 0, { mode: 'smooth' });
      assert.strictEqual(lSmooth[2]._cascade.delayMs, 38);
      assert.strictEqual(lSmooth[3]._cascade.delayMs, 76);

      const cSubtle = createLineCascadeEngine();
      const lSubtle = [0, 1, 2, 3, 4].map(makeLineDom);
      cSubtle.setScrollTarget(lSubtle, 1, 0, 100, 0, { mode: 'subtle' });
      assert.strictEqual(lSubtle[2]._cascade.delayMs, 24);
      assert.strictEqual(lSubtle[3]._cascade.delayMs, 48);
    }

    // 5b. Simulate critically-damped baseScrollY alongside per-line springs:
    //     check monotonicity (zero backward jerk) and stagger movement ordering.
    const smoothCascade = createLineCascadeEngine();
    const sLines = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => ({ ...makeLineDom(i), offsetTop: i * 80 }));
    let baseScrollY = baseStart;
    let baseVy = 0;
    smoothCascade.setScrollTarget(sLines, 2, 1, targetEnd, baseStart, { mode: 'smooth', reducedMotion: false });
    const prevY = sLines.map((l) => (l._cascade ? l._cascade.y : baseStart));
    const prevVisualY = sLines.map((l) => l.offsetTop - (l._cascade ? l._cascade.y : baseStart));

    // After 1 frame (16ms): activeIdx (2) has moved, activeIdx+1 (3) and activeIdx+2 (4) are still anchored
    let settled = false;
    let frames = 0;
    while (!settled && frames < 300) {
      const a = -78 * (baseScrollY - targetEnd) - 17.66 * baseVy;
      baseVy += a * (deltaMs / 1000);
      baseScrollY += baseVy * (deltaMs / 1000);
      if (Math.abs(baseScrollY - targetEnd) < 0.05 && Math.abs(baseVy) < 0.2) {
        baseScrollY = targetEnd;
        baseVy = 0;
      }

      settled = smoothCascade.step(deltaMs, baseScrollY);
      if (frames === 0) {
        assert(sLines[2]._cascade.y > baseStart, 'Active line must start moving immediately');
        assert.strictEqual(sLines[3]._cascade.y, baseStart, 'activeIdx+1 must stay anchored during stagger delay');
        assert.strictEqual(sLines[4]._cascade.y, baseStart, 'activeIdx+2 must stay anchored during stagger delay');
      }
      if (frames === 3) {
        assert(sLines[3]._cascade.y > baseStart, 'activeIdx+1 must move after 38ms stagger elapses');
        assert.strictEqual(sLines[4]._cascade.y, baseStart, 'activeIdx+2 must still be anchored at 64ms (<76ms)');
      }

      for (let i = 0; i < sLines.length; i++) {
        const l = sLines[i];
        if (!l._cascade) continue;
        const visualY = l.offsetTop - l._cascade.y;
        assert(l._cascade.y >= prevY[i] - 1e-6, `Line ${i} y decreased (backward jerk): ${prevY[i]} -> ${l._cascade.y}`);
        assert(visualY <= prevVisualY[i] + 1e-6, `Line ${i} moved backward visually: ${prevVisualY[i]} -> ${visualY}`);
        prevY[i] = l._cascade.y;
        prevVisualY[i] = visualY;
        assert.strictEqual(l.element.style.transform, '', 'Cascade must NEVER touch style.transform');
      }
      frames++;
    }
    assert.strictEqual(settled, true, 'Per-line scroll springs must settle cleanly');
    assert.strictEqual(smoothCascade.isSettled(), true);
    for (let i = 0; i < sLines.length; i++) {
      assert.strictEqual(sLines[i].element.style.translate, '', `Line ${i} translate must clear at rest`);
    }

    // 5c. Rapid re-targeting preserves y, vy, AND current targetY while delayMs > 0 (never freezes mid-air)
    const rtCascade = createLineCascadeEngine();
    const rtLines = [0, 1, 2, 3, 4, 5].map(makeLineDom);
    rtCascade.setScrollTarget(rtLines, 1, 0, 100, 0, { mode: 'springy' });
    for (let f = 0; f < 5; f++) rtCascade.step(16, 40);
    const yMid = rtLines[1]._cascade.y;
    const vyMid = rtLines[1]._cascade.vy;
    assert(yMid > 0 && vyMid > 0, 'Mid-flight line should have positive y and vy');
    rtCascade.setScrollTarget(rtLines, 2, 1, 220, 40, { mode: 'springy' });
    assert.strictEqual(rtLines[1]._cascade.y, yMid, 'Re-targeting must preserve current y');
    assert.strictEqual(rtLines[1]._cascade.vy, vyMid, 'Re-targeting must preserve current vy');
    assert.strictEqual(rtLines[1]._cascade.targetY, 100, 'Re-targeting with delayMs > 0 must keep current targetY until delay elapses');
    assert.strictEqual(rtLines[1]._cascade.pendingTargetY, 220, 'Re-targeting with delayMs > 0 must queue pendingTargetY');
    // Line 1 has exit delayMs = Math.round(48 * 0.6) = 29ms; on next 16ms frame it must STILL keep moving toward 100
    rtCascade.step(16, 50);
    assert(rtLines[1]._cascade.y > yMid, 'In-flight line with delayMs > 0 must NOT freeze mid-air');
    assert.strictEqual(rtLines[1]._cascade.targetY, 100, 'targetY must remain 100 until delayMs elapses');
    // Next 16ms frame crosses 29ms -> promotes pendingTargetY = 220
    rtCascade.step(16, 60);
    assert.strictEqual(rtLines[1]._cascade.targetY, 220, 'pendingTargetY must promote to targetY once delayMs elapses');

    // 5d. off / reducedMotion clearAll cleanly
    rtCascade.setScrollTarget(rtLines, 2, 1, 220, 40, { mode: 'off' });
    assert.strictEqual(rtCascade.isSettled(), true);
    assert.strictEqual(rtLines[1].element.style.translate, '');

    console.log(`[PASS] AMLL per-line scroll springs: monotonic, staggered, velocity-continuous, settled (${frames} frames)`);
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

  // 6b. Four contrasting word archetypes: determinism, distinct (x,y,s,e), exact zeta, vocal-tier modulation
  {
    const seen = new Set();
    const samples = {};
    for (let l = 0; l < 16; l++) {
      for (let w = 0; w < 10; w++) {
        const a = pickWordAccent(l, w, {});
        const a2 = pickWordAccent(l, w, {});
        assert.deepStrictEqual(a, a2, 'pickWordAccent must be deterministic for same (lineIdx, wordIdx)');
        seen.add(a.id);
        if (!samples[a.id]) samples[a.id] = { l, w, accent: a };
      }
    }
    for (const id of ['center_swell', 'pure_halo', 'glide_forward', 'weighted_rise']) {
      assert(seen.has(id), `Expected archetype '${id}' to be reachable`);
    }
    assert(samples.pure_halo.accent.liftMult < samples.center_swell.accent.liftMult, 'pure_halo must have gentler lift than center_swell');
    assert(samples.pure_halo.accent.scaleMult > samples.center_swell.accent.scaleMult, 'pure_halo must have larger scale than center_swell');
    assert(samples.pure_halo.accent.glowMult > samples.center_swell.accent.glowMult, 'pure_halo must have brighter glow than center_swell');
    assert(samples.glide_forward.accent.xRatio > 0.03, 'glide_forward must have forward xRatio');
    assert.strictEqual(samples.center_swell.accent.xRatio, 0, 'center_swell must have xRatio=0');
    assert.strictEqual(samples.pure_halo.accent.xRatio, 0, 'pure_halo must have xRatio=0');
    assert.strictEqual(samples.weighted_rise.accent.xRatio, 0, 'weighted_rise must have xRatio=0');
    assert(samples.weighted_rise.accent.liftMult > samples.center_swell.accent.liftMult, 'weighted_rise lift must exceed center_swell');
    assert(samples.weighted_rise.accent.speedMult > samples.center_swell.accent.speedMult, 'weighted_rise speed must exceed center_swell');

    // Exact zeta preserved across all 4 archetypes + x settles cleanly to 0 on passed
    const engine = createLyricSpringEngine();
    const zeta = (k, c) => c / (2 * Math.sqrt(k));
    const basePreset = resolveSyllablePreset('apple_flow', 520, 600);
    const baseZeta = zeta(basePreset.k, basePreset.c);
    for (const id of ['center_swell', 'pure_halo', 'glide_forward', 'weighted_rise']) {
      const { l, w, accent } = samples[id];
      const syl = makeSyllableDom(600);
      engine.setTarget(syl, 'singing', {
        durationMs: 600,
        progress: 0.5,
        fontSizePx: 36,
        lineIdx: l,
        wordIdx: w,
        isLineActive: true,
        mainAnimationStyle: 'apple_flow',
      });
      assert(Math.abs(zeta(syl._spring.k, syl._spring.c) - baseZeta) < 0.0001, `Archetype ${id} must preserve exact zeta`);
      assert(Math.abs(syl._spring.k - basePreset.k * accent.speedMult * accent.speedMult) < 0.01, `Archetype ${id} k scaling mismatch`);
      if (id === 'glide_forward') {
        const glideEngine = createLyricSpringEngine();
        const glideSyl = makeSyllableDom(600);
        glideEngine.setTarget(glideSyl, 'singing', {
          durationMs: 600,
          progress: 0.5,
          fontSizePx: 36,
          lineIdx: l,
          wordIdx: w,
          isLineActive: true,
          mainAnimationStyle: 'apple_flow',
        });
        assert(glideSyl._spring.xTarget > 1.0 && glideSyl._spring.xTarget < 2.2, `glide_forward xTarget expected ~1.62px at 36px, got ${glideSyl._spring.xTarget}`);
        for (let f = 0; f < 30; f++) glideEngine.step(16.6);
        assert(glideSyl._spring.x > 0.5, `glide_forward should move x forward while singing, got ${glideSyl._spring.x}`);
        glideEngine.setTarget(glideSyl, 'passed', {
          durationMs: 600,
          progress: 1.0,
          fontSizePx: 36,
          lineIdx: l,
          wordIdx: w,
          isLineActive: false,
          mainAnimationStyle: 'apple_flow',
        });
        assert.strictEqual(glideSyl._spring.xTarget, 0, 'glide_forward must settle xTarget back to 0 on passed');
        let settled = false;
        let frames = 0;
        while (!settled && frames < 240) {
          settled = glideEngine.step(16.6);
          frames++;
        }
        assert.strictEqual(settled, true, 'glide_forward spring must settle cleanly');
        assert.strictEqual(glideSyl._spring.x, 0, 'glide_forward x must settle to exact 0');
      }
    }

    // Vocal-tier modulation
    const { l, w } = samples.center_swell;
    const base = pickWordAccent(l, w, {});
    const bg = pickWordAccent(l, w, { isBackground: true });
    const adlib = pickWordAccent(l, w, { isAdlib: true });
    const chorus = pickWordAccent(l, w, { isChorus: true });
    assert(Math.abs(bg.liftMult - base.liftMult * 0.65) < 0.001);
    assert(Math.abs(bg.speedMult - base.speedMult * 0.70) < 0.001);
    assert(Math.abs(bg.glowMult - base.glowMult * 0.80) < 0.001);
    assert.deepStrictEqual(adlib, bg, 'isAdlib and isBackground share calmer ethereal tier');
    assert(Math.abs(chorus.liftMult - base.liftMult * 1.15) < 0.001);
    assert(Math.abs(chorus.scaleMult - base.scaleMult * 1.15) < 0.001);
    assert(Math.abs(chorus.glowMult - base.glowMult * 1.15) < 0.001);

    // Distinct (x, y, s, e) targets across archetypes
    const tSwell = computeSyllableTarget('singing', { durationMs: 900, progress: 0.5, fontSizePx: 36, lineIdx: samples.center_swell.l, wordIdx: samples.center_swell.w, isLineActive: true });
    const tHalo = computeSyllableTarget('singing', { durationMs: 900, progress: 0.5, fontSizePx: 36, lineIdx: samples.pure_halo.l, wordIdx: samples.pure_halo.w, isLineActive: true });
    const tGlide = computeSyllableTarget('singing', { durationMs: 900, progress: 0.5, fontSizePx: 36, lineIdx: samples.glide_forward.l, wordIdx: samples.glide_forward.w, isLineActive: true });
    const tRise = computeSyllableTarget('singing', { durationMs: 900, progress: 0.5, fontSizePx: 36, lineIdx: samples.weighted_rise.l, wordIdx: samples.weighted_rise.w, isLineActive: true });
    assert(Math.abs(tHalo.yTarget) < Math.abs(tSwell.yTarget), 'pure_halo must lift less than center_swell');
    assert(tHalo.sTarget > tSwell.sTarget, 'pure_halo must scale more than center_swell');
    assert(tGlide.xTarget > 1.0 && tSwell.xTarget === 0, 'glide_forward must lead in x while center_swell stays at 0');
    assert(Math.abs(tRise.yTarget) > Math.abs(tSwell.yTarget), 'weighted_rise must lift more than center_swell');
  }
  console.log('[PASS] 4 contrasting word archetypes (center_swell/pure_halo/glide_forward/weighted_rise), x spring, exact zeta, and vocal tiers verified');

  // 6c. All 4 single-pass held-note character effects: zero boundaries, sustainWeight scaling, word sharing
  {
    assert.deepStrictEqual(HOLD_EFFECT_IDS, ['wave_glide', 'center_bloom', 'staircase_lift', 'shimmer_swell']);
    const seenEffects = new Set();
    let prevEff = null;
    for (let l = 0; l < 10; l++) {
      for (let w = 0; w < 6; w++) {
        const eff = pickHoldEffect(l, w);
        assert.strictEqual(eff, pickHoldEffect(l, w), 'pickHoldEffect must be deterministic per (lineIdx, wordIdx)');
        if (w > 0) {
          assert.notStrictEqual(eff, prevEff, `pickHoldEffect must not repeat back-to-back at (${l}, ${w})`);
        }
        prevEff = eff;
        seenEffects.add(eff);
      }
      assert.notStrictEqual(pickHoldEffect(l, 0), pickHoldEffect(l + 1, 0), `pickHoldEffect line starts must not repeat back-to-back at line ${l} -> ${l + 1}`);
    }
    assert.strictEqual(seenEffects.size, 4, 'All 4 hold effects must be reachable via pickHoldEffect');

    for (const eff of HOLD_EFFECT_IDS) {
      // Exact zero at p=0 and p=1 for all chars
      for (let c = 0; c < 6; c++) {
        const z0 = computeCharHoldTransform(eff, c, 6, 0, 1.0, 36, 1.0);
        const z1 = computeCharHoldTransform(eff, c, 6, 1, 1.0, 36, 1.0);
        assert.strictEqual(z0.y, 0, `${eff} char ${c} must have y=0 at p=0`);
        assert.strictEqual(z0.s, 1.0, `${eff} char ${c} must have s=1 at p=0`);
        assert.strictEqual(z1.y, 0, `${eff} char ${c} must have y=0 at p=1`);
        assert.strictEqual(z1.s, 1.0, `${eff} char ${c} must have s=1 at p=1`);
      }
      // Smooth scaling with sustainWeight
      const wZero = computeCharHoldTransform(eff, 2, 5, 0.5, 0, 36, 1.0);
      const wHalf = computeCharHoldTransform(eff, 2, 5, 0.5, 0.5, 36, 1.0);
      const wFull = computeCharHoldTransform(eff, 2, 5, 0.5, 1.0, 36, 1.0);
      assert.strictEqual(wZero.y, 0);
      assert.strictEqual(wZero.s, 1.0);
      assert(wFull.y < 0 && wFull.s > 1.0, `${eff} must lift and scale at midpoint`);
      assert(Math.abs(wHalf.y - wFull.y * 0.5) < 1e-6, `${eff} y must scale linearly with sustainWeight`);
      assert(Math.abs((wHalf.s - 1) - (wFull.s - 1) * 0.5) < 1e-6, `${eff} scale bonus must scale linearly with sustainWeight`);
      // Single-char safety
      const single = computeCharHoldTransform(eff, 0, 1, 0.5, 1.0, 36, 1.0);
      assert.deepStrictEqual(single, { y: 0, s: 1.0 });
    }
    // shimmer_swell has smaller lift and bigger scale than wave_glide
    const wg = computeCharHoldTransform('wave_glide', 2, 5, 0.5, 1.0, 36, 1.0);
    const ss = computeCharHoldTransform('shimmer_swell', 2, 5, 0.5, 1.0, 36, 1.0);
    assert(Math.abs(ss.y) < Math.abs(wg.y) && ss.s > wg.s, 'shimmer_swell must be lower lift & higher scale than wave_glide');
  }
  console.log('[PASS] All 4 single-pass held-note char effects verified (Hann zero boundaries & sustainWeight scaling)');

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

  // 8. Continuous duration blending (no 550ms/650ms cliffs), fastWeight zeta preservation, & Hann boundary fade
  {
    const durs = [180, 350, 550, 650, 950];
    const scales = durs.map((d) => computeSyllableTarget('singing', {
      durationMs: d,
      progress: 0.5,
      fontSizePx: 36,
      mainAnimationStyle: 'apple_flow',
      isLineActive: true,
    }).sTarget);
    for (let i = 1; i < scales.length; i++) {
      assert(scales[i] >= scales[i - 1], `Expected monotonic scale ramp across ${durs[i - 1]}ms -> ${durs[i]}ms`);
      assert(scales[i] - scales[i - 1] < 0.035, `Discontinuous jump detected across ${durs[i - 1]}ms -> ${durs[i]}ms`);
    }
    assert.strictEqual(computeSustainWeight(220), 0);
    assert.strictEqual(computeSustainWeight(260), 0);
    assert(computeSustainWeight(360) > 0 && computeSustainWeight(360) < 0.25, 'Mid-line 360ms word must gently engage char effects');
    assert(computeSustainWeight(550) > computeSustainWeight(360));
    assert(computeSustainWeight(650) > computeSustainWeight(550));
    assert.strictEqual(computeSustainWeight(780), 1);

    // Adjacent 1ms checks around old 550ms / 650ms cliffs
    const s549 = computeSyllableTarget('singing', { durationMs: 549, progress: 0.5, isLineActive: true }).sTarget;
    const s550 = computeSyllableTarget('singing', { durationMs: 550, progress: 0.5, isLineActive: true }).sTarget;
    assert(Math.abs(s550 - s549) < 0.001, 'Old 550ms cliff must be gone');
    const w649 = computeCharWaveBump(2, 5, 0.5, 649);
    const w650 = computeCharWaveBump(2, 5, 0.5, 650);
    assert(Math.abs(w650 - w649) < 0.005, 'Old 650ms char-wave cliff must be gone');

    // Hann envelope zero value and near-zero slope near p=0 and p=1
    assert(computeCharWaveBump(2, 5, 0.01, 950) < 0.001);
    assert(computeCharWaveBump(2, 5, 0.99, 950) < 0.001);

    // fastWeight speeds up short syllables while preserving exact damping ratio zeta
    const zeta = (p) => p.c / (2 * Math.sqrt(p.k * p.m));
    const pFast = resolveSyllablePreset('apple_flow', 520, 140);
    const pNorm = resolveSyllablePreset('apple_flow', 520, 400);
    assert(computeFastWeight(140) === 1 && computeFastWeight(320) === 0);
    assert(pFast.k > pNorm.k * 1.9, 'Fast syllable spring must be significantly stiffer/faster');
    assert(Math.abs(zeta(pFast) - zeta(pNorm)) < 0.001, 'fastWeight must preserve exact damping ratio zeta');
  }
  console.log('[PASS] Continuous duration blending, Hann fade, and fastWeight zeta preservation verified');

  // 9. Static audit: classic_vibrato registered everywhere & clears cleanly when switching back
  const root = path.resolve(__dirname, '..');
  const styleCss = fs.readFileSync(path.join(root, 'ui', 'style.css'), 'utf8');
  const custCss = fs.readFileSync(path.join(root, 'ui', 'customization.css'), 'utf8');
  const custPy = fs.readFileSync(path.join(root, 'core', 'customization.py'), 'utf8');
  const custJs = fs.readFileSync(path.join(root, 'ui', 'customization.js'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(root, 'ui', 'index.html'), 'utf8');
  const legacyApp = fs.readFileSync(path.join(root, 'frontend', 'src', 'legacy-app.js'), 'utf8');

  assert(custPy.includes('"classic_vibrato"'), 'core/customization.py must register classic_vibrato');
  assert(custJs.includes("'classic_vibrato'"), 'ui/customization.js must register classic_vibrato');
  assert(indexHtml.includes('<option value="classic_vibrato">Classic Dynamic (Legacy)</option>'), 'ui/index.html must include Classic Dynamic (Legacy) option');

  // 10. Leading-Edge Bloom Pointer (glyph-only, no ::after orb) & scoped classic_vibrato CSS
  assert(custPy.includes('name="leading_edge_bloom"'), 'core/customization.py must register leading_edge_bloom');
  assert(custJs.includes("'leading_edge_bloom'"), 'ui/customization.js must register leading_edge_bloom');
  assert(custJs.includes("rootEl.setAttribute('data-leading-edge-bloom'"), 'ui/customization.js must bind data-leading-edge-bloom');
  assert(indexHtml.includes('id="cust-toggle-leading-edge-bloom"'), 'ui/index.html must include leading-edge bloom toggle');
  assert(!custCss.includes('.syllable.singing::after'), 'customization.css must NOT contain floating ::after white orb');
  assert(!custCss.includes('html[data-leading-edge-bloom="true"]:not(.reduce-motion):not([data-main-anim-style="minimal_fade"]) #lyrics-container .line.is-active .syllable {'), 'customization.css must NOT override .syllable transform-origin to left center');
  assert(styleCss.includes('transform-origin: center 65%;'), 'style.css must set .syllable transform-origin to center 65%');
  assert(custCss.includes('transform-origin: center 65%;'), 'customization.css must set .syllable transform-origin to center 65%');
  assert(custCss.includes('filter: brightness(1.14);'), 'customization.css must boost glyph brightness during active sweep');

  // Verify classic_vibrato CSS is strictly scoped and preserves origin/main accents
  assert(custCss.includes('html[data-main-anim-style="classic_vibrato"]:not(.reduce-motion) #lyrics-container .line.is-active .syllable.passed'), 'classic_vibrato CSS must be strictly scoped');
  assert(custCss.includes('html[data-main-anim-style="classic_vibrato"]:not(.reduce-motion) #lyrics-container .line.is-active .syllable.singing'), 'classic_vibrato singing scale must be strictly scoped');
  assert(custCss.includes('html[data-main-anim-style="classic_vibrato"]:not(.reduce-motion) #lyrics-container .line.is-chorus.is-active .word-group'), 'classic_vibrato chorus-breathe must be strictly scoped');
  assert(custCss.includes('html[data-main-anim-style="classic_vibrato"]:not(.reduce-motion) #lyrics-container .line.backing-vocal.is-active .word-group'), 'classic_vibrato backing-float must be strictly scoped');

  // Verify origin/main MOTION_VARIANTS pools exist and word-level variant sharing works
  const { MOTION_VARIANTS } = await import(legacyMotionUrl);
  for (const pool of ['normal', 'fast', 'hold', 'backing', 'chorus', 'chorusHold', 'adlib']) {
    assert(Array.isArray(MOTION_VARIANTS[pool]) && MOTION_VARIANTS[pool].length > 0, `MOTION_VARIANTS.${pool} must be populated`);
  }
  {
    const mkEl = () => ({ style: { transform: '' } });
    const mkSyl = () => ({
      durationMs: 420,
      startTimeMs: 1000,
      numChars: 2,
      parity: 0,
      baseEl: mkEl(),
      highlightEl: mkEl(),
      baseChars: [mkEl(), mkEl()],
      highlightChars: [mkEl(), mkEl()],
    });
    const s1 = mkSyl();
    const s2 = mkSyl();
    const lDom = { index: 1, isChorus: false, words: [{ syllables: [s1, s2] }] };
    applyLegacySyllableMotion(s1, 'singing', { progress: 0.5, ms: 1200, lDom, amp: 1 });
    applyLegacySyllableMotion(s2, 'singing', { progress: 0.5, ms: 1200, lDom, amp: 1 });
    assert.strictEqual(s1.variant, s2.variant, 'Syllables in the same word must share a variant like origin/main');
  }
  console.log('[PASS] Glyph-only Leading-Edge Bloom & strictly scoped origin/main classic_vibrato verified');

  {
    const mkEl = () => ({ style: { transform: '' } });
    const sDom = {
      durationMs: 1100,
      startTimeMs: 1000,
      numChars: 4,
      parity: 0,
      baseEl: mkEl(),
      highlightEl: mkEl(),
      baseChars: [mkEl(), mkEl(), mkEl(), mkEl()],
      highlightChars: [mkEl(), mkEl(), mkEl(), mkEl()],
    };
    const lDom = { index: 0, isChorus: true, words: [{ syllables: [sDom] }] };
    applyLegacySyllableMotion(sDom, 'singing', { progress: 0.5, ms: 1550, lDom, amp: 1 });
    assert(sDom.baseEl.style.transform !== '' || sDom.baseChars.some((c) => c.style.transform !== ''), 'Legacy motion must apply transform');
    clearLegacySyllableTransforms(sDom);
    assert.strictEqual(sDom.baseEl.style.transform, '');
    assert.strictEqual(sDom.highlightEl.style.transform, '');
    assert(sDom.baseChars.every((c) => c.style.transform === ''), 'Legacy char transforms must clear completely');
  }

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
  console.log('[PASS] classic_vibrato registration, legacy transform cleanup, and static audit verified');

  console.log('\n>>> ALL APPLE MUSIC ELEVATION WAVE & CASCADE TESTS PASSED! <<<');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
