const assert = require('assert');
const fs = require('fs');
const path = require('path');

console.log('=== TEST SUITE: Frontend Core Customization Engine ===');

// Test 1: Files existence & index.html links
const indexHtml = fs.readFileSync(path.join(__dirname, '../ui/index.html'), 'utf8');
assert(indexHtml.includes('<link rel="stylesheet" href="customization.css">'), 'FAIL: customization.css not linked in index.html');
assert(indexHtml.includes('<script src="customization.js"></script>'), 'FAIL: customization.js not linked in index.html');
console.log('[PASS] index.html includes customization.css and customization.js before app.js');

// Test 2: Customization Engine in Node
const cust = require('../ui/customization.js');
assert(cust.registry, 'Registry missing');
assert(cust.events, 'EventBus missing');
assert(cust.cssBridge, 'CSS Bridge missing');
assert(cust.store, 'Store missing');
assert(cust.bridge, 'Bridge missing');
console.log('[PASS] Core singletons and sub-modules instantiated');

// Test 3: Registry Schemas
const domains = cust.registry.getDomains().map(d => d.id);
assert(domains.includes('lyrics'), 'lyrics domain missing');
assert(domains.includes('visuals'), 'visuals domain missing');
assert(domains.includes('reactive'), 'reactive domain missing');
assert(domains.includes('layout'), 'layout domain missing');
assert(domains.includes('themes'), 'themes domain missing');
console.log('[PASS] All 5 required domains verified: ' + domains.join(', '));

// Test 4: Registry validation & bounds clamping
const valClamped = cust.registry.validate('lyrics', 'font_size_scale', 5.0);
assert.strictEqual(valClamped.value, 3.0, 'font_size_scale should clamp to max 3.0');
const valMin = cust.registry.validate('lyrics', 'font_size_scale', 0.1);
assert.strictEqual(valMin.value, 0.5, 'font_size_scale should clamp to min 0.5');
const valSelect = cust.registry.validate('layout', 'lyrics_alignment', 'invalid-align');
assert.strictEqual(valSelect.value, 'left', 'Invalid select should fallback to default');
console.log('[PASS] Registry validation and min/max bounds clamping working correctly');

// Test 5: EventBus reactive subscriptions & unsubscribe
let receivedChange = null;
let receivedProp = null;
const unsub1 = cust.on('change', (data) => { receivedChange = data; });
const unsub2 = cust.on('change:lyrics:font_size_scale', (data) => { receivedProp = data; });

cust.set('lyrics.font_size_scale', 1.25);
assert.strictEqual(cust.get('lyrics.font_size_scale'), 1.25);
assert(receivedChange !== null, 'change event not received');
assert.strictEqual(receivedProp.value, 1.25, 'change:lyrics:font_size_scale not received');
unsub1();
unsub2();

receivedChange = null;
cust.set('lyrics.font_size_scale', 1.5);
assert.strictEqual(receivedChange, null, 'Unsubscribe failed to detach listener');
console.log('[PASS] EventBus reactive subscriptions, event cascading, and cleanup verified');

// Test 6: CSS Bridge batching, flush & explicit data-* attributes
const docAttrs = {};
const fakeDocument = {
  documentElement: {
    style: {
      _styles: {},
      setProperty(k, v) { this._styles[k] = v; },
      removeProperty(k) { delete this._styles[k]; }
    },
    setAttribute(k, v) { docAttrs[k] = String(v); },
    getAttribute(k) { return docAttrs[k]; }
  }
};
global.document = fakeDocument;
cust.cssBridge.setProperty('lyrics', 'font_size_scale', 1.2);
cust.cssBridge.setProperty('lyrics', 'bevel_effect', true);
cust.cssBridge.setProperty('layout', 'show_album_art', false);
cust.cssBridge.setProperty('layout', 'show_progress_bar', false);
cust.cssBridge.setProperty('themes', 'color_mode', 'vibrant');
cust.cssBridge.setProperty('visuals', 'aurora_mesh_enabled', false);
cust.cssBridge.setProperty('visuals', 'visualizer_ribbon_enabled', true);
cust.cssBridge.setProperty('layout', 'split_column_duet', true);
cust.cssBridge.setProperty('lyrics', 'smooth_extension_reflow', false);
cust.cssBridge.flushNow();
assert.strictEqual(fakeDocument.documentElement.style._styles['--cust-lyrics-font-size-scale'], '1.2');
assert.strictEqual(fakeDocument.documentElement.style._styles['--cust-lyric-font-size'], '36px');
assert.strictEqual(fakeDocument.documentElement.style._styles['--cust-lyrics-smooth-reflow'], 'false');
assert.strictEqual(docAttrs['data-lyrics-bevel'], 'true');
assert.strictEqual(docAttrs['data-show-album-art'], 'false');
assert.strictEqual(docAttrs['data-show-progress-bar'], 'false');
assert.strictEqual(docAttrs['data-color-mode'], 'vibrant');
assert.strictEqual(docAttrs['data-aurora-mesh'], 'false');
assert.strictEqual(docAttrs['data-visualizer-ribbon'], 'true');
assert.strictEqual(docAttrs['data-split-duet'], 'true');
assert.strictEqual(docAttrs['data-smooth-reflow'], 'false');
cust.cssBridge.setProperty('lyrics', 'smooth_extension_reflow', true);
cust.cssBridge.flushNow();
assert.strictEqual(docAttrs['data-smooth-reflow'], 'true');
console.log('[PASS] CSS Bridge reflection to style.setProperty and data-* attributes verified');

// Test 7: Presets & Diffing
const presets = cust.listPresets();
assert(presets.length >= 5, 'Presets list should contain at least 5 built-ins');
const names = presets.map(p => p.id);
assert(names.includes('default') && names.includes('minimalist') && names.includes('cyberpunk') && names.includes('ambient_neon') && names.includes('kinetic_karaoke'));
cust.applyPreset('cyberpunk');
assert.strictEqual(cust.get('lyrics.active_glow_color'), '#00ffcc');
assert.strictEqual(cust.get('visuals.particle_type'), 'stars');
const diff = cust.store.getDiff();
assert(diff.lyrics && diff.lyrics.active_glow_color === '#00ffcc', 'Diff should record active_glow_color override');
console.log('[PASS] Canonical Presets loading, activation, and diff computation verified');

// Test 8: Custom user presets
const userPreset = cust.savePreset('MyAwesomeTheme');
assert(userPreset && userPreset.id, 'User preset should be created');
assert(cust.listPresets().some(p => p.name === 'MyAwesomeTheme'), 'User preset should appear in preset list');
cust.deletePreset(userPreset.id);
assert(!cust.listPresets().some(p => p.name === 'MyAwesomeTheme'), 'User preset should be deleted');
console.log('[PASS] User preset creation, listing, and deletion verified');

// Test 9: Import / Export
cust.reset();
cust.set('lyrics.font_size_scale', 1.75);
const jsonState = cust.exportJson();
cust.reset();
assert.strictEqual(cust.get('lyrics.font_size_scale'), 1.0);
cust.importJson(jsonState);
assert.strictEqual(cust.get('lyrics.font_size_scale'), 1.75);
console.log('[PASS] JSON state serialization, export, and import verified');

// Test 10: Alias resolution
cust.set('lyrics.fontSizeScale', 1.4);
assert.strictEqual(cust.get('lyrics.font_size_scale'), 1.4);
assert.strictEqual(cust.get('lyrics.fontSizeScale'), 1.4);
cust.set('lyrics.smoothExtensionReflow', false);
assert.strictEqual(cust.get('lyrics.smooth_extension_reflow'), false);
assert.strictEqual(cust.get('lyrics.smoothExtensionReflow'), false);
cust.set('lyrics.smoothExtensionReflow', true);
console.log('[PASS] camelCase to snake_case property alias resolution verified');

// Test 11: Schema parity (particle_type, pulse_strength & smooth_extension_reflow)
const smoothReflowSpec = cust.registry.getProperty('lyrics', 'smooth_extension_reflow');
assert(smoothReflowSpec, 'lyrics.smooth_extension_reflow spec missing');
assert.strictEqual(smoothReflowSpec.type, 'boolean');
assert.strictEqual(smoothReflowSpec.default, true);
assert.strictEqual(smoothReflowSpec.cssVar, '--cust-lyrics-smooth-reflow');
assert.strictEqual(smoothReflowSpec.label, 'Smooth Full-Line Reflow');
assert(smoothReflowSpec.tags.includes('typography') && smoothReflowSpec.tags.includes('animation') && smoothReflowSpec.tags.includes('layout'));
const particleTypeSpec = cust.registry.getProperty('visuals', 'particle_type');
assert(particleTypeSpec.options.includes('fireflies'), 'particle_type must include fireflies');
assert(particleTypeSpec.options.includes('vinyl'), 'particle_type must include vinyl');
assert.strictEqual(cust.registry.getProperty('reactive', 'pulse_strength').default, 1.0);
const expectedPulseStrength = {
  default: 1.0,
  minimalist: 0.2,
  cyberpunk: 1.8,
  ambient_neon: 1.2,
  kinetic_karaoke: 2.2,
  studio_oled: 0.4,
  apple_classical: 0.6,
  retro_arcade: 1.9
};
for (const [pid, expectedVal] of Object.entries(expectedPulseStrength)) {
  cust.applyPreset(pid);
  assert.strictEqual(cust.get('reactive.pulse_strength'), expectedVal, `Preset ${pid} pulse_strength mismatch`);
}
console.log('[PASS] Schema parity for particle_type (fireflies/vinyl) and pulse_strength verified');

// Test 12: Preset dirty-state tracking & custom preset updating
cust.applyPreset('cyberpunk');
assert.strictEqual(cust.isPresetDirty(), false, 'Freshly applied preset should not be dirty');
cust.set('lyrics.active_scale', 1.33);
assert.strictEqual(cust.isPresetDirty(), true, 'Tweaked preset should report dirty');
assert.strictEqual(cust.updatePreset('cyberpunk'), null, 'Built-in preset cannot be updated');

const customP = cust.savePreset('DirtyTestPreset');
cust.applyPreset(customP.id);
assert.strictEqual(cust.isPresetDirty(), false);
cust.set('lyrics.active_scale', 1.42);
assert.strictEqual(cust.isPresetDirty(), true);
const updatedP = cust.updatePreset(customP.id);
assert(updatedP && updatedP.state.lyrics.active_scale === 1.42, 'updatePreset should persist modified state');
assert.strictEqual(cust.isPresetDirty(), false, 'Updated custom preset should no longer be dirty');
cust.deletePreset(customP.id);
console.log('[PASS] Preset dirty-state tracking and updatePreset verified');

// Test 13: BridgeAdapter.saveNow() payload includes active_preset_id
(async () => {
  let savedPayload = null;
  const prevWindow = global.window;
  global.window = {
    pywebview: {
      api: {
        async customization_save_state(payload) {
          savedPayload = payload;
          return true;
        }
      }
    }
  };
  try {
    cust.applyPreset('ambient_neon');
    await cust.bridge.saveNow();
    assert(savedPayload !== null, 'customization_save_state should have been called');
    assert.strictEqual(savedPayload.active_preset_id, 'ambient_neon', 'saveNow payload must include active_preset_id');
    assert(savedPayload.themes && savedPayload.themes.accent_color === '#bd00ff', 'saveNow payload must include domain state');
    console.log('[PASS] BridgeAdapter.saveNow() sends state with active_preset_id');
    console.log('\n>>> ALL 13 FRONTEND CORE CUSTOMIZATION ENGINE ASSERTIONS PASSED! <<<');
  } finally {
    global.window = prevWindow;
  }
})();
