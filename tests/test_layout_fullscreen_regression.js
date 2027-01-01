const fs = require('fs');
const path = require('path');
const assert = require('assert');

console.log('=== TEST SUITE: Layout & Fullscreen Transitions State Regression ===\n');

const cssPath = path.join(__dirname, '..', 'ui', 'style.css');
const jsPath = path.join(__dirname, '..', 'frontend', 'src', 'legacy-app.js');

const css = fs.readFileSync(cssPath, 'utf8').replace(/\r\n/g, '\n');
const js = fs.readFileSync(jsPath, 'utf8').replace(/\r\n/g, '\n');

// 1. Check JS applyLayoutState logic
console.log('--- 1. JS applyLayoutState Logic ---');
assert(js.includes('const splitActive = layoutMode === \'split\' && isFullscreen;'),
  'splitActive must be defined as layoutMode === "split" && isFullscreen');
assert(js.includes('document.body.classList.toggle(\'layout-split\', splitActive);'),
  'layout-split must be toggled with splitActive');
assert(js.includes('document.body.classList.toggle(\'layout-compact\', !splitActive);'),
  'layout-compact must be toggled with !splitActive so windowed mode never drops compact track card');
console.log('[PASS] applyLayoutState strictly guarantees layout-compact when not in split-fullscreen');

// 2. Check CSS rules for .track-float resilience
console.log('\n--- 2. CSS Rules for .track-float Display Resilience ---');
assert(css.includes('body.layout-compact .track-float') && css.includes('display: flex;'),
  'body.layout-compact .track-float must be display: flex');
assert(css.includes('body.layout-split.is-fullscreen .track-float') || css.includes('body.layout-split .track-float'),
  'split fullscreen must retire track-float');
console.log('[PASS] CSS ensures track-float is visible in compact/windowed mode and only hidden in split fullscreen');

// 3. Behavioral Simulation
console.log('\n--- 3. Simulation of Disabling Fullscreen while in Split Layout ---');
class MockClassList {
  constructor() {
    this.classes = new Set();
  }
  toggle(cls, force) {
    if (force === undefined) {
      if (this.classes.has(cls)) this.classes.delete(cls);
      else this.classes.add(cls);
    } else if (force) {
      this.classes.add(cls);
    } else {
      this.classes.delete(cls);
    }
  }
  contains(cls) {
    return this.classes.has(cls);
  }
}

const mockBody = { classList: new MockClassList() };

function simulateApplyLayoutState(layoutMode, isFullscreen) {
  mockBody.classList.toggle('is-fullscreen', isFullscreen);
  const splitActive = layoutMode === 'split' && isFullscreen;
  mockBody.classList.toggle('layout-split', splitActive);
  mockBody.classList.toggle('layout-compact', !splitActive);
}

// User enters fullscreen in split layout
simulateApplyLayoutState('split', true);
assert(mockBody.classList.contains('is-fullscreen'), 'Must be fullscreen');
assert(mockBody.classList.contains('layout-split'), 'Must have layout-split');
assert(!mockBody.classList.contains('layout-compact'), 'Must not have layout-compact');
console.log('[PASS] Fullscreen split mode activates layout-split');

// User exits fullscreen while split layout is selected (the reported bug scenario)
simulateApplyLayoutState('split', false);
assert(!mockBody.classList.contains('is-fullscreen'), 'Must not be fullscreen');
assert(!mockBody.classList.contains('layout-split'), 'Must not have layout-split');
assert(mockBody.classList.contains('layout-compact'), 'Must have layout-compact so controls/art stay visible and interactive');
console.log('[PASS] Exiting fullscreen cleanly falls back to layout-compact without stranding the user');

// User toggles layout in windowed mode
simulateApplyLayoutState('compact', false);
assert(mockBody.classList.contains('layout-compact'), 'Must have layout-compact in compact windowed mode');

// User re-enters fullscreen
simulateApplyLayoutState('compact', true);
assert(mockBody.classList.contains('layout-compact'), 'Compact fullscreen retains layout-compact');
assert(!mockBody.classList.contains('layout-split'), 'Compact fullscreen does not have layout-split');

const custCssPath = path.join(__dirname, '..', 'ui', 'customization.css');
const custCss = fs.readFileSync(custCssPath, 'utf8').replace(/\r\n/g, '\n');

// 4. Active-line right-edge overflow headroom & word-group breathing room
console.log('\n--- 4. Active-Line Width Headroom & Word Spacing ---');
const expectedLineMaxWidth = 'max-width: calc((100% - max(4px, 2 * var(--cust-lyrics-active-offset-x, 2px))) / (max(1, var(--cust-lyrics-active-scale, 1.05)) * 1.055));';
assert(css.includes(expectedLineMaxWidth),
  'ui/style.css .line must reserve horizontal headroom for active-line scale * MAX_NORMAL_SCALE (1.055) and activeOffsetX');
assert(custCss.includes(expectedLineMaxWidth),
  'ui/customization.css .line must reserve horizontal headroom and not override back to max-width: 100%');
assert(custCss.includes('#lyrics-container .line .word-group.is-wrapped {\n  max-width: 100%;\n}'),
  'wrapped word-groups must use max-width: 100% inside the already-constrained .line');
assert(css.includes('margin-inline: 0.025em;'),
  '.word-group must include subtle horizontal breathing room for scaled active words');
assert(js.includes("rootStyle.getPropertyValue('--cust-lyrics-active-scale')"),
  'fitLyricLines must read --cust-lyrics-active-scale');
console.log('[PASS] Active-line headroom prevents right-edge clipping and keeps word spacing comfortable');

// 5. Top fade mask keeps #track-float header region completely transparent
console.log('\n--- 5. Top Fade Mask Clearance Above Lyrics ---');
assert(css.includes('transparent var(--lyrics-fade-top),') &&
  css.includes('black calc(var(--lyrics-fade-top) + 36px),'),
  '#lyrics-container mask-image must stay transparent through --lyrics-fade-top and feather below it');
assert(!css.includes('transparent max(0px, calc(var(--lyrics-fade-top) - 28px))'),
  '#lyrics-container mask-image must not start fading above --lyrics-fade-top');
console.log('[PASS] Top fade mask keeps the #track-float header region transparent');

// 6. Emphasis bloom CSS rules (diffuse text-shadow across singing/passed/settling, zero blur filter)
console.log('\n--- 6. Emphasis Bloom Diffuse Halo & Performance Guards ---');
const bloomRuleHeader = '.line.is-active .syllable.singing[data-reveal="bloom"] .syllable-highlight,\n'
  + '.line.is-active .syllable.passed[data-reveal="bloom"] .syllable-highlight,\n'
  + '.line.is-settling .syllable.passed[data-reveal="bloom"] .syllable-highlight';
assert(css.includes(bloomRuleHeader),
  'ui/style.css must scope bloom diffuse halo across singing, passed, and settling for smooth decay');
const bloomIdx = css.indexOf(bloomRuleHeader);
const bloomBlock = css.slice(bloomIdx, css.indexOf('}', bloomIdx) + 1);
assert(!bloomBlock.includes('backdrop-filter') && !bloomBlock.includes('filter: blur'),
  'bloom rule must use pure text-shadow with zero backdrop-filter or filter: blur()');
assert(bloomBlock.includes('--_bloom-extra: max(0, calc((var(--_glow-e) - 0.42) / 0.58));'),
  'bloom extra halo must scale above PASSED_ACTIVE_ENERGY (0.42) so passed bloom words match normal settled brightness');
assert(css.includes('.syllable[data-reveal="bloom"] .syllable-highlight'),
  'ui/style.css must disable mask-image for bloom');
assert(custCss.includes(':not([data-reveal="bloom"])'),
  'ui/customization.css leading_edge_bloom must exclude bloom');
console.log('[PASS] Emphasis bloom diffuse halo and performance guards verified');

// 7. Overlay / Mini Mode Top Clearance & Tall Active Line Clipping Guard
console.log('\n--- 7. Overlay / Mini Mode Top Clearance & Tall Line Guard ---');
const miniContainerIdx = css.indexOf('body.mini #lyrics-container {');
assert(miniContainerIdx !== -1, 'ui/style.css must define body.mini #lyrics-container');
const miniContainerBlock = css.slice(miniContainerIdx, css.indexOf('}', miniContainerIdx) + 1);
assert(miniContainerBlock.includes('--lyrics-fade-top: 12px;'),
  'body.mini #lyrics-container must use compact --lyrics-fade-top: 12px so tall wrapped lines do not lose 84px at the top');
assert(js.includes('const scaleExpandTop = Math.max(0, activeScale - 1) * 0.5 * lineHeight;'),
  'scrollToActiveCluster must account for active-line upward scale expansion');
assert(js.includes('const maxTopTargetY = firstLine.element.offsetTop - safeTop;'),
  'scrollToActiveCluster must compute maxTopTargetY from top edge and safeTop');
assert(js.includes('const rawTargetY = Math.max(0, Math.min(lineCenterY - anchorY, maxTopTargetY));'),
  'scrollToActiveCluster must clamp rawTargetY so row 1 stays below the top fade even when #track-float is hidden');
console.log('[PASS] Overlay/mini mode top clearance prevents clipping of tall wrapped active lyrics');

console.log('\n>>> ALL LAYOUT & FULLSCREEN REGRESSION CHECKS PASSED SUCCESSFULLY! <<<');
