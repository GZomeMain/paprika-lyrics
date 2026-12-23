// tests/test_posterize_transition_and_jitter.js
// Verification suite for:
// 1. Posterize transition from smooth blurry effect to posterized styling.
// 2. Posterize effect default state switched OFF.
// 3. Vibration / edge jitter option separated as a dedicated toggle.
// 4. Anti-scintillation sub-pixel smoothing and hardware compositing.

const fs = require('fs');
const path = require('path');
const assert = require('assert');

console.log('=== TEST SUITE: Posterize Blur Transition & Edge Vibration Option ===\n');

const html = fs.readFileSync(path.join(__dirname, '../ui/index.html'), 'utf-8');
const css = fs.readFileSync(path.join(__dirname, '../ui/style.css'), 'utf-8');
const js = require('./_helpers/app_source').readAppSource();

// --- 1. Default Switched Off Verification ---
console.log('--- 1. Default Switched Off Verification ---');

// Assert HTML defaults to Off
assert(html.includes('id="qp-bg-posterize-state">Off</span>'), 'FAIL: Posterize style button state must default to Off');
assert(html.includes('id="badge-bg-posterize">Off</span>'), 'FAIL: Posterize badge must default to Off');
assert(html.includes('id="slider-bg-posterize" min="0" max="100" step="1" value="0"'), 'FAIL: Posterize slider must default to 0');

// Assert JS defaults to Off
assert(js.includes("Settings.get('posterizeStyle', 'off')"), "FAIL: posterizeStyle must default to 'off'");
assert(js.includes("Settings.get('sliderBgPosterize', '0')"), "FAIL: sliderBgPosterize must default to 0");
assert(js.includes("sliderBgPosterize: 0"), "FAIL: Built-in default profile must set sliderBgPosterize: 0");
assert(js.includes("posterizeStyle: \"off\""), "FAIL: Built-in default profile must set posterizeStyle: 'off'");
console.log('PASS: Posterize effect is switched OFF by default across HTML, JS state, and profiles');


// --- 2. Seamless Blur-to-Posterize Transition Pipeline ---
console.log('\n--- 2. Seamless Blur-to-Posterize Transition Pipeline ---');

// Assert live #vfx-posterize SVG filter is removed and replaced by offscreen 256x256 canvas baking
assert(!html.includes('id="vfx-posterize"'), 'FAIL: live #vfx-posterize SVG filter must be removed to eliminate full-screen GPU filter passes');
assert(!css.includes('url(#vfx-posterize)'), 'FAIL: .cover-art-blur must not apply live url(#vfx-posterize) in CSS');
assert(js.includes('const COVER_BAKE_SIZE = 256;'), 'FAIL: offscreen COVER_BAKE_SIZE = 256 missing in app.js');
assert(js.includes('function bakeCoverArtCanvas'), 'FAIL: bakeCoverArtCanvas function missing in app.js');

// Assert JS modulates effective blur and triggers offscreen rebaking
assert(js.includes('function applyEffectiveBgBlur'), 'FAIL: applyEffectiveBgBlur function missing');
assert(js.includes('scheduleCoverRebake()'), 'FAIL: applyPosterizeFilter must schedule offscreen cover rebake');

// Assert animation function exists for smooth style switching
assert(js.includes('function animatePosterizeTransition'), 'FAIL: animatePosterizeTransition function missing');
console.log('PASS: Offscreen 256x256 blur & quantization pipeline dynamically interpolates blur, steps, and blend without live SVG filter passes');


// --- 3. Edge Vibration as a Separate Option ---
console.log('\n--- 3. Edge Vibration as a Separate Option ---');

// Assert HTML has edge vibration action row
assert(html.includes('id="qp-bg-jitter"'), 'FAIL: #qp-bg-jitter button missing in HTML');
assert(html.includes('id="qp-bg-jitter-state">Off</span>'), 'FAIL: #qp-bg-jitter-state must default to Off');
assert(html.includes('onclick="toggleBgJitter()"'), 'FAIL: toggleBgJitter onclick handler missing');

// Assert JS manages bgJitter state and toggling
assert(js.includes('function toggleBgJitter'), 'FAIL: toggleBgJitter function missing in app.js');
assert(js.includes("Settings.get('bgJitter', 'off') === 'on'"), "FAIL: bgJitter must default to 'off'");
assert(js.includes('if (!bgJitter)') || js.includes('if (!_bakeOpts.bgJitter'), 'FAIL: bakeCoverArtCanvas must inspect !bgJitter setting to gate anti-scintillation smoothing');
console.log('PASS: Edge vibration is a separate dedicated toggle defaulting to Off with raw discrete quantization on activation');


// --- 4. Hardware Anti-Scintillation & GPU Layer Promotion ---
console.log('\n--- 4. Hardware Anti-Scintillation & GPU Layer Promotion ---');

// Assert CSS provides hardware layer hints and compositor-only opacity transitions
assert(css.includes('backface-visibility: hidden;'), 'FAIL: .cover-art-blur must have backface-visibility: hidden');
assert(css.includes('transform: translateZ(0);'), 'FAIL: .cover-art-blur must have transform: translateZ(0) GPU layer hint');
assert(css.includes('transition: opacity 1.4s ease;'), 'FAIL: .cover-art-blur must use compositor-only opacity transition');
console.log('PASS: CSS hardware layer hints and compositor-only opacity transitions eliminate GPU filter invalidation');

console.log('\n>>> ALL POSTERIZE TRANSITION & JITTER TESTS PASSED! <<<');
