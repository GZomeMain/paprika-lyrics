const fs = require('fs');
const path = require('path');
const assert = require('assert');

console.log('=== TEST SUITE: Dynamic Island Corner Icons Geometric Alignment ===');

const htmlPath = path.join(__dirname, '..', 'ui', 'index.html');
const cssPath = path.join(__dirname, '..', 'ui', 'style.css');
const jsPath = path.join(__dirname, '..', 'frontend', 'src', 'legacy-app.js');

const html = fs.readFileSync(htmlPath, 'utf8').replace(/\r\n/g, '\n');
const css = fs.readFileSync(cssPath, 'utf8').replace(/\r\n/g, '\n');
const js = fs.readFileSync(jsPath, 'utf8').replace(/\r\n/g, '\n');

// 1. Check semantic corner classes on top (expand) & bottom (settings) buttons of the Dynamic Island spine
assert(
  html.includes('id="sidebar-btn-expand"') && html.includes('sidebar-corner-top'),
  '#sidebar-btn-expand must include class sidebar-corner-top'
);
assert(
  html.includes('id="sidebar-btn-settings"') && html.includes('sidebar-corner-bottom'),
  '#sidebar-btn-settings must include class sidebar-corner-bottom'
);
console.log('[PASS] HTML markup has semantic corner button classes (sidebar-corner-top & sidebar-corner-bottom)');

// 2. Check concentric capsule corner rules + seamless flattening when expanded
assert(css.includes('.sidebar-corner-top') && css.includes('border-radius: 17px 17px 11px 11px;'), 'Top corner icon must match capsule outer curve');
assert(css.includes('.sidebar-corner-bottom') && css.includes('border-radius: 11px 11px 17px 17px;'), 'Bottom corner icon must match capsule outer curve');
assert(css.includes('.app-sidebar.latency-rail.is-expanded .sidebar-corner-top'), 'Expanded state must relax inner top-left corner radius');
assert(css.includes('.app-sidebar.latency-rail.is-expanded .sidebar-corner-bottom'), 'Expanded state must relax inner bottom-left corner radius');
console.log('[PASS] Capsule end-cap corners align concentrically and relax when expanded');

// 3. Check uniform inner padding and responsive scaling
assert(css.includes('padding: 8px 0;'), 'Spine must have concentric vertical padding');
assert(css.includes('@media (max-height: 580px)') && css.includes('border-radius: 14px 14px 9px 9px;'), '580px media query scales corner radii');
assert(css.includes('@media (max-height: 460px)') && css.includes('border-radius: 12px 12px 8px 8px;'), '460px media query scales corner radii');
console.log('[PASS] Responsive media queries scale concentric radii cleanly');

// 4. Check JS state synchronization for settings button
assert(js.includes("sbGear.classList.toggle('active', open)"), 'openSettings toggles active class on sidebar settings button');
assert(js.includes("sbGear.setAttribute('aria-expanded', open ? 'true' : 'false')"), 'openSettings syncs aria-expanded');
console.log('[PASS] Settings toggle state syncs with sidebar settings button');

console.log('\n>>> ALL DYNAMIC ISLAND CORNER GEOMETRY ASSERTIONS PASSED! <<<');
