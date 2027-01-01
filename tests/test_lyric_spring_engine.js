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
    WORD_REVEAL_MODES,
    pickWordRevealMode,
    computeWordPopOpacity,
    computeWordBloomOpacity,
    computeLetterRevealProgress,
    computeLetterRevealLift,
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
    // Passed preserves exact zeta and excludes fastWeight (durationMs=400 has sustainWeight ~0.27)
    const expectedPassedPreset = resolveSyllablePreset('apple_flow', 520 * (1 + 0.35 * computeSustainWeight(400)));
    assert(Math.abs(syl._spring.k - expectedPassedPreset.k * 0.64) < 0.01, 'passed must scale k by 0.80^2 without fastWeight');
    assert(Math.abs(syl._spring.c - expectedPassedPreset.c * 0.80) < 0.01, 'passed must scale c by 0.80 without fastWeight');
    assert(Math.abs(zeta(syl._spring.k, syl._spring.c) - zetaSinging) < 0.0001, 'passed settleMult must preserve exact zeta');

    // Singing tail stays visibly magnified so `passed` actually demagnifies over syllable_settle_ms
    const tailEnd = computeSyllableTarget('singing', {
      durationMs: 600,
      progress: 1.0,
      fontSizePx: 36,
      mainAnimationStyle: 'apple_flow',
      isLineActive: true,
    });
    assert(tailEnd.sTarget > 1.015, `Final singing tail must stay magnified for smooth passed demagnification, got ${tailEnd.sTarget}`);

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
    // Held 36px lift stays within hard ceiling MAX_NORMAL_LIFT_RATIO (-0.085 * 36 = -3.06px)
    assert(held.yTarget < -2.6 && held.yTarget >= -3.07, `Held 36px lift expected capped near -3.06px, got ${held.yTarget}`);
    assert(held.sTarget >= 1.05 && held.sTarget <= 1.055, `Held apple_flow scale expected capped <= 1.055, got ${held.sTarget}`);
    assert(heldChorus.sTarget >= held.sTarget && heldChorus.sTarget <= 1.055, 'Chorus held note must boost scale without exceeding 1.055 ceiling');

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

    // Distinct (x, y, s, e) targets across archetypes (measured at 300ms below the held 1.055 ceiling)
    const tSwell = computeSyllableTarget('singing', { durationMs: 300, progress: 0.5, fontSizePx: 36, lineIdx: samples.center_swell.l, wordIdx: samples.center_swell.w, isLineActive: true });
    const tHalo = computeSyllableTarget('singing', { durationMs: 300, progress: 0.5, fontSizePx: 36, lineIdx: samples.pure_halo.l, wordIdx: samples.pure_halo.w, isLineActive: true });
    const tGlide = computeSyllableTarget('singing', { durationMs: 300, progress: 0.5, fontSizePx: 36, lineIdx: samples.glide_forward.l, wordIdx: samples.glide_forward.w, isLineActive: true });
    const tRise = computeSyllableTarget('singing', { durationMs: 300, progress: 0.5, fontSizePx: 36, lineIdx: samples.weighted_rise.l, wordIdx: samples.weighted_rise.w, isLineActive: true });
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
    assert(pFast.k > pNorm.k * 1.6 && pFast.k < pNorm.k * 1.8, `Fast syllable spring must be moderately stiffer without snapping (got ${(pFast.k / pNorm.k).toFixed(2)}x)`);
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

  // 11. 3-mode lyric reveal system (`pop`, `sweep`, `letter-rise`)
  {
    assert.deepStrictEqual(WORD_REVEAL_MODES, ['sweep', 'pop', 'bloom', 'letter-rise']);

    // Classification thresholds (predictable sweep baseline + selective pop; letter-rise reserved for hero >=900ms & >=5 chars)
    assert.strictEqual(pickWordRevealMode({ durationMs: 150, numChars: 5 }), 'pop', 'Ultra-fast <=160ms non-consecutive word must pop');
    assert.strictEqual(pickWordRevealMode({ durationMs: 150, numChars: 5, prevRevealMode: 'pop' }), 'sweep', 'No back-to-back pop -> pop on ultra-fast word');
    assert.strictEqual(pickWordRevealMode({ durationMs: 210, numChars: 4, wordIdx: 0 }), 'pop', 'Fast line opener <=220ms must pop');
    assert.strictEqual(pickWordRevealMode({ durationMs: 280, numChars: 1 }), 'pop', '1-char non-sustained word must pop');
    assert.strictEqual(pickWordRevealMode({ durationMs: 180, numChars: 5, wordIdx: 2 }), 'sweep', 'Mid-line 180ms 5-char word stays on sweep baseline');
    assert.strictEqual(pickWordRevealMode({ durationMs: 260, numChars: 3, isAccented: true }), 'pop', 'Accented quick 3-char word <=260ms must pop');
    assert.strictEqual(pickWordRevealMode({ durationMs: 261, numChars: 3 }), 'sweep', 'Non-accented 3-char word >260ms must sweep');
    assert.strictEqual(pickWordRevealMode({ durationMs: 800, numChars: 2 }), 'sweep', 'Sustained 2-char word must sweep, not pop');

    // Deterministic fast-word mix: same (lineIdx, wordIdx) always yields the same mode; mixes sweep & pop
    let fastPopCount = 0;
    let fastSweepCount = 0;
    for (let li = 0; li < 8; li++) {
      for (let wi = 1; wi < 8; wi++) {
        const m1 = pickWordRevealMode({ durationMs: 220, numChars: 3, lineIdx: li, wordIdx: wi, prevRevealMode: 'sweep' });
        const m2 = pickWordRevealMode({ durationMs: 220, numChars: 3, lineIdx: li, wordIdx: wi, prevRevealMode: 'sweep' });
        assert.strictEqual(m1, m2, 'Same (lineIdx, wordIdx) must always yield the same reveal mode');
        if (m1 === 'pop') fastPopCount++;
        else if (m1 === 'sweep') fastSweepCount++;
      }
    }
    assert(fastPopCount > 0 && fastSweepCount > 0, `Fast-word mix must include both pop (${fastPopCount}) and sweep (${fastSweepCount})`);
    assert.strictEqual(pickWordRevealMode({ durationMs: 400, numChars: 5 }), 'sweep', 'Medium word must sweep');
    assert.strictEqual(pickWordRevealMode({ durationMs: 899, numChars: 10 }), 'sweep', '899ms word must stay sweep with varied hold effects');
    assert.strictEqual(pickWordRevealMode({ durationMs: 900, numChars: 4 }), 'sweep', '4-char word must stay sweep');
    assert.strictEqual(pickWordRevealMode({ durationMs: 900, numChars: 5 }), 'letter-rise', 'Exact threshold 900ms & 5 chars must letter-rise');
    assert.strictEqual(pickWordRevealMode({ durationMs: 1100, numChars: 10 }), 'letter-rise', 'Sustained hero word ("understand") must letter-rise');

    // Relative-tempo & anti-spam gate for slow ballads, hero outliers, consecutive holds, and short lines
    const balladDurs = [1100, 1150, 1050, 1200];
    const balladMedian = 1125;
    let prevMode;
    for (const d of balladDurs) {
      const m = pickWordRevealMode({ durationMs: d, numChars: 6, lineMedianDurMs: balladMedian, lineSylCount: 4, prevRevealMode: prevMode });
      assert.strictEqual(m, 'sweep', `Slow ballad word (${d}ms, median ${balladMedian}ms) must stay sweep`);
      prevMode = m;
    }
    const heroDurs = [300, 320, 280, 1100];
    const heroMedian = 310;
    const heroModes = [];
    prevMode = undefined;
    for (const d of heroDurs) {
      const m = pickWordRevealMode({ durationMs: d, numChars: 6, lineMedianDurMs: heroMedian, lineSylCount: 4, prevRevealMode: prevMode });
      heroModes.push(m);
      prevMode = m;
    }
    assert.deepStrictEqual(heroModes, ['sweep', 'sweep', 'sweep', 'letter-rise'], 'Only standout held hero word should letter-rise');

    // No back-to-back letter-rise on consecutive outliers
    const mFirst = pickWordRevealMode({ durationMs: 1200, numChars: 6, lineMedianDurMs: 300, lineSylCount: 3, prevRevealMode: 'sweep' });
    const mSecond = pickWordRevealMode({ durationMs: 1250, numChars: 6, lineMedianDurMs: 300, lineSylCount: 3, prevRevealMode: mFirst });
    assert.strictEqual(mFirst, 'letter-rise');
    assert.strictEqual(mSecond, 'sweep', 'Consecutive outlier held word must fall back to sweep');

    // Short 1-2 word line requires >= 1400ms
    assert.strictEqual(pickWordRevealMode({ durationMs: 1100, numChars: 6, lineMedianDurMs: 1100, lineSylCount: 2 }), 'sweep');
    assert.strictEqual(pickWordRevealMode({ durationMs: 1500, numChars: 6, lineMedianDurMs: 1500, lineSylCount: 2 }), 'letter-rise');

    // Accented short word
    assert.strictEqual(pickWordRevealMode({ durationMs: 250, numChars: 3, isAccented: true }), 'pop', 'Accented short word <=260ms must pop');

    // Preserved modes & overrides
    assert.strictEqual(pickWordRevealMode({ durationMs: 900, numChars: 8, mainAnimationStyle: 'minimal_fade' }), 'sweep', 'minimal_fade must stay sweep');
    assert.strictEqual(pickWordRevealMode({ durationMs: 900, numChars: 8, mainAnimationStyle: 'classic_vibrato' }), 'sweep', 'classic_vibrato must stay sweep');
    assert.strictEqual(pickWordRevealMode({ durationMs: 900, numChars: 8, hasLetters: true }), 'sweep', 'Payload per-letter timing must stay sweep');
    assert.strictEqual(pickWordRevealMode({ durationMs: 900, numChars: 8, isLineSync: true }), 'sweep', 'line-sync must stay sweep');
    assert.strictEqual(pickWordRevealMode({ durationMs: 900, numChars: 8, reducedMotion: true }), 'sweep', 'reducedMotion must stay sweep');
    assert.strictEqual(pickWordRevealMode({ durationMs: 900, numChars: 8, highlightReveal: 'sweep' }), 'sweep', 'Explicit sweep override');
    assert.strictEqual(pickWordRevealMode({ durationMs: 500, numChars: 6, highlightReveal: 'pop' }), 'pop', 'Explicit pop override');

    // Multi-syllable words stay unified on sweep so inner syllables never split across heights
    assert.strictEqual(pickWordRevealMode({ durationMs: 140, numChars: 2, isMultiSyllableWord: true }), 'sweep', 'Multi-syllable fast syllable must stay sweep');
    assert.strictEqual(pickWordRevealMode({ durationMs: 500, numChars: 4, prevRevealMode: 'pop', isMultiSyllableWord: true }), 'sweep', 'Multi-syllable bloom candidate must stay sweep');
    assert.strictEqual(pickWordRevealMode({ durationMs: 1200, numChars: 6, isMultiSyllableWord: true }), 'sweep', 'Multi-syllable long syllable must stay sweep');

    // Pop opacity curve: 0 at start, smooth Hermite onset, 1 by 0.75 (no strobe-flash)
    assert.strictEqual(computeWordPopOpacity(0), 0);
    assert.strictEqual(computeWordPopOpacity(-0.1), 0);
    assert(computeWordPopOpacity(0.25) > 0.2 && computeWordPopOpacity(0.25) < 0.4, 'Pop curve should ease in smoothly without initial flash');
    assert(computeWordPopOpacity(0.50) < 1, 'Pop curve must not strobe-complete before 0.75');
    assert.strictEqual(computeWordPopOpacity(0.75), 1);
    assert.strictEqual(computeWordPopOpacity(1), 1);

    // Per-letter reveal monotonicity, left-to-right order, zero leak, exact settlement
    const nChars = 10; // "understand"
    for (let c = 0; c < nChars; c++) {
      assert.strictEqual(computeLetterRevealProgress(c, nChars, 0), 0, `Char ${c} must be 0 at p=0 (zero leak)`);
      assert.strictEqual(computeLetterRevealProgress(c, nChars, 1), 1, `Char ${c} must be 1 at p=1`);
      let prev = 0;
      for (let i = 1; i <= 20; i++) {
        const p = i / 20;
        const val = computeLetterRevealProgress(c, nChars, p);
        assert(val >= prev - 1e-9, `Char ${c} reveal regressed at p=${p}: ${prev} -> ${val}`);
        prev = val;
      }
    }
    // Left-to-right ordering at mid-progress
    for (let c = 1; c < nChars; c++) {
      const left = computeLetterRevealProgress(c - 1, nChars, 0.5);
      const right = computeLetterRevealProgress(c, nChars, 0.5);
      assert(left >= right - 1e-9, `Letter reveal must sweep left-to-right at p=0.5: char ${c - 1} (${left}) < char ${c} (${right})`);
    }
    // Single-char and zero-char safety
    assert.strictEqual(computeLetterRevealProgress(0, 0, 0.5), 0);
    assert.strictEqual(computeLetterRevealProgress(0, 1, 0), 0);
    assert.strictEqual(computeLetterRevealProgress(0, 1, 0.35), 1);
    assert.strictEqual(computeLetterRevealProgress(0, 1, 1), 1);

    // Fluid traveling wave crest: charIdx=0 rises early and rolls back down while word is still mid-way
    assert.deepStrictEqual(computeLetterRevealLift(0, nChars, 0, 36, 1.0), { y: 0, s: 1.0 });
    assert.deepStrictEqual(computeLetterRevealLift(nChars - 1, nChars, 0.94, 36, 1.0), { y: 0, s: 1.0 }, 'Lift must settle smoothly by p=0.94 to avoid 1-frame snap');
    assert.deepStrictEqual(computeLetterRevealLift(nChars - 1, nChars, 1, 36, 1.0), { y: 0, s: 1.0 });
    assert.deepStrictEqual(computeLetterRevealLift(nChars - 1, nChars, 0.2, 36, 1.0), { y: 0, s: 1.0 }, 'Unlit trailing letter must not lift early');
    const c0Peak = computeLetterRevealLift(0, nChars, 0.16, 36, 1.0);
    const c0Settled = computeLetterRevealLift(0, nChars, 0.58, 36, 1.0);
    const c5Rising = computeLetterRevealLift(5, nChars, 0.58, 36, 1.0);
    assert(c0Peak.y < -0.5 && c0Peak.s > 1.005, 'Early letter must lift near its onset crest');
    assert.deepStrictEqual(c0Settled, { y: 0, s: 1.0 }, 'Early letter must roll back to baseline by p=0.58 (no hanging in air)');
    assert(c5Rising.y < -0.5 && c5Rising.s > 1.005, 'Mid/trailing letter must rise as wave reaches it');
    assert.strictEqual(computeLetterRevealProgress(0, nChars, 0.58), 1, 'Early letter opacity must stay 1.0 after rolling back down');

    // Preset scaling on letter-rise wave
    const lrSilk = computeLetterRevealLift(5, nChars, 0.58, 36, 1.0, 'silk_glide');
    const lrApple = computeLetterRevealLift(5, nChars, 0.58, 36, 1.0, 'apple_flow');
    const lrBounce = computeLetterRevealLift(5, nChars, 0.58, 36, 1.0, 'kinetic_bounce');
    const lrMin = computeLetterRevealLift(5, nChars, 0.58, 36, 1.0, 'minimal_fade');
    assert(Math.abs(lrSilk.y) < Math.abs(lrApple.y) && Math.abs(lrApple.y) < Math.abs(lrBounce.y), 'letter-rise wave must scale silk_glide < apple_flow < kinetic_bounce');
    assert.deepStrictEqual(lrMin, { y: 0, s: 1.0 }, 'minimal_fade letter-rise must produce zero motion');
    assert.deepStrictEqual(computeLetterRevealLift(5, nChars, 0.58, 36, 0, 'apple_flow'), { y: 0, s: 1.0 }, 'wordMotionIntensity=0 must produce zero letter-rise motion');
    assert(legacyApp.includes('springOpts.syllableStretchEnabled !== false'), 'legacy-app.js must gate letter-rise lift on syllableStretchEnabled');

    // Organic deterministic height variation across letters and words
    const lrSameA = computeLetterRevealLift(3, nChars, 0.42, 36, 1.0, 'apple_flow', 2, 1);
    const lrSameB = computeLetterRevealLift(3, nChars, 0.42, 36, 1.0, 'apple_flow', 2, 1);
    assert.deepStrictEqual(lrSameA, lrSameB, 'letter-rise organic height must be deterministic for same word/letter');
    const letterPeaks = new Set();
    for (let c = 0; c < nChars; c++) {
      let minY = 0;
      for (let i = 1; i < 40; i++) {
        const y = computeLetterRevealLift(c, nChars, i / 40, 36, 1.0, 'apple_flow', 2, 1).y;
        if (y < minY) minY = y;
      }
      letterPeaks.add(minY.toFixed(2));
    }
    assert(letterPeaks.size >= 4, `letter-rise letters must vary organically in peak height, got ${letterPeaks.size} unique peaks`);

    // Static audits: no will-change on .char-glyph, selector guards, settings registration
    const charGlyphBlock = styleCss.slice(styleCss.indexOf('.char-glyph {'), styleCss.indexOf('}', styleCss.indexOf('.char-glyph {')) + 1);
    assert(!charGlyphBlock.includes('will-change'), '.char-glyph must NEVER have will-change');
    assert(styleCss.includes('.syllable.singing:not([data-reveal="pop"]):not([data-reveal="bloom"]) .syllable-highlight'), 'style.css must scope singing opacity !important away from pop and bloom');
    assert(custCss.includes('.syllable:not([data-reveal="pop"]):not([data-reveal="bloom"]):not([data-reveal="letter-rise"]) .syllable-highlight'), 'customization.css leading_edge_bloom must exclude pop, bloom, and letter-rise');
    assert(custCss.includes('.syllable.singing:not([data-reveal="bloom"]) .syllable-highlight'), 'customization.css leading_edge_bloom glow must not override bloom diffuse halo');
    assert(custPy.includes('name="highlight_reveal"'), 'core/customization.py must register highlight_reveal');
    assert(custJs.includes("'highlight_reveal'"), 'ui/customization.js must register highlight_reveal');
    assert(indexHtml.includes('id="cust-highlight-reveal"'), 'ui/index.html must include cust-highlight-reveal selector');
  }
  console.log('[PASS] 4-mode lyric reveal system (pop / bloom / sweep / letter-rise) verified');

  // 12. Calm liquid `pop`, strict collision-free ceilings, honored settle time & smooth line-exit
  {
    // 12a. Strict upper bounds even at max intensity (2.0) + pure_halo + isChorus
    const maxPop = computeSyllableTarget('singing', {
      durationMs: 180,
      progress: 0.5,
      fontSizePx: 36,
      mainAnimationStyle: 'kinetic_bounce',
      wordMotionIntensity: 2.0,
      isChorus: true,
      isAccented: true,
      revealMode: 'pop',
      isLineActive: true,
    });
    assert(maxPop.sTarget <= 1.052, `pop sTarget must never exceed 1.052, got ${maxPop.sTarget}`);
    assert(maxPop.yTarget >= -0.070 * 36 - 1e-6, `pop yTarget must never exceed -0.070*fontSize, got ${maxPop.yTarget}`);

    const maxSustained = computeSyllableTarget('singing', {
      durationMs: 1500,
      progress: 0.5,
      fontSizePx: 36,
      mainAnimationStyle: 'kinetic_bounce',
      wordMotionIntensity: 2.0,
      isChorus: true,
      isAccented: true,
      isLineActive: true,
    });
    assert(maxSustained.sTarget <= 1.055, `sustained sTarget must never exceed 1.055, got ${maxSustained.sTarget}`);
    assert(maxSustained.yTarget >= -0.085 * 36 - 1e-6, `sustained yTarget must never exceed -0.085*fontSize, got ${maxSustained.yTarget}`);

    // 12b. Short 180ms `pop` syllable visibly grows & lifts by 96ms with zero overshoot, preset-aligned
    const popEngine = createLyricSpringEngine();
    const popSyl = makeSyllableDom(180);
    for (let f = 1; f <= 6; f++) {
      popEngine.setTarget(popSyl, 'singing', {
        durationMs: 180,
        progress: Math.min(1, (f * 16) / 180),
        fontSizePx: 36,
        mainAnimationStyle: 'apple_flow',
        syllableSettleMs: 1200, // attack stays responsive even when demagnification is max
        revealMode: 'pop',
        isLineActive: true,
      });
      popEngine.step(16);
    } // t = 96ms
    assert(popSyl._spring.s >= 1.015, `180ms pop must visibly scale >= 1.015 by 96ms, got ${popSyl._spring.s}`);
    assert(popSyl._spring.y <= -0.8, `180ms pop must visibly lift <= -0.8px by 96ms, got ${popSyl._spring.y}`);
    assert(popSyl._spring.e > 0.50, `180ms pop must bloom --syl-energy smoothly by 96ms, got ${popSyl._spring.e}`);

    // Settle cleanly with zero overshoot/collision
    let maxS = popSyl._spring.s;
    for (let f = 0; f < 20; f++) {
      popEngine.step(16);
      if (popSyl._spring.s > maxS) maxS = popSyl._spring.s;
    }
    assert(maxS <= 1.052, `pop must stay within 1.052 without overshoot/collision, got maxS=${maxS}`);

    // Preset scaling on pop: silk_glide < apple_flow < kinetic_bounce; popEnabled=false disables lift/scale
    const popSilk = computeSyllableTarget('singing', { durationMs: 180, progress: 0.5, fontSizePx: 36, mainAnimationStyle: 'silk_glide', revealMode: 'pop', isLineActive: true });
    const popApple = computeSyllableTarget('singing', { durationMs: 180, progress: 0.5, fontSizePx: 36, mainAnimationStyle: 'apple_flow', revealMode: 'pop', isLineActive: true });
    const popBounce = computeSyllableTarget('singing', { durationMs: 180, progress: 0.5, fontSizePx: 36, mainAnimationStyle: 'kinetic_bounce', revealMode: 'pop', isLineActive: true });
    assert(popSilk.sTarget < popApple.sTarget && popApple.sTarget < popBounce.sTarget, 'pop scale must scale silk_glide < apple_flow < kinetic_bounce');
    const popOff = computeSyllableTarget('singing', { durationMs: 180, progress: 0.5, fontSizePx: 36, mainAnimationStyle: 'apple_flow', revealMode: 'pop', syllablePopEnabled: false, isLineActive: true });
    assert.strictEqual(popOff.yTarget, 0);
    assert.strictEqual(popOff.sTarget, 1.0);
    const popIntZero = computeSyllableTarget('singing', { durationMs: 180, progress: 0.5, fontSizePx: 36, mainAnimationStyle: 'apple_flow', revealMode: 'pop', wordMotionIntensity: 0, isLineActive: true });
    assert.strictEqual(popIntZero.yTarget, 0);
    assert.strictEqual(popIntZero.sTarget, 1.0);

    // Disabled on reducedMotion and minimal_fade
    const popReduced = makeSyllableDom(180);
    const popMinimal = makeSyllableDom(180);
    popEngine.setTarget(popReduced, 'singing', { durationMs: 180, progress: 0.5, revealMode: 'pop', reducedMotion: true, isLineActive: true });
    popEngine.setTarget(popMinimal, 'singing', { durationMs: 180, progress: 0.5, revealMode: 'pop', mainAnimationStyle: 'minimal_fade', isLineActive: true });
    popEngine.step(16);
    assert.strictEqual(popReduced._writes.length, 0);
    assert.strictEqual(popMinimal._writes.length, 0);

    // 12c. Smooth line-exit settle (isLineActive: true -> false continues gliding, zero 1-frame snap)
    const exitEngine = createLyricSpringEngine();
    const exitSyl = makeSyllableDom(800);
    exitEngine.setTarget(exitSyl, 'singing', {
      durationMs: 800,
      progress: 0.6,
      fontSizePx: 36,
      mainAnimationStyle: 'apple_flow',
      syllableSettleMs: 800,
      isLineActive: true,
    });
    for (let f = 0; f < 30; f++) exitEngine.step(16);
    const preExitS = exitSyl._spring.s;
    const preExitE = exitSyl._spring.e;
    exitEngine.setTarget(exitSyl, 'passed', {
      durationMs: 800,
      progress: 1.0,
      fontSizePx: 36,
      mainAnimationStyle: 'apple_flow',
      syllableSettleMs: 800,
      isLineActive: false,
    });
    exitEngine.step(16);
    assert(exitSyl._spring.s > 1.0 + (preExitS - 1.0) * 0.8, 'Line exit must NOT snap scale in 1 frame');
    assert(exitSyl._spring.e > preExitE * 0.8, 'Line exit must NOT snap --syl-energy in 1 frame');
    assert(styleCss.includes('#lyrics-container > .line.is-settling'), 'style.css must keep content-visibility: visible on .line.is-settling');
    assert(styleCss.includes('.line.is-settling .syllable.passed .syllable-highlight'), 'style.css must keep --syl-energy decay on .line.is-settling');

    // 12e. Regular 350ms `sweep` word visibly magnifies, lifts, and glows by mid-word (t=176ms)
    const sweepEngine = createLyricSpringEngine();
    const sweepSyl = makeSyllableDom(350);
    for (let f = 1; f <= 11; f++) {
      const p = Math.min(1, (f * 16) / 350);
      sweepEngine.setTarget(sweepSyl, 'singing', {
        durationMs: 350,
        progress: p,
        fontSizePx: 36,
        mainAnimationStyle: 'apple_flow',
        syllableSettleMs: 1200, // attack stays lively even at max demagnification
        revealMode: 'sweep',
        isLineActive: true,
      });
      sweepEngine.step(16);
    }
    assert(sweepSyl._spring.s >= 1.008 && sweepSyl._spring.s <= 1.055, `350ms sweep must clearly magnify within cap by mid-word, got ${sweepSyl._spring.s}`);
    assert(sweepSyl._spring.y <= -0.45, `350ms sweep must clearly lift by mid-word, got ${sweepSyl._spring.y}`);
    assert(sweepSyl._spring.e >= 0.45, `350ms sweep must radiate bright glow by mid-word, got ${sweepSyl._spring.e}`);

    // Zero harsh velocity kick on sweep onset even when progress > 0
    const sweepOnsetEng = createLyricSpringEngine();
    const sweepOnsetSyl = makeSyllableDom(350);
    sweepOnsetEng.setTarget(sweepOnsetSyl, 'singing', {
      durationMs: 350,
      progress: 0.05,
      fontSizePx: 36,
      mainAnimationStyle: 'apple_flow',
      revealMode: 'sweep',
      isLineActive: true,
    });
    assert.strictEqual(sweepOnsetSyl._spring.vy, 0, 'sweep onset on apple_flow must have zero harsh vy kick');
    assert.strictEqual(sweepOnsetSyl._spring.vs, 0, 'sweep onset on apple_flow must have zero harsh vs kick');

    // End-of-syllable release taper eases outgoing targets partway back toward baseline
    const midTarget = computeSyllableTarget('singing', { durationMs: 400, progress: 0.6, fontSizePx: 36, mainAnimationStyle: 'apple_flow', isLineActive: true });
    const endTarget = computeSyllableTarget('singing', { durationMs: 400, progress: 1.0, fontSizePx: 36, mainAnimationStyle: 'apple_flow', isLineActive: true });
    assert(Math.abs(endTarget.yTarget) < Math.abs(midTarget.yTarget), 'Final 28% tail must ease yTarget partway toward baseline');
    assert(endTarget.sTarget < midTarget.sTarget && endTarget.sTarget > 1.015, 'Final 28% tail must ease sTarget smoothly while keeping demagnification headroom');

    // 12d. Demagnification duration controls `passed` return speed (1200ms >> 150ms, no 1-frame snap)
    function runPassedDecay(settleMs, durationMs = 1000) {
      const eng = createLyricSpringEngine();
      const s = makeSyllableDom(durationMs);
      eng.setTarget(s, 'singing', {
        durationMs,
        progress: 0.6,
        fontSizePx: 36,
        mainAnimationStyle: 'apple_flow',
        syllableSettleMs: 520,
        isLineActive: true,
      });
      for (let f = 0; f < 30; f++) eng.step(16);
      const peakS = s._spring.s;
      const peakY = s._spring.y;
      eng.setTarget(s, 'passed', {
        durationMs,
        progress: 1.0,
        fontSizePx: 36,
        mainAnimationStyle: 'apple_flow',
        syllableSettleMs: settleMs,
        isLineActive: true,
      });
      // Immediately after 1 frame, no abrupt snap
      eng.step(16);
      const sAfter1Frame = s._spring.s;
      assert(sAfter1Frame > 1.0 + (peakS - 1.0) * 0.7, `passed must not snap in 1 frame (settleMs=${settleMs})`);
      for (let f = 0; f < 15; f++) eng.step(16); // t ≈ 256ms
      return { peakS, peakY, sAt256: s._spring.s, yAt256: s._spring.y };
    }

    const fast = runPassedDecay(150, 1000);
    const slow = runPassedDecay(1200, 1000);
    assert(
      (slow.sAt256 - 1.0) > (fast.sAt256 - 1.0) * 4,
      `1200ms settle must stay scaled far longer than 150ms (slow=${slow.sAt256}, fast=${fast.sAt256})`
    );
    assert(
      Math.abs(slow.yAt256) > Math.abs(fast.yAt256) * 4,
      `1200ms settle must stay lifted far longer than 150ms (slow=${slow.yAt256}, fast=${fast.yAt256})`
    );

    // Slow sustained word settles even more gracefully than a short word at same settleMs
    const shortSame = runPassedDecay(1200, 200);
    const longSame = runPassedDecay(1200, 1500);
    const shortRatio = (shortSame.sAt256 - 1.0) / Math.max(1e-6, shortSame.peakS - 1.0);
    const longRatio = (longSame.sAt256 - 1.0) / Math.max(1e-6, longSame.peakS - 1.0);
    assert(longRatio > shortRatio, `Sustained word must demagnify more gracefully than short word (long=${longRatio}, short=${shortRatio})`);
  }
  console.log('[PASS] Snappy pop punch and honored demagnification / settle time verified');

  // 13. Emphasis Bloom (`data-reveal="bloom"`): selection, anti-spam, slow curve, caps & settle tail
  {
    // Spicy Lyrics reference: "Or" (pop) -> "are" (bloom), "you" (pop) -> "falling" (bloom), "love?" (phrase-end bloom)
    assert.strictEqual(pickWordRevealMode({ durationMs: 380, numChars: 3, prevRevealMode: 'pop' }), 'bloom', '"Or -> are" must bloom');
    assert.strictEqual(pickWordRevealMode({ durationMs: 620, numChars: 7, prevRevealMode: 'pop' }), 'bloom', '"you -> falling" must bloom');
    assert.strictEqual(pickWordRevealMode({ durationMs: 480, numChars: 5, prevRevealMode: 'sweep', prevDurationMs: 220 }), 'bloom', 'Word after fast sweep (<=260ms) must bloom');
    assert.strictEqual(pickWordRevealMode({ durationMs: 520, numChars: 5, isPhraseEnd: true, prevRevealMode: 'sweep' }), 'bloom', 'Phrase-end "love?" must bloom');
    assert.strictEqual(pickWordRevealMode({ durationMs: 420, numChars: 4, isAccented: true, prevRevealMode: 'sweep' }), 'bloom', 'Accented medium word must bloom');

    // Anti-spam: never back-to-back with bloom or letter-rise; plain mid-line words stay sweep
    assert.strictEqual(pickWordRevealMode({ durationMs: 500, numChars: 5, prevRevealMode: 'bloom', isPhraseEnd: true }), 'sweep', 'Never bloom -> bloom back-to-back');
    assert.strictEqual(pickWordRevealMode({ durationMs: 500, numChars: 5, prevRevealMode: 'letter-rise', isPhraseEnd: true }), 'sweep', 'Never letter-rise -> bloom back-to-back');
    assert.strictEqual(pickWordRevealMode({ durationMs: 1100, numChars: 6, prevRevealMode: 'bloom' }), 'sweep', 'Never bloom -> letter-rise back-to-back');
    assert.strictEqual(pickWordRevealMode({ durationMs: 500, numChars: 5, prevRevealMode: 'sweep' }), 'sweep', 'Plain mid-line word stays sweep');
    assert.strictEqual(pickWordRevealMode({ durationMs: 500, numChars: 5, prevRevealMode: 'pop', mainAnimationStyle: 'minimal_fade' }), 'sweep', 'minimal_fade disables bloom');
    assert.strictEqual(pickWordRevealMode({ durationMs: 500, numChars: 5, prevRevealMode: 'pop', reducedMotion: true }), 'sweep', 'reducedMotion disables bloom');

    // Smooth opacity curve: continuous from 0 (no frame-1 jump), softer than pop, full at 0.78
    assert.strictEqual(computeWordBloomOpacity(0), 0);
    assert(computeWordBloomOpacity(0.01) < 0.01, 'bloom opacity must start continuously from 0 with no frame-1 jump');
    assert(computeWordBloomOpacity(0.20) < computeWordPopOpacity(0.20), 'bloom onset must be softer/slower than pop');
    assert(computeWordBloomOpacity(0.70) < 1, 'bloom must not finish before 0.78');
    assert.strictEqual(computeWordBloomOpacity(0.78), 1);
    assert.strictEqual(computeWordBloomOpacity(1), 1);

    // Zero frame-1 jump on bloom target & spring energy
    const bloomStart = computeSyllableTarget('singing', {
      durationMs: 600, progress: 0, fontSizePx: 36,
      mainAnimationStyle: 'apple_flow', revealMode: 'bloom', isLineActive: true,
    });
    assert.strictEqual(bloomStart.yTarget, 0, 'bloom must start at yTarget=0 at progress=0');
    assert.strictEqual(bloomStart.sTarget, 1.0, 'bloom must start at sTarget=1.0 at progress=0');
    const bloomEng = createLyricSpringEngine();
    const bloomOnsetSyl = makeSyllableDom(600);
    bloomEng.setTarget(bloomOnsetSyl, 'singing', {
      durationMs: 600, progress: 0.02, fontSizePx: 36,
      mainAnimationStyle: 'apple_flow', revealMode: 'bloom', isLineActive: true,
    });
    assert.strictEqual(bloomOnsetSyl._spring.e, 0, 'bloom onset must not hard-jump st.e');
    assert.strictEqual(bloomOnsetSyl._spring.vy, 0, 'bloom onset must have zero harsh vy kick');

    // Strict scale/lift caps and settings alignment
    const bloomPeak = computeSyllableTarget('singing', {
      durationMs: 600, progress: 0.7, fontSizePx: 36,
      mainAnimationStyle: 'kinetic_bounce', wordMotionIntensity: 2.0,
      revealMode: 'bloom', isChorus: true, isLineActive: true,
    });
    assert(bloomPeak.sTarget <= 1.062, `bloom sTarget must never exceed 1.062, got ${bloomPeak.sTarget}`);
    assert(bloomPeak.sTarget > 1.055, `bloom sTarget should magnify slightly larger than normal words (>1.055), got ${bloomPeak.sTarget}`);
    assert.strictEqual(bloomPeak.xTarget, 0, 'bloom rise must stay centered (no right-side drift)');
    assert(bloomPeak.yTarget >= -0.085 * 36 - 1e-6, `bloom yTarget must never exceed -0.085*fontSize, got ${bloomPeak.yTarget}`);
    assert.strictEqual(computeSyllableTarget('singing', {
      durationMs: 600, progress: 0.5, fontSizePx: 36,
      mainAnimationStyle: 'apple_flow', wordMotionIntensity: 0,
      revealMode: 'bloom', isLineActive: true,
    }).sTarget, 1.0, 'wordMotionIntensity=0 disables bloom scale');
    const bloomNoPop = computeSyllableTarget('singing', {
      durationMs: 600, progress: 0.5, fontSizePx: 36,
      mainAnimationStyle: 'apple_flow', syllablePopEnabled: false,
      revealMode: 'bloom', isLineActive: true,
    });
    assert.strictEqual(bloomNoPop.yTarget, 0, 'syllablePopEnabled=false disables bloom lift');

    // Bloom demagnifies more gracefully on `passed` than sweep at the same settleMs
    const runRevealDecay = (mode) => {
      const eng = createLyricSpringEngine();
      const syl = makeSyllableDom(500);
      eng.setTarget(syl, 'singing', {
        durationMs: 500, progress: 0.9, fontSizePx: 36,
        mainAnimationStyle: 'apple_flow', syllableSettleMs: 520,
        revealMode: mode, isLineActive: true,
      });
      for (let f = 0; f < 30; f++) eng.step(16);
      const peakS = syl._spring.s;
      eng.setTarget(syl, 'passed', {
        durationMs: 500, progress: 1.0, fontSizePx: 36,
        mainAnimationStyle: 'apple_flow', syllableSettleMs: 520,
        revealMode: mode, isLineActive: true,
      });
      for (let f = 0; f < 16; f++) eng.step(16); // 256ms into passed
      return (syl._spring.s - 1.0) / Math.max(1e-6, peakS - 1.0);
    };
    assert(runRevealDecay('bloom') > runRevealDecay('sweep'), 'bloom must hold a silkier demagnification tail than sweep');
  }
  console.log('[PASS] Emphasis bloom selection, anti-spam, curve, caps & settle tail verified');

  console.log('\n>>> ALL APPLE MUSIC ELEVATION WAVE & CASCADE TESTS PASSED! <<<');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
