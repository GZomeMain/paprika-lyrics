const fs = require('fs');
const path = require('path');
const assert = require('assert');

console.log('=== TEST SUITE: Dynamic Island Sidebar Overhaul & Physics Verification ===');

const htmlPath = path.join(__dirname, '..', 'ui', 'index.html');
const cssPath = path.join(__dirname, '..', 'ui', 'style.css');
const jsPath = path.join(__dirname, '..', 'frontend', 'src', 'legacy-app.js');
const hotkeysPath = path.join(__dirname, '..', 'core', 'hotkeys.py');

const html = fs.readFileSync(htmlPath, 'utf8').replace(/\r\n/g, '\n');
const css = fs.readFileSync(cssPath, 'utf8').replace(/\r\n/g, '\n');
const js = fs.readFileSync(jsPath, 'utf8').replace(/\r\n/g, '\n');
const hotkeys = fs.readFileSync(hotkeysPath, 'utf8').replace(/\r\n/g, '\n');

const railStart = html.indexOf('id="latency-rail"');
const railEnd = html.indexOf('</aside>', railStart);
const sidebarMarkup = html.slice(railStart, railEnd);

// 1. Dynamic Island two-stage architecture: Slim Sync Spine + Expandable 3-Tab Wing
assert(sidebarMarkup.includes('class="island-shell"'), 'Single continuous island-shell capsule must exist');
assert(sidebarMarkup.includes('id="island-wing"'), 'Expandable wing container must exist');
assert(sidebarMarkup.includes('id="sidebar-btn-expand"'), 'Expand chevron trigger must exist');
assert(sidebarMarkup.includes('id="island-tab-lyrics"') && sidebarMarkup.includes('id="island-tab-window"') && sidebarMarkup.includes('id="island-tab-hubs"'), 'All 3 wing tabs (Lyrics, Window, Hubs) must exist');
assert(sidebarMarkup.includes('id="island-tab-pill"'), 'Liquid gliding tab pill must exist');
assert(sidebarMarkup.includes('id="sidebar-btn-pin"'), 'Pin button must be present in island spine');
assert(!sidebarMarkup.includes('sidebar-group-transport'), 'Song transport controls should remain uncluttered');
console.log('[PASS] Dynamic Island spine + expandable 3-tab wing structure verified');

// 2. Quick controls live cleanly inside the expandable wing (zero duplication in slim spine)
assert(sidebarMarkup.includes('id="sb-toggle-ontop"'), 'Always on top toggle must exist in Window tab');
assert(sidebarMarkup.includes('id="sb-toggle-layout"'), 'Layout toggle must exist in Window tab');
assert(sidebarMarkup.includes('id="sb-toggle-fs"'), 'Fullscreen toggle must exist in Window tab');
assert(sidebarMarkup.includes('id="sb-toggle-trans"'), 'Romaji/Translations toggle must exist in Lyrics tab');
assert(sidebarMarkup.includes('id="island-slider-typescale"') && sidebarMarkup.includes('id="island-slider-bg-blur"') && sidebarMarkup.includes('id="island-slider-beat"') && sidebarMarkup.includes('id="island-slider-bg-dim"'), 'Live tweak sliders must exist in Lyrics tab');
assert(sidebarMarkup.includes('id="island-sources-list"') && sidebarMarkup.includes('id="island-profile-list"'), 'Inline Players & Profiles Hub must exist in Hubs tab');
console.log('[PASS] Live tweak sliders, window toggles, and inline Hubs verified');

// 3. Clean icon signifiers replace cramped DEF / AUTO / RST text pills in the spine
assert(sidebarMarkup.includes('id="latency-rail-plus"') && sidebarMarkup.includes('id="latency-rail-minus"'), 'Sync arrow buttons must exist');
assert(sidebarMarkup.includes('id="island-sync-readout"'), 'Compact polarity-colored readout must exist');
assert(sidebarMarkup.includes('id="latency-rail-value"'), 'Exact sr-only readout must remain for runtime/a11y');
assert(sidebarMarkup.includes('id="sidebar-btn-rst"') && !sidebarMarkup.includes('>RST<'), 'Reset button must use clean icon instead of cramped RST text');
assert(sidebarMarkup.includes('id="sidebar-btn-default-latency"') && !sidebarMarkup.includes('>DEF<'), 'Default offset must use clean icon in spine instead of DEF pill');
assert(sidebarMarkup.includes('id="sidebar-btn-auto-latency"') && !sidebarMarkup.includes('>AUTO<'), 'Auto sync must use clean icon in spine instead of AUTO pill');
assert(sidebarMarkup.includes('id="island-pill-default"') && sidebarMarkup.includes('id="island-pill-auto"'), 'Expanded wing must decode Default and Auto icons in plain English');
console.log('[PASS] Clean icon signifiers and plain-English expanded decode pills verified');

// 4. Unified Adaptive Glass CSS (single stylesheet, zero hard-coded purple !important spam)
const railCssMatches = css.match(/^\.app-sidebar\.latency-rail\s*\{/gm) || [];
assert.strictEqual(railCssMatches.length, 1, `Expected 1 top-level .app-sidebar.latency-rail rule block, found ${railCssMatches.length}`);
const islandCssStart = css.indexOf('Dynamic Island Quick Controls (Unified Single Stylesheet)');
assert(islandCssStart !== -1, 'Dynamic Island unified CSS section header must exist');
const islandCss = css.slice(islandCssStart);
assert(/backdrop-filter:\s*blur\(\d+px\)/.test(islandCss), 'Frosted Adaptive Glass blur must be active');
assert(islandCss.includes('var(--ui-accent'), 'Island must use Adaptive Glass --ui-accent tokens');
assert(!islandCss.includes('#c084fc'), 'Hard-coded legacy purple #c084fc must not exist inside Dynamic Island CSS');
assert(!html.includes('id="sidebar-source-dot"'), 'Legacy green dot must remain absent');
console.log('[PASS] Single unified Adaptive Glass stylesheet verified (zero legacy purple blocks)');

// 5. Damped-spring physics engine verified
assert(js.includes('createSpring') && js.includes('stepSpring'), 'Damped-spring physics integrator must exist');
assert(js.includes('islandSprings') && js.includes('tickIslandPhysics'), 'Unified Dynamic Island physics ticker must exist');
assert(js.includes('physics-live') && css.includes('.app-sidebar.latency-rail.physics-live'), 'physics-live class must prevent CSS/JS transition fighting');
assert(js.includes('prefersReducedMotion()'), 'Physics engine must honor reduced motion preferences');
console.log('[PASS] Interruptible damped-spring physics engine verified');

// 6. Slider ergonomics, Win32 repeat, and Hubs integration
assert(!hotkeys.includes('HOTKEY_DEC_ID, MOD_CONTROL | MOD_NOREPEAT'), 'HOTKEY_DEC_ID should support continuous repeat');
assert(!hotkeys.includes('HOTKEY_INC_ID, MOD_CONTROL | MOD_NOREPEAT'), 'HOTKEY_INC_ID should support continuous repeat');
assert(js.includes('isBracketLeft') && js.includes('isBracketRight'), 'In-app bracket keys repeat handling verified');
assert(js.includes('resetLatencyToZero()'), 'resetLatencyToZero handler present');
assert(js.includes('Math.round(rawTarget / 10) * 10'), 'Fine 10ms granularity implemented for silky drag');
assert(js.includes('if (Math.abs(target) <= 35) target = 0;'), 'Magnetic detent snap at 0ms implemented');
assert(css.includes('.sidebar-sync-slider-col') && css.includes('touch-action: none !important'), 'Slider column must have touch-action: none');
assert(css.includes('.sidebar-sync-slider.latency-slider') && css.includes('touch-action: none !important'), 'Slider must have touch-action: none');
assert(css.includes('pointer-events: none !important'), 'Slider thumb/fill must pass through pointer events to avoid drag interruption');
assert(js.includes("slider.closest('.sidebar-sync-slider-col')"), 'Column clicks must initiate drag');
assert(js.includes('lostpointercapture'), 'lostpointercapture must be handled for robust dragging');
assert(html.includes('id="sidebar-btn-settings"') && html.includes('toggleSettings(event)'), 'Settings button must toggle settings console');
assert(html.includes('id="sidebar-current-source"') && html.includes('openIslandHubs(event)'), 'Source button must open island Hubs tab');
assert(html.includes('id="sidebar-source-icon"') && html.includes('<svg'), 'Sidebar source button must render a valid vector SVG by default');
console.log('[PASS] Sync ergonomics, Win32 repeat, and Hubs integration verified');

console.log('\n>>> ALL DYNAMIC ISLAND SIDEBAR & PHYSICS ASSERTIONS PASSED! <<<');
