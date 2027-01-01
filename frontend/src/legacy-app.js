// Synchronized strictly with config.py DEFAULT_LATENCY_MS
const DEFAULT_LATENCY_MS = 800;

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

let isPlaying = false;
let renderLoopActive = false;
let playheadMs = 0;
// The position the WIPE is painted from. While playing it only ever moves
// forward: a soft correction that lands behind the fade, or a stale player
// number that slips through, must not re-sweep letters already sung. A real
// backward move arrives as a glide/snap (see window.syncPlayhead): a snap resets
// it outright, and a glide — a move the user made in the player, whose whole
// travel is meant to be seen — carries it in either direction until it lands.
let renderMs = 0;
let latencyOffsetMs = DEFAULT_LATENCY_MS;
let currentTrackOffsetIsDefault = true;
let lastTick = performance.now();
let lyrics = [];
let lyricDom = [];
let currentTrackKey = "";

const _paprikaMods = (typeof window !== 'undefined' && window.__paprikaModules) ? window.__paprikaModules : null;
const _playbackClock = _paprikaMods && typeof _paprikaMods.createPlaybackClock === 'function'
  ? _paprikaMods.createPlaybackClock({ now: () => performance.now() })
  : null;
let targetDriftMs = 0;

// A seek the bridge measured and asked the UI to travel to (see syncPlayhead):
let glideUntilMs = 0;

function syncGlideInFlight() {
  if (!_playbackClock) return glideUntilMs > 0 && performance.now() < glideUntilMs;
  _playbackClock.glideUntilMs = glideUntilMs;
  return _playbackClock.isGlideInFlight();
}

// Wall-clock anchored playhead (delegates to frontend/src/playback-clock.js).
let anchorPosMs = 0;
let anchorWallMs = 0;

const MAX_GAP_BRIDGE_MS = 700;

function predictedPlayhead() {
  if (!_playbackClock) return anchorPosMs + (performance.now() - anchorWallMs) + targetDriftMs;
  _playbackClock.anchorPosMs = anchorPosMs;
  _playbackClock.anchorWallMs = anchorWallMs;
  _playbackClock.targetDriftMs = targetDriftMs;
  return _playbackClock.predictedPlayhead();
}

// A soft report that is behind the wipe by more than this is not drift the eye
// can follow — it is a parked or stale player number (the bridge labels it
// 'hold'; see window.syncPlayhead). Absorbing a large backward report in full
// rewound the wipe over letters it had already sung, which is the "lyrics loop
// on a few letters" report. Only this much of a backward soft report is taken.
const SOFT_BACK_MAX_MS = 90;
// There is deliberately no "the source has gone quiet, so park the lyrics" guard
// here. There was one: 12s with nothing but holds froze the wipe at its last
// position, on the theory that a silent source must not run the lyrics off the
// end of the song. In practice a held projection is not silence at all — it is
// the bridge still reporting while the player has not refreshed its timeline,
// which is routine for a browser — so the freeze landed mid-song and only a
// play/pause edge (which re-anchors) brought the lyrics back: the "the lyrics
// are basically paused, and pausing/unpausing fixes it" report. Running on this
// side's own 1x clock is what the bridge's 'hold' mode is documented to expect,
// and a track's own length bounds it.

// Motion style + chorus detection state live up here because syncSettingsPanel()
// runs at boot, before the variant engine further down is initialized.
const MOTION_STYLES = ['auto', 'subtle', 'lively', 'wild'];
let motionStyle = 'auto';
let chorusCount = 0;

// =========================================================
// Persistent settings (single helpers)
// =========================================================
const Settings = {
  get(key, fallback) {
    try {
      const v = localStorage.getItem('sl_' + key);
      return v === null ? fallback : v;
    } catch (e) { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem('sl_' + key, value); } catch (e) {}
  },
  remove(key) {
    try { localStorage.removeItem('sl_' + key); } catch (e) {}
  }
};

// =========================================================
// Global hotkey binding state
// Ctrl+[ / Ctrl+] are registered system-wide by the Python host AND handled
// below in-window. RegisterHotKey does not consume the keystroke, so when the
// overlay was focused both fired and every nudge applied twice. The host now
// reports which shortcuts actually bound; when the global sync hotkey is live
// we leave the keys to it, and only fall back to in-window handling when the
// registration failed (another app owns the shortcut).
// =========================================================
let globalHotkeysBound = false;

function refreshHotkeyBinding() {
  const api = window.pywebview && window.pywebview.api;
  if (!api || !api.get_hotkey_binding) return;
  Promise.resolve(api.get_hotkey_binding())
    .then((binding) => { globalHotkeysBound = !!(binding && binding.sync); })
    .catch(() => {});
}
refreshHotkeyBinding();
window.addEventListener('pywebviewready', refreshHotkeyBinding);
// Safety net for the rare case where the bridge injects late.
setTimeout(refreshHotkeyBinding, 1200);

// =========================================================
// View cross-fade
// A track change used to hard-replace the whole lyric tree behind a spinner.
// The old view now fades out and the new one fades in, so a song change reads
// as a transition instead of a flash.
// =========================================================
const VIEW_FADE_MS = 260;
let viewFadeTimer = null;
let viewFadeSafety = null;

function cancelViewFade() {
  if (viewFadeTimer) {
    clearTimeout(viewFadeTimer);
    viewFadeTimer = null;
  }
  if (viewFadeSafety) {
    clearTimeout(viewFadeSafety);
    viewFadeSafety = null;
  }
}

function setViewOpacity(value) {
  if (container) container.style.opacity = value;
}

function fadeOutView(onHidden) {
  cancelViewFade();
  setViewOpacity('0');
  viewFadeTimer = setTimeout(() => {
    viewFadeTimer = null;
    onHidden();
  }, VIEW_FADE_MS);
}

function fadeInView() {
  // Cancels a pending fade-out so a fast (cached) swap can never be wiped by it.
  cancelViewFade();
  setViewOpacity('0');
  if (!container) return;
  requestAnimationFrame(() => requestAnimationFrame(() => setViewOpacity('1')));
  // Safety net: an un-composited webview can throttle rAF, which would leave the
  // lyrics stuck at opacity 0. Force the end state either way.
  viewFadeSafety = setTimeout(() => {
    viewFadeSafety = null;
    setViewOpacity('1');
  }, 140);
}

// =========================================================
// Apple-Style Damped Spring Physics Solver
// =========================================================
let currentScrollY = 0;
let targetScrollY = 0;
let scrollVelocity = 0;
const SPRING_K = 105; // Stiffness (springy default, zeta ~0.95)
const SPRING_D = 19.45; // Damping
const SPRING_M = 1.0; // Mass
const lyricSpringEngine = (typeof window !== 'undefined' && window.__paprikaModules &&
  typeof window.__paprikaModules.createLyricSpringEngine === 'function')
  ? window.__paprikaModules.createLyricSpringEngine()
  : null;
const lineCascadeEngine = (typeof window !== 'undefined' && window.__paprikaModules &&
  typeof window.__paprikaModules.createLineCascadeEngine === 'function')
  ? window.__paprikaModules.createLineCascadeEngine()
  : null;
const computeCharWaveBumpFn = (typeof window !== 'undefined' && window.__paprikaModules &&
  typeof window.__paprikaModules.computeCharWaveBump === 'function')
  ? window.__paprikaModules.computeCharWaveBump
  : null;
const computeCharHoldTransformFn = (typeof window !== 'undefined' && window.__paprikaModules &&
  typeof window.__paprikaModules.computeCharHoldTransform === 'function')
  ? window.__paprikaModules.computeCharHoldTransform
  : null;
const pickHoldEffectFn = (typeof window !== 'undefined' && window.__paprikaModules &&
  typeof window.__paprikaModules.pickHoldEffect === 'function')
  ? window.__paprikaModules.pickHoldEffect
  : null;
const computeSustainWeightFn = (typeof window !== 'undefined' && window.__paprikaModules &&
  typeof window.__paprikaModules.computeSustainWeight === 'function')
  ? window.__paprikaModules.computeSustainWeight
  : null;
const pickWordRevealModeFn = (typeof window !== 'undefined' && window.__paprikaModules &&
  typeof window.__paprikaModules.pickWordRevealMode === 'function')
  ? window.__paprikaModules.pickWordRevealMode
  : null;
const computeWordPopOpacityFn = (typeof window !== 'undefined' && window.__paprikaModules &&
  typeof window.__paprikaModules.computeWordPopOpacity === 'function')
  ? window.__paprikaModules.computeWordPopOpacity
  : null;
const computeWordBloomOpacityFn = (typeof window !== 'undefined' && window.__paprikaModules &&
  typeof window.__paprikaModules.computeWordBloomOpacity === 'function')
  ? window.__paprikaModules.computeWordBloomOpacity
  : null;
const computeLetterRevealProgressFn = (typeof window !== 'undefined' && window.__paprikaModules &&
  typeof window.__paprikaModules.computeLetterRevealProgress === 'function')
  ? window.__paprikaModules.computeLetterRevealProgress
  : null;
const computeLetterRevealLiftFn = (typeof window !== 'undefined' && window.__paprikaModules &&
  typeof window.__paprikaModules.computeLetterRevealLift === 'function')
  ? window.__paprikaModules.computeLetterRevealLift
  : null;
const applyLegacySyllableMotionFn = (typeof window !== 'undefined' && window.__paprikaModules &&
  typeof window.__paprikaModules.applyLegacySyllableMotion === 'function')
  ? window.__paprikaModules.applyLegacySyllableMotion
  : null;
const clearLegacySyllableTransformsFn = (typeof window !== 'undefined' && window.__paprikaModules &&
  typeof window.__paprikaModules.clearLegacySyllableTransforms === 'function')
  ? window.__paprikaModules.clearLegacySyllableTransforms
  : null;

let activeLineIdx = -1;
let activeScrollLineIdx = -1;
let lastActiveSig = "";
let lastWrittenScrollTop = -1;
let lastWrittenScrollLeft = -1;
let cachedIntroDotsEl = null;
let cachedIntroDotsDisplay = '';
let userScrolledRecently = false;
let userScrollTimer = null;
let lastDisplayedSecond = -1;
let lastRenderEnd = 0;
let latencySaveTimer = null;

// Auto latency (opt-in). Declared up here with the other state that
// syncSettingsPanel() reads at boot: the panel runs before the settings
// functions further down are reached, so this must not live below them (the
// same reason motionStyle sits above the variant engine).
let autoLatency = Settings.get('autoLatency', 'off');
let lastAutoLatencyMs = 0;
// Built-in starting offset for fresh tracks (host DEFAULT/UNCACHED baseline).
// On by default so existing installs behave exactly as before; turning it off
// opens fresh tracks at true 0ms unless auto latency fires or the user nudges.
// Saved per-track nudges always win either way.
let useDefaultLatency = Settings.get('useDefaultLatency', 'off') === 'on';
// The track an auto offset opened on. A later Ctrl+[/] nudge on that same track
// is the residual error of the auto estimate for this player, so it teaches the
// per-player bias (see window.adjustLatency). Cleared on every load.
let lastAutoTrackKey = "";
// Wall-clock stamp of the track change whose lyrics are still being fetched.
// showLoading sets it; loadLyrics consumes it.
let lyricLoadStartedAt = 0;
// Below the floor the number is fetch jitter, not lateness; above the ceiling it
// is a stall or a cold cache that says nothing about sync, and compensating for
// it would park the lyrics seconds off.
const AUTO_LATENCY_MIN_MS = 100;
const AUTO_LATENCY_MAX_MS = 8000;

const container = document.getElementById('lyrics-container');
// One play glyph per mode, each with its own transport row: the card's on-art
// row and the split panel's art row.
const playBtns = [
  document.getElementById('art-tp-play'),
  document.getElementById('side-tp-play'),
].filter(Boolean);
// NOTE: the old #latency-bar / #latency-label elements were removed from the
// DOM when the latency rail and settings page replaced them; the guarded
// lookups that used to sit here went with them.

// =========================================================
// Font selection (configurable, no CSS editing required)
// One table per job: the id is what gets stored, the label is what the settings
// row shows, and the stack is what the stylesheet is handed — so choosing a
// different face, or adding one, is a single entry. Beyond the two families the
// stylesheet downloads, everything listed is a face Windows and macOS already
// ship, so a machine that is offline still renders something deliberate.
// =========================================================
const LYRIC_FONTS = [
  // The sans stack is the default: readable at every tempo, with real
  // multi-script glyph coverage.
  { id: 'apple', label: 'System', weight: '700',
    stack: "-apple-system, BlinkMacSystemFont, 'Segoe UI Variable Display', 'Segoe UI', 'PingFang SC', 'Hiragino Sans', 'Microsoft YaHei UI', 'Yu Gothic UI', 'Noto Sans CJK SC', 'Noto Sans CJK JP', system-ui, sans-serif" },
  // A sung line in a serif is a different mood entirely, and the sweep distances
  // are remeasured on every change, so nothing about the motion is hard-coded.
  { id: 'serif', label: 'Serif', weight: '700',
    stack: "Georgia, Cambria, 'Times New Roman', 'Songti SC', 'Source Han Serif SC', 'Yu Mincho', Times, serif" },
  { id: 'rounded', label: 'Rounded', weight: '700',
    stack: "'Trebuchet MS', 'Segoe UI', 'PingFang SC', 'Hiragino Sans', 'Microsoft YaHei UI', 'Yu Gothic UI', 'Noto Sans CJK SC', 'Noto Sans CJK JP', Verdana, system-ui, sans-serif" },
  // Barriecito is naturally thick at weight 400, and its CJK/Cyrillic/Arabic
  // fall back to a mismatched system font mid-line — the option, not the default.
  { id: 'barriecito', label: 'Barriecito', weight: '400',
    stack: "'Barriecito', 'PingFang SC', 'Hiragino Sans', 'Microsoft YaHei UI', 'Yu Gothic UI', 'Noto Sans CJK SC', 'Noto Sans CJK JP', cursive, sans-serif" },
];
const UI_FONTS = [
  { id: 'inter', label: 'Inter',
    stack: "'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI Variable Display', 'Segoe UI', 'PingFang SC', 'Hiragino Sans', 'Microsoft YaHei UI', 'Yu Gothic UI', 'Noto Sans CJK SC', 'Noto Sans CJK JP', system-ui, sans-serif" },
  { id: 'system', label: 'System',
    stack: "-apple-system, BlinkMacSystemFont, 'Segoe UI Variable Display', 'Segoe UI', 'PingFang SC', 'Hiragino Sans', 'Microsoft YaHei UI', 'Yu Gothic UI', 'Noto Sans CJK SC', 'Noto Sans CJK JP', system-ui, sans-serif" },
  { id: 'serif', label: 'Serif',
    stack: "Georgia, Cambria, 'Times New Roman', 'Songti SC', 'Source Han Serif SC', 'Yu Mincho', Times, serif" },
  { id: 'mono', label: 'Mono',
    stack: "'Cascadia Mono', Consolas, 'SF Mono', ui-monospace, 'Microsoft YaHei UI', monospace" },
];

function fontById(table, id, fallback) {
  return table.find((f) => f.id === id) || table.find((f) => f.id === fallback) || table[0];
}

// =========================================================
// Fonts (Settings -> Fonts)
//
// One list of faces, and the faces live in a folder on disk that the host owns
// (core/font_library.py) — not as base64 blobs inside this window's settings
// store. That store is quotad per origin and a font is megabytes, which is why
// the version that kept them here had to cap imports at eight files and could
// lose a large one silently by the next launch. A folder has no cap, so the list
// is simply what is in it; each face's bytes are fetched once, registered with
// the FontFace API for as long as the window is open, and never persisted here.
//
// A FACE is the unit, not a table. The lyric and interface tables are separate
// (they need their own ids and weights), so one imported file is registered into
// both and shows as one row — and the stock 'System' face, which is two ids in
// two tables with one stack, is one row rather than two identical ones.
// =========================================================
const BUILTIN_FACES = [
  { id: 'system', label: 'System', lyricId: 'apple', uiId: 'system' },
  { id: 'serif', label: 'Serif', lyricId: 'serif', uiId: 'serif' },
  { id: 'rounded', label: 'Rounded', lyricId: 'rounded' },
  { id: 'barriecito', label: 'Barriecito', lyricId: 'barriecito' },
  { id: 'mono', label: 'Mono', uiId: 'mono' },
  { id: 'inter', label: 'Inter', uiId: 'inter' },
];
const DEFAULT_LYRIC_FACE = 'system';
const DEFAULT_UI_FACE = 'inter';

let fontLibrary = null;        // the host's last snapshot; null before the first reply
let fontsReady = false;        // whether the folder has been read at all yet
let fontBusy = false;
let fontStatusText = "";
let fontRemoveArmed = "";
let fontListSig = "";          // what the list currently shows, so a sync that
                               // changes nothing does not rebuild it
const fontFaceState = new Map();     // family id -> 'ready' | 'failed'
const fontFacePromises = new Map();  // family id -> in-flight registration

function fontBridge(name, ...args) {
  const api = window.pywebview && window.pywebview.api;
  if (!api || typeof api[name] !== 'function') return Promise.resolve(null);
  try { return Promise.resolve(api[name](...args)); }
  catch (err) { return Promise.reject(err); }
}

function customStackFor(id) {
  return `'${String(id).replace(/'/g, "")}', 'Segoe UI', 'PingFang SC', 'Hiragino Sans', 'Microsoft YaHei UI', 'Yu Gothic UI', 'Noto Sans CJK SC', 'Noto Sans CJK JP', system-ui, sans-serif`;
}

function fontEntries() {
  return (fontLibrary && Array.isArray(fontLibrary.entries) ? fontLibrary.entries : []);
}

// A face's own name: what its file calls the family, plus what the file says it is
// beyond that. Only the family travels for a plain regular face, because "Georgia
// Regular" is noise — but Georgia's bold, italic and bold-italic files all report
// the family "Georgia" too, and without the rest of the name the list shows the
// same row four times with only the file name underneath to tell them apart.
function faceDisplayName(entry) {
  const family = String((entry && (entry.label || entry.family || entry.name)) || "");
  const sub = String((entry && entry.subfamily) || "").trim();
  if (!sub) return family;
  const lowered = sub.toLowerCase();
  if (lowered === "regular" || lowered === "normal" || lowered === "book") return family;
  if (lowered === family.toLowerCase()) return family;
  return family ? family + " " + sub : sub;
}

let systemFontsList = [];
let systemFontsLoaded = false;
const FONT_SYS_PREFIX = 'sys:';

function isSystemFontId(id) {
  return typeof id === 'string' && id.startsWith(FONT_SYS_PREFIX);
}

function makeSystemFace(family) {
  const clean = String(family || '').trim();
  return {
    id: FONT_SYS_PREFIX + clean,
    label: clean,
    builtin: true,
    system: true,
    lyricId: FONT_SYS_PREFIX + clean,
    uiId: FONT_SYS_PREFIX + clean,
    weight: 400,
    stack: customStackFor(clean),
    roles: { lyrics: true, interface: true, secondary: true },
  };
}

// Every face the overlay can draw in: the stock ones, then imports, then system fonts.
function fontCatalog() {
  const faces = BUILTIN_FACES.map((face) => ({
    id: face.id, label: face.label, builtin: true,
    lyricId: face.lyricId, uiId: face.uiId,
    roles: { lyrics: !!face.lyricId, interface: !!face.uiId, secondary: true },
  }));
  for (const entry of fontEntries()) {
    const id = entry.id || entry.file || entry.name;
    if (!id) continue;
    faces.push({ id, label: faceDisplayName(entry), builtin: false,
                 file: entry.file, entry,
                 roles: { lyrics: true, interface: true, secondary: true } });
  }
  for (const family of systemFontsList) {
    faces.push(makeSystemFace(family));
  }
  return faces;
}

function faceById(id) {
  if (!id) return null;
  const found = fontCatalog().find((f) => f.id === id);
  if (found) return found;
  if (isSystemFontId(id)) return makeSystemFace(id.slice(FONT_SYS_PREFIX.length));
  return null;
}

function fontEntry(id) {
  return fontEntries().find((e) => (e.id || e.file || e.name) === id) || null;
}

// The stack a face is drawn with for one job. Built-ins come from the tables
// (they are also what the rest of the overlay reads), imports/system from their own family,
// with a real face after them so a font missing a glyph still reads.
function faceStack(face, role) {
  if (!face) return '';
  if (face.system && face.stack) return face.stack;
  if (!face.builtin) return customStackFor(face.id);
  const tableId = role === 'lyrics' ? face.lyricId : face.uiId;
  const table = role === 'lyrics' ? LYRIC_FONTS : UI_FONTS;
  const found = table.find((f) => f.id === tableId);
  return found ? found.stack : '';
}

// Fetches and registers one folder font. Accepts both data: URLs and
// https://paprika.localhost/fonts/... URLs served by the Rust host.
function ensureFontFace(id) {
  if (isSystemFontId(id)) return Promise.resolve(true);
  if (fontFaceState.get(id) === 'ready') return Promise.resolve(true);
  const pending = fontFacePromises.get(id);
  if (pending) return pending;
  const entry = fontEntry(id);
  if (!entry) return Promise.resolve(false);
  const promise = fontBridge('font_data', entry.file).then((fontUrl) => {
    const src = String(fontUrl || entry.url || '');
    if (!src || !(src.startsWith('data:') || src.startsWith('https://') || src.startsWith('http://') || src.startsWith('/'))) {
      throw new Error('no font data');
    }
    const weight = String(entry.weight || 400);
    const face = new FontFace(id, `url("${src}")`,
      { weight, style: entry.style === 'italic' ? 'italic' : 'normal' });
    return face.load().then(() => {
      document.fonts.add(face);
      if (!LYRIC_FONTS.some((f) => f.id === id)) {
        LYRIC_FONTS.push({ id, label: faceDisplayName(entry), weight,
                           stack: customStackFor(id), custom: true });
      }
      if (!UI_FONTS.some((f) => f.id === id)) {
        UI_FONTS.push({ id, label: faceDisplayName(entry),
                        stack: customStackFor(id), custom: true });
      }
      fontFaceState.set(id, 'ready');
      return true;
    });
  }).catch(() => {
    fontFacePromises.delete(id);
    fontFaceState.set(id, 'failed');
    return false;
  });
  fontFacePromises.set(id, promise);
  return promise;
}

// Drops a face from the tables and the document, so the family a removed file
// had been registered under cannot keep answering after its bytes are gone.
function unregisterFace(id) {
  for (const table of [LYRIC_FONTS, UI_FONTS]) {
    const i = table.findIndex((f) => f.id === id);
    if (i >= 0) table.splice(i, 1);
  }
  try {
    for (const face of document.fonts) {
      if (face && face.family === id) document.fonts.delete(face);
    }
  } catch (e) {}
  fontFaceState.delete(id);
  fontFacePromises.delete(id);
}

function setFontStatus(text) {
  fontStatusText = text || "";
  const el = document.getElementById('qp-font-status');
  if (el && el.textContent !== fontStatusText) el.textContent = fontStatusText;
  // The list header is part of the same sentence ("3 fonts in your folder"), so
  // a new status and a stale header must not be able to sit together.
  renderFontPanel();
}

function applyFontSnapshot(snapshot, status) {
  if (!snapshot || typeof snapshot !== 'object') return;
  fontLibrary = snapshot;
  if (status) fontStatusText = status;
  fontListSig = "";      // the folder changed: the next render rebuilds for real
  renderFontPanel();
}

function refreshSystemFonts() {
  if (systemFontsLoaded) return Promise.resolve(systemFontsList);
  return fontBridge('font_system_list')
    .then((res) => {
      if (res && Array.isArray(res.fonts)) {
        systemFontsList = res.fonts.filter((f) => typeof f === 'string' && f.trim().length > 0);
        systemFontsLoaded = true;
      }
    })
    .catch(() => {})
    .then(() => {
      fontListSig = "";
      renderFontPanel();
      return systemFontsList;
    });
}

// Reads the folder + system fonts. A missing bridge (this page opened in a plain browser) is not
// an error: the sheet then shows the stock faces and the import rows say so.
function refreshFonts() {
  return fontBridge('font_list')
    .then((snapshot) => { applyFontSnapshot(snapshot, ""); })
    .catch(() => {})
    .then(() => refreshSystemFonts())
    .then(() => { fontsReady = true; renderFontPanel(); });
}

// A one-time handover of the fonts the previous version kept as data URLs inside
// this window's settings, so "my imported font is gone" is not the experience of
// updating. The old key is cleared only once the host confirms it wrote them.
function adoptLegacyFonts() {
  let raw = null;
  try { raw = Settings.get('customFonts', null); } catch (e) { raw = null; }
  if (!raw) return Promise.resolve();
  let parsed = [];
  try { parsed = JSON.parse(raw) || []; } catch (e) { parsed = []; }
  const entries = (Array.isArray(parsed) ? parsed : [])
    .filter((f) => f && typeof f.dataUrl === 'string' && f.dataUrl.indexOf('data:') === 0)
    .map((f) => ({ name: String(f.label || f.id || 'font'),
                   legacyId: String(f.id || ''),
                   dataUrl: f.dataUrl }));
  if (!entries.length) { Settings.remove('customFonts'); return Promise.resolve(); }
  return fontBridge('font_adopt', entries).then((snapshot) => {
    if (!snapshot) return;          // no host: leave the old key where it is
    Settings.remove('customFonts');
    applyFontSnapshot(snapshot, snapshot.status);
  }).catch(() => {});
}

// One mutation path, so busy state, the returned snapshot and the status line
// are handled in exactly one place.
function fontRun(name, args, busyLabel) {
  if (fontBusy) return Promise.resolve();
  fontBusy = true;
  fontListSig = "";
  renderFontPanel();
  if (busyLabel) setFontStatus(busyLabel);
  return fontBridge(name, ...args)
    .then((snapshot) => {
      applyFontSnapshot(snapshot, snapshot && snapshot.status);
      return snapshot;
    })
    .catch((err) => {
      setFontStatus('That did not work: ' + (err && err.message ? err.message : err));
      throw err;
    })
    .finally(() => {
      fontBusy = false;
      renderFontPanel();
    });
}

function importFonts() {
  // The native picker blocks until the user chooses; the row says so rather than
  // looking frozen.
  return fontRun('font_import', [], 'Waiting for the file picker…');
}

function revealFonts() {
  fontBridge('font_reveal', "").catch(() => {});
}

// Heal / Damage feedback helper for confirmed/valid vs rejected/invalid actions.
function flashOptionFeedback(el, kind) {
  if (!el) return;
  const host = el.closest
    ? (el.closest('.sp-slider-card, .qp-row, .spicy-key-card, .sp-sync-dock, .sp-credits-card') || el)
    : el;
  const cls = kind === 'damage' ? 'fx-damage' : 'fx-heal';
  host.classList.remove('fx-heal', 'fx-damage');
  void host.offsetWidth;
  host.classList.add(cls);
  clearTimeout(host._fxTimer);
  host._fxTimer = setTimeout(() => host.classList.remove(cls), kind === 'damage' ? 520 : 860);
}
window.flashOptionFeedback = flashOptionFeedback;

// Applies a face to one job, registering its bytes first when it is an import.
function chooseFace(face, role) {
  if (!face) return Promise.resolve();
  const apply = role === 'lyrics' ? applyFont : (role === 'secondary' ? applySecondaryFont : applyUiFont);
  const rowId = role === 'lyrics' ? 'qp-font-dd-lyrics' : (role === 'secondary' ? 'qp-font-dd-secondary' : 'qp-font-dd-interface');
  const row = document.getElementById(rowId);
  if (face.id === 'inherit' || face.builtin || fontFaceState.get(face.id) === 'ready') {
    apply(face.id);
    flashOptionFeedback(row, 'heal');
    return Promise.resolve();
  }
  return ensureFontFace(face.id).then((ok) => {
    if (ok) {
      apply(face.id);
      flashOptionFeedback(row, 'heal');
    } else {
      setFontStatus('Could not load ' + face.label + ' — unreadable font.');
      flashOptionFeedback(row, 'damage');
    }
  });
}

function removeFace(face) {
  if (!face || face.builtin) return Promise.resolve();
  // Two-step confirm instead of a modal: the sheet is already a full-window
  // dialog and a native confirm() inside the webview would freeze it.
  if (fontRemoveArmed !== face.id) {
    fontRemoveArmed = face.id;
    renderFontPanel();
    setFontStatus('Click Remove again to move '
      + ((face.entry && face.entry.name) || face.label) + ' to the font folder’s .trash.');
    return Promise.resolve();
  }
  fontRemoveArmed = "";
  const id = face.id;
  return fontRun('font_remove', [face.file]).then(() => {
    unregisterFace(id);
    // Whatever was drawing with it falls back to a stock face rather than keeping
    // a family whose bytes are gone.
    if (lyricFontName === id) applyFont(DEFAULT_LYRIC_FACE);
    if (uiFontName === id) applyUiFont(DEFAULT_UI_FACE);
    if (secondaryFontName === id) applySecondaryFont('inherit');
    renderFontPanel();
  });
}

function formatFontSize(bytes) {
  const kb = Math.max(1, Math.round((Number(bytes) || 0) / 1024));
  return kb >= 1024 ? (kb / 1024).toFixed(1) + ' MB' : kb + ' KB';
}

// Draws the face's own name in the face itself, once its bytes are here. The
// preview IS the choice: a font list that cannot show you the font is a list of
// file names. A file that will not load says so on its row instead of quietly
// standing in for a face it is not.
function applyFacePreview(face, nameEl, subEl) {
  const stack = faceStack(face, 'lyrics') || faceStack(face, 'interface');
  if (face.builtin) {
    nameEl.style.fontFamily = stack;
    return;
  }
  const failed = () => {
    nameEl.classList.add('is-unreadable');
    subEl.textContent = 'Could not be read as a font';
  };
  const state = fontFaceState.get(face.id);
  if (state === 'failed') { failed(); return; }
  if (state === 'ready') {
    nameEl.style.fontFamily = stack;
    return;
  }
  // Only load custom font data URLs into document.fonts when actively selected;
  // avoids preloading megabyte-scale data URLs for every unused preview row.
  const isSelected = face.id === lyricFontName || face.id === uiFontName;
  if (!isSelected) return;
  ensureFontFace(face.id).then((ok) => {
    if (!ok) { failed(); return; }
    nameEl.style.fontFamily = stack;
  });
}

function closeAllFontDropdowns(restoreFocusTo) {
  document.querySelectorAll('.font-dd-menu').forEach((m) => {
    if (!m.hidden) {
      m.hidden = true;
      const trig = m.previousElementSibling;
      if (trig) {
        trig.classList.remove('active');
        trig.setAttribute('aria-expanded', 'false');
        if (restoreFocusTo === m) trig.focus();
      }
    }
  });
}

if (!window._fontDdGlobalBound) {
  window._fontDdGlobalBound = true;
  window.addEventListener('click', () => closeAllFontDropdowns());
}

function buildFontDropdown(mount, role) {
  if (!mount) return;
  const activeId = role === 'lyrics' ? lyricFontName : (role === 'secondary' ? secondaryFontName : uiFontName);
  const baseFaces = fontCatalog().filter((f) => f.roles[role]);
  const faces = role === 'secondary'
    ? [{ id: 'inherit', label: 'Match Lyrics', builtin: true, inherit: true, roles: { secondary: true } }, ...baseFaces]
    : baseFaces;
  const activeFace = faces.find((f) => f.id === activeId) || faces[0];
  const prevMenu = mount.querySelector('.font-dd-menu');
  const wasOpen = prevMenu && !prevMenu.hidden;

  mount.replaceChildren();

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'font-dd-trigger' + (wasOpen ? ' active' : '');
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', wasOpen ? 'true' : 'false');
  trigger.setAttribute('aria-label', (role === 'lyrics' ? 'Lyrics font: ' : 'Interface font: ') + (activeFace ? activeFace.label : ''));
  trigger.disabled = fontBusy;

  const val = document.createElement('span');
  val.className = 'font-dd-value';
  val.textContent = activeFace ? activeFace.label : (role === 'lyrics' ? 'System' : 'Inter');
  if (activeFace) {
    const stack = faceStack(activeFace, role);
    if (activeFace.builtin || fontFaceState.get(activeFace.id) === 'ready') {
      if (stack) val.style.fontFamily = stack;
    } else {
      ensureFontFace(activeFace.id).then((ok) => {
        if (ok && stack) val.style.fontFamily = stack;
      });
    }
  }

  const chevron = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  chevron.setAttribute('class', 'font-dd-chevron');
  chevron.setAttribute('viewBox', '0 0 24 24');
  chevron.setAttribute('fill', 'none');
  chevron.setAttribute('stroke', 'currentColor');
  chevron.setAttribute('stroke-width', '2.2');
  chevron.setAttribute('stroke-linecap', 'round');
  chevron.setAttribute('stroke-linejoin', 'round');
  chevron.innerHTML = '<polyline points="6 9 12 15 18 9"></polyline>';

  trigger.appendChild(val);
  trigger.appendChild(chevron);

  const menu = document.createElement('div');
  menu.className = 'font-dd-menu';
  menu.setAttribute('role', 'listbox');
  menu.hidden = !wasOpen;

  const builtins = faces.filter((f) => f.builtin && !f.system);
  const imports = faces.filter((f) => !f.builtin);
  const systems = faces.filter((f) => f.system);
  const optEls = [];

  let activeFilter = mount._fontFilter || 'all';
  let searchQuery = mount._fontSearch || '';
  let currentPage = mount._fontPage || 0;
  const SYSTEM_PAGE_SIZE = 50;

  const controls = document.createElement('div');
  controls.className = 'font-dd-controls';
  controls.addEventListener('click', (e) => e.stopPropagation());

  const searchInput = document.createElement('input');
  searchInput.type = 'text';
  searchInput.className = 'font-dd-search';
  searchInput.placeholder = systems.length
    ? `Search ${builtins.length + imports.length + systems.length} fonts…`
    : 'Search fonts…';
  searchInput.value = searchQuery;
  searchInput.setAttribute('aria-label', 'Search fonts');
  controls.appendChild(searchInput);

  const pillsBar = document.createElement('div');
  pillsBar.className = 'font-dd-pills';
  const pillDefs = [
    { key: 'all', label: 'All' },
    { key: 'builtin', label: 'Built-in' },
    { key: 'imported', label: `Custom${imports.length ? ' (' + imports.length + ')' : ''}` },
    { key: 'system', label: `System${systems.length ? ' (' + systems.length + ')' : ''}` },
  ];
  const pillBtns = [];
  pillDefs.forEach((pd) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'font-dd-pill' + (activeFilter === pd.key ? ' active' : '');
    btn.textContent = pd.label;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      activeFilter = pd.key;
      mount._fontFilter = activeFilter;
      currentPage = 0;
      mount._fontPage = 0;
      pillBtns.forEach((b) => b.classList.toggle('active', b === btn));
      renderFilteredList();
      listWrap.scrollTop = 0;
    });
    pillBtns.push(btn);
    pillsBar.appendChild(btn);
  });
  controls.appendChild(pillsBar);

  const listWrap = document.createElement('div');
  listWrap.className = 'font-dd-list';

  // Dedicated sticky pager separated from the font rows to prevent misclicks.
  const pager = document.createElement('div');
  pager.className = 'font-dd-pager';
  pager.hidden = true;
  pager.addEventListener('click', (e) => e.stopPropagation());
  pager.addEventListener('mousedown', (e) => e.stopPropagation());

  const prevBtn = document.createElement('button');
  prevBtn.type = 'button';
  prevBtn.className = 'font-dd-page-btn';
  prevBtn.textContent = '‹ Prev';
  prevBtn.setAttribute('aria-label', 'Previous page of system fonts');

  const pageInfo = document.createElement('span');
  pageInfo.className = 'font-dd-page-info';

  const nextBtn = document.createElement('button');
  nextBtn.type = 'button';
  nextBtn.className = 'font-dd-page-btn';
  nextBtn.textContent = 'Next ›';
  nextBtn.setAttribute('aria-label', 'Next page of system fonts');

  pager.appendChild(prevBtn);
  pager.appendChild(pageInfo);
  pager.appendChild(nextBtn);

  menu.appendChild(controls);
  menu.appendChild(listWrap);
  menu.appendChild(pager);

  const previewStrip = document.getElementById('qp-font-preview-strip');
  let prevStripFamily = '';

  const renderGroup = (labelText, list) => {
    if (!list.length) return;
    const gl = document.createElement('div');
    gl.className = 'font-dd-group-label';
    gl.textContent = labelText;
    listWrap.appendChild(gl);
    list.forEach((face) => {
      const selected = face.id === activeId;
      const opt = document.createElement('div');
      opt.className = 'font-dd-opt' + (selected ? ' selected' : '');
      opt.setAttribute('role', 'option');
      opt.setAttribute('aria-selected', selected ? 'true' : 'false');
      opt.dataset.face = face.id;

      const main = document.createElement('div');
      main.className = 'font-dd-opt-main';

      const name = document.createElement('span');
      name.className = 'font-dd-opt-name';
      name.textContent = face.label;
      const stack = faceStack(face, role);
      if ((face.builtin || fontFaceState.get(face.id) === 'ready') && stack) {
        name.style.fontFamily = stack;
      } else if (fontFaceState.get(face.id) === 'failed') {
        name.classList.add('is-unreadable');
      }
      main.appendChild(name);

      if (!face.builtin) {
        const meta = document.createElement('span');
        meta.className = 'font-dd-opt-meta';
        meta.textContent = fontFaceState.get(face.id) === 'failed'
          ? 'Unreadable font file'
          : [formatFontSize(face.entry && face.entry.size), face.entry && face.entry.name].filter(Boolean).join(' · ');
        main.appendChild(meta);
      }

      const right = document.createElement('div');
      right.className = 'font-dd-opt-right';
      const sample = document.createElement('span');
      sample.className = 'font-dd-sample';
      sample.textContent = 'AaBb';
      if ((face.builtin || fontFaceState.get(face.id) === 'ready') && stack) {
        sample.style.fontFamily = stack;
      }
      right.appendChild(sample);
      if (!face.builtin) {
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.className = 'font-dd-remove';
        rm.textContent = fontRemoveArmed === face.id ? 'Confirm' : 'Remove';
        rm.title = 'Move to font folder .trash';
        rm.addEventListener('click', (e) => {
          e.stopPropagation();
          removeFace(face);
        });
        right.appendChild(rm);
      }
      if (selected) {
        const chk = document.createElement('span');
        chk.className = 'font-dd-check';
        chk.textContent = '✓';
        right.appendChild(chk);
      }

      opt.appendChild(main);
      opt.appendChild(right);

      opt.addEventListener('mouseenter', () => {
        if (previewStrip && stack) {
          if (!prevStripFamily) prevStripFamily = previewStrip.style.fontFamily || '';
          previewStrip.style.fontFamily = stack;
        }
      });

      opt.addEventListener('click', (e) => {
        e.stopPropagation();
        prevStripFamily = '';
        closeAllFontDropdowns();
        chooseFace(face, role);
        trigger.focus();
      });

      opt._loadPreview = () => {
        if (face.builtin || fontFaceState.get(face.id) === 'ready' || fontFaceState.get(face.id) === 'failed') return;
        ensureFontFace(face.id).then((ok) => {
          if (ok && stack) {
            name.style.fontFamily = stack;
            sample.style.fontFamily = stack;
          } else {
            name.classList.add('is-unreadable');
          }
        });
      };

      optEls.push(opt);
      listWrap.appendChild(opt);
    });
  };

  let totalSysPages = 1;
  const goToPage = (p) => {
    const clamped = Math.max(0, Math.min(totalSysPages - 1, p));
    if (clamped === currentPage) return;
    currentPage = clamped;
    mount._fontPage = currentPage;
    renderFilteredList();
    listWrap.scrollTop = 0;
  };
  prevBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    goToPage(currentPage - 1);
  });
  nextBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    goToPage(currentPage + 1);
  });

  const renderFilteredList = () => {
    optEls.length = 0;
    listWrap.replaceChildren();
    const q = searchQuery.trim().toLowerCase();
    const match = (f) => !q || String(f.label || '').toLowerCase().includes(q);
    if (activeFilter === 'all' || activeFilter === 'builtin') {
      renderGroup('Built-in', builtins.filter(match));
    }
    if (activeFilter === 'all' || activeFilter === 'imported') {
      renderGroup('Custom Imported', imports.filter(match));
    }
    if (activeFilter === 'all' || activeFilter === 'system') {
      const matchedSys = systems.filter(match);
      totalSysPages = Math.max(1, Math.ceil(matchedSys.length / SYSTEM_PAGE_SIZE));
      if (currentPage >= totalSysPages) {
        currentPage = totalSysPages - 1;
        mount._fontPage = currentPage;
      }
      const start = currentPage * SYSTEM_PAGE_SIZE;
      const end = Math.min(matchedSys.length, start + SYSTEM_PAGE_SIZE);
      const pageSlice = matchedSys.slice(start, end);
      const label = totalSysPages > 1
        ? `System Fonts (${start + 1}–${end} of ${matchedSys.length})`
        : 'System Fonts';
      renderGroup(label, pageSlice);
      if (totalSysPages > 1) {
        pager.hidden = false;
        prevBtn.disabled = currentPage === 0;
        nextBtn.disabled = currentPage >= totalSysPages - 1;
        pageInfo.textContent = `Page ${currentPage + 1} of ${totalSysPages} · ${start + 1}–${end}`;
      } else {
        pager.hidden = true;
      }
    } else {
      totalSysPages = 1;
      pager.hidden = true;
    }
    if (!optEls.length) {
      const empty = document.createElement('div');
      empty.className = 'font-dd-empty';
      empty.textContent = q ? `No fonts matching "${searchQuery}"` : 'No fonts in this category';
      listWrap.appendChild(empty);
    }
    if (!menu.hidden) {
      optEls.forEach((o) => o._loadPreview && o._loadPreview());
    }
  };

  listWrap.addEventListener('mouseleave', () => {
    if (previewStrip && prevStripFamily !== '') {
      previewStrip.style.fontFamily = prevStripFamily;
      prevStripFamily = '';
    }
  });

  searchInput.addEventListener('input', () => {
    searchQuery = searchInput.value;
    mount._fontSearch = searchQuery;
    currentPage = 0;
    mount._fontPage = 0;
    renderFilteredList();
    listWrap.scrollTop = 0;
  });
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      closeAllFontDropdowns(menu);
    }
  });

  renderFilteredList();

  const loadAllPreviews = () => optEls.forEach((o) => o._loadPreview && o._loadPreview());

  trigger.addEventListener('click', (e) => {
    e.stopPropagation();
    const willOpen = menu.hidden;
    closeAllFontDropdowns();
    if (typeof window.closeAllCustomSelects === 'function') window.closeAllCustomSelects();
    document.querySelectorAll('.sp-custom-select-menu').forEach((m) => {
      m.hidden = true;
      m.previousElementSibling?.classList.remove('active');
      m.previousElementSibling?.setAttribute('aria-expanded', 'false');
    });
    menu.hidden = !willOpen;
    trigger.classList.toggle('active', willOpen);
    trigger.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
    if (willOpen) {
      if (!systemFontsLoaded) refreshSystemFonts();
      loadAllPreviews();
      const idx = Math.max(0, optEls.findIndex((o) => o.classList.contains('selected')));
      optEls.forEach((o, i) => o.classList.toggle('is-focused', i === idx));
      if (optEls[idx]) optEls[idx].scrollIntoView({ block: 'nearest' });
      setTimeout(() => searchInput.focus(), 20);
    }
  });

  trigger.addEventListener('keydown', (e) => {
    if (!optEls.length) return;
    let idx = optEls.findIndex((o) => o.classList.contains('is-focused'));
    if (idx < 0) idx = Math.max(0, optEls.findIndex((o) => o.classList.contains('selected')));
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (menu.hidden) {
        trigger.click();
        return;
      }
      const next = e.key === 'ArrowDown' ? Math.min(optEls.length - 1, idx + 1) : Math.max(0, idx - 1);
      optEls.forEach((o, i) => o.classList.toggle('is-focused', i === next));
      optEls[next].scrollIntoView({ block: 'nearest' });
    } else if ((e.key === 'Home' || e.key === 'End') && !menu.hidden) {
      e.preventDefault();
      const next = e.key === 'Home' ? 0 : optEls.length - 1;
      optEls.forEach((o, i) => o.classList.toggle('is-focused', i === next));
      optEls[next].scrollIntoView({ block: 'nearest' });
    } else if ((e.key === 'Enter' || e.key === ' ') && !menu.hidden) {
      e.preventDefault();
      if (optEls[idx]) optEls[idx].click();
    }
  });

  mount.appendChild(trigger);
  mount.appendChild(menu);
  if (wasOpen) loadAllPreviews();
}

function renderFontPanel() {
  const statusEl = document.getElementById('qp-font-status');
  if (statusEl && statusEl.textContent !== fontStatusText) statusEl.textContent = fontStatusText;

  const lyricsMount = document.getElementById('qp-font-dd-lyrics');
  const uiMount = document.getElementById('qp-font-dd-interface');
  const secondaryMount = document.getElementById('qp-font-dd-secondary');
  if (!lyricsMount && !uiMount && !secondaryMount) return;

  const faces = fontCatalog();
  const signature = JSON.stringify([fontBusy, fontRemoveArmed, fontStatusText,
    lyricFontName, uiFontName, secondaryFontName,
    faces.map((f) => [f.id, f.label, f.builtin ? 1 : 0])]);
  if (signature === fontListSig) return;
  fontListSig = signature;

  buildFontDropdown(lyricsMount, 'lyrics');
  buildFontDropdown(uiMount, 'interface');
  buildFontDropdown(secondaryMount, 'secondary');
}


let lyricFontName = 'system';
let savedLineSync = null;
try {
  const _ls = Settings.get('lineSync', null);
  if (_ls) savedLineSync = _ls;
} catch (e) {}
let uiFontName = 'inter';

function applyFont(name) {
  const face = faceById(name);
  if (face && face.roles.lyrics && (face.builtin || fontFaceState.get(face.id) === 'ready')) {
    paintLyricFace(face);
    return;
  }
  if (face && face.roles.lyrics) {
    // An imported face: the family can only be handed to the stylesheet once its
    // bytes are registered, so the paint lands a moment later — and takes a stock
    // face if the file will not load.
    ensureFontFace(face.id).then((ok) => applyFont(ok ? face.id : DEFAULT_LYRIC_FACE));
    return;
  }
  // Until the folder has been read an unknown name may just be a font the host
  // has not reported yet. Falling back then would overwrite the user's saved
  // choice with the default on every launch.
  if (!fontsReady) return;
  if (name !== DEFAULT_LYRIC_FACE) applyFont(DEFAULT_LYRIC_FACE);
}

function paintLyricFace(face) {
  const font = face.system
    ? { stack: face.stack, weight: face.weight || 400 }
    : fontById(LYRIC_FONTS, face.builtin ? face.lyricId : face.id, 'apple');
  lyricFontName = face.id;
  document.documentElement.style.setProperty('--lyric-font-family', font.stack);
  document.documentElement.style.setProperty('--cust-lyrics-font-family', font.stack);
  document.documentElement.style.setProperty('--lyric-font-weight', font.weight);
  const previewStrip = document.getElementById('qp-font-preview-strip');
  if (previewStrip) previewStrip.style.fontFamily = font.stack;
  Settings.set('font', lyricFontName);
  // Glyph widths change with the family, so the sweep distances must be remeasured —
  // and with them whether a line still fits the column.
  rebuildLineMotion();
  fitLyricLines();
  // The card's title/artist metrics move the clearance the lyrics must keep.
  syncLyricsClearance();
  syncSettingsPanel();
}

function cycleFont() {
  const faces = fontCatalog().filter((f) => f.roles.lyrics);
  const idx = faces.findIndex((f) => f.id === lyricFontName);
  chooseFace(faces[(idx + 1) % faces.length], 'lyrics');
}

// The interface font is its own choice: someone who wants a serif verse does not
// necessarily want a serif settings sheet, and the chrome is read at a distance.
function applyUiFont(name) {
  const face = faceById(name);
  if (face && face.roles.interface && (face.builtin || fontFaceState.get(face.id) === 'ready')) {
    paintUiFace(face);
    return;
  }
  if (face && face.roles.interface) {
    ensureFontFace(face.id).then((ok) => applyUiFont(ok ? face.id : DEFAULT_UI_FACE));
    return;
  }
  if (!fontsReady) return;
  if (name !== DEFAULT_UI_FACE) applyUiFont(DEFAULT_UI_FACE);
}

function paintUiFace(face) {
  const font = face.system
    ? { stack: face.stack }
    : fontById(UI_FONTS, face.builtin ? face.uiId : face.id, 'inter');
  uiFontName = face.id;
  document.documentElement.style.setProperty('--ui-font', font.stack);
  Settings.set('uiFont', uiFontName);
  syncSettingsPanel();
}

let secondaryFontName = 'inherit';

function applySecondaryFont(name) {
  if (!name || name === 'inherit') {
    secondaryFontName = 'inherit';
    document.documentElement.style.setProperty('--cust-lyrics-font-family-secondary', 'inherit');
    document.documentElement.style.setProperty('--cust-lyrics-font-family-adlib', 'inherit');
    Settings.set('secondaryFont', 'inherit');
    syncSettingsPanel();
    return;
  }
  const face = faceById(name);
  if (face && (face.builtin || fontFaceState.get(face.id) === 'ready')) {
    paintSecondaryFace(face);
    return;
  }
  if (face) {
    ensureFontFace(face.id).then((ok) => applySecondaryFont(ok ? face.id : 'inherit'));
    return;
  }
  if (!fontsReady) return;
  applySecondaryFont('inherit');
}

function paintSecondaryFace(face) {
  const stack = faceStack(face, 'lyrics') || faceStack(face, 'interface') || 'inherit';
  secondaryFontName = face.id;
  document.documentElement.style.setProperty('--cust-lyrics-font-family-secondary', stack);
  document.documentElement.style.setProperty('--cust-lyrics-font-family-adlib', stack);
  Settings.set('secondaryFont', secondaryFontName);
  rebuildLineMotion();
  fitLyricLines();
  syncSettingsPanel();
}

// =========================================================
// Line-sync mode (Settings -> Lyrics -> Line-by-line)
// For tracks whose timing came from LRCLIB (line starts only, no true
// syllables), the per-word wipe is synthesized from a timing model — a
// guess, however musical. Line-by-line instead lights the whole active line
// at once and dims what passed: honest about what the source actually knows.
// Auto (default) keeps the wipe for syllable-synced tracks and switches to
// line lighting for line-timed ones; On/Off force it either way.
const LINESYNC_MODES = ['auto', 'on', 'off'];
let lineSyncMode = 'auto';
let lineSyncActive = false;

function trackIsLineTimed() {
  if (!lyrics || lyrics.length === 0) return false;
  let timed = 0;
  for (let i = 0; i < lyrics.length; i++) {
    const line = lyrics[i];
    if (!line.words || line.words.length === 0) continue;
    // A real syllable-synced line staggers its words across the line span;
    // a synthesized one clusters every word start at (or near) the line start.
    let staggered = false;
    for (let w = 1; w < line.words.length; w++) {
      const prev = line.words[w - 1];
      const cur = line.words[w];
      if (cur.startTimeMs > prev.startTimeMs + 120) { staggered = true; break; }
    }
    if (staggered) timed++;
  }
  // A track counts as line-timed when fewer than a quarter of its worded
  // lines carry real stagger — tolerant of the odd spoken intro over true sync.
  const worded = lyrics.filter((l) => l.words && l.words.length > 1).length;
  if (worded === 0) return true;
  return (timed / worded) < 0.25;
}

function resolveLineSync() {
  const want = lineSyncMode === 'on' || (lineSyncMode === 'auto' && trackIsLineTimed());
  if (want === lineSyncActive) return;
  lineSyncActive = want;
  document.body.classList.toggle('line-sync', want);
  // Re-derive every visible state under the new mode; the next tick keeps it.
  lastActiveSig = "";
  if (lyrics.length > 0) renderProgress((isPlaying ? predictedPlayhead() : playheadMs) + latencyOffsetMs);
  syncSettingsPanel();
}

function applyLineSyncMode(mode) {
  if (!LINESYNC_MODES.includes(mode)) mode = 'auto';
  lineSyncMode = mode;
  Settings.set('lineSync', mode);
  resolveLineSync();
  // The preference changed even when the derived lighting did not (e.g. Off
  // to Auto on a syllable-synced track): resolveLineSync returns early then
  // without repainting the panel, so the row would keep showing the old mode.
  syncSettingsPanel();
}

function cycleLineSync() {
  applyLineSyncMode(LINESYNC_MODES[(LINESYNC_MODES.indexOf(lineSyncMode) + 1) % LINESYNC_MODES.length]);
}

function cycleUiFont() {
  const faces = fontCatalog().filter((f) => f.roles.interface);
  const idx = faces.findIndex((f) => f.id === uiFontName);
  chooseFace(faces[(idx + 1) % faces.length], 'interface');
}

// =========================================================
// Top clearance for the lyric scroller
// The floating track card is painted over the lyrics, so the mask that fades
// the top of the list has to end below the card — otherwise glyphs scroll up
// through it and the lyrics look like they are bleeding into the header. The
// card's height depends on the title (it wraps), the lyric font, fullscreen
// scaling and the art-hover parting, so measure its real bottom rather than
// hard-coding a distance that only suits one window size.
// =========================================================
const BASE_FADE_TOP = 70;        // matches the stylesheet's default --lyrics-fade-top
const FADE_CLEARANCE_MARGIN = 12;

function syncLyricsClearance() {
  if (!container) return;
  const floatEl = document.getElementById('track-float');
  if (!floatEl || getComputedStyle(floatEl).display === 'none') {
    // No card over the lyrics (split layout): the stylesheet default is right.
    container.style.removeProperty('--lyrics-fade-top');
    return;
  }
  const cardBottom = floatEl.getBoundingClientRect().bottom;
  const listTop = container.getBoundingClientRect().top;
  const fade = Math.max(BASE_FADE_TOP, Math.ceil(cardBottom - listTop) + FADE_CLEARANCE_MARGIN);
  container.style.setProperty('--lyrics-fade-top', `${fade}px`);
}

if (typeof ResizeObserver === 'function') {
  const _floatElForRo = document.getElementById('track-float');
  if (_floatElForRo) {
    const _floatRo = new ResizeObserver(() => {
      syncLyricsClearance();
    });
    _floatRo.observe(_floatElForRo);
  }
}

// =========================================================
// Fullscreen & layout modes
// layout: 'compact' | 'split'. Split needs the room of fullscreen; if selected
// while windowed it is remembered but only applies once fullscreen.
// Compact is the default and only other windowed layout.
// =========================================================
const LAYOUTS = ['compact', 'split'];
let isFullscreen = false;
let layoutMode = 'compact';

// ---------------------------------------------------------
// Window dragging
//
// One handler, one rule: a mousedown inside a [data-drag] surface moves the
// window, unless something on the way up is [data-no-drag] — the seek bar, the
// transport, the on-art buttons. The gesture itself is native
// (core.native_window.begin_drag): the operating system's own window move, with
// Aero Snap and per-monitor DPI, which nothing in the page can shadow.
//
// pywebview's own drag is deliberately not used. It moved the window from
// JavaScript — a body-level walk-up over `.pywebview-drag-region` ancestors plus
// a bridge message per mousemove — so the stylesheet's
// `-webkit-app-region: no-drag` never participated: a mousedown on the card's
// seek bar dragged the card away instead of seeking, and while fullscreen the
// overlay could still be torn off the monitor. No element carries that class any
// more (tools/ui-preview-regression.js asserts it stays that way).
// ---------------------------------------------------------
let dragSurfacesEnabled = true;

function syncWindowDrag() {
  // A fullscreen surface is fixed: the gesture is refused wholesale.
  dragSurfacesEnabled = !isFullscreen;
}

function initWindowDrag() {
  // Capture phase: a control that stops propagation on mousedown must not be
  // able to leave the window glued in place.
  document.addEventListener('mousedown', (event) => {
    if (event.button !== 0 || !dragSurfacesEnabled) return;
    // A double-click is a click, not a drag. Windows turns a caption double-click
    // into a maximise, which an overlay never wants.
    if (event.detail > 1) return;
    const target = event.target;
    if (!target || !target.closest) return;
    if (target.closest('[data-no-drag]')) return;
    if (!target.closest('[data-drag]')) return;
    const api = window.pywebview && window.pywebview.api;
    if (api && api.begin_drag) api.begin_drag();
  }, true);
}

function applyLayoutState() {
  document.body.classList.toggle('is-fullscreen', isFullscreen);
  // Split needs the room of fullscreen: windowed it stays selected but renders
  // as normal (compact), so the float/header only change when it is actually active.
  const splitActive = layoutMode === 'split' && isFullscreen;
  document.body.classList.toggle('layout-split', splitActive);
  document.body.classList.toggle('layout-compact', !splitActive);
  document.body.classList.remove('layout-split-suppressed');
  // Fullscreen multiplies the lyric size (1.7x) and the layouts move the column, so what
  // fitted a moment ago may not fit now — and a line that was shrunk may not need to be.
  fitLyricLines();
  // Switching layout takes one art wrap out of the rendering tree and puts the
  // other in, which fires no mouseleave for the one that left: the on-art layout
  // button sits ON the sleeve, so leaning it and then clicking that button is two
  // clicks. The lean is released here, exactly as applyMiniState releases it.
  resetTilt();
  // A fullscreen overlay is a fixed surface: the move gesture is refused while
  // it is up.
  syncWindowDrag();
  Settings.set('layout', layoutMode);
  Settings.set('fullscreen', isFullscreen ? '1' : '0');
  if (typeof window.resetFloatArtState === 'function' && (!isFullscreen || splitActive)) {
    window.resetFloatArtState();
  }
  syncArtControls();
  syncLyricsClearance();
  // The active-line anchor point moves with the layout; recentre on the current line.
  if (activeLineIdx >= 0 && lyricDom[activeLineIdx]) {
    scrollToActiveCluster([activeLineIdx]);
  }
  if (window.airPipeline) window.airPipeline.resize();
  syncSettingsPanel();
}

function cycleLayout() {
  const idx = LAYOUTS.indexOf(layoutMode);
  layoutMode = LAYOUTS[(idx + 1) % LAYOUTS.length];
  applyLayoutState();
}

function setFullscreen(on) {
  wakeRenderLoop();   // layout transitions animate the scroller
  isFullscreen = !!on;
  applyLayoutState();
  syncArtControls();
  // The mode decides the alpha, and this is where the mode changes: fullscreen is
  // the one state that refuses transparency, so re-deriving here restores the
  // user's opacity the moment they leave it.
  applyWindowOpacity();
  scheduleCursorHide();
}

// =========================================================
// Shared Damped-Spring Physics Engine (same feel as Dynamic Island sidebar)
// =========================================================
const UIMotion = (() => {
  const prefersReducedMotion = () => {
    if (typeof reducedMotion !== 'undefined' && reducedMotion) return true;
    if (typeof document !== 'undefined') {
      if (document.body && document.body.classList && document.body.classList.contains('reduce-motion')) return true;
      if (document.documentElement && document.documentElement.classList && document.documentElement.classList.contains('reduce-motion')) return true;
    }
    try {
      return !!(typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch (_) {
      return false;
    }
  };
  const createSpring = (initial, stiffness, damping, epsilon = 0.002) => ({
    x: initial,
    v: 0,
    target: initial,
    k: stiffness,
    c: damping,
    eps: epsilon
  });
  const stepSpring = (s, dt) => {
    // Sub-step to keep integration rock-solid across 30/60/120/144Hz monitors
    const steps = dt > 0.014 ? 2 : 1;
    const h = dt / steps;
    for (let i = 0; i < steps; i++) {
      const acc = -s.k * (s.x - s.target) - s.c * s.v;
      s.v += acc * h;
      s.x += s.v * h;
    }
    if (Math.abs(s.x - s.target) < s.eps && Math.abs(s.v) < s.eps * 12) {
      s.x = s.target;
      s.v = 0;
      return false;
    }
    return true;
  };
  return { createSpring, stepSpring, prefersReducedMotion };
})();
if (typeof window !== 'undefined') window.UIMotion = UIMotion;

// =========================================================
// Floating track info (compact & split): lyrics part downwards while the art
// is hovered so the grown art never covers the title of the playing track.
// Driven by the same GPU-only damped spring as the Dynamic Island sidebar.
// =========================================================
let artHoverTimer = null;

function initFloatArt() {
  const wrap = document.getElementById('float-art-wrap');
  if (!wrap) return;
  const textEl = document.querySelector('#track-float .track-text');
  const lyricsEl = document.getElementById('lyrics-container');
  const artSpring = UIMotion.createSpring(0, 275, 25, 0.0015);
  let artRaf = null;
  let artLastTs = 0;
  let artHoverActive = false;

  const paintArtSpring = () => {
    const e = artSpring.x;
    const eClamped = Math.max(0, Math.min(1.08, e));
    const isFs = document.body.classList.contains('is-fullscreen');
    if (!isFs) {
      wrap.classList.remove('physics-live');
      if (textEl) textEl.classList.remove('physics-live');
      if (lyricsEl) lyricsEl.classList.remove('physics-live');
      wrap.style.transform = '';
      wrap.style.borderRadius = '';
      if (textEl) textEl.style.transform = '';
      if (lyricsEl) {
        lyricsEl.style.transform = '';
        lyricsEl.style.removeProperty('--art-push-y');
      }
      return;
    }
    const scale = 0.32 + eClamped * (1 - 0.32);
    const radius = Math.max(12, 36 - eClamped * 24);
    const textX = eClamped * 204;
    const pushY = eClamped * 236;
    wrap.style.transform = `scale(${scale.toFixed(4)})`;
    wrap.style.borderRadius = `${radius.toFixed(2)}px`;
    if (textEl) textEl.style.transform = `translate3d(${textX.toFixed(2)}px, 0, 0)`;
    if (lyricsEl) lyricsEl.style.transform = `translate3d(0, ${pushY.toFixed(2)}px, 0)`;
  };

  const stopArtPhysics = () => {
    if (artRaf) {
      cancelAnimationFrame(artRaf);
      artRaf = null;
    }
    artLastTs = 0;
    wrap.classList.remove('physics-live');
    if (textEl) textEl.classList.remove('physics-live');
    if (lyricsEl) lyricsEl.classList.remove('physics-live');
    if (!artHoverActive) {
      wrap.style.transform = '';
      wrap.style.borderRadius = '';
      if (textEl) textEl.style.transform = '';
      if (lyricsEl) {
        lyricsEl.style.transform = '';
        lyricsEl.style.removeProperty('--art-push-y');
      }
    }
  };

  window.resetFloatArtState = () => {
    clearTimeout(artHoverTimer);
    artHoverActive = false;
    artSpring.x = 0;
    artSpring.v = 0;
    artSpring.target = 0;
    document.body.classList.remove('art-hover');
    stopArtPhysics();
    if (typeof tiltRects !== 'undefined' && tiltRects) tiltRects.delete(wrap);
  };

  const tickArtSpring = (ts) => {
    artRaf = null;
    if (UIMotion.prefersReducedMotion() || !document.body.classList.contains('is-fullscreen')) {
      artSpring.x = artSpring.target;
      artSpring.v = 0;
      paintArtSpring();
      stopArtPhysics();
      return;
    }
    const dt = artLastTs ? Math.min(0.032, Math.max(0.001, (ts - artLastTs) / 1000)) : 0.016;
    artLastTs = ts;
    const moving = UIMotion.stepSpring(artSpring, dt);
    paintArtSpring();
    if (moving) {
      artRaf = requestAnimationFrame(tickArtSpring);
    } else {
      artLastTs = 0;
      if (!artHoverActive) stopArtPhysics();
    }
  };

  const setArtHover = (on) => {
    if (artHoverActive === on) return;
    artHoverActive = on;
    document.body.classList.toggle('art-hover', on);
    if (!document.body.classList.contains('is-fullscreen')) return;
    if (UIMotion.prefersReducedMotion()) {
      artSpring.x = artSpring.target = on ? 1 : 0;
      artSpring.v = 0;
      paintArtSpring();
      if (!on) stopArtPhysics();
      return;
    }
    wrap.classList.add('physics-live');
    if (textEl) textEl.classList.add('physics-live');
    if (lyricsEl) lyricsEl.classList.add('physics-live');
    if (typeof tiltRects !== 'undefined' && tiltRects) tiltRects.delete(wrap);
    artSpring.target = on ? 1 : 0;
    paintArtSpring();
    if (!artRaf) {
      artLastTs = 0;
      artRaf = requestAnimationFrame(tickArtSpring);
    }
  };

  wrap.addEventListener('mouseenter', () => {
    clearTimeout(artHoverTimer);
    setArtHover(true);
  });
  wrap.addEventListener('mouseleave', () => {
    // Small delay so a stray mouse jitter doesn't yo-yo the lyrics.
    clearTimeout(artHoverTimer);
    artHoverTimer = setTimeout(() => setArtHover(false), 120);
  });
  wrap.addEventListener('focusin', (e) => {
    if (e.target && typeof e.target.matches === 'function' && e.target.matches(':focus-visible')) {
      clearTimeout(artHoverTimer);
      setArtHover(true);
    }
  });
  wrap.addEventListener('focusout', () => {
    clearTimeout(artHoverTimer);
    artHoverTimer = setTimeout(() => {
      if (!wrap.matches(':hover') && !wrap.matches(':has(:focus-visible)')) {
        setArtHover(false);
      }
    }, 80);
  });
}

// Mirrors fullscreen state onto the on-art buttons: the active look, and which
// of the window-mode controls exist at all. `data-when` in the markup is the one
// declaration of that (the exit button is fullscreen-only, the fullscreen and
// mini buttons are windowed-only), so the compact row and the split panel's row
// cannot drift apart.
function syncArtControls() {
  // Reflects the user's selected layout mode (compact vs split)
  const isSplit = layoutMode === 'split';
  const layoutBtn = document.getElementById('art-btn-layout');
  if (layoutBtn) layoutBtn.classList.toggle('is-on', isSplit);
  const sideLayoutBtn = document.getElementById('side-btn-layout');
  if (sideLayoutBtn) sideLayoutBtn.classList.toggle('is-on', isSplit);

  document.querySelectorAll('.art-controls .art-btn[data-when]').forEach((btn) => {
    const wantsFullscreen = btn.dataset.when === 'fullscreen';
    btn.classList.toggle('is-hidden', wantsFullscreen !== isFullscreen);
  });
}

// =========================================================
// Always on top
// =========================================================
let alwaysOnTop = false; // default off; the saved value is read below

// A user action: it is the preference, so it is persisted and pushed to the host.
function applyAlwaysOnTop() {
  Settings.set('ontop', alwaysOnTop ? '1' : '0');
  syncAlwaysOnTopUI();
  if (window.pywebview && window.pywebview.api && window.pywebview.api.set_always_on_top) {
    window.pywebview.api.set_always_on_top(alwaysOnTop);
  }
}

function syncAlwaysOnTopUI() {
  document.body.classList.toggle('is-ontop', alwaysOnTop);
  syncSettingsPanel();
}

// The host changes always-on-top on its own: the mini player pins the window on
// top — a lyrics strip that sinks behind the browser the user just clicked is
// useless — and restores the user's preference on the way out. Mirroring the
// result into the UI keeps the settings row honest, and it is deliberately not
// written to storage or pushed back to the host: a forced pin must never
// overwrite the preference it is standing in for.
window.setAlwaysOnTop = function (on) {
  alwaysOnTop = !!on;
  syncAlwaysOnTopUI();
};

// The bridge is injected after the page loads, so the first apply has to wait
// for it — otherwise the saved setting would not take effect until toggled.
function applyAlwaysOnTopWhenReady() {
  if (window.pywebview && window.pywebview.api) {
    applyAlwaysOnTop();
    return;
  }
  window.addEventListener('pywebviewready', () => applyAlwaysOnTop());
}

function toggleAlwaysOnTop() {
  alwaysOnTop = !alwaysOnTop;
  applyAlwaysOnTop();
}

function toggleFullscreen() {
  // The two are mutually exclusive modes of one window: fullscreen covers the
  // whole monitor, so it is always entered from the normal windowed state.
  if (miniMode && !isFullscreen) setMiniMode(false);
  if (window.pywebview?.api?.toggle_fullscreen) {
    window.pywebview.api.toggle_fullscreen()
      .then((state) => setFullscreen(!!state))
      .catch(() => {});
  } else {
    // Browser/dev fallback: no native window, just scale the layout.
    setFullscreen(!isFullscreen);
  }
}

// =========================================================
// Mini player (lyrics only)
// A windowed mode of this same surface rather than a second window: the overlay
// exists to show one source's lyrics, and a separate window would need its own
// copy of the whole sync pipeline (track pushes, playhead, latency) to show the
// same song. So mini is a body class plus a resize, and the host owns the
// geometry — the size to restore, and the 320x380..900x1200 range it will not
// leave. The state it answers with is the source of truth, not what we asked for.
// =========================================================
let miniMode = false;

function applyMiniState() {
  document.body.classList.toggle('mini', miniMode);
  setMiniBarRevealed(false);   // every entry starts as pure lyrics
  resetTilt();                 // the card is going away; its lean goes with it
  syncWindowDrag();   // the mini bar is a drag surface too
  syncLyricsClearance();
  fitLyricLines();    // mini has its own gutters, and therefore its own column width
  if (activeLineIdx >= 0 && lyricDom[activeLineIdx]) {
    scrollToActiveCluster([activeLineIdx]);
  }
  if (window.airPipeline) window.airPipeline.resize();
  wakeRenderLoop();   // entering/leaving mini animates the scroller's padding
}

function setMiniMode(on) {
  const wants = !!on;
  if (wants === miniMode) return;
  miniMode = wants;
  applyMiniState();
  const api = window.pywebview && window.pywebview.api;
  if (api && api.set_mini_mode) {
    Promise.resolve(api.set_mini_mode(wants)).then((state) => {
      if (typeof state === 'boolean' && state !== miniMode) {
        miniMode = state;
        applyMiniState();
      }
    }).catch(() => {});
  }
}

function toggleMiniMode() {
  setMiniMode(!miniMode);
}

window.setMiniMode = function(on) {
  const wants = !!on;
  if (wants === miniMode) return;
  miniMode = wants;
  applyMiniState();
};

// The mini bar hides itself. A lyrics-only window should be lyrics and nothing
// else, so the buttons slide in only when the pointer reaches the top band, and
// away again when it drops below it. The drag surface behind them stays live the
// whole time: hidden chrome must never mean an unmovable window.
const MINI_BAR_REVEAL_PX = 64;

function setMiniBarRevealed(on) {
  document.body.classList.toggle('bar-revealed', !!on);
}

// =========================================================
// Card position (windowed compact layout)
// The card sits at the window's left gutter by default, level with the lyrics
// under it, and can be centred for anyone who prefers the sleeve floating over
// the middle. Either way the title and artist stay left-aligned inside the card:
// centring wrapped text beneath a square sleeve makes both lines shift on every
// re-wrap, which is the flaw in the reference look this started from.
// =========================================================
const CARD_POSITIONS = ['left', 'center'];
let cardPosition = 'left';

function applyCardPosition() {
  document.body.classList.toggle('card-center', cardPosition === 'center');
  Settings.set('cardPosition', cardPosition);
  syncLyricsClearance();
  syncSettingsPanel();
}

function cycleCardPosition() {
  const idx = CARD_POSITIONS.indexOf(cardPosition);
  cardPosition = CARD_POSITIONS[(idx + 1) % CARD_POSITIONS.length];
  applyCardPosition();
}

// =========================================================
// Window transparency
// One value in two parts. The BASE opacity is what the user picked and applies
// the whole time the overlay is windowed — the mini player and click-through
// included, because a see-through overlay you can click through is the point of
// both. The hover dip takes it a little further down while the pointer is over
// the overlay, and stands down the moment the pointer leaves or Ctrl is held.
//
// Fullscreen is the one mode that refuses transparency: there the overlay covers
// the monitor the user is looking at, and dimming the screen is not
// transparency, it is a bug. Click-through is the other edge: it takes the
// pointer events away from this page, so the one fact the dip needs has to come
// from the host's own probe instead (see setHoverFadeInside) — the dip still
// applies, it is just observed on the other side of the bridge.
//
// The host owns the mechanism (core.native_window.set_window_alpha makes the
// window a layered one, so content, artwork and glass fade as one surface); the
// policy lives here, because every input that decides it — the setting, the
// pointer, Ctrl, click-through, fullscreen — is in this file.
// =========================================================
const OPACITY_LEVELS = [1, 0.95, 0.9, 0.8, 0.7, 0.6];
const OPACITY_LABELS = ['Off', '95%', '90%', '80%', '70%', '60%'];
const HOVER_FADE_LEVELS = ['off', 'light', 'clear'];
const HOVER_FADE_LABELS = { off: 'Off', light: 'Light', clear: 'Clear' };
const HOVER_FADE_ALPHA = { light: 0.86, clear: 0.7 };
let opacityIndex = 0;        // index into OPACITY_LEVELS; 0 is fully opaque
let hoverFade = 'off';
let hoverFadeInside = false;
let hoverFadeCtrl = false;
let appliedAlpha = 1;        // what the host was last asked for

function windowOpacityValue() {
  return OPACITY_LEVELS[opacityIndex] || 1;
}

function windowAlphaTarget() {
  if (isFullscreen) return 1;
  const base = windowOpacityValue();
  // The settings sheet is text being read: the pointer being over it is not a
  // reason to dim the thing being read.
  if (document.body.classList.contains('settings-open')) return base;
  // hoverFadeInside is fed by this page's own pointer events, or — while
  // click-through takes them away — pushed by the host's pointer probe. Either
  // way it is the same fact about the pointer, so the dip needs no click-through
  // special case of its own.
  if (hoverFade === 'off' || !hoverFadeInside || hoverFadeCtrl) return base;
  return Math.min(base, HOVER_FADE_ALPHA[hoverFade] || base);
}

function applyWindowOpacity() {
  const target = windowAlphaTarget();
  if (Math.abs(target - appliedAlpha) < 0.001) return;
  appliedAlpha = target;
  const api = window.pywebview && window.pywebview.api;
  if (api && api.set_window_alpha) api.set_window_alpha(target);
}

function cycleWindowOpacity() {
  opacityIndex = (opacityIndex + 1) % OPACITY_LEVELS.length;
  Settings.set('opacity', String(opacityIndex));
  // The pointer is on the row that was just clicked, so the window changes under
  // it immediately — which is the whole point of a transparency setting.
  applyWindowOpacity();
  syncSettingsPanel();
}

function cycleHoverFade() {
  const idx = HOVER_FADE_LEVELS.indexOf(hoverFade);
  hoverFade = HOVER_FADE_LEVELS[(idx + 1) % HOVER_FADE_LEVELS.length];
  Settings.set('hoverFade', hoverFade);
  // The host only polls the pointer when there is a dip to feed, so it is told
  // which way the setting just went.
  pushHoverFadeSetting();
  applyWindowOpacity();
  syncSettingsPanel();
}

// The host's answer to a question this page cannot ask while click-through is on:
// with WS_EX_TRANSPARENT the window receives no mouse messages, so the host reads
// the pointer against the window rect and pushes it here (paprika_app._hover_probe).
window.setHoverFadeInside = function (inside) {
  hoverFadeInside = !!inside;
  applyWindowOpacity();
};

// The host needs to know whether a dip is switched on before it polls for one.
function pushHoverFadeSetting() {
  const api = window.pywebview && window.pywebview.api;
  if (api && api.set_hover_fade) api.set_hover_fade(hoverFade !== 'off');
}

// The bridge is injected after the page loads, so the first report has to wait for
// it — otherwise a saved dip would not be polled for until it was toggled.
function pushHoverFadeSettingWhenReady() {
  if (window.pywebview && window.pywebview.api) {
    pushHoverFadeSetting();
    return;
  }
  window.addEventListener('pywebviewready', () => pushHoverFadeSetting());
}

// Whether the effect is on and whether the pointer is inside are two different
// questions, and only the second one changes hundreds of times a session. The
// listeners below feed it, and each one re-evaluates the derived state instead of
// pushing alpha per event (applyWindowOpacity returns early when nothing changed).
function initHoverFade() {
  const doc = document.documentElement;
  doc.addEventListener('mouseenter', () => {
    hoverFadeInside = true;
    applyWindowOpacity();
  });
  doc.addEventListener('mouseleave', () => {
    hoverFadeInside = false;
    hoverFadeCtrl = false;   // a lost pointer has no modifier state
    applyWindowOpacity();
  });
  // A webview whose mouseleave never arrived (the pointer can leave while the
  // page keeps its focus) also loses the window's focus.
  window.addEventListener('blur', () => {
    hoverFadeInside = false;
    hoverFadeCtrl = false;
    applyWindowOpacity();
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Control') { hoverFadeCtrl = true; applyWindowOpacity(); }
  });
  window.addEventListener('keyup', (e) => {
    if (e.key === 'Control') { hoverFadeCtrl = false; applyWindowOpacity(); }
  });
  // Ctrl can also be pressed or released while another window holds the keyboard
  // focus, so the modifier is read off the move as well: a pointer over the
  // overlay IS the inside signal, and the state cannot get stuck either way.
  document.addEventListener('mousemove', (e) => {
    const ctrl = !!e.ctrlKey;
    if (!hoverFadeInside || ctrl !== hoverFadeCtrl) {
      hoverFadeInside = true;
      hoverFadeCtrl = ctrl;
      applyWindowOpacity();
    }
  });
}

// The mini bar's own pointer listener, kept separate from the fade's: this one
// reads the pointer's height and only ever matters while mini is on.
function initPointerChrome() {
  document.addEventListener('mousemove', (e) => {
    if (miniMode) setMiniBarRevealed(e.clientY <= MINI_BAR_REVEAL_PX);
  });
  document.addEventListener('mouseleave', () => setMiniBarRevealed(false));
  window.addEventListener('blur', () => setMiniBarRevealed(false));
}

// A fullscreen overlay is something you look at, so the pointer stops being
// useful once it holds still — after two seconds it hides, and the first
// movement brings it straight back. That is what every fullscreen player does,
// and it is the difference between "a big window" and a surface meant to be
// watched. Windowed it stays visible: there the pointer is how the app is used.
const CURSOR_IDLE_MS = 2000;
let cursorIdleTimer = null;

function scheduleCursorHide() {
  clearTimeout(cursorIdleTimer);
  // Any movement shows the pointer again immediately: hiding a parked cursor is
  // an idle timeout, and a timeout that only ever turns the cursor off is a
  // pointer the user cannot get back without leaving fullscreen.
  document.body.classList.remove('cursor-hidden');
  // Never hide it while something is being read or dragged with it — the
  // settings sheet, a seek and a resize all want the pointer on screen.
  if (!isFullscreen || document.body.classList.contains('settings-open') ||
      document.body.classList.contains('seeking') ||
      document.body.classList.contains('resizing')) {
    return;
  }
  cursorIdleTimer = setTimeout(() => document.body.classList.add('cursor-hidden'), CURSOR_IDLE_MS);
}

function initCursorIdle() {
  document.addEventListener('mousemove', scheduleCursorHide, { passive: true });
  document.addEventListener('mouseleave', () => {
    clearTimeout(cursorIdleTimer);
    document.body.classList.remove('cursor-hidden');
  });
  window.addEventListener('blur', () => document.body.classList.remove('cursor-hidden'));
}

// =========================================================
// Translations / transliteration (spec: subordinate metadata layer)
// =========================================================
let showSecondary = true;
let audioReactiveMode = 'lyric-onset';
let liveAudioFrame = { sub: 0, mid: 0, high: 0, flux: 0, active: false };
let lastLiveAudioFrameAt = 0;
let lastAudioBeatImpulseAt = 0;
let lastLyricOnsetAt = 0;
const LIVE_AUDIO_STALE_MS = 600;

function isLiveAudioFresh(now) {
  if (audioReactiveMode !== 'audio-reactive' || !liveAudioFrame.active) return false;
  const ts = typeof now === 'number' ? now : performance.now();
  return (ts - lastLiveAudioFrameAt) <= LIVE_AUDIO_STALE_MS;
}

function applyAudioReactiveSetting() {
  const wantAudio = audioReactiveMode === 'audio-reactive';
  if (window.pywebview && window.pywebview.api && typeof window.pywebview.api.set_audio_reactive === 'function') {
    Promise.resolve(window.pywebview.api.set_audio_reactive(wantAudio)).catch(() => {});
  }
  syncSettingsPanel();
}

function toggleAudioReactiveMode() {
  audioReactiveMode = audioReactiveMode === 'audio-reactive' ? 'lyric-onset' : 'audio-reactive';
  if (audioReactiveMode !== 'audio-reactive') {
    liveAudioFrame = { sub: 0, mid: 0, high: 0, flux: 0, active: false };
    lastLiveAudioFrameAt = 0;
  }
  Settings.set('audio_mode', audioReactiveMode);
  applyAudioReactiveSetting();
}
window.toggleAudioReactiveMode = toggleAudioReactiveMode;

function applySecondaryVisibility() {
  if (container) container.classList.toggle('hide-secondary', !showSecondary);
  syncSettingsPanel();
}

function toggleTranslations() {
  showSecondary = !showSecondary;
  Settings.set('secondary', showSecondary ? '1' : '0');
  applySecondaryVisibility();
}

// =========================================================
// Auto latency (opt-in)
// =========================================================
// Some players never tell Windows where playback is, so the overlay has no clock
// but its own. For the SMTC case the resolve report reads "no timeline from
// player"; the bridge then hands `loadLyrics` an initial elapsed of 0, and
// because `loadLyrics` re-anchors the playhead at that moment, the whole fetch
// happens outside the song's clock. Every render is fed
// `playheadMs + latencyOffsetMs`.
//
// The fetch duration alone is NOT the correction: the song kept playing while
// the lyrics were loading AND while Windows noticed the track change (the
// bridge polls ~0.6s idle, plus the handover quiet period when apps contend),
// minus the part of the fetch that ran before the audio actually started. So
// the estimate is fetch time + a fixed detection pad (one poll beat), plus a
// per-player learned trim:
//
//   raw = fetchMs + AUTO_DETECT_PAD_MS + trim(player)
//
// `trim` starts at 0 and learns from the user's own Ctrl+[/] nudges: nudging a
// track that opened on an auto offset says the estimate was off by that much
// for this player, so the bias absorbs half the nudge (a half-step, not a full
// jump, so one rough nudge cannot swing the next song). It is stored beside the
// toggle in localStorage, keyed by player app id, and it only ever moves the
// auto suggestion — never a value the user chose.
//
// Derived per load and never saved as the track offset — it is a measurement,
// not a preference the user expressed — and it may only replace the host's
// DEFAULT offset for a track, never one the user nudged (see
// `offsetIsDefault`). With a live timeline it does nothing at all: the 1 Hz
// position pushes already correct the clock, and a load-time offset would
// fight them.
const AUTO_DETECT_PAD_MS = 600;
const AUTO_TRIM_KEY_PREFIX = 'autoLatencyTrim_';
const AUTO_TRIM_MAX_MS = 2000;

function autoLatencyEligible() {
  return autoLatency === 'on'
    && !!transportState
    && transportState.timeline === false;
}

// The player we are following, or "" when unknown. The bridge pushes it with
// the transport state; without it all players would share one trim and teach
// each other their errors.
function autoLatencyPlayer() {
  return (transportState && transportState.app) ? String(transportState.app) : "";
}

function autoTrimKey(player) {
  return AUTO_TRIM_KEY_PREFIX + (player || 'unknown');
}

function getAutoTrim(player) {
  const raw = parseFloat(Settings.get(autoTrimKey(player), '0'));
  if (isNaN(raw)) return 0;
  return Math.max(-AUTO_TRIM_MAX_MS, Math.min(AUTO_TRIM_MAX_MS, raw));
}

function setAutoTrim(player, value) {
  Settings.set(autoTrimKey(player),
    String(Math.max(-AUTO_TRIM_MAX_MS, Math.min(AUTO_TRIM_MAX_MS, Math.round(value)))));
}

// Rounded to the stepper's 50ms grid, so the value Settings shows is the value
// being used: a derived offset the UI cannot display is worse than no offset.
function snapAutoLatency(ms) {
  return Math.round(Math.max(0, Math.min(AUTO_LATENCY_MAX_MS, ms)) / 50) * 50;
}

// The measured fetch duration plus detection pad and learned player trim, as an
// offset for this load — or null when it must not apply. Always consumes the
// stamp, so a reload of the same track (which never went through showLoading)
// cannot reuse a stale start.
function takeAutoLatency(offsetIsDefault) {
  const startedAt = lyricLoadStartedAt;
  lyricLoadStartedAt = 0;
  if (!startedAt || !offsetIsDefault || !autoLatencyEligible()) return null;
  const loadMs = performance.now() - startedAt;
  if (loadMs < AUTO_LATENCY_MIN_MS || loadMs > AUTO_LATENCY_MAX_MS) return null;
  const raw = loadMs + AUTO_DETECT_PAD_MS + getAutoTrim(autoLatencyPlayer());
  return snapAutoLatency(raw);
}

function cycleAutoLatency() {
  autoLatency = autoLatency === 'on' ? 'off' : 'on';
  Settings.set('autoLatency', autoLatency);
  if (autoLatency === 'off') { lastAutoLatencyMs = 0; lastAutoTrackKey = ""; }
  syncSettingsPanel();
}

function cycleDefaultLatency() {
  useDefaultLatency = !useDefaultLatency;
  Settings.set('useDefaultLatency', useDefaultLatency ? 'on' : 'off');
  syncSettingsPanel();
}

// =========================================================
// Quick settings panel: the one collapsed entry point for
// sync, bottom bar, translations, and font.
// =========================================================
function nudgeLatency(deltaMs) {
  window.adjustLatency(deltaMs);
}
window.nudgeLatency = nudgeLatency;

function resetLatencyToZero() {
  if (latencyOffsetMs !== 0) {
    window.adjustLatency(-latencyOffsetMs);
  } else {
    if (window.renderLatencySlider) window.renderLatencySlider();
    if (window.renderModalLatencyFader) window.renderModalLatencyFader();
    updateLatencyUI();
    syncSettingsPanel();
  }
  const detentTag = document.getElementById('sp-detent-indicator');
  if (detentTag) {
    detentTag.classList.remove('detent-pulse');
    void detentTag.offsetWidth;
    detentTag.classList.add('detent-pulse');
  }
  const dock = document.getElementById('sp-latency-channel');
  if (dock) flashOptionFeedback(dock, 'heal');
}
window.resetLatencyToZero = resetLatencyToZero;

function onTypeScaleInput(val) {
  const size = parseInt(val, 10);
  if (isNaN(size)) return;
  applyZoom(size);
  const badge = document.getElementById('badge-typescale');
  if (badge) setValueText(badge, `${size}px`);
  const islandSlider = document.getElementById('island-slider-typescale');
  if (islandSlider && parseInt(islandSlider.value, 10) !== size) islandSlider.value = size;
  const islandBadge = document.getElementById('island-badge-typescale');
  if (islandBadge) islandBadge.textContent = `${size}px`;
}
window.onTypeScaleInput = onTypeScaleInput;

// Writes text only when it actually changed, and pulses it once — so a setting
// that flips gives visible feedback instead of silently swapping a word.
function setValueText(el, text, flash = true) {
  if (!el || el.textContent === text) return;
  el.textContent = text;
  if (flash) {
    el.classList.remove('value-flash');
    void el.offsetWidth; // restart the animation if it is already running
    el.classList.add('value-flash');
  }
}

function updateLatencyUI() {
  const isDetent = latencyOffsetMs === 0;
  const latTxt = `${latencyOffsetMs > 0 ? '+' : ''}${latencyOffsetMs}ms`;
  const dispTxt = isDetent ? '0ms DETENT' : latTxt;
  const fader = document.getElementById('modal-latency-fader');
  const isDragging = fader && fader.classList.contains('dragging');
  setValueText(document.getElementById('qp-latency'), latTxt, !isDragging);
  setValueText(document.getElementById('latency-display'), dispTxt, !isDragging);
  setValueText(document.getElementById('latency-rail-value'), latTxt, !isDragging);
  if (window.renderLatencySlider) window.renderLatencySlider();
  if (window.renderModalLatencyFader) window.renderModalLatencyFader();
}

let _bootingSettings = false;
function syncSettingsPanel() {
  if (_bootingSettings) return;
  setValueText(document.querySelector('#qp-trans .qp-state'), showSecondary ? 'On' : 'Off');
  setValueText(document.querySelector('#qp-font .qp-state'), (faceById(lyricFontName) || { label: 'System' }).label);
  setValueText(document.querySelector('#qp-ui-font .qp-state'), (faceById(uiFontName) || { label: 'Inter' }).label);
  setValueText(document.getElementById('qp-linesync-state'), lineSyncMode.charAt(0).toUpperCase() + lineSyncMode.slice(1));
  renderFontPanel();
  setValueText(document.querySelector('#qp-motion .qp-state'), reducedMotion ? 'Reduced' : 'Full');
  setValueText(document.getElementById('qp-motion-style-state'), motionStyle.charAt(0).toUpperCase() + motionStyle.slice(1));
  if (typeof animFpsLabel === 'function') {
    setValueText(document.getElementById('qp-anim-fps-state'), animFpsLabel(animFpsMode));
  }
  setValueText(document.getElementById('qp-beat-state'), EFFECT_LEVEL_LABELS[beatLevel] || 'Subtle');
  setValueText(
    document.getElementById('qp-audio-mode-state'),
    audioReactiveMode === 'audio-reactive' ? 'Audio loopback' : 'Lyric onset'
  );
  setValueText(document.getElementById('qp-moments-state'), EFFECT_LEVEL_LABELS[momentLevel] || 'Subtle');
  setValueText(document.getElementById('qp-ambient-state'), EFFECT_LEVEL_LABELS[ambientLevel] || 'Subtle');
  setValueText(document.getElementById('qp-tilt-state'), EFFECT_LEVEL_LABELS[tiltLevel] || 'Subtle');
  setValueText(document.getElementById('qp-bg-posterize-state'), POSTERIZE_LABELS[posterizeStyle] || 'Off');
  const bJitterEl = document.getElementById('qp-bg-jitter-state');
  if (bJitterEl) setValueText(bJitterEl, bgJitter ? 'On' : 'Off');
  syncSegmentedControls();
  setValueText(document.querySelector('#qp-clickthrough .qp-state'), clickThrough ? 'On' : 'Off');
  setValueText(document.getElementById('qp-layout-state'),
    layoutMode === 'compact' ? 'Compact' : (isFullscreen ? 'Split' : 'Split (needs FS)'));
  setValueText(document.getElementById('qp-align-state'),
    lyricAlign.charAt(0).toUpperCase() + lyricAlign.slice(1));
  setValueText(document.getElementById('qp-fs-state'), isFullscreen ? 'On' : 'Off');
  setValueText(document.getElementById('qp-ontop-state'), alwaysOnTop ? 'On' : 'Off');
  setValueText(document.getElementById('qp-card-position-state'),
    cardPosition === 'center' ? 'Center' : 'Left');
  setValueText(document.getElementById('qp-hover-fade-state'), HOVER_FADE_LABELS[hoverFade] || 'Off');
  // Off, or On plus the offset the last track-load derived, so a silently
  // applied offset is never invisible to the user it is meant to help.
  renderCreditsInSettings();
  setValueText(document.getElementById('qp-auto-latency-state'),
    autoLatency !== 'on' ? 'Off'
      : (lastAutoLatencyMs ? `On \u00b7 ${lastAutoLatencyMs > 0 ? '+' : ''}${lastAutoLatencyMs}ms` : 'On'));
  setValueText(document.getElementById('qp-default-latency-state'), useDefaultLatency ? 'On' : 'Off');
  const sbDef = document.getElementById('sidebar-btn-default-latency');
  if (sbDef) sbDef.classList.toggle('active', !!useDefaultLatency);
  const sbAuto = document.getElementById('sidebar-btn-auto-latency');
  if (sbAuto) sbAuto.classList.toggle('active', autoLatency === 'on');
  setValueText(document.getElementById('qp-opacity-state'), OPACITY_LABELS[opacityIndex] || 'Off');

  const typeSlider = document.getElementById('slider-typescale');
  if (typeSlider && parseInt(typeSlider.value, 10) !== lyricFontSize) {
    typeSlider.value = lyricFontSize;
  }
  const typeBadge = document.getElementById('badge-typescale');
  if (typeBadge) setValueText(typeBadge, `${lyricFontSize}px`);

  updateLatencyUI();
  renderDiagnostics();

  const cornerAttrOn = Settings.get('cornerAttribution', '1') !== '0';
  setValueText(document.getElementById('qp-corner-attr-state'), cornerAttrOn ? 'On' : 'Off');
  const creditsPill = document.getElementById('sp-credits-corner-pill');
  if (creditsPill) setValueText(creditsPill, cornerAttrOn ? 'On' : 'Off');
  const creditsCornerState = document.getElementById('qp-credits-corner-attr-state');
  if (creditsCornerState) setValueText(creditsCornerState, cornerAttrOn ? 'On' : 'Off');

  const trackCardOn = Settings.get('showTrackCard', '1') !== '0';
  setValueText(document.getElementById('qp-track-card-state'), trackCardOn ? 'On' : 'Off');

  const quickControlsOn = Settings.get('showQuickControls', '1') !== '0';
  setValueText(document.getElementById('qp-quick-controls-state'), quickControlsOn ? 'On' : 'Off');

  const countdownChipOn = Settings.get('showCountdownChip', '1') !== '0';
  setValueText(document.getElementById('qp-countdown-chip-state'), countdownChipOn ? 'On' : 'Off');

  syncSettingsGroupSummaries();
  if (typeof window.syncIslandControls === 'function') {
    window.syncIslandControls();
  }
  if (window.ProfileManager && typeof window.ProfileManager.renderSidebar === 'function') {
    window.ProfileManager.renderSidebar();
  }
}

// =========================================================
// Motion preference
// Reduced motion honours the OS setting by default and is also a manual toggle.
// It drops decorative movement (orbs, dots, word sway/pop) but always keeps the
// lyric fill, which carries information rather than decoration.
// =========================================================
let reducedMotion = false;

function clearCharWaveTransforms(sDom) {
  if (!sDom) return;
  if (sDom._hasCharWave) {
    sDom._hasCharWave = false;
    for (let c = 0; c < (sDom.numChars || 0); c++) {
      if (sDom.baseChars && sDom.baseChars[c]) sDom.baseChars[c].style.transform = '';
      if (sDom.highlightChars && sDom.highlightChars[c]) sDom.highlightChars[c].style.transform = '';
    }
  }
  clearRevealInlineStyles(sDom);
}

function clearSwayTransforms() {
  if (lyricSpringEngine) lyricSpringEngine.clearAll();
  if (lineCascadeEngine) lineCascadeEngine.clearAll();
  for (let i = 0; i < lyricDom.length; i++) {
    const lDom = lyricDom[i];
    if (!lDom || !lDom.words) continue;
    for (let w = 0; w < lDom.words.length; w++) {
      const wDom = lDom.words[w];
      for (let s = 0; s < wDom.syllables.length; s++) {
        const sDom = wDom.syllables[s];
        clearCharWaveTransforms(sDom);
        if (clearLegacySyllableTransformsFn) clearLegacySyllableTransformsFn(sDom);
        if (sDom && sDom.element && sDom.element.style && sDom.element.style.transform) {
          sDom.element.style.transform = '';
        }
      }
    }
  }
}
if (typeof window !== 'undefined') window.clearSwayTransforms = clearSwayTransforms;

function applyMotionPreference() {
  document.documentElement.classList.toggle('reduce-motion', reducedMotion);
  if (reducedMotion) clearSwayTransforms();
  if (reducedMotion) resetTilt();
  if (reducedMotion) stopBeatEngine(); else startBeatEngine();
  if (reducedMotion) stopMomentEngine(); else startMomentEngine();
  syncSettingsPanel();
}

function toggleMotion() {
  reducedMotion = !reducedMotion;
  Settings.set('motion', reducedMotion ? 'reduced' : 'full');
  applyMotionPreference();
}

// Motion style scales every variant: subtle dials the whole engine down, wild
// pushes the chorus and hold variants much harder.
function cycleMotionStyle() {
  const idx = MOTION_STYLES.indexOf(motionStyle);
  motionStyle = MOTION_STYLES[(idx + 1) % MOTION_STYLES.length];
  Settings.set('motionStyle', motionStyle);
  clearSwayTransforms();
  syncSettingsPanel();
  renderDiagnostics();
  wakeRenderLoop();
  if (lyrics.length > 0) renderProgress(playheadMs + latencyOffsetMs);
}

// =========================================================
// Beat-Synced Background Pulse
// The rhythm model lives in Python (core/beat.py) and arrives as a plan of runs
// — [startMs, endMs, strength] — marking where the track is actually driven.
// It is built there for three reasons: that side can see the onset stream before
// this side rewrites syllable durations, it is unit-testable in Python, and the
// decision is more involved than a render loop should carry. What is left here is
// small: land the pulse ON the beat, scale it to the current strength, and rest
// wherever the plan says the track is not driven.
//
// The pulse drives the NORMAL background — the ambient backdrop that is always
// present, same layers and colours, no separate glow element — with the album art
// breathing along with it. Modes: Subtle (default) / Bold / Off.
// =========================================================
// =========================================================
// 5-Level Visual Effects Engine & Audio-DSP Clock Timing Architecture
// =========================================================
const EFFECT_LEVEL_LABELS = ['Off', 'Minimal', 'Subtle', 'Vivid', 'Apex'];
const BEAT_LEVEL_SCALES = [0, 0.40, 0.75, 1.05, 1.40];
const CHROMA_LEVEL_SCALES = [0, 0.45, 0.90, 1.50, 2.30];
const AMBIENT_LEVEL_COUNTS = [0, 14, 28, 48, 80];
const AMBIENT_LEVEL_OPACITIES = [0, 0.35, 0.62, 0.88, 1.0];
const MOMENT_LEVEL_DEPTHS = [0, 0.35, 0.65, 1.0, 1.45];
const TILT_LEVEL_AMPS = [0, 0.35, 0.70, 1.20, 1.70];

let beatLevel = 2;
let chromaLevel = 2;
let ambientLevel = 2;
let momentLevel = 2;
let tiltLevel = 2;

// Backward-compatible string mode mappings
function getLegacyMode(lvl) {
  if (lvl === 0) return 'off';
  if (lvl >= 3) return 'bold';
  return 'on';
}

function parseLevelSetting(val, fallback = 2) {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'number') return Math.max(0, Math.min(4, Math.round(val)));
  if (val === 'off' || val === '0') return 0;
  if (val === 'min' || val === '1') return 1;
  if (val === 'on' || val === 'subtle' || val === '2') return 2;
  if (val === 'bold' || val === 'vivid' || val === '3') return 3;
  if (val === 'apex' || val === '4') return 4;
  const num = parseInt(val, 10);
  return isNaN(num) ? fallback : Math.max(0, Math.min(4, num));
}

let beatMode = 'on';
const BEAT_MODES = ['on', 'bold', 'off'];
const BEAT_LABELS = { on: 'Subtle', bold: 'Bold', off: 'Off' };

const MOMENT_MODES = ['on', 'bold', 'off'];
const MOMENT_LABELS = { on: 'Subtle', bold: 'Bold', off: 'Off' };
const MOMENT_DEPTH = { on: 0.6, bold: 1 };
let momentsMode = 'on';

const AMBIENT_MODES = ['on', 'bold', 'off'];
const AMBIENT_LABELS = { on: 'Subtle', bold: 'Bold', off: 'Off' };
const AMBIENT_LEVEL = { on: 0.62, bold: 1, off: 0 };
let ambientMode = 'on';

const TILT_MODES = ['on', 'bold', 'off'];
const TILT_LABELS = { on: 'Subtle', bold: 'Bold', off: 'Off' };
const TILT_AMP = { on: 0.7, bold: 1.2, off: 0 };
let tiltMode = 'on';

let sliderBeat = parseInt(Settings.get('sliderBeat', '45'), 10);
if (isNaN(sliderBeat)) sliderBeat = 45;
let sliderBeatBg = parseInt(Settings.get('sliderBeatBg', '100'), 10);
if (isNaN(sliderBeatBg)) sliderBeatBg = 100;
let sliderBgSpeed = parseInt(Settings.get('sliderBgSpeed', '100'), 10);
if (isNaN(sliderBgSpeed)) sliderBgSpeed = 100;
let sliderBeatArt = parseInt(Settings.get('sliderBeatArt', '100'), 10);
if (isNaN(sliderBeatArt)) sliderBeatArt = 100;
let sliderBeatWarp = parseInt(Settings.get('sliderBeatWarp', '0'), 10);
if (isNaN(sliderBeatWarp)) sliderBeatWarp = 0;
let sliderChroma = parseInt(Settings.get('sliderChroma', '30'), 10);
if (isNaN(sliderChroma)) sliderChroma = 30;
let sliderArt = parseInt(Settings.get('sliderArt', '40'), 10);
if (isNaN(sliderArt)) sliderArt = 40;
let sliderParticles = parseInt(Settings.get('sliderParticles', '28'), 10);
if (isNaN(sliderParticles)) sliderParticles = 28;
let sliderParticleOpacity = parseInt(Settings.get('sliderParticleOpacity', '80'), 10);
if (isNaN(sliderParticleOpacity)) sliderParticleOpacity = 80;
let sliderParticleSize = parseInt(Settings.get('sliderParticleSize', '70'), 10);
if (isNaN(sliderParticleSize)) sliderParticleSize = 70;
let sliderMoments = parseInt(Settings.get('sliderMoments', '35'), 10);
if (isNaN(sliderMoments)) sliderMoments = 35;
let sliderTilt = parseInt(Settings.get('sliderTilt', '50'), 10);
if (isNaN(sliderTilt)) sliderTilt = 50;

// Background Blur & Posterize Variables (Discrete Color Quantization & Blur Tuning)
let sliderBgBlur = parseInt(Settings.get('sliderBgBlur', '14'), 10);
if (isNaN(sliderBgBlur)) sliderBgBlur = 14;
let sliderBgPosterize = parseInt(Settings.get('sliderBgPosterize', '0'), 10);
if (isNaN(sliderBgPosterize)) sliderBgPosterize = 0;
let sliderBgContrast = parseInt(Settings.get('sliderBgContrast', '128'), 10);
if (isNaN(sliderBgContrast)) sliderBgContrast = 128;
let sliderBgDim = parseInt(Settings.get('sliderBgDim', '74'), 10);
if (isNaN(sliderBgDim)) sliderBgDim = 74;

let posterizeStyle = Settings.get('posterizeStyle', 'off');
const POSTERIZE_STYLES = ['off', 'silk', 'pop', 'graphic'];
const POSTERIZE_LABELS = { off: 'Off', silk: 'Silkscreen', pop: 'Pop Art', graphic: 'Graphic' };
let bgJitter = Settings.get('bgJitter', 'off') === 'on';
let posterizeAnimRaf = null;
let effectiveBgBlurPx = 38;
let coverLayerToken = 0;

function applyEffectiveBgBlur(posterizeVal, baseBlurVal) {
  const p = Math.max(0, Math.min(100, parseInt(posterizeVal, 10) || 0));
  const base = Math.max(0, parseInt(baseBlurVal !== undefined ? baseBlurVal : sliderBgBlur, 10) || 0);
  // Organic transition: at 0% posterize, lush dreamy blur (38px).
  // At 100% posterize, crisp reduced blur (base, default 14px).
  const ambientBlur = Math.max(38, base);
  const t = p / 100;
  const effectivePx = Math.round(ambientBlur * (1 - t) + base * t);
  effectiveBgBlurPx = effectivePx;

  document.documentElement.style.setProperty('--bg-blur', `${effectivePx}px`);
  for (const ab of document.querySelectorAll('.ambient-backdrop')) {
    ab.style.setProperty('--bg-blur', `${effectivePx}px`);
  }
  scheduleCoverRebake();
  return effectivePx;
}

function applyBgBlur(val) {
  const px = Math.max(0, parseInt(val, 10) || 0);
  sliderBgBlur = px;
  applyEffectiveBgBlur(sliderBgPosterize, px);
}
window.applyBgBlur = applyBgBlur;

function applyPosterizeFilter(val) {
  val = Math.max(0, Math.min(100, parseInt(val, 10) || 0));

  // Dynamically modulate effective background blur alongside posterize transition
  applyEffectiveBgBlur(val, sliderBgBlur);
  scheduleCoverRebake();
}
window.applyPosterizeFilter = applyPosterizeFilter;

function toggleBgJitter() {
  bgJitter = !bgJitter;
  Settings.set('bgJitter', bgJitter ? 'on' : 'off');
  const el = document.getElementById('qp-bg-jitter-state');
  if (el) setValueText(el, bgJitter ? 'On' : 'Off');
  applyPosterizeFilter(sliderBgPosterize);
  if (window.ProfileManager) window.ProfileManager.syncFromCurrentVisuals();
  syncSettingsPanel();
}
window.toggleBgJitter = toggleBgJitter;

function applyBgContrast(val) {
  const pct = Math.max(80, Math.min(200, parseInt(val, 10) || 128));
  const c = (pct / 100).toFixed(2);
  document.documentElement.style.setProperty('--bg-contrast', c);
  for (const ab of document.querySelectorAll('.ambient-backdrop')) {
    ab.style.setProperty('--bg-contrast', c);
  }
  scheduleCoverRebake();
}
window.applyBgContrast = applyBgContrast;

function applyBgDim(val) {
  const pct = Math.max(20, Math.min(100, parseInt(val, 10) || 74));
  const b = (pct / 100).toFixed(2);
  document.documentElement.style.setProperty('--bg-brightness', b);
  document.documentElement.style.setProperty('--bg-base-op', b);
  for (const ab of document.querySelectorAll('.ambient-backdrop')) {
    ab.style.setProperty('--bg-brightness', b);
    ab.style.setProperty('--bg-base-op', b);
  }
  scheduleCoverRebake();
}
window.applyBgDim = applyBgDim;

function animatePosterizeTransition(targetVal, targetContrast, duration = 320) {
  if (posterizeAnimRaf) {
    cancelAnimationFrame(posterizeAnimRaf);
    posterizeAnimRaf = null;
  }
  const startVal = sliderBgPosterize;
  const startContrast = sliderBgContrast;
  const startTime = performance.now();

  function step(now) {
    const elapsed = now - startTime;
    const progress = Math.min(1, elapsed / duration);
    const ease = 1 - Math.pow(1 - progress, 3);
    const curVal = Math.round(startVal + (targetVal - startVal) * ease);
    const curContrast = Math.round(startContrast + (targetContrast - startContrast) * ease);

    sliderBgPosterize = curVal;
    sliderBgContrast = curContrast;
    applyPosterizeFilter(curVal);
    applyBgContrast(curContrast);

    const slider = document.getElementById('slider-bg-posterize');
    if (slider) slider.value = curVal;
    const badge = document.getElementById('badge-bg-posterize');
    if (badge) badge.textContent = curVal === 0 ? 'Off' : `${curVal}%`;

    const sliderC = document.getElementById('slider-bg-contrast');
    if (sliderC) sliderC.value = curContrast;
    const badgeC = document.getElementById('badge-bg-contrast');
    if (badgeC) badgeC.textContent = `${curContrast}%`;

    if (progress < 1) {
      posterizeAnimRaf = requestAnimationFrame(step);
    } else {
      posterizeAnimRaf = null;
      sliderBgPosterize = targetVal;
      sliderBgContrast = targetContrast;
      applyPosterizeFilter(targetVal);
      applyBgContrast(targetContrast);
      Settings.set('sliderBgPosterize', targetVal);
      Settings.set('sliderBgContrast', targetContrast);
      syncVisualSliders();
    }
  }
  posterizeAnimRaf = requestAnimationFrame(step);
}

function cyclePosterizeMode() {
  const idx = POSTERIZE_STYLES.indexOf(posterizeStyle);
  posterizeStyle = POSTERIZE_STYLES[(idx + 1) % POSTERIZE_STYLES.length];
  Settings.set('posterizeStyle', posterizeStyle);

  let targetPosterize = 0;
  let targetContrast = 110;

  if (posterizeStyle === 'silk') {
    targetPosterize = 55;
    targetContrast = 128;
  } else if (posterizeStyle === 'pop') {
    targetPosterize = 75;
    targetContrast = 155;
  } else if (posterizeStyle === 'graphic') {
    targetPosterize = 100;
    targetContrast = 180;
  } else if (posterizeStyle === 'off') {
    targetPosterize = 0;
    targetContrast = 110;
  }

  setValueText(document.getElementById('qp-bg-posterize-state'), POSTERIZE_LABELS[posterizeStyle] || 'Off');
  animatePosterizeTransition(targetPosterize, targetContrast);

  if (window.ProfileManager) window.ProfileManager.syncFromCurrentVisuals();
  syncSettingsPanel();
}
window.cyclePosterizeMode = cyclePosterizeMode;

// Adjustable UI animation frame rate (0 = Auto / native display refresh)
const ANIM_FPS_MODES = [0, 60, 90, 120, 144];
let animFpsMode = (() => {
  const saved = parseInt(Settings.get('animFps', '0'), 10);
  return ANIM_FPS_MODES.includes(saved) ? saved : 0;
})();
function animFpsLabel(v) {
  return v > 0 ? `${v} fps` : 'Auto';
}
function cycleAnimFps() {
  const idx = ANIM_FPS_MODES.indexOf(animFpsMode);
  animFpsMode = ANIM_FPS_MODES[(idx + 1) % ANIM_FPS_MODES.length];
  Settings.set('animFps', String(animFpsMode));
  const el = document.getElementById('qp-anim-fps-state');
  if (el) setValueText(el, animFpsLabel(animFpsMode));
  flashOptionFeedback(document.getElementById('qp-anim-fps'), 'heal');
}
window.cycleAnimFps = cycleAnimFps;

function _easeOutQuint(t) {
  const u = 1 - t;
  return 1 - u * u * u * u * u;
}

// Single synchronized rAF height animator that moves a panel AND .sp-sheet together
let _sheetAnimState = null;
function flushSheetAnimation() {
  if (!_sheetAnimState) return;
  const prev = _sheetAnimState;
  _sheetAnimState = null;
  if (prev.raf) {
    cancelAnimationFrame(prev.raf);
    prev.raf = 0;
  }
  const sheet = document.querySelector('.sp-sheet');
  if (sheet) {
    sheet.classList.remove('is-resizing-height');
    sheet.style.height = '';
  }
  if (prev.onDone) {
    const done = prev.onDone;
    prev.onDone = null;
    done();
  }
}

function animateSheetHeight(startSheetH, endSheetH, durationMs, onStep, onDone) {
  const sheet = document.querySelector('.sp-sheet');
  const maxH = sheet ? (parseFloat(getComputedStyle(sheet).maxHeight) || window.innerHeight * 0.88) : window.innerHeight * 0.88;
  const clampedStart = Math.min(maxH, Math.max(0, startSheetH));
  const clampedEnd = Math.min(maxH, Math.max(0, endSheetH));
  const isStaticSheet = Math.abs(clampedEnd - clampedStart) < 1;

  if (_sheetAnimState) {
    flushSheetAnimation();
  }

  const st = { raf: 0, startTs: 0, lastPaintTs: 0, onDone: onDone || null };
  _sheetAnimState = st;

  if (sheet) {
    sheet.classList.add('is-resizing-height');
    sheet.style.height = `${clampedStart.toFixed(2)}px`;
  }

  const finish = () => {
    st.raf = 0;
    if (_sheetAnimState === st) _sheetAnimState = null;
    if (sheet) {
      sheet.classList.remove('is-resizing-height');
      sheet.style.height = '';
    }
    if (st.onDone) {
      const done = st.onDone;
      st.onDone = null;
      done();
    }
  };

  const step = (ts) => {
    if (_sheetAnimState !== st) return;
    if (!st.startTs) st.startTs = ts;
    const minInterval = animFpsMode > 0 ? (1000 / animFpsMode) - 1.5 : 0;
    const elapsed = ts - st.startTs;
    const rawT = Math.min(1, elapsed / Math.max(1, durationMs));

    if (rawT < 1 && minInterval > 0 && st.lastPaintTs && (ts - st.lastPaintTs) < minInterval) {
      st.raf = requestAnimationFrame(step);
      return;
    }
    st.lastPaintTs = ts;
    const e = _easeOutQuint(rawT);

    if (sheet) {
      if (isStaticSheet) {
        sheet.style.height = `${clampedStart.toFixed(2)}px`;
      } else {
        const sh = clampedStart + (clampedEnd - clampedStart) * e;
        sheet.style.height = `${sh.toFixed(2)}px`;
      }
    }
    if (onStep) onStep(e, rawT);

    if (rawT < 1) {
      st.raf = requestAnimationFrame(step);
    } else {
      finish();
    }
  };

  st.raf = requestAnimationFrame(step);
}

function toggleSubSection(id) {
  const section = document.getElementById(id);
  const btn = document.querySelector(`[aria-controls="${id}"]`);
  if (!section) return;
  const willOpen = section.hidden;
  if (btn) {
    btn.setAttribute('aria-expanded', String(willOpen));
    btn.classList.toggle('sp-expanded', willOpen);
  }
  Settings.set(`expand_${id}`, willOpen ? '1' : '0');

  if (document.documentElement.classList.contains('reduce-motion')) {
    section.hidden = !willOpen;
    return;
  }

  const sheet = document.querySelector('.sp-sheet');
  const startSheetH = sheet ? sheet.getBoundingClientRect().height : 0;
  const startH = section.hidden ? 0 : section.getBoundingClientRect().height;
  section.classList.add('is-animating');
  let endH = 0;
  if (willOpen) {
    section.hidden = false;
    section.style.height = 'auto';
    endH = section.scrollHeight;
    section.style.height = `${startH}px`;
    section.style.opacity = '0';
  }
  const endSheetH = startSheetH + (endH - startH);

  animateSheetHeight(
    startSheetH,
    endSheetH,
    willOpen ? 300 : 250,
    (e) => {
      const h = startH + (endH - startH) * e;
      section.style.height = `${h.toFixed(2)}px`;
      section.style.opacity = willOpen ? e.toFixed(3) : (1 - Math.min(1, e * 1.4)).toFixed(3);
    },
    () => {
      if (!willOpen) section.hidden = true;
      section.classList.remove('is-animating');
      section.style.height = '';
      section.style.opacity = '';
    }
  );
}
window.toggleSubSection = toggleSubSection;

function restoreSubSections() {
  ['beat-sub', 'air-sub', 'bg-sub'].forEach(id => {
    const isExpanded = Settings.get(`expand_${id}`, '0') === '1';
    const section = document.getElementById(id);
    const btn = document.querySelector(`[aria-controls="${id}"]`);
    if (section && btn && isExpanded) {
      section.hidden = false;
      btn.setAttribute('aria-expanded', 'true');
      btn.classList.add('sp-expanded');
    }
  });
}
window.restoreSubSections = restoreSubSections;

function syncVisualSliders() {
  const sliders = [
    { id: 'slider-beat', badge: 'badge-beat', val: sliderBeat, unit: '%' },
    { id: 'slider-beat-bg', badge: 'badge-beat-bg', val: sliderBeatBg, unit: '%' },
    { id: 'slider-bg-speed', badge: 'badge-bg-speed', val: sliderBgSpeed, unit: '%' },
    { id: 'slider-beat-art', badge: 'badge-beat-art', val: sliderBeatArt, unit: '%' },
    { id: 'slider-beat-warp', badge: 'badge-beat-warp', val: sliderBeatWarp, unit: '%' },
    { id: 'slider-chroma', badge: 'badge-chroma', val: sliderChroma, unit: '%' },
    { id: 'slider-art', badge: 'badge-art', val: sliderArt, unit: '%' },
    { id: 'slider-particles', badge: 'badge-particles', val: sliderParticles, unit: ' motes' },
    { id: 'slider-particle-opacity', badge: 'badge-particle-opacity', val: sliderParticleOpacity, unit: '%' },
    { id: 'slider-particle-size', badge: 'badge-particle-size', val: sliderParticleSize, unit: '%' },
    { id: 'slider-moments', badge: 'badge-moments', val: sliderMoments, unit: '%' },
    { id: 'slider-tilt', badge: 'badge-tilt', val: sliderTilt, unit: '%' },
    { id: 'slider-bg-blur', badge: 'badge-bg-blur', val: sliderBgBlur, unit: 'px' },
    { id: 'slider-bg-posterize', badge: 'badge-bg-posterize', val: sliderBgPosterize, unit: '%' },
    { id: 'slider-bg-contrast', badge: 'badge-bg-contrast', val: sliderBgContrast, unit: '%' },
    { id: 'slider-bg-dim', badge: 'badge-bg-dim', val: sliderBgDim, unit: '%' }
  ];
  for (const s of sliders) {
    const el = document.getElementById(s.id);
    if (el) el.value = s.val;
    const b = document.getElementById(s.badge);
    if (b) b.textContent = (s.id === 'slider-bg-blur' && s.val === 0) ? '0px' : (s.val === 0 ? 'Off' : `${s.val}${s.unit}`);
  }
  document.documentElement.style.setProperty('--beat-bg-scale', (sliderBeatBg / 100).toFixed(2));
  document.documentElement.style.setProperty('--beat-art-scale', (sliderBeatArt / 100).toFixed(2));
  document.documentElement.style.setProperty('--art-slider-scale', (sliderArt / 100).toFixed(2));
  document.documentElement.style.setProperty('--tilt-amp', String((sliderTilt / 100) * 1.2));
  applyBgBlur(sliderBgBlur);
  applyPosterizeFilter(sliderBgPosterize);
  applyBgContrast(sliderBgContrast);
  applyBgDim(sliderBgDim);
  restoreSubSections();
  if (typeof window.syncIslandControls === 'function') {
    window.syncIslandControls();
  }
}
window.syncVisualSliders = syncVisualSliders;

function onVisualSliderInput(name, value) {
  const val = Math.max(0, parseInt(value, 10) || 0);
  if (name === 'beat') {
    sliderBeat = val;
    beatLevel = val === 0 ? 0 : (val < 25 ? 1 : (val < 60 ? 2 : (val < 85 ? 3 : 4)));
    const b = document.getElementById('badge-beat');
    if (b) b.textContent = val === 0 ? 'Off' : `${val}%`;
    const is = document.getElementById('island-slider-beat');
    if (is && parseInt(is.value, 10) !== val) is.value = val;
    const ib = document.getElementById('island-badge-beat');
    if (ib) ib.textContent = val === 0 ? 'Off' : `${val}%`;
    notifyBackdropMeshDirty();
  } else if (name === 'beat-bg') {
    sliderBeatBg = val;
    document.documentElement.style.setProperty('--beat-bg-scale', (val / 100).toFixed(2));
    const b = document.getElementById('badge-beat-bg');
    if (b) b.textContent = val === 0 ? 'Off' : `${val}%`;
    notifyBackdropMeshDirty();
  } else if (name === 'bg-speed') {
    sliderBgSpeed = val;
    const b = document.getElementById('badge-bg-speed');
    if (b) b.textContent = val === 0 ? 'Frozen' : `${val}%`;
    notifyBackdropMeshDirty();
  } else if (name === 'beat-art') {
    sliderBeatArt = val;
    document.documentElement.style.setProperty('--beat-art-scale', (val / 100).toFixed(2));
    const b = document.getElementById('badge-beat-art');
    if (b) b.textContent = val === 0 ? 'Off' : `${val}%`;
  } else if (name === 'beat-warp') {
    sliderBeatWarp = val;
    const b = document.getElementById('badge-beat-warp');
    if (b) b.textContent = val === 0 ? 'Off' : `${val}%`;
    notifyBackdropMeshDirty();
  } else if (name === 'chroma') {
    sliderChroma = val;
    chromaLevel = val === 0 ? 0 : 2;
    if (val === 0) setChromaOffset(0);
    const b = document.getElementById('badge-chroma');
    if (b) b.textContent = val === 0 ? 'Off' : `${val}%`;
  } else if (name === 'art') {
    sliderArt = val;
    document.documentElement.style.setProperty('--art-slider-scale', (val / 100).toFixed(2));
    const b = document.getElementById('badge-art');
    if (b) b.textContent = val === 0 ? 'Off' : `${val}%`;
  } else if (name === 'particles') {
    sliderParticles = val;
    ambientLevel = val === 0 ? 0 : 2;
    if (window.airPipeline) {
      if (val === 0) {
        if (window.airPipeline.ctx && window.airPipeline.canvas) {
          window.airPipeline.ctx.clearRect(0, 0, window.airPipeline.canvas.width, window.airPipeline.canvas.height);
        }
        window.airPipeline.pool.clear();
      } else if (window.airPipeline.pool.count === 0) {
        window.airPipeline.seedParticles();
      }
    }
    const b = document.getElementById('badge-particles');
    if (b) b.textContent = val === 0 ? 'Off' : `${val} motes`;
  } else if (name === 'particle-opacity') {
    sliderParticleOpacity = val;
    const b = document.getElementById('badge-particle-opacity');
    if (b) b.textContent = `${val}%`;
  } else if (name === 'particle-size') {
    sliderParticleSize = val;
    const b = document.getElementById('badge-particle-size');
    if (b) b.textContent = `${val}%`;
  } else if (name === 'moments') {
    sliderMoments = val;
    momentLevel = val === 0 ? 0 : 2;
    if (val === 0) releaseMomentGrade();
    const b = document.getElementById('badge-moments');
    if (b) b.textContent = val === 0 ? 'Off' : `${val}%`;
  } else if (name === 'tilt') {
    sliderTilt = val;
    tiltLevel = val === 0 ? 0 : 2;
    document.documentElement.style.setProperty('--tilt-amp', String((val / 100) * 1.2));
    if (val === 0) resetTilt();
    const b = document.getElementById('badge-tilt');
    if (b) b.textContent = val === 0 ? 'Off' : `${val}%`;
  } else if (name === 'bg-blur') {
    sliderBgBlur = val;
    applyBgBlur(val);
    const b = document.getElementById('badge-bg-blur');
    if (b) b.textContent = `${val}px`;
    const is = document.getElementById('island-slider-bg-blur');
    if (is && parseInt(is.value, 10) !== val) is.value = val;
    const ib = document.getElementById('island-badge-bg-blur');
    if (ib) ib.textContent = `${val}px`;
  } else if (name === 'bg-posterize') {
    if (posterizeAnimRaf) {
      cancelAnimationFrame(posterizeAnimRaf);
      posterizeAnimRaf = null;
    }
    sliderBgPosterize = val;
    applyPosterizeFilter(val);
    const b = document.getElementById('badge-bg-posterize');
    if (b) b.textContent = val === 0 ? 'Off' : `${val}%`;
    if (val === 0) posterizeStyle = 'off';
    else if (val >= 90) posterizeStyle = 'graphic';
    else if (val >= 70) posterizeStyle = 'pop';
    else posterizeStyle = 'silk';
    setValueText(document.getElementById('qp-bg-posterize-state'), POSTERIZE_LABELS[posterizeStyle] || 'Off');
  } else if (name === 'bg-contrast') {
    sliderBgContrast = val;
    applyBgContrast(val);
    const b = document.getElementById('badge-bg-contrast');
    if (b) b.textContent = `${val}%`;
  } else if (name === 'bg-dim') {
    sliderBgDim = val;
    applyBgDim(val);
    const b = document.getElementById('badge-bg-dim');
    if (b) b.textContent = `${val}%`;
    const is = document.getElementById('island-slider-bg-dim');
    if (is && parseInt(is.value, 10) !== val) is.value = val;
    const ib = document.getElementById('island-badge-bg-dim');
    if (ib) ib.textContent = `${val}%`;
  }
}

function onVisualSliderChange(name, value) {
  onVisualSliderChange_handler(name, value);
}

function onVisualSliderChange_handler(name, value) {
  onVisualSliderInput(name, value);
  const val = Math.max(0, parseInt(value, 10) || 0);
  if (name === 'beat') {
    Settings.set('sliderBeat', val);
    Settings.set('beatLevel', beatLevel);
    startBeatEngine();
  } else if (name === 'beat-bg') {
    Settings.set('sliderBeatBg', val);
  } else if (name === 'bg-speed') {
    Settings.set('sliderBgSpeed', val);
  } else if (name === 'beat-art') {
    Settings.set('sliderBeatArt', val);
  } else if (name === 'beat-warp') {
    Settings.set('sliderBeatWarp', val);
  } else if (name === 'chroma') {
    Settings.set('sliderChroma', val);
    Settings.set('chromaLevel', chromaLevel);
  } else if (name === 'art') {
    Settings.set('sliderArt', val);
  } else if (name === 'particles') {
    Settings.set('sliderParticles', val);
    Settings.set('ambientLevel', ambientLevel);
  } else if (name === 'particle-opacity') {
    Settings.set('sliderParticleOpacity', val);
  } else if (name === 'particle-size') {
    Settings.set('sliderParticleSize', val);
  } else if (name === 'moments') {
    Settings.set('sliderMoments', val);
    Settings.set('momentLevel', momentLevel);
    startMomentEngine();
  } else if (name === 'tilt') {
    Settings.set('sliderTilt', val);
    Settings.set('tiltLevel', tiltLevel);
    if (val === 0) resetTilt();
  } else if (name === 'bg-blur') {
    Settings.set('sliderBgBlur', val);
  } else if (name === 'bg-posterize') {
    Settings.set('sliderBgPosterize', val);
    Settings.set('posterizeStyle', posterizeStyle);
  } else if (name === 'bg-contrast') {
    Settings.set('sliderBgContrast', val);
  } else if (name === 'bg-dim') {
    Settings.set('sliderBgDim', val);
  }
  if (window.ProfileManager) window.ProfileManager.syncFromCurrentVisuals();
  syncSettingsPanel();
  wakeRenderLoop();
}
window.onVisualSliderInput = onVisualSliderInput;
window.onVisualSliderChange = onVisualSliderChange;

function syncSegmentedControls() {
  syncVisualSliders();
}
window.syncSegmentedControls = syncSegmentedControls;

function setEffectLevel(name, level) {
  level = Math.max(0, Math.min(4, parseInt(level, 10) || 0));
  const lvlToPct = [0, 25, 45, 75, 100];
  const lvlToMotes = [0, 14, 28, 48, 80];
  if (name === 'beat') {
    beatLevel = level;
    beatMode = getLegacyMode(level);
    sliderBeat = lvlToPct[level];
    Settings.set('sliderBeat', sliderBeat);
    Settings.set('beatLevel', level);
    Settings.set('beatMode', beatMode);
    startBeatEngine();
  } else if (name === 'chroma') {
    chromaLevel = level;
    sliderChroma = lvlToPct[level];
    Settings.set('sliderChroma', sliderChroma);
    Settings.set('chromaLevel', level);
    if (chromaLevel === 0) setChromaOffset(0);
  } else if (name === 'ambient') {
    ambientLevel = level;
    ambientMode = getLegacyMode(level);
    sliderParticles = lvlToMotes[level];
    Settings.set('sliderParticles', sliderParticles);
    Settings.set('ambientLevel', level);
    Settings.set('ambientMode', ambientMode);
    applyAmbientMode();
  } else if (name === 'moments') {
    momentLevel = level;
    momentsMode = getLegacyMode(level);
    sliderMoments = lvlToPct[level];
    Settings.set('sliderMoments', sliderMoments);
    Settings.set('momentLevel', level);
    Settings.set('momentsMode', momentsMode);
    startMomentEngine();
  } else if (name === 'tilt') {
    tiltLevel = level;
    tiltMode = getLegacyMode(level);
    sliderTilt = lvlToPct[level];
    Settings.set('sliderTilt', sliderTilt);
    Settings.set('tiltLevel', level);
    Settings.set('tiltMode', tiltMode);
    applyTiltMode();
    if (tiltLevel === 0) resetTilt();
  }
  syncVisualSliders();
  if (window.ProfileManager) window.ProfileManager.syncFromCurrentVisuals();
  syncSettingsPanel();
  renderDiagnostics();
  wakeRenderLoop();
  if (lyrics && lyrics.length > 0) renderProgress(playheadMs + latencyOffsetMs);
}
window.setEffectLevel = setEffectLevel;

function cycleBeatMode() {
  setEffectLevel('beat', (beatLevel + 1) % 5);
}

function cycleChromaMode() {
  setEffectLevel('chroma', (chromaLevel + 1) % 5);
}

function cycleMoments() {
  setEffectLevel('moments', (momentLevel + 1) % 5);
}

function cycleAmbient() {
  setEffectLevel('ambient', (ambientLevel + 1) % 5);
}

function cycleTilt() {
  setEffectLevel('tilt', (tiltLevel + 1) % 5);
}

// =========================================================
// Beat Engine & Audio-DSP-Clock Synchronization
// =========================================================
let beatPlan = null;      // {bpm, periodMs, phaseMs, runs, phases, stats}
let beatPlanIndex = 0;    // cursor; the playhead usually walks forward
let beatPhaseIndex = 0;   // cursor for the build/drop spans
let beatPhase = null;     // 'build' | 'drop' | null, the shape the pulse is in
let beatBpm = 0;
let beatTargetStrength = 0;
let beatCurrentStrength = 0;
let beatGateOpen = false;
const BEAT_LEAD_FRAC = 0.16;

function beatRunAt(ms) {
  const runs = beatPlan && beatPlan.runs;
  if (!runs || runs.length === 0) return null;
  let i = Math.min(beatPlanIndex, runs.length - 1);
  while (i > 0 && ms < runs[i][0]) i--;
  while (i < runs.length - 1 && ms > runs[i][1]) i++;
  beatPlanIndex = i;
  const run = runs[i];
  return (ms >= run[0] && ms <= run[1]) ? run : null;
}

function beatPhaseAt(ms) {
  const phases = beatPlan && beatPlan.phases;
  if (!phases || phases.length === 0) return null;
  let i = Math.min(beatPhaseIndex, phases.length - 1);
  while (i > 0 && ms < phases[i][0]) i--;
  while (i < phases.length - 1 && ms > phases[i][1]) i++;
  beatPhaseIndex = i;
  const span = phases[i];
  return (ms >= span[0] && ms <= span[1]) ? span[2] : null;
}

function setBeatPhase(kind) {
  if (kind === beatPhase) return;
  beatPhase = kind;
  document.body.classList.toggle('beat-phase-build', kind === 'build');
  document.body.classList.toggle('beat-phase-drop', kind === 'drop');
}

function alignBeatToGrid(ms) {
  if (!beatPlan || !beatPlan.periodMs) return;
  const period = beatPlan.periodMs;
  const lead = period * BEAT_LEAD_FRAC;
  const nextBeat = beatPlan.phaseMs + Math.ceil((ms - beatPlan.phaseMs) / period) * period;
  const residue = (((nextBeat - ms - lead) % period) + period) % period;
  const delay = residue === 0 ? 0 : residue - period;
  document.body.style.setProperty('--beat-lead-ms', `${delay.toFixed(0)}ms`);
}

let lastBeatStrengthStr = '';
function setBodyBeatStrength(body, valStr) {
  if (!body || !body.style || lastBeatStrengthStr === valStr) return;
  lastBeatStrengthStr = valStr;
  body.style.setProperty('--beat-strength', valStr);
}

function stopBeatEngine() {
  beatPlanIndex = 0;
  beatPhaseIndex = 0;
  beatTargetStrength = 0;
  beatCurrentStrength = 0;
  beatGateOpen = false;
  setBeatPhase(null);
  const body = document.body;
  body.classList.remove('beat-on', 'beat-bold', 'beat-live');
  setBodyBeatStrength(body, '0');
  if (window.audioDspClock) window.audioDspClock.reset();
}

function startBeatEngine() {
  stopBeatEngine();
  if (beatLevel === 0 || reducedMotion || !beatPlan) return;
  const body = document.body;
  body.style.setProperty('--beat-ms', `${beatPlan.periodMs.toFixed(0)}ms`);
  body.classList.add(beatLevel >= 3 ? 'beat-bold' : 'beat-on');
  if (window.audioDspClock) window.audioDspClock.reset();
}

function pulseCoverage() {
  if (!beatPlan || !beatPlan.runs.length) return 0;
  const active = beatPlan.runs.reduce((sum, run) => sum + (run[1] - run[0]), 0);
  const span = beatPlan.runs[beatPlan.runs.length - 1][1] || 1;
  return Math.round((active / span) * 100);
}

function pulseRange() {
  if (!beatPlan || !beatPlan.runs.length) return '\u2014';
  let lo = 1, hi = 0;
  for (const run of beatPlan.runs) {
    if (run[2] < lo) lo = run[2];
    if (run[2] > hi) hi = run[2];
  }
  return `${lo.toFixed(1)}\u2013${hi.toFixed(1)}`;
}

function updateBeatEnvelope(dt) {
  const body = document.body;
  if (!body) return true;
  if (isLiveAudioFresh()) {
    return true;
  }
  if (!isPlaying || sliderBeat === 0 || beatLevel === 0 || reducedMotion || !beatPlan) {
    beatTargetStrength = 0;
    beatCurrentStrength = 0;
    beatGateOpen = false;
    if (body.classList.contains('beat-live')) {
      setBodyBeatStrength(body, '0');
      body.classList.remove('beat-live');
      setBeatPhase(null);
    }
    return true;
  }

  const clampedMs = Math.min(50, Math.max(0, dt || 16.6));
  const diff = beatTargetStrength - beatCurrentStrength;
  if (Math.abs(diff) <= 0.004 && beatTargetStrength === 0) {
    beatCurrentStrength = 0;
    if (body.classList.contains('beat-live')) {
      setBodyBeatStrength(body, '0');
      body.classList.remove('beat-live');
      setBeatPhase(null);
    }
    return true;
  }

  // Snappy attack (~180ms) so the pulse locks onto the groove quickly,
  // and smooth release (~520ms) so it fades naturally into quiet sections.
  const tauMs = diff > 0 ? 180 : 520;
  const alpha = Math.min(1, clampedMs / tauMs);
  beatCurrentStrength += diff * alpha;
  setBodyBeatStrength(body, Math.max(0, beatCurrentStrength).toFixed(3));
  return Math.abs(diff) < 0.004;
}

function updateBeatLive(ms) {
  if (audioReactiveMode === 'audio-reactive' && liveAudioFrame.active) {
    if (isLiveAudioFresh()) {
      return;
    }
    liveAudioFrame.active = false;
    lastLiveAudioFrameAt = 0;
  }
  const body = document.body;
  if (sliderBeat === 0 || beatLevel === 0 || reducedMotion || !beatPlan || !isPlaying) {
    beatTargetStrength = 0;
    beatCurrentStrength = 0;
    beatGateOpen = false;
    setBodyBeatStrength(body, '0');
    if (body.classList.contains('beat-live')) body.classList.remove('beat-live');
    setBeatPhase(null);
    return;
  }

  const run = beatRunAt(ms);
  const sliderFrac = sliderBeat / 100;
  // Normal driven runs in core/beat.py sit around 0.40–0.65 (STRENGTH_FLOOR = 0.4).
  // Keep the gate below that floor so driven sections stay locked instead of
  // only firing on rare peak bursts.
  const enterGate = Math.max(0.28, 0.48 - sliderFrac * 0.18);
  const exitGate = Math.max(0.20, enterGate - 0.10);
  const stasis = window.customizationModules && window.customizationModules.stasis;
  const stasisDamp = stasis ? Math.max(0, 1 - (stasis.stasisFactor || 0) * 1.35) : 1;

  const passesRunGate = !!(run && run[2] >= (beatGateOpen ? exitGate : enterGate) && stasisDamp > 0.05);
  const passesGrooveFallback = !passesRunGate && activeScrollLineIdx >= 0 && stasisDamp > 0.05;
  const live = body.classList.contains('beat-live');

  if (passesRunGate || passesGrooveFallback) {
    beatGateOpen = true;
    const scale = 0.35 + sliderFrac * 0.85;
    beatTargetStrength = passesRunGate
      ? Math.min(1, run[2] * scale * stasisDamp)
      : Math.min(1, 0.35 * sliderFrac * stasisDamp);
    if (!live) {
      // Seed slightly above 0 so entry feels immediate; updateBeatEnvelope() eases up.
      beatCurrentStrength = Math.min(beatTargetStrength, 0.08);
      setBodyBeatStrength(body, beatCurrentStrength.toFixed(3));
      alignBeatToGrid(ms);
      body.classList.add('beat-live');
    }
    setBeatPhase(beatPhaseAt(ms));
  } else {
    beatGateOpen = false;
    beatTargetStrength = 0;
    // updateBeatEnvelope() handles fading --beat-strength to 0 before removing .beat-live
  }
}

// =========================================================
// Critically Damped Spring Physics & Dynamic Chromatic Aberration
// =========================================================
let beatSpringPos = 0;
let beatSpringVel = 0;
let subSpringPos = 0;
let subSpringVel = 0;
let chromaAmount = 0;
let chromaOffsetCache = 0;

function setChromaOffset(px) {
  const rounded = Math.round(px * 20) / 20;
  if (rounded === chromaOffsetCache) return;
  chromaOffsetCache = rounded;

  const r = document.getElementById('chroma-r');
  const b = document.getElementById('chroma-b');
  // Target only the artwork elements (never the ambient light or text behind the art)
  const targets = [
    document.getElementById('track-art'),
    document.getElementById('side-art')
  ];
  if (rounded > 0.05) {
    if (r) r.setAttribute('dx', (-rounded).toFixed(2));
    if (b) b.setAttribute('dx', (rounded).toFixed(2));
    for (let i = 0; i < targets.length; i++) {
      const target = targets[i];
      if (target && !target.classList.contains('chroma-active')) {
        target.classList.add('chroma-active');
      }
    }
  } else {
    if (r) r.setAttribute('dx', '0');
    if (b) b.setAttribute('dx', '0');
    for (let i = 0; i < targets.length; i++) {
      const target = targets[i];
      if (target && target.classList.contains('chroma-active')) {
        target.classList.remove('chroma-active');
      }
    }
  }
}

let lastBeatScaleStr = '';
let lastLampBeatSpringStr = '';
let cachedBeatStageEls = null;
let cachedArtLightEls = null;
let cachedBeatBloomEl = null;
let lastBeatBloomOpStr = '';

// Beat-driven erratic background drift velocity state (GPU transform only)
let bgDriftPhase = 0;
let bgDriftSpeedVel = 0;
let bgKickX = 0;
let bgKickY = 0;
let bgKickVx = 0;
let bgKickVy = 0;
let bgRot = 0;
let bgRotVel = 0;
let bgSkewX = 0;
let bgSkewY = 0;
let bgSkewVx = 0;
let bgSkewVy = 0;

function updateBackdropDrift(clampedDt) {
  const _br = getBackdropRenderer();
  const coverActive = typeof isCoverBlurActive === 'function' ? isCoverBlurActive() : true;
  const meshActive = typeof isMeshActive === 'function' ? isMeshActive() : false;
  const layer = coverActive && _br ? _br.getCurrentCoverLayer() : null;
  const meshCanvas = meshActive && _br ? _br.getMeshCanvas() : null;
  const clearLayer = (el) => {
    if (el && el.classList && el.classList.contains('bg-drift-live')) {
      el.classList.remove('bg-drift-live');
      if (el.style) el.style.transform = '';
    }
  };
  if ((!layer || !layer.style) && (!meshCanvas || !meshCanvas.style || meshCanvas.hidden)) {
    bgDriftSpeedVel = 0;
    bgKickVx = 0; bgKickVy = 0; bgRotVel = 0;
    bgSkewVx = 0; bgSkewVy = 0;
    return true;
  }
  if (!isPlaying || reducedMotion || miniMode) {
    clearLayer(layer);
    clearLayer(meshCanvas);
    bgDriftSpeedVel = 0;
    bgKickVx = 0; bgKickVy = 0; bgRotVel = 0;
    bgSkewVx = 0; bgSkewVy = 0;
    return true;
  }

  const beatMove = sliderBeatBg / 100;       // 0..1.5: beat-driven movement, kicks & zoom
  const ambientSpeed = sliderBgSpeed / 100;  // 0..2.0: backdrop's own ambient drift speed
  const bgBeatScale = (sliderBeat > 0 && beatLevel > 0)
    ? (sliderBeat / 100) * beatMove
    : 0;
  const warpFrac = (sliderBeatWarp / 100) * (sliderBeat > 0 && beatLevel > 0 ? Math.max(0.35, sliderBeat / 100) : 0.35);

  // Only drive compositor transform on the mesh canvas when beat movement or warp is active.
  const driveMesh = Boolean(meshCanvas && meshCanvas.style && !meshCanvas.hidden && (bgBeatScale > 0.001 || warpFrac > 0.001));
  if (!driveMesh) clearLayer(meshCanvas);

  if (layer && layer.classList && !layer.classList.contains('bg-drift-live')) {
    layer.classList.add('bg-drift-live');
  }
  if (driveMesh && meshCanvas.classList && !meshCanvas.classList.contains('bg-drift-live')) {
    meshCanvas.classList.add('bg-drift-live');
  }

  // Only sit completely centered when ambient drift, beat movement, AND warp are all off.
  if (ambientSpeed <= 0.001 && bgBeatScale <= 0.001 && warpFrac <= 0.001) {
    bgDriftSpeedVel = 0;
    bgKickX = 0; bgKickY = 0; bgKickVx = 0; bgKickVy = 0;
    bgRot = 0; bgRotVel = 0;
    if (layer && layer.style) layer.style.transform = `scale(1.24) translate3d(0, 0, 0)`;
    return true;
  }
  if (!layer && !driveMesh) {
    return true;
  }

  // Ambient drift runs strictly off Background Speed; beat velocity surges add on top.
  const beatBoost = beatCurrentStrength * bgBeatScale * 3.4;
  bgDriftSpeedVel *= Math.exp(-clampedDt * 3.8);
  const ambientRate = 0.72 * ambientSpeed;
  const speed = ambientRate + beatBoost + bgDriftSpeedVel * bgBeatScale + warpFrac * 1.4;
  bgDriftPhase += clampedDt * speed;

  // Damped spring impulses for sharp, erratic directional whips on each beat
  const k = 38;
  const c = 8.5;
  bgKickVx += (-k * bgKickX - c * bgKickVx) * clampedDt;
  bgKickX += bgKickVx * clampedDt;
  bgKickVy += (-k * bgKickY - c * bgKickVy) * clampedDt;
  bgKickY += bgKickVy * clampedDt;
  bgRotVel += (-26 * bgRot - 6.8 * bgRotVel) * clampedDt;
  bgRot += bgRotVel * clampedDt;
  bgSkewVx += (-44 * bgSkewX - 7.5 * bgSkewVx) * clampedDt;
  bgSkewX += bgSkewVx * clampedDt;
  bgSkewVy += (-40 * bgSkewY - 7.2 * bgSkewVy) * clampedDt;
  bgSkewY += bgSkewVy * clampedDt;

  // Ambient amplitude follows ambientSpeed (0 = no ambient drift); beat kicks follow beatMove.
  const ambientAmp = ambientSpeed > 0.001 ? 1 : 0;
  const p = bgDriftPhase;
  const baseX = (Math.sin(p * 1.13) * 3.4 + Math.sin(p * 2.71 + 1.3) * 1.55 + Math.cos(p * 4.37) * 0.65) * ambientAmp;
  const baseY = (Math.cos(p * 0.89 + 0.7) * 2.6 + Math.sin(p * 2.29 + 2.1) * 1.35 + Math.sin(p * 3.91) * 0.55) * ambientAmp;
  const maxTx = Math.max(4.5, Math.min(9.5, 6.6 * Math.max(1, beatMove)));
  const maxTy = Math.max(3.8, Math.min(7.8, 5.4 * Math.max(1, beatMove)));
  const tx = Math.max(-maxTx, Math.min(maxTx, baseX + bgKickX * beatMove));
  const ty = Math.max(-maxTy, Math.min(maxTy, baseY + bgKickY * beatMove));
  const baseRot = (Math.sin(p * 1.47 + 0.4) * 1.2 + Math.cos(p * 3.13) * 0.55) * ambientAmp;
  const rot = Math.max(-6.5, Math.min(6.5, baseRot + bgRot * beatMove));
  const zoomBoost = Math.sin(p * 1.79) * 0.032 * ambientAmp + Math.abs(beatSpringPos) * 0.045 * bgBeatScale;
  const baseScale = Math.max(1.24, 1.26 + Math.max(0, beatMove - 0.5) * 0.12 + zoomBoost + warpFrac * 0.14);

  let tf;
  if (warpFrac > 0.005) {
    const waveX = Math.sin(p * 3.4) * 3.2 + Math.cos(p * 5.7) * 1.8;
    const waveY = Math.cos(p * 2.9 + 0.8) * 2.6 + Math.sin(p * 5.1) * 1.4;
    const skX = Math.max(-10, Math.min(10, waveX * warpFrac + bgSkewX));
    const skY = Math.max(-8, Math.min(8, waveY * warpFrac + bgSkewY));
    const squash = (Math.sin(p * 4.1) * 0.065 + Math.abs(beatSpringPos) * 0.08) * warpFrac;
    const sx = baseScale * (1 + squash);
    const sy = baseScale * (1 - squash * 0.72);
    tf = `scale(${sx.toFixed(4)}, ${sy.toFixed(4)}) translate3d(${tx.toFixed(3)}%, ${ty.toFixed(3)}%, 0) rotate(${rot.toFixed(3)}deg) skew(${skX.toFixed(2)}deg, ${skY.toFixed(2)}deg)`;
  } else {
    tf = `scale(${baseScale.toFixed(4)}) translate3d(${tx.toFixed(3)}%, ${ty.toFixed(3)}%, 0) rotate(${rot.toFixed(3)}deg)`;
  }
  if (layer && layer.style) layer.style.transform = tf;
  if (driveMesh) meshCanvas.style.transform = tf;
  return false;
}

function updateBeatSprings(dt) {
  const clampedDt = Math.min(0.045, (dt || 16.6) / 1000);
  if (clampedDt <= 0) return true;

  // Primary transient spring: critically damped
  const k = 230;
  const c = 26;
  const acc = -k * beatSpringPos - c * beatSpringVel;
  beatSpringVel += acc * clampedDt;
  beatSpringPos += beatSpringVel * clampedDt;

  // Secondary micro-pulse spring (faster snappy decay)
  const subK = 340;
  const subC = 34;
  const subAcc = -subK * subSpringPos - subC * subSpringVel;
  subSpringVel += subAcc * clampedDt;
  subSpringPos += subSpringVel * clampedDt;

  // Smooth exponential decay for chromatic displacement
  if (chromaAmount > 0.03) {
    chromaAmount -= chromaAmount * Math.min(1, clampedDt * 16);
    setChromaOffset(chromaAmount);
  } else if (chromaAmount > 0) {
    chromaAmount = 0;
    setChromaOffset(0);
  }

  // Scope --beat-scale and --lamp-beat-spring directly onto .tilt-stage / .art-light
  // (instead of :root) and skip writes when formatted values are unchanged.
  const scaleMult = (sliderBeat / 100) * 0.9;
  const artScale = (sliderArt / 100) * (sliderBeatArt / 100);
  const currentScale = 1 + (beatSpringPos * 0.020 + subSpringPos * 0.006) * scaleMult * artScale;
  const lampSpring = (beatSpringPos * 0.25 + subSpringPos * 0.08) * scaleMult * artScale;

  const scaleStr = currentScale.toFixed(4);
  if (scaleStr !== lastBeatScaleStr) {
    lastBeatScaleStr = scaleStr;
    if (!cachedBeatStageEls || cachedBeatStageEls.length === 0) {
      cachedBeatStageEls = document.querySelectorAll('.tilt-stage');
    }
    for (let i = 0; i < cachedBeatStageEls.length; i++) {
      cachedBeatStageEls[i].style.setProperty('--beat-scale', scaleStr);
    }
  }

  const lampStr = lampSpring.toFixed(3);
  if (lampStr !== lastLampBeatSpringStr) {
    lastLampBeatSpringStr = lampStr;
    if (!cachedArtLightEls || cachedArtLightEls.length === 0) {
      cachedArtLightEls = document.querySelectorAll('.art-light');
    }
    for (let i = 0; i < cachedArtLightEls.length; i++) {
      cachedArtLightEls[i].style.setProperty('--lamp-beat-spring', lampStr);
    }
  }

  const settled = Math.abs(beatSpringPos) < 0.001 && Math.abs(beatSpringVel) < 0.004 &&
                  Math.abs(subSpringPos) < 0.001 && Math.abs(subSpringVel) < 0.004;
  if (settled) {
    beatSpringPos = 0;
    beatSpringVel = 0;
    subSpringPos = 0;
    subSpringVel = 0;
  }

  // Dynamic #backdrop-beat-bloom swell tinted with --mesh-accent-rgb (peak 0.50)
  const bloomOp = (!isPlaying || reducedMotion || sliderBeat === 0 || beatLevel === 0)
    ? 0
    : Math.min(0.50, Math.abs(beatSpringPos) * 0.48 * (sliderBeat / 100) * Math.max(0.4, sliderBeatBg / 100));
  const bloomStr = bloomOp.toFixed(3);
  if (bloomStr !== lastBeatBloomOpStr) {
    lastBeatBloomOpStr = bloomStr;
    if (!cachedBeatBloomEl) cachedBeatBloomEl = document.getElementById('backdrop-beat-bloom');
    if (cachedBeatBloomEl && cachedBeatBloomEl.style) {
      cachedBeatBloomEl.style.opacity = bloomStr;
    }
  }

  const driftSettled = updateBackdropDrift(clampedDt);
  return settled && driftSettled;
}

function triggerBeatTransient(strength, isDrop) {
  if (sliderBeat === 0 || beatLevel === 0 || reducedMotion) return;
  const dropMult = isDrop ? 1.35 : 1.0;
  let stasisMult = 1.0;
  if (window.customizationModules && window.customizationModules.stasis) {
    stasisMult = window.customizationModules.stasis.getImpulseMultiplier();
  }
  const effStrength = strength * stasisMult;
  beatSpringVel = Math.min(1.8, beatSpringVel + (1.15 * effStrength * dropMult));

  // Beat-synced erratic velocity surge & directional whip on the backdrop
  const bgScale = sliderBeatBg / 100;
  if (bgScale > 0) {
    const kickMag = effStrength * dropMult * bgScale;
    bgDriftSpeedVel = Math.min(5.5, bgDriftSpeedVel + 2.4 * kickMag);
    const angle = Math.random() * Math.PI * 2;
    const impulse = (isDrop ? 18.0 : 11.5) * kickMag;
    bgKickVx = Math.max(-28, Math.min(28, bgKickVx + Math.cos(angle) * impulse));
    bgKickVy = Math.max(-22, Math.min(22, bgKickVy + Math.sin(angle) * impulse * 0.8));
    bgRotVel = Math.max(-18, Math.min(18, bgRotVel + (Math.random() * 2 - 1) * (isDrop ? 11 : 6.5) * kickMag));
  }
  if (sliderBeatWarp > 0) {
    const wMag = effStrength * dropMult * (sliderBeatWarp / 100);
    bgSkewVx = Math.max(-36, Math.min(36, bgSkewVx + (Math.random() * 2 - 1) * (isDrop ? 28 : 16) * wMag));
    bgSkewVy = Math.max(-30, Math.min(30, bgSkewVy + (Math.random() * 2 - 1) * (isDrop ? 22 : 13) * wMag));
  }

  if (sliderChroma > 0) {
    const chromaScale = (sliderChroma / 100);
    // Subtle, optical transient lens refraction on the cover art (capped at 1.2px)
    chromaAmount = Math.min(1.2, 0.85 * effStrength * dropMult * chromaScale);
    setChromaOffset(chromaAmount);
  }

  if (window.customizationModules && window.customizationModules.reactive) {
    window.customizationModules.reactive.triggerBeat(effStrength, isDrop);
  }

  if (window.airPipeline && sliderParticles > 0) {
    const surge = (isDrop ? 2.2 : 0.9) * effStrength;
    window.airPipeline.onBeatImpulse(surge);
  }
}

function triggerSubBeatTransient(strength) {
  if (sliderBeat === 0 || beatLevel === 0 || reducedMotion) return;
  let stasisMult = 1.0;
  if (window.customizationModules && window.customizationModules.stasis) {
    stasisMult = window.customizationModules.stasis.getImpulseMultiplier();
  }
  const effStrength = strength * stasisMult;
  subSpringVel = Math.min(0.9, subSpringVel + (0.55 * effStrength));

  if (window.customizationModules && window.customizationModules.reactive) {
    window.customizationModules.reactive.triggerSubBeat(effStrength);
  }

  if (window.airPipeline && sliderParticles > 0 && sliderBeat >= 35) {
    window.airPipeline.onSubBeatImpulse(effStrength * 0.4);
  }
}

// =========================================================
// Audio-DSP-Clock Engine
// Jitter rejection filter + lookahead transient dispatch
// =========================================================
class AudioDspClockEngine {
  constructor() {
    this.lastMs = 0;
    this.jitterSamples = new Float32Array(8);
    this.jitterIdx = 0;
    this.avgJitter = 0;
    this.lastBeatGridIndex = -1;
    this.lastSubBeatGridIndex = -1;
  }

  reset() {
    this.lastMs = 0;
    this.jitterSamples.fill(0);
    this.jitterIdx = 0;
    this.avgJitter = 0;
    this.lastBeatGridIndex = -1;
    this.lastSubBeatGridIndex = -1;
  }

  recordJitter(sampleMs, wallDelta) {
    if (this.lastMs > 0 && wallDelta > 0) {
      const audioDelta = sampleMs - this.lastMs;
      const jitter = Math.abs(audioDelta - wallDelta);
      this.jitterSamples[this.jitterIdx] = jitter;
      this.jitterIdx = (this.jitterIdx + 1) & 7;
      let sum = 0;
      for (let i = 0; i < 8; i++) sum += this.jitterSamples[i];
      this.avgJitter = sum / 8;
    }
    this.lastMs = sampleMs;
  }

  process(ms, delta) {
    if (!beatPlan || sliderBeat === 0 || beatLevel === 0 || reducedMotion || !isPlaying) return;
    if (!beatGateOpen || beatTargetStrength <= 0) return;
    const run = beatRunAt(ms);
    if (!run && activeScrollLineIdx < 0) return;
    const baseStrength = run ? run[2] : 0.35;

    const period = beatPlan.periodMs;
    if (period <= 0) return;

    const phaseOffset = beatPlan.phaseMs;
    const beatGridIdx = Math.floor((ms - phaseOffset) / period);
    const subGridIdx = Math.floor(((ms - phaseOffset) * 2) / period);

    // Sync grid cursor silently on initial entry or after a jump/seek so we never
    // slam a catch-up beat transient on frame 1 of entering a section.
    if (this.lastBeatGridIndex < 0 || (beatGridIdx - this.lastBeatGridIndex) > 2) {
      this.lastBeatGridIndex = beatGridIdx;
      this.lastSubBeatGridIndex = subGridIdx;
      return;
    }

    const envGain = beatTargetStrength > 0.01 ? Math.min(1, beatCurrentStrength / beatTargetStrength) : 0;
    if (envGain <= 0.02) return;

    const lookaheadMs = Math.max(8, Math.min(24, (delta || 16.6) * 0.75 + this.avgJitter * 0.5));
    const nextBeatMs = phaseOffset + (beatGridIdx + 1) * period;
    const timeToNextBeat = nextBeatMs - ms;

    if (beatGridIdx > this.lastBeatGridIndex && (timeToNextBeat <= lookaheadMs || ms >= phaseOffset + beatGridIdx * period)) {
      this.lastBeatGridIndex = beatGridIdx;
      const strength = run
        ? run[2] * (sliderBeat / 100) * 0.90 * envGain
        : baseStrength * (sliderBeat / 100) * envGain;
      const isDrop = beatPhaseAt(ms) === 'drop';
      triggerBeatTransient(strength, isDrop);
    }

    if (subGridIdx > this.lastSubBeatGridIndex && subGridIdx !== beatGridIdx * 2 && sliderBeat >= 35) {
      this.lastSubBeatGridIndex = subGridIdx;
      const strength = baseStrength * (sliderBeat / 100) * 0.45 * envGain;
      triggerSubBeatTransient(strength);
    }
  }
}

const audioDspClock = new AudioDspClockEngine();
window.audioDspClock = audioDspClock;

// =========================================================
// Song moments: Climax Moments & Dynamic Color Grading
// =========================================================
let momentPlan = null;     // the merged arrivals for the current track
let momentIndex = 0;       // cursor; the playhead usually walks forward
let momentLast = null;     // the moment the grade is currently on, or null
let momentsFired = { total: 0, drop: 0, hook: 0 };

function momentAt(ms) {
  const list = momentPlan;
  if (!list || !list.length) return null;
  let i = Math.min(momentIndex, list.length - 1);
  while (i > 0 && ms < list[i].ms) i--;
  while (i < list.length - 1 && ms > list[i].endMs) i++;
  momentIndex = i;
  const moment = list[i];
  return (ms >= moment.ms && ms <= moment.endMs) ? moment : null;
}

let lastMomentStrengthStr = '';
let liveMoment = null;
let momentShortEnergy = 0;
let momentBaseEnergy = 0.28;
let momentHighStreakMs = 0;
let momentLowStreakMs = 0;
let lastMomentAudioAt = 0;
let liveMomentCooldownUntil = 0;

function momentSmoothstep(edge0, edge1, x) {
  if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function releaseMomentGrade() {
  const body = document.body;
  body.classList.remove('moment-live', 'moment-attack');
  if (lastMomentStrengthStr !== '') {
    lastMomentStrengthStr = '';
    body.style.removeProperty('--moment-strength');
  }
  momentLast = null;
}

function stopMomentEngine() {
  momentPlan = null;
  momentIndex = 0;
  liveMoment = null;
  momentShortEnergy = 0;
  momentBaseEnergy = 0.28;
  momentHighStreakMs = 0;
  momentLowStreakMs = 0;
  lastMomentAudioAt = 0;
  liveMomentCooldownUntil = 0;
  momentsFired = { total: 0, drop: 0, hook: 0 };
  releaseMomentGrade();
}

function startMomentEngine() {
  stopMomentEngine();
  if (sliderMoments === 0 || momentLevel === 0 || reducedMotion || miniMode) return;
  if (!lyrics || !lyrics.length) return;
  momentPlan = momentStarts(lyrics, beatPlan);
}

function updateLiveAudioMoment(now, sub, mid, high, flux, isDropHit) {
  const dt = lastMomentAudioAt > 0 ? Math.min(120, Math.max(10, now - lastMomentAudioAt)) : 33;
  lastMomentAudioAt = now;

  const instEnergy = Math.min(1, sub * 0.52 + mid * 0.26 + flux * 0.42 + high * 0.08);
  momentShortEnergy = momentShortEnergy === 0
    ? instEnergy
    : (momentShortEnergy * 0.72 + instEnergy * 0.28);
  momentBaseEnergy = momentBaseEnergy * 0.982 + instEnergy * 0.018;

  if (momentShortEnergy > 0.58 && sub > 0.42) {
    momentHighStreakMs += dt;
    momentLowStreakMs = 0;
  } else if (momentShortEnergy < 0.22) {
    momentLowStreakMs += dt;
    momentHighStreakMs = 0;
  } else {
    momentHighStreakMs = Math.max(0, momentHighStreakMs - dt * 0.5);
    momentLowStreakMs = 0;
  }

  if (sliderMoments === 0 || momentLevel === 0 || reducedMotion || miniMode || !isPlaying) {
    liveMoment = null;
    return;
  }

  const contrast = momentShortEnergy - momentBaseEnergy;
  if (liveMoment) {
    // Gracefully release early if the track drops into a quiet breakdown.
    if (momentLowStreakMs >= 450 && now > liveMoment.startAt + 700) {
      liveMoment.endAt = Math.min(liveMoment.endAt, now + 500);
    } else if (momentShortEnergy > 0.52 && (now - liveMoment.startAt) < MOMENT_MAX_HOLD_MS) {
      // Ride sustained chorus energy cleanly up to MOMENT_MAX_HOLD_MS.
      liveMoment.endAt = Math.min(liveMoment.startAt + MOMENT_MAX_HOLD_MS, Math.max(liveMoment.endAt, now + 1200));
      liveMoment.strength = Math.max(liveMoment.strength * 0.98, Math.min(1, momentShortEnergy * 1.12));
    }
    if (now >= liveMoment.endAt) {
      liveMoment = null;
    }
    return;
  }

  if (now < liveMomentCooldownUntil) return;

  // 1. Beat-locked drop impact: sharp bass/flux transient rising clearly above recent baseline.
  const strongImpact = (isDropHit || (sub > 0.62 && flux > 0.34)) && contrast > 0.16 && momentShortEnergy > 0.52;
  // 2. Sustained chorus/climax swell: high energy sustained >= 300ms above baseline.
  const sustainedClimax = momentHighStreakMs >= 300 && contrast > 0.15 && momentShortEnergy > 0.62;

  if (strongImpact || sustainedClimax) {
    const kind = strongImpact ? 'drop' : 'hook';
    const strength = Math.min(1, Math.max(0.65, momentShortEnergy * 1.18 + (strongImpact ? 0.12 : 0)));
    const holdMs = strongImpact ? 4800 : 5200;
    liveMoment = {
      startAt: now,
      endAt: now + holdMs,
      kind,
      strength,
      fromLiveAudio: true,
    };
    liveMomentCooldownUntil = now + 11000;
  }
}

function updateMoment(ms) {
  const body = document.body;
  if (sliderMoments === 0 || momentLevel === 0 || reducedMotion || miniMode || !isPlaying || syncGlideInFlight()) {
    if (body.classList.contains('moment-live')) releaseMomentGrade();
    return;
  }

  const now = performance.now();
  const liveFresh = typeof isLiveAudioFresh === 'function' ? isLiveAudioFresh(now) : false;
  if (liveMoment && (!liveFresh || now >= liveMoment.endAt)) {
    liveMoment = null;
  }

  let active = liveMoment;
  let elapsed = 0;
  let remaining = 0;
  let baseStrength = 0;

  if (active) {
    elapsed = Math.max(0, now - active.startAt);
    remaining = Math.max(0, active.endAt - now);
    baseStrength = Math.max(active.strength, Math.min(1, momentShortEnergy * 1.1));
  } else {
    const planned = momentAt(ms);
    if (!planned) {
      if (body.classList.contains('moment-live')) releaseMomentGrade();
      return;
    }
    // When live audio is active, suppress false lyric-repeat hooks during quiet/acoustic passages.
    if (liveFresh && planned.kind === 'hook' && momentShortEnergy < 0.28) {
      if (body.classList.contains('moment-live')) releaseMomentGrade();
      return;
    }
    active = planned;
    elapsed = Math.max(0, ms - planned.ms);
    remaining = Math.max(0, planned.endMs - ms);
    baseStrength = liveFresh
      ? Math.min(1, Math.max(planned.strength * 0.85, momentShortEnergy * 1.15))
      : planned.strength;
  }

  if (active !== momentLast) {
    momentLast = active;
    momentsFired.total += 1;
    momentsFired[active.kind] = (momentsFired[active.kind] || 0) + 1;
    if (active.kind === 'drop') {
      if (!active.fromLiveAudio && typeof triggerBeatTransient === 'function' && sliderBeat > 0 && beatLevel > 0) {
        triggerBeatTransient(Math.max(0.85, baseStrength), true);
      } else if (window.airPipeline && sliderParticles > 0) {
        window.airPipeline.onBeatImpulse(1.8);
      }
      if (sliderChroma > 0 && !reducedMotion) {
        const chromaScale = (sliderChroma / 100);
        chromaAmount = Math.min(1.2, chromaAmount + 0.60 * chromaScale);
        setChromaOffset(chromaAmount);
      }
    }
  }

  // Smooth attack/release envelope coupled to the live beat spring (no flat square-wave box).
  const attackEnv = momentSmoothstep(0, active.kind === 'drop' ? 260 : 620, elapsed);
  const releaseEnv = momentSmoothstep(0, 820, remaining);
  const beatCoupling = (sliderBeat > 0 && beatLevel > 0)
    ? (0.84 + 0.28 * Math.min(1, Math.abs(beatSpringPos)))
    : 1.0;
  const depth = (sliderMoments / 100) * 0.78;
  const effectiveStrength = Math.min(1, baseStrength * depth * attackEnv * releaseEnv * beatCoupling);
  const momentStr = effectiveStrength.toFixed(2);
  if (momentStr !== lastMomentStrengthStr) {
    lastMomentStrengthStr = momentStr;
    body.style.setProperty('--moment-strength', momentStr);
  }
  body.classList.toggle('moment-attack', active.kind === 'drop' && elapsed < 900);
  body.classList.add('moment-live');
}

// =========================================================
// Room air: GPU Particle Simulation Canvas
// Zero-allocation TypedArray pooling, fluid velocity trails, curl noise
// =========================================================
const DUST_COUNT = 28;

function dustHash(i, salt) {
  let h = Math.imul(i + 1, 2654435761) ^ Math.imul(salt, 2246822519);
  h = Math.imul(h ^ (h >>> 15), 1274126177);
  h ^= h >>> 13;
  return (h >>> 0) / 4294967296;
}

function dustLayout(count) {
  const out = [];
  for (let i = 0; i < count; i++) {
    out.push({
      x: dustHash(i, 1),
      y: dustHash(i, 2),
      size: 2.5 + dustHash(i, 3) * 4.5,
      delay: -dustHash(i, 4) * 16,
      dur: 10 + dustHash(i, 5) * 10,
      drift: 0.6 + dustHash(i, 6) * 2.0,
    });
  }
  return out;
}
window.dustLayout = dustLayout;

function parseCssColor(str, fallback = { r: 185, g: 205, b: 255 }) {
  if (!str || typeof str !== 'string') return fallback;
  str = str.trim();
  if (str.startsWith('#')) {
    const hex = str.slice(1);
    if (hex.length === 3) {
      return {
        r: parseInt(hex[0] + hex[0], 16),
        g: parseInt(hex[1] + hex[1], 16),
        b: parseInt(hex[2] + hex[2], 16),
      };
    }
    if (hex.length >= 6) {
      return {
        r: parseInt(hex.slice(0, 2), 16),
        g: parseInt(hex.slice(2, 4), 16),
        b: parseInt(hex.slice(4, 6), 16),
      };
    }
  }
  const match = str.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/);
  if (match) {
    return {
      r: Math.round(parseFloat(match[1])),
      g: Math.round(parseFloat(match[2])),
      b: Math.round(parseFloat(match[3])),
    };
  }
  return fallback;
}

class AirParticlePool {
  constructor(capacity = 120) {
    this.capacity = capacity;
    this.count = 0;
    this.x = new Float32Array(capacity);
    this.y = new Float32Array(capacity);
    this.prevX = new Float32Array(capacity);
    this.prevY = new Float32Array(capacity);
    this.vx = new Float32Array(capacity);
    this.vy = new Float32Array(capacity);
    this.beatVx = new Float32Array(capacity);
    this.beatVy = new Float32Array(capacity);
    this.size = new Float32Array(capacity);
    this.rawSize = new Float32Array(capacity);
    this.meanSize = new Float32Array(capacity);
    this.alpha = new Float32Array(capacity);
    this.life = new Float32Array(capacity);
    this.maxLife = new Float32Array(capacity);
    this.seed = new Float32Array(capacity);
    this.colorIdx = new Uint8Array(capacity);
    this.shapeType = new Uint8Array(capacity);
    this.shapeParam = new Float32Array(capacity);
    this.rot = new Float32Array(capacity);
    this.rotSpeed = new Float32Array(capacity);
    this.baseRotSpeed = new Float32Array(capacity);
    this.bloom = new Float32Array(capacity);
    this.reactivity = new Float32Array(capacity);
    this.twinkleType = new Uint8Array(capacity);
    this.twinkleFreq = new Float32Array(capacity);
    this.twinklePhase = new Float32Array(capacity);
    this.twinkleDepth = new Float32Array(capacity);
    this.r = new Uint8Array(capacity);
    this.g = new Uint8Array(capacity);
    this.b = new Uint8Array(capacity);
  }

  spawn(x, y, vx, vy, rawSize, meanSize, maxLife, colorIdx, seed, r, g, b, shapeType = 0, shapeParam = 0.5, rot = 0, rotSpeed = 0, bloom = 1.0, reactivity = 1.0, twinkleType = 0, twinkleFreq = 2.0, twinklePhase = 0, twinkleDepth = 0.8) {
    if (this.count >= this.capacity) return -1;
    const i = this.count++;
    this.x[i] = x;
    this.y[i] = y;
    this.prevX[i] = x;
    this.prevY[i] = y;
    this.vx[i] = vx;
    this.vy[i] = vy;
    this.beatVx[i] = 0;
    this.beatVy[i] = 0;
    this.rawSize[i] = rawSize;
    this.meanSize[i] = meanSize;
    this.size[i] = rawSize;
    this.alpha[i] = 0;
    this.life[i] = 0;
    this.maxLife[i] = maxLife;
    this.colorIdx[i] = colorIdx;
    this.seed[i] = seed;
    this.shapeType[i] = shapeType;
    this.shapeParam[i] = shapeParam;
    this.rot[i] = rot;
    this.rotSpeed[i] = rotSpeed;
    this.baseRotSpeed[i] = rotSpeed;
    this.bloom[i] = bloom;
    this.reactivity[i] = reactivity;
    this.twinkleType[i] = twinkleType;
    this.twinkleFreq[i] = twinkleFreq;
    this.twinklePhase[i] = twinklePhase;
    this.twinkleDepth[i] = twinkleDepth;
    this.r[i] = r;
    this.g[i] = g;
    this.b[i] = b;
    return i;
  }

  clear() {
    this.count = 0;
  }
}

// --- Procedural Air Particle Geometries (Clean, Cool Celestial & Optical Bokeh) ---
// 0: Soft Stardust Mote (ethereal cosmic dust point with luminous pinpoint core)
// 1: Luminous Optical Bokeh (soft-feathered glass lens disc with subtle rim caustic)
// 2: Diamond Crystal Star (tapered 4-point radiant celestial starlight glint)
// 3: 8-Point Celestial Cross Star (major cardinal diffraction rays with diagonal micro-glints)

const _airSpriteCache = new Map();
function clearAirSpriteCache() {
  if (_airSpriteCache.size === 0) return;
  for (const canvas of _airSpriteCache.values()) {
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
  _airSpriteCache.clear();
}
function _getAirSpriteCanvas(kind, r, g, b) {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') return null;
  const qr = r & 0xf8;
  const qg = g & 0xf8;
  const qb = b & 0xf8;
  const key = `${kind}:${qr},${qg},${qb}`;
  const cached = _airSpriteCache.get(key);
  if (cached) return cached;

  const canvas = document.createElement('canvas');
  if (!canvas || typeof canvas.getContext !== 'function') return null;
  const dim = kind === 'luminous-orb' ? 96 : 64;
  canvas.width = dim;
  canvas.height = dim;
  const sctx = canvas.getContext('2d');
  if (!sctx || typeof sctx.createRadialGradient !== 'function') return null;

  const half = dim * 0.5;
  const grad = sctx.createRadialGradient(half, half, 0, half, half, half);
  if (kind === 'bokeh-orb') {
    grad.addColorStop(0, `rgba(${qr}, ${qg}, ${qb}, 0.50)`);
    grad.addColorStop(0.28, `rgba(${qr}, ${qg}, ${qb}, 0.24)`);
    grad.addColorStop(0.62, `rgba(${qr}, ${qg}, ${qb}, 0.08)`);
    grad.addColorStop(1, `rgba(${qr}, ${qg}, ${qb}, 0)`);
  } else if (kind === 'core-white') {
    grad.addColorStop(0, 'rgba(255, 255, 255, 0.96)');
    grad.addColorStop(0.45, 'rgba(255, 255, 255, 0.55)');
    grad.addColorStop(1, `rgba(${qr}, ${qg}, ${qb}, 0)`);
  } else if (kind === 'luminous-orb') {
    grad.addColorStop(0, `rgba(${qr}, ${qg}, ${qb}, 0.18)`);
    grad.addColorStop(0.55, `rgba(${qr}, ${qg}, ${qb}, 0.26)`);
    grad.addColorStop(0.82, `rgba(${qr}, ${qg}, ${qb}, 0.34)`);
    grad.addColorStop(0.92, 'rgba(255, 255, 255, 0.16)');
    grad.addColorStop(1, `rgba(${qr}, ${qg}, ${qb}, 0)`);
  } else if (kind === 'glint-white') {
    grad.addColorStop(0, 'rgba(255, 255, 255, 0.42)');
    grad.addColorStop(1, 'rgba(255, 255, 255, 0)');
  } else if (kind === 'star-halo') {
    grad.addColorStop(0, `rgba(${qr}, ${qg}, ${qb}, 0.52)`);
    grad.addColorStop(0.38, `rgba(${qr}, ${qg}, ${qb}, 0.20)`);
    grad.addColorStop(1, `rgba(${qr}, ${qg}, ${qb}, 0)`);
  }
  sctx.fillStyle = grad;
  sctx.beginPath();
  sctx.arc(half, half, half, 0, Math.PI * 2);
  sctx.fill();

  if (_airSpriteCache.size >= 48) {
    const oldestKey = _airSpriteCache.keys().next().value;
    _airSpriteCache.delete(oldestKey);
  }
  _airSpriteCache.set(key, canvas);
  return canvas;
}

function drawAirBokehOrb(ctx, x, y, size, r, g, b, alpha, bloom) {
  const rad = size * 1.45 * bloom;
  const coreRad = Math.max(0.9, size * 0.30);
  const canDrawImage = typeof ctx.drawImage === 'function';
  const orbSprite = canDrawImage ? _getAirSpriteCanvas('bokeh-orb', r, g, b) : null;
  const coreSprite = canDrawImage ? _getAirSpriteCanvas('core-white', r, g, b) : null;
  if (orbSprite && coreSprite) {
    const prevAlpha = ctx.globalAlpha;
    ctx.globalAlpha = prevAlpha * alpha;
    ctx.drawImage(orbSprite, x - rad, y - rad, rad * 2, rad * 2);
    ctx.drawImage(coreSprite, x - coreRad, y - coreRad, coreRad * 2, coreRad * 2);
    ctx.globalAlpha = prevAlpha;
    return;
  }

  // Fallback for headless mock contexts without drawImage
  const grad = ctx.createRadialGradient(x, y, 0, x, y, rad);
  grad.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${alpha * 0.50})`);
  grad.addColorStop(0.28, `rgba(${r}, ${g}, ${b}, ${alpha * 0.24})`);
  grad.addColorStop(0.62, `rgba(${r}, ${g}, ${b}, ${alpha * 0.08})`);
  grad.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(x, y, rad, 0, Math.PI * 2);
  ctx.fill();

  const coreGrad = ctx.createRadialGradient(x, y, 0, x, y, coreRad);
  coreGrad.addColorStop(0, `rgba(255, 255, 255, ${Math.min(1.0, alpha * 0.96)})`);
  coreGrad.addColorStop(0.45, `rgba(255, 255, 255, ${alpha * 0.55})`);
  coreGrad.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
  ctx.fillStyle = coreGrad;
  ctx.beginPath();
  ctx.arc(x, y, coreRad, 0, Math.PI * 2);
  ctx.fill();
}

function drawAirLuminousOrb(ctx, x, y, size, rot, r, g, b, alpha, bloom, shapeParam) {
  const rad = size * (1.25 + (shapeParam || 0) * 0.15) * bloom;
  const glintDist = rad * 0.32;
  const gx = x + Math.cos(rot - 0.7) * glintDist;
  const gy = y + Math.sin(rot - 0.7) * glintDist;
  const glintRad = Math.max(1.0, rad * 0.22);
  const canDrawImage = typeof ctx.drawImage === 'function';
  const orbSprite = canDrawImage ? _getAirSpriteCanvas('luminous-orb', r, g, b) : null;
  const glintSprite = canDrawImage ? _getAirSpriteCanvas('glint-white', 255, 255, 255) : null;
  if (orbSprite && glintSprite) {
    const prevAlpha = ctx.globalAlpha;
    ctx.globalAlpha = prevAlpha * alpha;
    ctx.drawImage(orbSprite, x - rad, y - rad, rad * 2, rad * 2);
    ctx.drawImage(glintSprite, gx - glintRad, gy - glintRad, glintRad * 2, glintRad * 2);
    ctx.globalAlpha = prevAlpha;
    return;
  }

  const grad = ctx.createRadialGradient(x, y, 0, x, y, rad);
  grad.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${alpha * 0.18})`);
  grad.addColorStop(0.55, `rgba(${r}, ${g}, ${b}, ${alpha * 0.26})`);
  grad.addColorStop(0.82, `rgba(${r}, ${g}, ${b}, ${alpha * 0.34})`);
  grad.addColorStop(0.92, `rgba(255, 255, 255, ${alpha * 0.16})`);
  grad.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(x, y, rad, 0, Math.PI * 2);
  ctx.fill();

  const glintGrad = ctx.createRadialGradient(gx, gy, 0, gx, gy, glintRad);
  glintGrad.addColorStop(0, `rgba(255, 255, 255, ${alpha * 0.42})`);
  glintGrad.addColorStop(1, `rgba(255, 255, 255, 0)`);
  ctx.fillStyle = glintGrad;
  ctx.beginPath();
  ctx.arc(gx, gy, glintRad, 0, Math.PI * 2);
  ctx.fill();
}

function drawAirGeometricFlower(ctx, x, y, size, rot, r, g, b, alpha, bloom, shapeParam) {
  drawAirLuminousOrb(ctx, x, y, size, rot, r, g, b, alpha, bloom, shapeParam);
}

function drawAirDiamondStar(ctx, x, y, size, rot, r, g, b, alpha, bloom, shapeParam) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(rot);

  const haloRad = size * 1.8 * bloom;
  const canDrawImage = typeof ctx.drawImage === 'function';
  const haloSprite = canDrawImage ? _getAirSpriteCanvas('star-halo', r, g, b) : null;
  if (haloSprite) {
    const prevAlpha = ctx.globalAlpha;
    ctx.globalAlpha = prevAlpha * alpha;
    ctx.drawImage(haloSprite, -haloRad, -haloRad, haloRad * 2, haloRad * 2);
    ctx.globalAlpha = prevAlpha;
  } else {
    const halo = ctx.createRadialGradient(0, 0, 0, 0, 0, haloRad);
    halo.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${alpha * 0.50})`);
    halo.addColorStop(0.40, `rgba(${r}, ${g}, ${b}, ${alpha * 0.18})`);
    halo.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(0, 0, haloRad, 0, Math.PI * 2);
    ctx.fill();
  }

  const rayLen = size * (1.45 + shapeParam * 0.45);
  const rayWidth = Math.max(0.6, size * (0.10 + shapeParam * 0.08));
  ctx.fillStyle = `rgba(255, 255, 255, ${Math.min(1.0, alpha * 0.84)})`;

  // Vertical ray
  ctx.beginPath();
  ctx.moveTo(0, -rayLen);
  ctx.quadraticCurveTo(0, 0, rayWidth, 0);
  ctx.quadraticCurveTo(0, 0, 0, rayLen);
  ctx.quadraticCurveTo(0, 0, -rayWidth, 0);
  ctx.quadraticCurveTo(0, 0, 0, -rayLen);
  ctx.closePath();
  ctx.fill();

  // Horizontal ray
  ctx.beginPath();
  ctx.moveTo(-rayLen, 0);
  ctx.quadraticCurveTo(0, 0, 0, rayWidth);
  ctx.quadraticCurveTo(0, 0, rayLen, 0);
  ctx.quadraticCurveTo(0, 0, 0, -rayWidth);
  ctx.quadraticCurveTo(0, 0, -rayLen, 0);
  ctx.closePath();
  ctx.fill();

  // Soft starlight crystal core
  const centerRad = Math.max(1.1, size * 0.28);
  const coreSprite = canDrawImage ? _getAirSpriteCanvas('core-white', r, g, b) : null;
  if (coreSprite) {
    const prevAlpha = ctx.globalAlpha;
    ctx.globalAlpha = prevAlpha * alpha;
    ctx.drawImage(coreSprite, -centerRad, -centerRad, centerRad * 2, centerRad * 2);
    ctx.globalAlpha = prevAlpha;
  } else {
    const coreGrad = ctx.createRadialGradient(0, 0, 0, 0, 0, centerRad);
    coreGrad.addColorStop(0, `rgba(255, 255, 255, ${Math.min(1.0, alpha * 0.96)})`);
    coreGrad.addColorStop(0.5, `rgba(255, 255, 255, ${alpha * 0.55})`);
    coreGrad.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
    ctx.fillStyle = coreGrad;
    ctx.beginPath();
    ctx.arc(0, 0, centerRad, 0, Math.PI * 2);
    ctx.fill();
  }

  ctx.restore();
}

function drawAirCelestialSparkle(ctx, x, y, size, rot, r, g, b, alpha, bloom, shapeParam) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(rot);

  const haloRad = size * 1.9 * bloom;
  const canDrawImage = typeof ctx.drawImage === 'function';
  const haloSprite = canDrawImage ? _getAirSpriteCanvas('star-halo', r, g, b) : null;
  if (haloSprite) {
    const prevAlpha = ctx.globalAlpha;
    ctx.globalAlpha = prevAlpha * alpha;
    ctx.drawImage(haloSprite, -haloRad, -haloRad, haloRad * 2, haloRad * 2);
    ctx.globalAlpha = prevAlpha;
  } else {
    const halo = ctx.createRadialGradient(0, 0, 0, 0, 0, haloRad);
    halo.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${alpha * 0.52})`);
    halo.addColorStop(0.35, `rgba(${r}, ${g}, ${b}, ${alpha * 0.20})`);
    halo.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(0, 0, haloRad, 0, Math.PI * 2);
    ctx.fill();
  }

  const mainLen = size * (1.5 + shapeParam * 0.5);
  const mainWidth = Math.max(0.55, size * 0.10);
  ctx.fillStyle = `rgba(255, 255, 255, ${Math.min(1.0, alpha * 0.84)})`;

  // Vertical
  ctx.beginPath();
  ctx.moveTo(0, -mainLen);
  ctx.quadraticCurveTo(0, 0, mainWidth, 0);
  ctx.quadraticCurveTo(0, 0, 0, mainLen);
  ctx.quadraticCurveTo(0, 0, -mainWidth, 0);
  ctx.closePath();
  ctx.fill();

  // Horizontal
  ctx.beginPath();
  ctx.moveTo(-mainLen, 0);
  ctx.quadraticCurveTo(0, 0, 0, mainWidth);
  ctx.quadraticCurveTo(0, 0, mainLen, 0);
  ctx.quadraticCurveTo(0, 0, 0, -mainWidth);
  ctx.closePath();
  ctx.fill();

  // 4 diagonal secondary micro-rays (38% length)
  const diagLen = mainLen * 0.40;
  const diagWidth = Math.max(0.5, mainWidth * 0.65);
  ctx.save();
  ctx.rotate(Math.PI / 4);
  ctx.fillStyle = `rgba(255, 255, 255, ${alpha * 0.72})`;

  ctx.beginPath();
  ctx.moveTo(0, -diagLen);
  ctx.quadraticCurveTo(0, 0, diagWidth, 0);
  ctx.quadraticCurveTo(0, 0, 0, diagLen);
  ctx.quadraticCurveTo(0, 0, -diagWidth, 0);
  ctx.closePath();
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(-diagLen, 0);
  ctx.quadraticCurveTo(0, 0, 0, diagWidth);
  ctx.quadraticCurveTo(0, 0, diagLen, 0);
  ctx.quadraticCurveTo(0, 0, 0, -diagWidth);
  ctx.closePath();
  ctx.fill();

  ctx.restore();

  // Diamond center glint (soft radial core)
  const coreRad = Math.max(1.2, size * 0.28);
  const coreSprite = canDrawImage ? _getAirSpriteCanvas('core-white', r, g, b) : null;
  if (coreSprite) {
    const prevAlpha = ctx.globalAlpha;
    ctx.globalAlpha = prevAlpha * alpha;
    ctx.drawImage(coreSprite, -coreRad, -coreRad, coreRad * 2, coreRad * 2);
    ctx.globalAlpha = prevAlpha;
  } else {
    const coreGrad = ctx.createRadialGradient(0, 0, 0, 0, 0, coreRad);
    coreGrad.addColorStop(0, `rgba(255, 255, 255, ${Math.min(1.0, alpha * 0.96)})`);
    coreGrad.addColorStop(0.5, `rgba(255, 255, 255, ${alpha * 0.55})`);
    coreGrad.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
    ctx.fillStyle = coreGrad;
    ctx.beginPath();
    ctx.arc(0, 0, coreRad, 0, Math.PI * 2);
    ctx.fill();
  }

  ctx.restore();
}

// Aliases for legacy/backward compatibility:
function drawAirEtherealFlower(ctx, x, y, size, rot, r, g, b, alpha, bloom, shapeParam) {
  drawAirGeometricFlower(ctx, x, y, size, rot, r, g, b, alpha, bloom, shapeParam);
}
function drawAirBulbousCross(ctx, x, y, size, rot, r, g, b, alpha, bloom, shapeParam) {
  drawAirGeometricFlower(ctx, x, y, size, rot, r, g, b, alpha, bloom, shapeParam);
}
function drawAirPrismRing(ctx, x, y, size, rot, r, g, b, alpha, bloom, shapeParam) {
  drawAirCelestialSparkle(ctx, x, y, size, rot, r, g, b, alpha, bloom, shapeParam);
}
function drawAirBulbousSpore(ctx, x, y, size, angle, r, g, b, alpha, bloom, shapeParam) {
  drawAirDiamondStar(ctx, x, y, size, angle, r, g, b, alpha, bloom, shapeParam);
}
function drawAirNebulaCloud(ctx, x, y, size, rot, r, g, b, alpha, bloom, shapeParam) {
  drawAirBokehOrb(ctx, x, y, size, r, g, b, alpha, bloom);
}

class AirParticlePipeline {
  constructor() {
    this.canvas = null;
    this.ctx = null;
    this.width = 0;
    this.height = 0;
    this.dpr = 1;
    this.pool = new AirParticlePool(120);
    this.lastSpawn = 0;
    this.colorA = { r: 185, g: 205, b: 255 };
    this.colorB = { r: 220, g: 235, b: 255 };
    this.coverPixelGrid = null;
    this.setupDone = false;
    this.resizeObserver = null;
    this.lastRenderAt = 0;
    this._accumDt = 0;
    this._renderedPausedFrame = false;
  }

  init() {
    this.canvas = document.getElementById('fx-canvas');
    if (!this.canvas) return;
    this.ctx = this.canvas.getContext('2d', { alpha: true });
    this.resize();
    window.addEventListener('resize', () => this.resize(), { passive: true });

    if (window.ResizeObserver && !this.resizeObserver) {
      this.resizeObserver = new ResizeObserver((entries) => {
        for (const entry of entries) {
          const cr = entry.contentRect;
          if (cr.width > 0 && cr.height > 0) {
            this.handleResize(cr.width, cr.height);
          }
        }
      });
      this.resizeObserver.observe(this.canvas);
    }

    this.updateColors();
    this.seedParticles();
    if (window.customizationModules && window.customizationModules.visuals) {
      window.customizationModules.visuals.attachToAirPipeline(this);
    }
    this.setupDone = true;
  }

  resize() {
    if (!this.canvas) return;
    const rect = this.canvas.getBoundingClientRect();
    const w = rect.width || window.innerWidth;
    const h = rect.height || window.innerHeight;
    this.handleResize(w, h);
  }

  handleResize(newW, newH) {
    if (!this.canvas || newW <= 0 || newH <= 0) return;
    const oldW = this.width;
    const oldH = this.height;

    this.width = newW;
    this.height = newH;
    // Cap fx-canvas DPR at 1.0: particles are soft/blurred and do not need 2x backing RAM.
    this.dpr = 1;
    this.canvas.width = Math.round(newW);
    this.canvas.height = Math.round(newH);

    const p = this.pool;
    if (oldW > 0 && oldH > 0 && p.count > 0 && (Math.abs(oldW - newW) > 2 || Math.abs(oldH - newH) > 2)) {
      const scaleX = newW / oldW;
      const scaleY = newH / oldH;
      for (let i = 0; i < p.count; i++) {
        p.x[i] *= scaleX;
        p.y[i] *= scaleY;
        p.prevX[i] *= scaleX;
        p.prevY[i] *= scaleY;
      }
    } else if (p.count === 0 && sliderParticles > 0) {
      this.seedParticles();
    }
  }

  setCoverPixelGrid(pixels) {
    this.coverPixelGrid = pixels;
    this.updateColors();
  }

  sampleBackdropColor(normX, normY) {
    if (!this.coverPixelGrid) return null;
    const nx = Math.max(0, Math.min(0.999, normX));
    const ny = Math.max(0, Math.min(0.999, normY));
    const gx = Math.min(23, Math.max(0, Math.floor(nx * 24)));
    const gy = Math.min(23, Math.max(0, Math.floor(ny * 24)));
    const idx = (gy * 24 + gx) * 4;
    if (idx + 2 >= this.coverPixelGrid.length) return null;
    return {
      r: this.coverPixelGrid[idx],
      g: this.coverPixelGrid[idx + 1],
      b: this.coverPixelGrid[idx + 2]
    };
  }

  computeParticleColor(yPos, seedIndex, xPos = null) {
    if (xPos !== null && this.coverPixelGrid && this.width > 0 && this.height > 0) {
      const bg = this.sampleBackdropColor(xPos / this.width, yPos / this.height);
      if (bg) {
        const bgLuma = (bg.r * 299 + bg.g * 587 + bg.b * 114) / 1000;
        const lift = Math.max(0, 75 - bgLuma) * 0.75;
        return {
          r: Math.min(255, Math.round(bg.r + lift)),
          g: Math.min(255, Math.round(bg.g + lift)),
          b: Math.min(255, Math.round(bg.b + lift))
        };
      }
    }
    const isTop = yPos < (this.height * 0.52 + (dustHash(seedIndex, 7) - 0.5) * (this.height * 0.2));
    const base = isTop ? this.colorA : this.colorB;

    const jitter = (dustHash(seedIndex, 8) - 0.5) * 32;
    const highlight = dustHash(seedIndex, 9) > 0.82;

    let r, g, b;
    if (highlight) {
      r = Math.min(255, Math.max(160, Math.round(base.r * 0.6 + 255 * 0.4 + jitter * 0.5)));
      g = Math.min(255, Math.max(160, Math.round(base.g * 0.6 + 255 * 0.4 + jitter * 0.5)));
      b = Math.min(255, Math.max(160, Math.round(base.b * 0.6 + 255 * 0.4 + jitter * 0.5)));
    } else {
      r = Math.min(255, Math.max(10, Math.round(base.r + jitter * 1.15)));
      g = Math.min(255, Math.max(10, Math.round(base.g + jitter * 0.95)));
      b = Math.min(255, Math.max(10, Math.round(base.b + jitter * 1.25)));
    }
    return { r, g, b };
  }

  updateColors() {
    const root = document.documentElement;
    const c1 = root.style.getPropertyValue('--mote-a').trim() ||
               root.style.getPropertyValue('--art-accent').trim() || '#b9cdff';
    const c2 = root.style.getPropertyValue('--mote-b').trim() ||
               root.style.getPropertyValue('--art-accent').trim() || '#e0ecff';
    this.colorA = parseCssColor(c1, { r: 185, g: 205, b: 255 });
    this.colorB = parseCssColor(c2, { r: 220, g: 235, b: 255 });

    const p = this.pool;
    for (let i = 0; i < p.count; i++) {
      const c = this.computeParticleColor(p.y[i], i, p.x[i]);
      p.r[i] = c.r;
      p.g[i] = c.g;
      p.b[i] = c.b;
    }
  }

  seedParticles() {
    this.pool.clear();
    const targetCount = sliderParticles > 0 ? sliderParticles : 0;
    if (targetCount <= 0 || this.width <= 0 || this.height <= 0) return;

    for (let i = 0; i < targetCount; i++) {
      // Distribute evenly across the FULL window height and width
      const x = (dustHash(i, 1) * 0.96 + 0.02) * this.width;
      const y = (dustHash(i, 2) * 0.96 + 0.02) * this.height;

      const hashVal = dustHash(i, 11);
      let shapeType = 0;
      let rawSize = 8;
      let meanSize = 8;
      let reactivity = 1.0;

      if (hashVal < 0.32) {
        shapeType = 0; // Ethereal Stardust Mote
        meanSize = 6.5;
        rawSize = 4.0 + dustHash(i, 3) * 5.0;
        reactivity = 0.40 + dustHash(i, 17) * 0.30;
      } else if (hashVal < 0.60) {
        shapeType = 2; // Diamond Crystal Sparkle Star
        meanSize = 9.5;
        rawSize = 6.0 + dustHash(i, 3) * 7.5;
        reactivity = 0.80 + dustHash(i, 17) * 0.65;
      } else if (hashVal < 0.82) {
        shapeType = 3; // 8-Point Celestial Cross Star
        meanSize = 10.5;
        rawSize = 6.5 + dustHash(i, 3) * 8.0;
        reactivity = 0.75 + dustHash(i, 17) * 0.60;
      } else {
        shapeType = 1; // Ethereal Floral Blossom
        meanSize = 12.5;
        rawSize = 8.5 + dustHash(i, 3) * 8.0;
        reactivity = 0.60 + dustHash(i, 17) * 0.50;
      }

      const shapeParam = dustHash(i, 18);
      const maxLife = 16000 + dustHash(i, 5) * 18000;
      const life = dustHash(i, 4) * maxLife;
      const colorIdx = i % 2;
      const seed = dustHash(i, 6) * 100;
      const col = this.computeParticleColor(y, i, x);
      const rot = dustHash(i, 12) * Math.PI * 2;

      // Significantly reduced rotation speeds: mostly meditative drift, high speeds rare & strictly capped
      const speedTier = dustHash(i, 13);
      let rotSpeed = 0;
      if (speedTier < 0.65) {
        rotSpeed = (dustHash(i, 19) - 0.5) * 0.0018; // Serene drift
      } else if (speedTier < 0.90) {
        rotSpeed = (dustHash(i, 19) - 0.5) * 0.0036; // Gentle turn
      } else {
        rotSpeed = (dustHash(i, 19) - 0.5) * 0.0060; // Moderate turn (capped)
      }

      const bloom = 0.85 + dustHash(i, 14) * 0.5;
      const vx = (dustHash(i, 15) - 0.5) * 0.20;
      const vy = -0.05 - dustHash(i, 16) * 0.18;

      // Twinkling animation distribution
      const twVal = dustHash(i, 20);
      let twinkleType = 0;
      if (twVal < 0.40) twinkleType = 1; // Glint sparkle twinkle
      else if (twVal < 0.70) twinkleType = 2; // Breathing swell
      else twinkleType = 0; // Steady ambient

      const twinkleFreq = 1.6 + dustHash(i, 21) * 2.2;
      const twinklePhase = dustHash(i, 22) * Math.PI * 2;
      const twinkleDepth = 0.6 + dustHash(i, 23) * 0.6;

      const idx = this.pool.spawn(
        x, y, vx, vy, rawSize, meanSize, maxLife, colorIdx, seed, col.r, col.g, col.b,
        shapeType, shapeParam, rot, rotSpeed, bloom, reactivity,
        twinkleType, twinkleFreq, twinklePhase, twinkleDepth
      );
      if (idx >= 0) {
        this.pool.life[idx] = life;
      }
    }
  }

  spawnParticle(i, respawnAnywhere = false) {
    const p = this.pool;
    p.life[i] = 0;
    p.maxLife[i] = 16000 + Math.random() * 18000;
    p.beatVx[i] = 0;
    p.beatVy[i] = 0;

    if (respawnAnywhere) {
      // Re-seed smoothly anywhere across the room so particles never cluster!
      p.x[i] = Math.random() * this.width;
      p.y[i] = Math.random() * this.height;
    } else {
      const edge = Math.random();
      if (edge < 0.5) {
        p.x[i] = Math.random() * this.width;
        p.y[i] = this.height + 15;
      } else if (edge < 0.75) {
        p.x[i] = Math.random() < 0.5 ? -15 : this.width + 15;
        p.y[i] = Math.random() * this.height;
      } else {
        p.x[i] = Math.random() * this.width;
        p.y[i] = Math.random() * (this.height * 0.7);
      }
    }

    p.prevX[i] = p.x[i];
    p.prevY[i] = p.y[i];

    const hashVal = Math.random();
    let rawSize = 8;
    let meanSize = 8;
    if (hashVal < 0.32) {
      p.shapeType[i] = 0; // Ethereal Stardust Mote
      meanSize = 6.5;
      rawSize = 4.0 + Math.random() * 5.0;
      p.reactivity[i] = 0.40 + Math.random() * 0.30;
    } else if (hashVal < 0.60) {
      p.shapeType[i] = 2; // Diamond Crystal Sparkle Star
      meanSize = 9.5;
      rawSize = 6.0 + Math.random() * 7.5;
      p.reactivity[i] = 0.80 + Math.random() * 0.65;
    } else if (hashVal < 0.82) {
      p.shapeType[i] = 3; // 8-Point Celestial Cross Star
      meanSize = 10.5;
      rawSize = 6.5 + Math.random() * 8.0;
      p.reactivity[i] = 0.75 + Math.random() * 0.60;
    } else {
      p.shapeType[i] = 1; // Ethereal Floral Blossom
      meanSize = 12.5;
      rawSize = 8.5 + Math.random() * 8.0;
      p.reactivity[i] = 0.60 + Math.random() * 0.50;
    }

    p.rawSize[i] = rawSize;
    p.meanSize[i] = meanSize;
    p.size[i] = rawSize;

    p.shapeParam[i] = Math.random();
    p.vx[i] = (Math.random() - 0.5) * 0.20;
    p.vy[i] = -0.05 - Math.random() * 0.18;
    p.rot[i] = Math.random() * Math.PI * 2;

    const speedTier = Math.random();
    if (speedTier < 0.65) {
      p.rotSpeed[i] = (Math.random() - 0.5) * 0.0018;
    } else if (speedTier < 0.90) {
      p.rotSpeed[i] = (Math.random() - 0.5) * 0.0036;
    } else {
      p.rotSpeed[i] = (Math.random() - 0.5) * 0.0060;
    }
    p.baseRotSpeed[i] = p.rotSpeed[i];

    p.bloom[i] = 0.85 + Math.random() * 0.5;
    p.seed[i] = Math.random() * 100;

    const twVal = Math.random();
    if (twVal < 0.40) p.twinkleType[i] = 1;
    else if (twVal < 0.70) p.twinkleType[i] = 2;
    else p.twinkleType[i] = 0;

    p.twinkleFreq[i] = 1.6 + Math.random() * 2.2;
    p.twinklePhase[i] = Math.random() * Math.PI * 2;
    p.twinkleDepth[i] = 0.6 + Math.random() * 0.6;

    const col = this.computeParticleColor(p.y[i], i, p.x[i]);
    p.r[i] = col.r;
    p.g[i] = col.g;
    p.b[i] = col.b;
  }

  onBeatImpulse(surge) {
    if (window.customizationModules && window.customizationModules.visuals) {
      window.customizationModules.visuals.onBeatImpulse(surge);
    }
    if (sliderParticles === 0 || ambientLevel === 0 || reducedMotion) return;
    const p = this.pool;
    const mult = surge * (sliderParticles >= 40 ? 1.1 : 0.85);
    const halfW = this.width * 0.5;
    const halfH = this.height * 0.5;

    for (let i = 0; i < p.count; i++) {
      const react = p.reactivity[i];
      if (react <= 0.05) continue; // Inertial particle maintains serene drift

      const hash1 = dustHash(i, 7);
      const hash2 = dustHash(i, 8);
      const hash3 = dustHash(i, 9);

      // Varied response patterns: upward lift, lateral draft, radial expansion, swirl
      const behavior = i % 4;
      let impulseX = 0;
      let impulseY = 0;

      if (behavior === 0) {
        // Gentle acoustic vertical lift
        impulseY = -(0.22 + hash1 * 0.38) * mult * react;
        impulseX = (hash2 - 0.5) * 0.22 * mult * react;
      } else if (behavior === 1) {
        // Lateral acoustic draft with subtle loft
        impulseX = (hash2 > 0.5 ? 1 : -1) * (0.16 + hash1 * 0.32) * mult * react;
        impulseY = -(0.06 + hash3 * 0.16) * mult * react;
      } else if (behavior === 2) {
        // Radial expansion wave from room center
        const dx = p.x[i] - halfW;
        const dy = p.y[i] - halfH;
        const dist = Math.hypot(dx, dy) || 1;
        const push = (0.14 + hash1 * 0.28) * mult * react;
        impulseX = (dx / dist) * push;
        impulseY = (dy / dist) * push - 0.10 * mult * react;
      } else {
        // Swirl / acoustic eddy lift
        const swirlAngle = Math.atan2(p.y[i] - halfH, p.x[i] - halfW) + Math.PI * 0.5;
        const push = (0.12 + hash1 * 0.24) * mult * react;
        impulseX = Math.cos(swirlAngle) * push;
        impulseY = Math.sin(swirlAngle) * push - 0.12 * mult * react;
      }

      // Smoothly accumulate into beat momentum buffers (smoothly decayed each frame)
      p.beatVx[i] += impulseX;
      p.beatVy[i] += impulseY;

      // Micro rotation nudge with strict cap to prevent rapid spinning
      const rotKick = (hash3 - 0.5) * 0.0014 * mult * react;
      p.rotSpeed[i] = Math.max(-0.007, Math.min(0.007, p.rotSpeed[i] + rotKick));
    }
  }

  onSubBeatImpulse(strength) {
    if (sliderParticles === 0 || ambientLevel === 0 || reducedMotion) return;
    const p = this.pool;
    for (let i = 0; i < p.count; i++) {
      const react = p.reactivity[i];
      p.beatVy[i] -= (0.04 + dustHash(i, 10) * 0.08) * strength * react;
    }
  }

  updateAndRender(dt, now) {
    if (sliderParticles === 0 || ambientLevel === 0 || reducedMotion || miniMode) {
      if (this.ctx && this.pool.count > 0) {
        this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
        this.pool.clear();
      }
      clearAirSpriteCache();
      this._accumDt = 0;
      this.lastRenderAt = 0;
      this._renderedPausedFrame = false;
      return;
    }

    if (!this.setupDone) this.init();
    if (!this.ctx) return;

    // Dimensions are kept current by ResizeObserver and window resize listener;
    // avoid per-frame clientWidth/clientHeight layout reads on the hot path.
    if (this.width <= 0 || this.height <= 0) {
      this.resize();
      if (this.width <= 0 || this.height <= 0) return;
    }

    // Pause particle redraws when playback is paused (after rendering a settled frame).
    if (!isPlaying) {
      if (this._renderedPausedFrame) return;
      this._renderedPausedFrame = true;
    } else {
      this._renderedPausedFrame = false;
    }

    // Throttle fx-canvas updates/redraws to ~30fps.
    this._accumDt += (dt || 16.6);
    if (isPlaying && this.lastRenderAt > 0 && (now - this.lastRenderAt) < 32) {
      return;
    }
    this.lastRenderAt = now;
    const clampedDt = Math.min(50, this._accumDt || dt || 16.6);
    this._accumDt = 0;

    const ctx = this.ctx;
    const p = this.pool;
    const custVisuals = (window.customizationModules && window.customizationModules.visuals)
      ? window.customizationModules.visuals
      : null;
    const custOpts = custVisuals && custVisuals.options ? custVisuals.options : null;
    const custCount = (custOpts && Number.isFinite(custOpts.particleCount)) ? custOpts.particleCount : null;
    const targetCount = (custCount !== null && sliderParticles > 0)
      ? Math.max(0, Math.min(80, Math.round(custCount * (sliderParticles / 28))))
      : sliderParticles;
    const custSpeedMult = (custOpts && Number.isFinite(custOpts.particleSpeed))
      ? Math.max(0.1, Math.min(3.0, custOpts.particleSpeed))
      : 1.0;
    const custSizeMult = (custOpts && Number.isFinite(custOpts.particleSize))
      ? Math.max(0.35, Math.min(3.0, custOpts.particleSize / 4.0))
      : 1.0;
    const custOpacityMult = (custOpts && Number.isFinite(custOpts.particleOpacity))
      ? Math.max(0.0, Math.min(1.0, custOpts.particleOpacity / 0.6))
      : 1.0;

    let stasisSpeedMult = 1.0;
    if (window.customizationModules && window.customizationModules.stasis) {
      stasisSpeedMult = window.customizationModules.stasis.getSpeedMultiplier();
    }

    // Smoothly spawn towards targetCount across the whole view
    if (p.count < targetCount && (now - this.lastSpawn > 80)) {
      this.lastSpawn = now;
      const i = p.count;
      this.spawnParticle(i, true);
      p.count++;
    }

    ctx.save();
    ctx.scale(this.dpr, this.dpr);
    ctx.clearRect(0, 0, this.width, this.height);
    ctx.globalCompositeOperation = 'lighter';

    // Interfacing with PluggableParticleEngine:
    if (custVisuals) {
      const custType = custOpts ? custOpts.particleType : 'motes';

      if (custType === 'none' || targetCount <= 0) {
        if (this.pool.count > 0) this.pool.clear();
        clearAirSpriteCache();
        ctx.restore();
        return;
      }

      if (custType !== 'motes') {
        // Pluggable type selected (bokeh, stars, fireflies)
        window.customizationModules.visuals.render(ctx, this.width, this.height, clampedDt * stasisSpeedMult);
        ctx.restore();
        return;
      }
    }

    // Exponential acoustic air drag (~280ms relaxation) for silky smooth beat transition
    const acousticDrag = Math.exp(-clampedDt / 280);

    const activeCount = Math.min(p.count, targetCount);
    for (let i = 0; i < activeCount; i++) {
      p.life[i] += clampedDt;

      // When life expires, smoothly respawn at a new position anywhere across the screen
      if (p.life[i] >= p.maxLife[i]) {
        this.spawnParticle(i, true);
      } else if (p.y[i] < -35) {
        p.y[i] = this.height + 15;
        p.x[i] = Math.random() * this.width;
        p.prevX[i] = p.x[i];
        p.prevY[i] = p.y[i];
      } else if (p.y[i] > this.height + 35) {
        p.y[i] = -15;
        p.x[i] = Math.random() * this.width;
        p.prevX[i] = p.x[i];
        p.prevY[i] = p.y[i];
      } else if (p.x[i] < -35) {
        p.x[i] = this.width + 15;
        p.prevX[i] = p.x[i];
      } else if (p.x[i] > this.width + 35) {
        p.x[i] = -15;
        p.prevX[i] = p.x[i];
      }

      p.prevX[i] = p.x[i];
      p.prevY[i] = p.y[i];

      // Smooth decay of beat-induced velocity momentum
      p.beatVx[i] *= acousticDrag;
      p.beatVy[i] *= acousticDrag;

      const seed = p.seed[i];
      const t = p.life[i] * 0.001;
      const curlX = Math.sin(t * 0.7 + seed) * 0.35 + Math.cos(t * 1.3 + seed * 2) * 0.15;
      const curlY = Math.cos(t * 0.6 + seed * 1.5) * 0.22 - 0.14;

      p.vx[i] = p.vx[i] * 0.95 + curlX * 0.05;
      p.vy[i] = p.vy[i] * 0.95 + curlY * 0.05;

      // Effective velocity combines base atmospheric curl, Customization drift speed, and smooth beat impulse
      const effVx = (p.vx[i] + p.beatVx[i]) * stasisSpeedMult * custSpeedMult;
      const effVy = (p.vy[i] + p.beatVy[i]) * stasisSpeedMult * custSpeedMult;

      p.x[i] += effVx * clampedDt * 0.06;
      p.y[i] += effVy * clampedDt * 0.06;

      // Continuous damping of rotation speed back towards base serene speed
      p.rotSpeed[i] = p.rotSpeed[i] * 0.95 + p.baseRotSpeed[i] * 0.05;
      p.rot[i] += p.rotSpeed[i];

      // Lifecycle opacity curve: smooth sine entrance and fadeout
      const progress = p.life[i] / p.maxLife[i];
      let alpha = 1.0;
      if (progress < 0.20) {
        alpha = Math.sin((progress / 0.20) * (Math.PI / 2));
      } else if (progress > 0.80) {
        alpha = Math.sin(((1.0 - progress) / 0.20) * (Math.PI / 2));
      }

      // Dynamic particle animations (Twinkling, Breathing, Ambient micro-shimmer)
      let scaleMult = 1.0;
      let bloomMult = 1.0;
      const twType = p.twinkleType[i];

      if (twType === 1) {
        // Sparkling glint twinkle: sharp periodic flare in brightness, size, and bloom
        const twCycle = Math.sin(t * p.twinkleFreq[i] + p.twinklePhase[i]);
        const glint = Math.pow(Math.max(0, twCycle), 6);
        const depth = p.twinkleDepth[i];
        alpha *= (0.42 + 0.38 * Math.sin(t * 1.1 + seed) + glint * 1.3 * depth);
        scaleMult = 1.0 + glint * 0.38 * depth;
        bloomMult = 1.0 + glint * 0.85 * depth;
      } else if (twType === 2) {
        // Breathing swell: smooth rhythmic expansion and contraction
        const breath = Math.sin(t * 0.85 + seed);
        alpha *= (0.76 + breath * 0.24);
        scaleMult = 1.0 + breath * 0.12;
      } else {
        // Steady ambient with subtle organic shimmer
        const shimmer = 0.88 + Math.sin(t * 1.6 + seed) * 0.12;
        alpha *= shimmer;
      }

      alpha = Math.min(1.0, Math.max(0, alpha));

      // Gentle chorus/drop luminance lift harmonized with the backdrop beat bloom
      const beatLumBoost = (isPlaying && !reducedMotion && sliderBeat > 0)
        ? (1 + Math.min(1, Math.abs(beatSpringPos)) * 0.18)
        : 1;
      alpha = Math.min(1.0, alpha * beatLumBoost);

      const levelMult = Math.min(1.0, 0.45 + (sliderParticles / 80) * 0.55);
      alpha *= levelMult;

      // Master particle opacity from settings sub-option + Customization opacity slider
      const opacityFactor = Math.max(0.0, Math.min(1.0, ((sliderParticleOpacity || 80) / 100) * custOpacityMult));
      alpha *= opacityFactor;

      if (p.shapeType[i] === 0) {
        alpha *= 0.65;
      }

      p.alpha[i] = alpha;

      // Dynamic spatial color sampling from background quadrant, modulated by particle opacity
      let r = p.r[i], g = p.g[i], b = p.b[i];
      if (this.coverPixelGrid && this.width > 0 && this.height > 0) {
        const bg = this.sampleBackdropColor(p.x[i] / this.width, p.y[i] / this.height);
        if (bg) {
          const bgLuma = (bg.r * 299 + bg.g * 587 + bg.b * 114) / 1000;
          const lift = Math.max(0, 75 - bgLuma) * 0.75;
          const targetR = Math.min(255, bg.r + lift);
          const targetG = Math.min(255, bg.g + lift);
          const targetB = Math.min(255, bg.b + lift);

          // Particles absorb the local background color; higher opacity deepens the saturation
          const colorWeight = Math.min(1.0, 0.45 + alpha * 0.55);
          r = Math.round(p.r[i] * (1 - colorWeight) + targetR * colorWeight);
          g = Math.round(p.g[i] * (1 - colorWeight) + targetG * colorWeight);
          b = Math.round(p.b[i] * (1 - colorWeight) + targetB * colorWeight);

          // Opacity modulation: lower opacity softens the particle towards luminous starlight
          const starlightWhiteness = (1.0 - alpha) * 0.35;
          r = Math.min(255, Math.round(r * (1 - starlightWhiteness) + 255 * starlightWhiteness));
          g = Math.min(255, Math.round(g * (1 - starlightWhiteness) + 255 * starlightWhiteness));
          b = Math.min(255, Math.round(b * (1 - starlightWhiteness) + 255 * starlightWhiteness));
        }
      }

      // Compute effective size based on sliderParticleSize + Customization base radius
      const varFactor = Math.max(0, Math.min(1.0, (sliderParticleSize !== undefined ? sliderParticleSize : 70) / 100));
      const baseEffectiveSize = (p.meanSize[i] * (1.0 - varFactor) + p.rawSize[i] * varFactor) * custSizeMult;
      const size = baseEffectiveSize * scaleMult;

      const bloom = p.bloom[i] * bloomMult;
      const shape = p.shapeType[i];
      const param = p.shapeParam[i];

      if (shape === 0) {
        drawAirBokehOrb(ctx, p.x[i], p.y[i], size, r, g, b, alpha, bloom);
      } else if (shape === 1) {
        drawAirLuminousOrb(ctx, p.x[i], p.y[i], size, p.rot[i], r, g, b, alpha, bloom, param);
      } else if (shape === 2) {
        drawAirDiamondStar(ctx, p.x[i], p.y[i], size, p.rot[i], r, g, b, alpha, bloom, param);
      } else if (shape === 3) {
        drawAirCelestialSparkle(ctx, p.x[i], p.y[i], size, p.rot[i], r, g, b, alpha, bloom, param);
      } else {
        drawAirDiamondStar(ctx, p.x[i], p.y[i], size, p.rot[i], r, g, b, alpha, bloom, param);
      }
    }

    ctx.restore();
  }
}

const airPipeline = new AirParticlePipeline();
window.airPipeline = airPipeline;

function applyMoteTints() {
  if (window.airPipeline) window.airPipeline.updateColors();
}

function applyAmbientMode() {
  document.body.classList.toggle('ambient-off', ambientLevel === 0);
  const op = AMBIENT_LEVEL_OPACITIES[ambientLevel] || 0;
  document.documentElement.style.setProperty('--dust-op', String(op));
  document.documentElement.style.setProperty('--fx-canvas-op', String(op));
  if (window.airPipeline) {
    window.airPipeline.resize();
    window.airPipeline.seedParticles();
  }
}

// =========================================================
// Cover tilt
// =========================================================
function tiltVector(clientX, clientY, rect) {
  const clamp = (v) => Math.max(-1, Math.min(1, v));
  const halfW = ((rect && rect.width) ? rect.width : 1) / 2;
  const halfH = ((rect && rect.height) ? rect.height : 1) / 2;
  return {
    x: clamp((clientX - (rect.left + halfW)) / halfW),
    y: clamp((clientY - (rect.top + halfH)) / halfH),
  };
}
window.tiltVector = tiltVector;

function setTilt(x, y) {
  const root = document.documentElement;
  root.style.setProperty('--tilt-x', x.toFixed(3));
  root.style.setProperty('--tilt-y', y.toFixed(3));
}

function resetTilt() {
  pendingTilt = null;
  tiltRects.clear();
  setTilt(0, 0);
}

let pendingTilt = null;
let tiltFrame = 0;
function scheduleTilt(x, y) {
  pendingTilt = { x: x, y: y };
  if (tiltFrame) return;
  tiltFrame = requestAnimationFrame(() => {
    tiltFrame = 0;
    const v = pendingTilt;
    pendingTilt = null;
    if (v) setTilt(v.x, v.y);
  });
}

const tiltRects = new Map();
function tiltRectFor(wrap) {
  let rect = tiltRects.get(wrap);
  if (!rect || !rect.width) {
    rect = wrap.getBoundingClientRect();
    tiltRects.set(wrap, rect);
  }
  return rect;
}

function applyTiltMode() {
  document.documentElement.style.setProperty('--tilt-amp', String(TILT_LEVEL_AMPS[tiltLevel] || 0));
}

function initArtTilt() {
  const wraps = [document.getElementById('float-art-wrap'), document.querySelector('.side-art-wrap')];
  for (const wrap of wraps) {
    if (!wrap) continue;
    wrap.addEventListener('mouseenter', () => { tiltRects.delete(wrap); tiltRectFor(wrap); });
    wrap.addEventListener('mousemove', (event) => {
      if (tiltLevel === 0 || reducedMotion || miniMode) return;
      const v = tiltVector(event.clientX, event.clientY, tiltRectFor(wrap));
      scheduleTilt(v.x, v.y);
    });
    wrap.addEventListener('mouseleave', resetTilt);
  }
  window.addEventListener('resize', () => tiltRects.clear());
  window.addEventListener('scroll', (e) => {
    const t = e && e.target;
    if (!t || t === document || t === document.documentElement || t === window) {
      tiltRects.clear();
      return;
    }
    for (const w of tiltRects.keys()) {
      if (typeof t.contains === 'function' && t.contains(w)) {
        tiltRects.delete(w);
      }
    }
  }, true);
  window.addEventListener('blur', resetTilt);
}

// =========================================================
// Diagnostics
// Reported by the Python resolve/fetch pipeline, plus the live numbers only the
// UI knows. Previously the only way to learn why a track fell back to
// line-synced lyrics was to read stdout.
// =========================================================
let diagnostics = null;

// What the player told us about its transport (see window.setTransportState),
// and the outcome of the last command we sent (see window.transportResult).
// Declared beside the diagnostics they are rendered into, above every reader.
let transportState = null;
let transportNotice = "";

function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function safeHttpUrl(raw, fallback = '') {
  if (raw === null || raw === undefined) return fallback;
  const s = String(raw).trim();
  if (!s) return fallback;
  if (/[\u0000-\u0020\u007f]/.test(s)) return fallback;
  if (!/^https?:\/\//i.test(s)) return fallback;
  try {
    const parsed = new URL(s);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return fallback;
    if (!parsed.hostname) return fallback;
    return s;
  } catch (_) {
    return fallback;
  }
}

function openExternalUrl(url) {
  const safe = safeHttpUrl(url);
  if (!safe) return;
  try {
    if (window.pywebview && window.pywebview.api && typeof window.pywebview.api.open_external_url === 'function') {
      window.pywebview.api.open_external_url(safe);
      return;
    }
  } catch (e) {
    console.warn("pywebview open_external_url failed, falling back:", e);
  }
  try {
    window.open(safe, '_blank', 'noopener,noreferrer');
  } catch (e) {
    console.error("Failed to open external url:", e);
  }
}
window.safeHttpUrl = safeHttpUrl;
window.openExternalUrl = openExternalUrl;

let currentAttribution = null;
let currentLyricsSource = "";

function formatCreditUsername(nameOrId) {
  if (!nameOrId) return '';
  const s = String(nameOrId).trim();
  return s.startsWith('@') ? s : '@' + s;
}

function resolveAttributionProvider(attr, srcLabel) {
  const attrObj = (attr && typeof attr === 'object') ? attr : {};
  let rawProvider = (attrObj.provider != null ? String(attrObj.provider) : '').trim().toLowerCase();
  let rawSource = (srcLabel != null ? String(srcLabel) : '').trim();
  let s = rawSource.toLowerCase();

  // Determine canonical provider
  let provider = '';
  if (
    rawProvider === 'spicy_lyrics' ||
    rawProvider === 'spicy' ||
    rawProvider === 'community' ||
    rawProvider === 'spicylyrics'
  ) {
    provider = 'spicy_lyrics';
  } else if (rawProvider === 'apple_music' || rawProvider === 'apple') {
    provider = 'apple_music';
  } else if (rawProvider === 'spotify') {
    provider = 'spotify';
  } else if (rawProvider === 'lrclib') {
    provider = 'lrclib';
  } else if (rawProvider === 'binilyrics' || rawProvider === 'lyricsplus') {
    provider = 'binilyrics';
  } else if (rawProvider === 'better_lyrics' || rawProvider === 'betterlyrics') {
    provider = 'better_lyrics';
  } else if (rawProvider === 'better_lyrics_portato' || rawProvider === 'portato') {
    provider = 'better_lyrics_portato';
  } else if (rawProvider === 'unison') {
    provider = 'unison';
  } else if (rawProvider === 'amll' || rawProvider === 'amll-ttml-db' || rawProvider === 'amll_ttml_db') {
    provider = 'amll';
  } else if (rawProvider === 'musixmatch' || rawProvider === 'mxm') {
    provider = 'musixmatch';
  } else if (rawProvider === 'netease' || rawProvider === 'netease_yrc' || rawProvider === 'yrc') {
    provider = 'netease';
  } else if (rawProvider === 'qq_music' || rawProvider === 'qq_qrc' || rawProvider === 'qrc') {
    provider = 'qq_music';
  } else if (rawProvider === 'local') {
    provider = 'local';
  } else if (rawProvider === 'none' || rawProvider === 'unknown') {
    provider = 'unknown';
  } else if (!rawProvider) {
    if (s === 'unknown' || s === 'none' || s.includes('(unknown)') || s.includes('(none)')) provider = 'unknown';
    else if (s.includes('apple')) provider = 'apple_music';
    else if (s.includes('spotify')) provider = 'spotify';
    else if (s.includes('binilyrics') || s.includes('lyricsplus')) provider = 'binilyrics';
    else if (s.includes('portato')) provider = 'better_lyrics_portato';
    else if (s.includes('better lyrics') || s.includes('betterlyrics')) provider = 'better_lyrics';
    else if (s.includes('unison')) provider = 'unison';
    else if (s.includes('amll')) provider = 'amll';
    else if (s.includes('musixmatch') || s.includes('mxm')) provider = 'musixmatch';
    else if (s.includes('netease') || s.includes('yrc')) provider = 'netease';
    else if (s.includes('qq') || s.includes('qrc')) provider = 'qq_music';
    else if (s.includes('lrclib')) provider = 'lrclib';
    else if (s.includes('local')) provider = 'local';
    else if (s.includes('spicy') || s.includes('community')) provider = 'spicy_lyrics';
    else if (attrObj.maker || attrObj.uploader) provider = 'spicy_lyrics';
    else provider = 'unknown';
  } else {
    provider = rawProvider;
  }

  // Determine provider label
  let label = (attrObj.provider_label != null ? String(attrObj.provider_label) : '').trim();
  const labelLower = label.toLowerCase();
  if (
    provider === 'spicy_lyrics' ||
    labelLower === 'community lyrics' ||
    labelLower === 'community' ||
    labelLower === 'spicy lyrics' ||
    labelLower === 'spicylyrics' ||
    labelLower === 'spicy'
  ) {
    label = 'Spicy Lyrics';
  } else if (labelLower === 'apple music' || provider === 'apple_music') {
    label = 'Apple Music';
  } else if (labelLower === 'spotify' || provider === 'spotify') {
    label = 'Spotify';
  } else if (provider === 'binilyrics') {
    label = 'BiniLyrics';
  } else if (provider === 'better_lyrics') {
    label = 'Better Lyrics';
  } else if (provider === 'better_lyrics_portato') {
    label = 'Better Lyrics Portato';
  } else if (provider === 'unison') {
    label = 'Unison';
  } else if (provider === 'amll') {
    label = 'AMLL TTML DB';
  } else if (provider === 'musixmatch') {
    label = 'Musixmatch';
  } else if (provider === 'netease') {
    label = 'NetEase YRC';
  } else if (provider === 'qq_music') {
    label = 'QQ Music QRC';
  } else if (labelLower === 'lrclib' || provider === 'lrclib') {
    label = 'LRCLIB';
  } else if (provider === 'local') {
    label = label || 'Local lyrics';
  } else if (
    !label ||
    labelLower === 'none' ||
    labelLower === 'unknown' ||
    labelLower === 'null' ||
    provider === 'unknown'
  ) {
    label = 'Unknown';
  }

  return { provider, providerLabel: label };
}
window.resolveAttributionProvider = resolveAttributionProvider;

function renderCreditsInSettings() {
  const badgeEl = document.getElementById('sp-credits-provider-badge');
  const writersRow = document.getElementById('sp-credits-writers-row');
  const writersEl = document.getElementById('sp-credits-writers');
  const makerRow = document.getElementById('sp-credits-maker-row');
  const makerEl = document.getElementById('sp-credits-maker');
  const uploaderRow = document.getElementById('sp-credits-uploader-row');
  const uploaderEl = document.getElementById('sp-credits-uploader');

  if (!badgeEl) return;

  const attr = currentAttribution || (diagnostics && diagnostics.attribution) || null;
  const rawSource = (diagnostics && diagnostics.source) || currentLyricsSource || '';
  const { provider, providerLabel } = resolveAttributionProvider(attr, rawSource);

  let displayLabel = providerLabel;
  if (!attr && !rawSource && (!lyrics || lyrics.length === 0)) {
    displayLabel = 'Not loaded';
  } else if (!displayLabel || displayLabel.toLowerCase() === 'none' || displayLabel.toLowerCase() === 'not loaded') {
    displayLabel = 'Unknown';
  }
  if (provider === 'unison') {
    const unisonSongUrl = safeHttpUrl(attr && attr.url, 'https://unison.betterlyrics.org');
    badgeEl.innerHTML = `<a class="sp-credit-user-link" href="${escapeHtml(unisonSongUrl)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;">Lyrics from Unison</a>`;
  } else {
    badgeEl.textContent = displayLabel;
  }

  if (attr && Array.isArray(attr.songwriters) && attr.songwriters.length > 0) {
    if (writersRow) writersRow.style.display = '';
    if (writersEl) writersEl.textContent = attr.songwriters.join(', ');
  } else {
    if (writersRow) writersRow.style.display = 'none';
    if (writersEl) writersEl.textContent = '—';
  }

  const unisonSubmitterName = (attr && attr.submitter_name) || (attr && attr.maker && (attr.maker.username || attr.maker.id)) || '';
  const unisonSubmitterUrl = (attr && attr.submitter_url) || (attr && attr.maker && attr.maker.url) || '';
  if (provider === 'unison' && unisonSubmitterName) {
    if (makerRow) makerRow.style.display = '';
    if (makerEl) {
      const uname = formatCreditUsername(unisonSubmitterName);
      const u = (attr && attr.maker) || {};
      const url = safeHttpUrl(unisonSubmitterUrl, u.id ? ('https://unison.betterlyrics.org/curator/' + encodeURIComponent(u.id)) : 'https://unison.betterlyrics.org');
      const avatar = safeHttpUrl(u.avatar);
      makerEl.innerHTML = `submitted by <a class="sp-credit-user-link" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;" title="${escapeHtml(uname)}">${avatar ? `<img class="sp-credit-avatar" src="${escapeHtml(avatar)}" alt="" onerror="this.style.display='none'">` : ''}<span class="sp-credit-username">${escapeHtml(uname)}</span></a>`;
    }
  } else if (attr && attr.maker && (attr.maker.username || attr.maker.id)) {
    if (makerRow) makerRow.style.display = '';
    if (makerEl) {
      const u = attr.maker;
      const fallbackUrl = u.id ? ('https://spicylyrics.org/uid/' + encodeURIComponent(u.id)) : ('https://spicylyrics.org/u/' + encodeURIComponent(u.username));
      const url = safeHttpUrl(u.url, fallbackUrl);
      const avatar = safeHttpUrl(u.avatar);
      const uname = formatCreditUsername(u.username || u.id);
      makerEl.innerHTML = `<a class="sp-credit-user-link" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;" title="${escapeHtml(uname)}">${avatar ? `<img class="sp-credit-avatar" src="${escapeHtml(avatar)}" alt="" onerror="this.style.display='none'">` : ''}<span class="sp-credit-username">${escapeHtml(uname)}</span></a>`;
    }
  } else {
    if (makerRow) makerRow.style.display = 'none';
    if (makerEl) makerEl.textContent = '—';
  }

  if (attr && attr.uploader && (attr.uploader.username || attr.uploader.id)) {
    if (uploaderRow) uploaderRow.style.display = '';
    if (uploaderEl) {
      const u = attr.uploader;
      const fallbackUrl = u.id ? ('https://spicylyrics.org/uid/' + encodeURIComponent(u.id)) : ('https://spicylyrics.org/u/' + encodeURIComponent(u.username));
      const url = safeHttpUrl(u.url, fallbackUrl);
      const avatar = safeHttpUrl(u.avatar);
      const uname = formatCreditUsername(u.username || u.id);
      uploaderEl.innerHTML = `<a class="sp-credit-user-link" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;" title="${escapeHtml(uname)}">${avatar ? `<img class="sp-credit-avatar" src="${escapeHtml(avatar)}" alt="" onerror="this.style.display='none'">` : ''}<span class="sp-credit-username">${escapeHtml(uname)}</span></a>`;
    }
  } else {
    if (uploaderRow) uploaderRow.style.display = 'none';
    if (uploaderEl) uploaderEl.textContent = '—';
  }

  const emptyHint = document.getElementById('sp-credits-empty-hint');
  const hasDetails = (attr && Array.isArray(attr.songwriters) && attr.songwriters.length > 0) ||
                     (provider === 'unison' && Boolean(unisonSubmitterName)) ||
                     (attr && attr.maker && (attr.maker.username || attr.maker.id)) ||
                     (attr && attr.uploader && (attr.uploader.username || attr.uploader.id));
  if (emptyHint) {
    emptyHint.style.display = hasDetails ? 'none' : '';
  }
}

function appendLyricsCredits(containerEl, attr, srcLabel) {
  if (!containerEl) return;

  const existing = document.getElementById('lyrics-credits');
  if (existing) existing.remove();

  const attrObj = (attr && typeof attr === 'object') ? attr : {};
  const songwriters = Array.isArray(attrObj.songwriters) ? attrObj.songwriters.filter(Boolean) : [];
  const maker = (attrObj.maker && typeof attrObj.maker === 'object') ? attrObj.maker : null;
  const uploader = (attrObj.uploader && typeof attrObj.uploader === 'object') ? attrObj.uploader : null;

  const { provider, providerLabel } = resolveAttributionProvider(attrObj, srcLabel);

  const creditsEl = document.createElement('div');
  creditsEl.className = 'lyrics-credits';
  creditsEl.id = 'lyrics-credits';

  // Line 1: Songwriters ("Written by Kevin R. Parker")
  if (songwriters.length > 0) {
    const writersEl = document.createElement('div');
    writersEl.className = 'lyrics-credits-writers';
    writersEl.innerHTML = `Written by <strong>${escapeHtml(songwriters.join(', '))}</strong>`;
    creditsEl.appendChild(writersEl);
  }

  // Line 2: Attribution line
  const rowEl = document.createElement('div');
  rowEl.className = 'lyrics-credits-attribution';

  const isSpicyLyrics = (
    provider === 'spicy_lyrics' ||
    provider === 'spicy' ||
    provider === 'community'
  );

  const isSameUser = Boolean(
    maker && uploader && (
      (maker.id && uploader.id && String(maker.id).trim() === String(uploader.id).trim()) ||
      (maker.username && uploader.username && String(maker.username).trim().toLowerCase() === String(uploader.username).trim().toLowerCase())
    )
  );

  if (isSpicyLyrics) {
    const provSpan = document.createElement('span');
    provSpan.className = 'lyrics-credit-provider';
    provSpan.textContent = 'Spicy Lyrics';
    rowEl.appendChild(provSpan);

    if (maker && (maker.username || maker.id)) {
      const dot = document.createElement('span');
      dot.className = 'lyrics-credit-dot';
      dot.textContent = '·';
      rowEl.appendChild(dot);

      const makerItem = document.createElement('span');
      makerItem.className = 'lyrics-credit-item';
      const uname = formatCreditUsername(maker.username || maker.id);
      const mFallback = maker.id ? ('https://spicylyrics.org/uid/' + encodeURIComponent(maker.id)) : ('https://spicylyrics.org/u/' + encodeURIComponent(maker.username));
      const mUrl = safeHttpUrl(maker.url, mFallback);
      const mAvatar = safeHttpUrl(maker.avatar);
      const rolePrefix = isSameUser ? 'Made &amp; uploaded by' : 'Made by';
      makerItem.innerHTML = `${rolePrefix} <a class="lyrics-credit-link" href="${escapeHtml(mUrl)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;" title="${escapeHtml(uname)}">${mAvatar ? `<img class="lyrics-credit-avatar" src="${escapeHtml(mAvatar)}" alt="" onerror="this.style.display='none'">` : ''}<span class="lyrics-credit-username">${escapeHtml(uname)}</span></a>`;
      rowEl.appendChild(makerItem);
    }

    if (uploader && (uploader.username || uploader.id) && !isSameUser) {
      const dot = document.createElement('span');
      dot.className = 'lyrics-credit-dot';
      dot.textContent = '·';
      rowEl.appendChild(dot);

      const uploaderItem = document.createElement('span');
      uploaderItem.className = 'lyrics-credit-item';
      const uname = formatCreditUsername(uploader.username || uploader.id);
      const uFallback = uploader.id ? ('https://spicylyrics.org/uid/' + encodeURIComponent(uploader.id)) : ('https://spicylyrics.org/u/' + encodeURIComponent(uploader.username));
      const uUrl = safeHttpUrl(uploader.url, uFallback);
      const uAvatar = safeHttpUrl(uploader.avatar);
      uploaderItem.innerHTML = `Uploaded by <a class="lyrics-credit-link" href="${escapeHtml(uUrl)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;" title="${escapeHtml(uname)}">${uAvatar ? `<img class="lyrics-credit-avatar" src="${escapeHtml(uAvatar)}" alt="" onerror="this.style.display='none'">` : ''}<span class="lyrics-credit-username">${escapeHtml(uname)}</span></a>`;
      rowEl.appendChild(uploaderItem);
    }
  } else if (provider === 'apple_music') {
    const provSpan = document.createElement('span');
    provSpan.className = 'lyrics-credit-provider';
    provSpan.textContent = 'Apple Music';
    rowEl.appendChild(provSpan);

    const dot = document.createElement('span');
    dot.className = 'lyrics-credit-dot';
    dot.textContent = '·';
    rowEl.appendChild(dot);

    const descSpan = document.createElement('span');
    descSpan.className = 'lyrics-credit-desc';
    descSpan.textContent = 'Lyrics provided by Apple Music';
    rowEl.appendChild(descSpan);
  } else if (provider === 'spotify') {
    const provSpan = document.createElement('span');
    provSpan.className = 'lyrics-credit-provider';
    provSpan.textContent = 'Spotify';
    rowEl.appendChild(provSpan);

    const dot = document.createElement('span');
    dot.className = 'lyrics-credit-dot';
    dot.textContent = '·';
    rowEl.appendChild(dot);

    const descSpan = document.createElement('span');
    descSpan.className = 'lyrics-credit-desc';
    descSpan.textContent = 'Lyrics provided by Spotify';
    rowEl.appendChild(descSpan);
  } else if (provider === 'unison') {
    const unisonSongUrl = safeHttpUrl(attrObj.url, 'https://unison.betterlyrics.org');
    const provSpan = document.createElement('span');
    provSpan.className = 'lyrics-credit-provider';
    provSpan.innerHTML = `<a class="lyrics-credit-link" href="${escapeHtml(unisonSongUrl)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;">Lyrics from Unison</a>`;
    rowEl.appendChild(provSpan);

    const subName = attrObj.submitter_name || (maker && (maker.username || maker.id)) || '';
    const subFallback = maker && maker.id ? ('https://unison.betterlyrics.org/curator/' + encodeURIComponent(maker.id)) : 'https://unison.betterlyrics.org';
    const subUrl = safeHttpUrl(attrObj.submitter_url || (maker && maker.url), subFallback);
    const subAvatar = maker ? safeHttpUrl(maker.avatar) : '';
    if (subName) {
      const dot = document.createElement('span');
      dot.className = 'lyrics-credit-dot';
      dot.textContent = '·';
      rowEl.appendChild(dot);

      const subItem = document.createElement('span');
      subItem.className = 'lyrics-credit-item';
      const uname = formatCreditUsername(subName);
      subItem.innerHTML = `submitted by <a class="lyrics-credit-link" href="${escapeHtml(subUrl)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;" title="${escapeHtml(uname)}">${subAvatar ? `<img class="lyrics-credit-avatar" src="${escapeHtml(subAvatar)}" alt="" onerror="this.style.display='none'">` : ''}<span class="lyrics-credit-username">${escapeHtml(uname)}</span></a>`;
      rowEl.appendChild(subItem);
    }
  } else if (provider === 'binilyrics' || provider === 'better_lyrics' || provider === 'better_lyrics_portato') {
    const provSpan = document.createElement('span');
    provSpan.className = 'lyrics-credit-provider';
    const linkUrl = safeHttpUrl(attrObj.url);
    if (linkUrl) {
      provSpan.innerHTML = `<a class="lyrics-credit-link" href="${escapeHtml(linkUrl)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;">${escapeHtml(providerLabel)}</a>`;
    } else {
      provSpan.textContent = providerLabel;
    }
    rowEl.appendChild(provSpan);
  } else if (provider === 'lrclib') {
    const provSpan = document.createElement('span');
    provSpan.className = 'lyrics-credit-provider';
    provSpan.textContent = 'LRCLIB';
    rowEl.appendChild(provSpan);

    const dot = document.createElement('span');
    dot.className = 'lyrics-credit-dot';
    dot.textContent = '·';
    rowEl.appendChild(dot);

    const descSpan = document.createElement('span');
    descSpan.className = 'lyrics-credit-desc';
    descSpan.innerHTML = `<a class="lyrics-credit-link" href="https://lrclib.net" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;">Open-source lyrics</a>`;
    rowEl.appendChild(descSpan);
  } else if (provider === 'local') {
    const provSpan = document.createElement('span');
    provSpan.className = 'lyrics-credit-provider';
    provSpan.textContent = providerLabel || 'Local lyrics';
    rowEl.appendChild(provSpan);

    if (attrObj.file) {
      const dot = document.createElement('span');
      dot.className = 'lyrics-credit-dot';
      dot.textContent = '·';
      rowEl.appendChild(dot);

      const fileSpan = document.createElement('span');
      fileSpan.className = 'lyrics-credit-desc';
      fileSpan.textContent = attrObj.file;
      rowEl.appendChild(fileSpan);
    }
  } else if (provider === 'unknown' || provider === 'none') {
    const provSpan = document.createElement('span');
    provSpan.className = 'lyrics-credit-provider';
    provSpan.textContent = 'Unknown';
    rowEl.appendChild(provSpan);

    const dot = document.createElement('span');
    dot.className = 'lyrics-credit-dot';
    dot.textContent = '·';
    rowEl.appendChild(dot);

    const descSpan = document.createElement('span');
    descSpan.className = 'lyrics-credit-desc';
    descSpan.textContent = 'Source unknown';
    rowEl.appendChild(descSpan);
  } else {
    const provSpan = document.createElement('span');
    provSpan.className = 'lyrics-credit-provider';
    provSpan.textContent = providerLabel || 'Unknown';
    rowEl.appendChild(provSpan);
  }

  creditsEl.appendChild(rowEl);
  containerEl.appendChild(creditsEl);
}

function renderCornerAttribution() {
  const hud = document.getElementById('hud-attribution');
  if (!hud) return;

  const isEnabled = Settings.get('cornerAttribution', '1') !== '0';
  const hasLyrics = Array.isArray(lyrics) && lyrics.length > 0;

  if (!isEnabled || !hasLyrics) {
    hud.style.display = 'none';
    hud.innerHTML = '';
    return;
  }

  const attr = currentAttribution || (diagnostics && diagnostics.attribution) || null;
  const attrObj = (attr && typeof attr === 'object') ? attr : {};
  const maker = (attrObj.maker && typeof attrObj.maker === 'object') ? attrObj.maker : null;
  const uploader = (attrObj.uploader && typeof attrObj.uploader === 'object') ? attrObj.uploader : null;

  const { provider, providerLabel } = resolveAttributionProvider(attrObj, currentLyricsSource);

  const isSpicyLyrics = (
    provider === 'spicy_lyrics' ||
    provider === 'spicy' ||
    provider === 'community'
  );

  const isSameUser = Boolean(
    maker && uploader && (
      (maker.id && uploader.id && String(maker.id).trim() === String(uploader.id).trim()) ||
      (maker.username && uploader.username && String(maker.username).trim().toLowerCase() === String(uploader.username).trim().toLowerCase())
    )
  );

  let html = '';

  if (isSpicyLyrics) {
    html += `<span class="hud-attr-prov">Spicy Lyrics</span>`;
    if (maker && (maker.username || maker.id)) {
      const mFallback = maker.id ? ('https://spicylyrics.org/uid/' + encodeURIComponent(maker.id)) : ('https://spicylyrics.org/u/' + encodeURIComponent(maker.username));
      const mUrl = safeHttpUrl(maker.url, mFallback);
      const mAvatar = safeHttpUrl(maker.avatar);
      const mName = formatCreditUsername(maker.username || maker.id);
      html += `<span class="hud-attr-dot">·</span>`;
      html += `<span class="hud-attr-role">Made by</span>`;
      html += `<a class="hud-attr-user" href="${escapeHtml(mUrl)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;" title="${escapeHtml(mName)}">${mAvatar ? `<img class="hud-attr-avatar" src="${escapeHtml(mAvatar)}" alt="" onerror="this.style.display='none'">` : ''}<span class="hud-attr-name">${escapeHtml(mName)}</span></a>`;
    }
    if (uploader && (uploader.username || uploader.id) && !isSameUser) {
      const uFallback = uploader.id ? ('https://spicylyrics.org/uid/' + encodeURIComponent(uploader.id)) : ('https://spicylyrics.org/u/' + encodeURIComponent(uploader.username));
      const uUrl = safeHttpUrl(uploader.url, uFallback);
      const uAvatar = safeHttpUrl(uploader.avatar);
      const uName = formatCreditUsername(uploader.username || uploader.id);
      html += `<span class="hud-attr-dot">·</span>`;
      html += `<span class="hud-attr-role">Uploaded by</span>`;
      html += `<a class="hud-attr-user" href="${escapeHtml(uUrl)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;" title="${escapeHtml(uName)}">${uAvatar ? `<img class="hud-attr-avatar" src="${escapeHtml(uAvatar)}" alt="" onerror="this.style.display='none'">` : ''}<span class="hud-attr-name">${escapeHtml(uName)}</span></a>`;
    }
  } else if (provider === 'apple_music') {
    html += `<span class="hud-attr-prov">Apple Music</span>`;
  } else if (provider === 'spotify') {
    html += `<span class="hud-attr-prov">Spotify</span>`;
  } else if (provider === 'unison') {
    const uUrl = safeHttpUrl(attrObj.url, 'https://unison.betterlyrics.org');
    html += `<a class="hud-attr-link" href="${escapeHtml(uUrl)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;"><span class="hud-attr-prov">Unison</span></a>`;
    if (maker && maker.username) {
      const mName = formatCreditUsername(maker.username);
      html += `<span class="hud-attr-dot">·</span>`;
      html += `<span class="hud-attr-role">by</span>`;
      html += `<span class="hud-attr-name">${escapeHtml(mName)}</span>`;
    }
  } else if (provider === 'amll') {
    const aUrl = safeHttpUrl(attrObj.url, 'https://github.com/amll-dev/amll-ttml-db');
    html += `<a class="hud-attr-link" href="${escapeHtml(aUrl)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;"><span class="hud-attr-prov">AMLL TTML DB</span></a>`;
  } else if (provider === 'musixmatch') {
    const mUrl = safeHttpUrl(attrObj.url, 'https://www.musixmatch.com');
    html += `<a class="hud-attr-link" href="${escapeHtml(mUrl)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;"><span class="hud-attr-prov">Musixmatch</span></a>`;
  } else if (provider === 'netease') {
    const nUrl = safeHttpUrl(attrObj.url, 'https://music.163.com');
    html += `<a class="hud-attr-link" href="${escapeHtml(nUrl)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;"><span class="hud-attr-prov">NetEase YRC</span></a>`;
  } else if (provider === 'qq_music') {
    const qUrl = safeHttpUrl(attrObj.url, 'https://y.qq.com');
    html += `<a class="hud-attr-link" href="${escapeHtml(qUrl)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;"><span class="hud-attr-prov">QQ Music QRC</span></a>`;
  } else if (provider === 'binilyrics') {
    const bUrl = safeHttpUrl(attrObj.url, 'https://lyricsplus.binimum.org');
    html += `<a class="hud-attr-link" href="${escapeHtml(bUrl)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;"><span class="hud-attr-prov">BiniLyrics</span></a>`;
  } else if (provider === 'better_lyrics') {
    const blUrl = safeHttpUrl(attrObj.url, 'https://betterlyrics.org');
    html += `<a class="hud-attr-link" href="${escapeHtml(blUrl)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;"><span class="hud-attr-prov">Better Lyrics</span></a>`;
  } else if (provider === 'better_lyrics_portato') {
    const bpUrl = safeHttpUrl(attrObj.url, 'https://betterlyrics.org');
    html += `<a class="hud-attr-link" href="${escapeHtml(bpUrl)}" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;"><span class="hud-attr-prov">Better Lyrics Portato</span></a>`;
  } else if (provider === 'lrclib') {
    html += `<a class="hud-attr-link" href="https://lrclib.net" target="_blank" rel="noopener noreferrer" onclick="openExternalUrl(this.href); return false;"><span class="hud-attr-prov">LRCLIB</span></a>`;
  } else if (provider === 'local') {
    html += `<span class="hud-attr-prov">${escapeHtml(providerLabel || 'Local lyrics')}</span>`;
  } else if (provider === 'unknown' || provider === 'none') {
    html += `<span class="hud-attr-prov">Unknown</span>`;
  } else {
    html += `<span class="hud-attr-prov">${escapeHtml(providerLabel || 'Unknown')}</span>`;
  }

  hud.innerHTML = html;
  hud.style.display = 'inline-flex';
}
window.renderCornerAttribution = renderCornerAttribution;

function applyCornerAttributionPreference() {
  const enabled = Settings.get('cornerAttribution', '1') !== '0';
  document.body.classList.toggle('hide-corner-attribution', !enabled);
  renderCornerAttribution();
  syncSettingsPanel();
}

function toggleCornerAttribution() {
  const current = Settings.get('cornerAttribution', '1') !== '0';
  Settings.set('cornerAttribution', current ? '0' : '1');
  applyCornerAttributionPreference();
}
window.toggleCornerAttribution = toggleCornerAttribution;

function applyTrackCardVisibility() {
  const enabled = Settings.get('showTrackCard', '1') !== '0';
  document.body.classList.toggle('hide-track-card', !enabled);
  syncLyricsClearance();
  syncSettingsPanel();
}

function toggleTrackCardVisibility() {
  const current = Settings.get('showTrackCard', '1') !== '0';
  Settings.set('showTrackCard', current ? '0' : '1');
  applyTrackCardVisibility();
}
window.toggleTrackCardVisibility = toggleTrackCardVisibility;

function applyQuickControlsVisibility() {
  const enabled = Settings.get('showQuickControls', '1') !== '0';
  document.body.classList.toggle('hide-quick-controls', !enabled);
  if (!enabled && typeof window.concealSidebar === 'function') {
    window.concealSidebar();
  }
  syncSettingsPanel();
}

function toggleQuickControlsVisibility() {
  const current = Settings.get('showQuickControls', '1') !== '0';
  Settings.set('showQuickControls', current ? '0' : '1');
  applyQuickControlsVisibility();
}
window.toggleQuickControlsVisibility = toggleQuickControlsVisibility;

function applyCountdownChipVisibility() {
  const enabled = Settings.get('showCountdownChip', '1') !== '0';
  document.body.classList.toggle('hide-gap-chip', !enabled);
  if (!enabled && gapChip) {
    closeGapChip();
  }
  syncSettingsPanel();
}

function toggleCountdownChipVisibility() {
  const current = Settings.get('showCountdownChip', '1') !== '0';
  Settings.set('showCountdownChip', current ? '0' : '1');
  applyCountdownChipVisibility();
}
window.toggleCountdownChipVisibility = toggleCountdownChipVisibility;

window.setAttribution = function(attr) {
  currentAttribution = (attr && typeof attr === 'object') ? attr : null;
  renderCreditsInSettings();
  renderCornerAttribution();
  if (container && lyrics && lyrics.length > 0) {
    appendLyricsCredits(container, currentAttribution, currentLyricsSource);
  }
};

window.setDiagnostics = function(diag) {
  diagnostics = (diag && typeof diag === 'object') ? diag : null;
  if (diagnostics && diagnostics.attribution) {
    currentAttribution = diagnostics.attribution;
    renderCreditsInSettings();
    renderCornerAttribution();
  }
  renderDiagnostics();
};

// Why the syllable-synced lookup was skipped, when it was. The Python resolver
// reports exactly one of these, and the row is left out entirely when Spicy
// supplied the lyrics, so a healthy report is not padded with an empty line.
// 'no-track-id' is the interesting one: an API key is set but no Spotify id
// could be resolved, which means every track is quietly falling back to LRCLIB.
const RESOLVE_LABELS = {
  'no-key': 'Spicy skipped \u00b7 no API key',
  'no-track-id': 'no Spotify track id found',
  'no-lyrics': 'Spicy has no lyrics for this track',
  'key-sdk-only': 'Spicy key requires browser SDK / approval',
  'key-not-approved': 'Spicy key / app not approved',
  'key-refused': 'Spicy key rejected or disabled'
};

function renderDiagnostics() {
  const box = document.getElementById('qp-info-body');
  if (!box) return;

  const d = (diagnostics && typeof diagnostics === 'object') ? diagnostics : {};
  const rawSource = typeof d.source === 'string' ? d.source : '';
  let sourceText = rawSource || '\u2014';
  if (rawSource) {
    const sLower = rawSource.trim().toLowerCase();
    if (sLower === 'none' || sLower === 'unknown' || sLower === 'spicy (unknown)' || sLower === 'spicy (none)') {
      sourceText = 'Unknown';
    } else if (sLower.includes('community') || sLower === 'spicy' || sLower === 'spicy_lyrics' || sLower === 'spicy (spicy_lyrics)' || sLower === 'spicy (community)') {
      sourceText = 'Spicy Lyrics';
    } else if (sLower === 'spicy (apple_music)' || sLower === 'apple_music') {
      sourceText = 'Apple Music';
    } else if (sLower === 'spicy (spotify)' || sLower === 'spotify') {
      sourceText = 'Spotify';
    }
  }

  let provLabel = '';
  if (d.attribution) {
    const provInfo = resolveAttributionProvider(d.attribution, rawSource);
    provLabel = provInfo.providerLabel;
  }

  const syncTxt = `${latencyOffsetMs > 0 ? '+' : ''}${latencyOffsetMs}ms`;
  const planStats = (beatPlan && beatPlan.stats && typeof beatPlan.stats === 'object') ? beatPlan.stats : {};
  const hasRuns = Boolean(beatPlan && Array.isArray(beatPlan.runs) && beatPlan.runs.length > 0);
  const cohText = Number.isFinite(planStats.coherence) ? String(planStats.coherence) : '\u2014';
  const buildsCount = Number.isFinite(planStats.builds) ? planStats.builds : 0;
  const dropsCount = Number.isFinite(planStats.drops) ? planStats.drops : 0;
  const rows = [
    ['Source', sourceText],
    ['Cache', d.cache ? (d.cache === 'hit' ? 'Hit' : (d.cache === 'local' ? 'Local file' : 'Miss')) : '\u2014'],
    ['Local TTML', d.ttml ? (d.ttml + (d.ttml_match ? ' \u00b7 ' + d.ttml_match : '')) : '\u2014'],
    ['Timing', d.timing || '\u2014'],
    ['Album', d.album || '\u2014'],
    ['Metadata', d.metadata || '\u2014'],
    ['Lines', d.lines === undefined || d.lines === null ? '\u2014' : String(d.lines)],
    ['Syllables', d.syllables === undefined || d.syllables === null ? '\u2014' : String(d.syllables)],
    ['API key', d.api_key === undefined ? '\u2014' : (d.api_key ? 'Set' : 'Missing')],
    // Rendered only when the resolver reported one: see RESOLVE_LABELS.
    ...(d.resolve ? [['Resolution', RESOLVE_LABELS[d.resolve] || d.resolve]] : []),
    // What the player itself reports about its transport. "no timeline from
    // player" means the playhead and the duration cannot come from GSMTC — the
    // lyrics still scroll on the local clock, and a seek cannot be confirmed.
    ['Player', (transportState && transportState.app) ? transportState.app : '\u2014'],
    ['Transport', transportSummary()],
    ['Last command', transportNotice || '\u2014'],
    ['Sync', syncTxt],
    ['Motion', `${motionStyle} \u00b7 ${chorusCount} chorus`],
    ['Beat sync', beatBpm > 0 && beatMode !== 'off' ? `${beatBpm} BPM \u00b7 ${BEAT_LABELS[beatMode]}` : 'Off'],
    // Where the pulse is allowed to run, and how much of the track that is.
    // "no plan" means the track gave too little rhythmic evidence to pulse at
    // all, which is a result, not a failure.
    ['Beat plan', beatPlan && Array.isArray(beatPlan.runs)
      ? `${beatPlan.runs.length} run(s) \u00b7 ${pulseCoverage()}% of track \u00b7 coherence ${cohText}`
      : 'no rhythmic evidence'],
    // The macro envelope: how deep the pulse swings (the strength range) and how
    // many times the track builds into a hit. Purely for verifying the shape.
    ['Beat shape', hasRuns
      ? `${pulseRange()} \u00b7 ${buildsCount} build(s) \u00b7 ${dropsCount} drop(s)`
      : '\u2014'],
    // Moments are a per-track result, like the beat plan: a track that never
    // dropped says so instead of leaving the effect looking broken.
    ['Moments', momentsMode === 'off' ? 'Off'
      : (momentsFired.total
        ? `${momentsFired.total} fired \u00b7 ${momentsFired.drop} drop(s) \u00b7 ${momentsFired.hook} hook(s)`
        : 'none yet')],
    ...(provLabel ? [['Provider', provLabel]] : []),
    ...(d.attribution && Array.isArray(d.attribution.songwriters) && d.attribution.songwriters.length ? [['Songwriters', d.attribution.songwriters.join(', ')]] : []),
    ...(d.attribution && d.attribution.maker && (d.attribution.maker.username || d.attribution.maker.id) ? [['Sync Maker', formatCreditUsername(d.attribution.maker.username || d.attribution.maker.id)]] : []),
    ...(d.attribution && d.attribution.uploader && (d.attribution.uploader.username || d.attribution.uploader.id) ? [['Sync Uploader', formatCreditUsername(d.attribution.uploader.username || d.attribution.uploader.id)]] : []),
    ['Track ID', d.track_id || '\u2014'],
    // Which build produced this report, and which cached-payload format it
    // speaks: the two numbers a bug report needs. Both come from config.py.
    ['App', d.app_version ? `v${d.app_version}` : '\u2014'],
    ['Parser', d.parser_version === undefined || d.parser_version === null ? '\u2014' : `v${d.parser_version}`]
  ];

  box.textContent = '';
  for (let i = 0; i < rows.length; i++) {
    const row = document.createElement('div');
    row.className = 'qp-info-row';

    const keyEl = document.createElement('span');
    keyEl.className = 'qp-info-key';
    keyEl.textContent = rows[i][0];

    const valEl = document.createElement('span');
    valEl.className = 'qp-info-val';
    valEl.textContent = rows[i][1];

    row.appendChild(keyEl);
    row.appendChild(valEl);
    box.appendChild(row);
  }
}

function toggleDiagnostics() {
  const info = document.getElementById('qp-info');
  const caret = document.getElementById('qp-info-caret');
  const toggle = document.getElementById('qp-info-toggle');
  if (!info) return;

  const open = !info.classList.contains('open');
  info.classList.toggle('open', open);
  if (caret) caret.textContent = open ? 'Hide' : 'Show';
  if (toggle) toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open) renderDiagnostics();
}

async function clearLyricsCache() {
  const btn = document.getElementById('qp-clear-lyrics-cache');
  const status = document.getElementById('qp-clear-cache-status');
  if (btn) btn.disabled = true;
  if (status) status.textContent = 'Clearing\u2026';
  try {
    if (!window.pywebview || !window.pywebview.api || typeof window.pywebview.api.clear_lyrics_cache !== 'function') {
      if (status) status.textContent = 'Unavailable';
      return;
    }
    const res = await window.pywebview.api.clear_lyrics_cache();
    if (res && res.ok) {
      const lyricsCount = Number.isFinite(res.cleared_lyrics) ? res.cleared_lyrics : 0;
      const tracksCount = Number.isFinite(res.cleared_tracks) ? res.cleared_tracks : 0;
      if (status) status.textContent = `Cleared (${lyricsCount}L / ${tracksCount}T)`;
      if (typeof showToast === 'function') {
        showToast('Lyrics cache cleared (settings preserved)');
      }
    } else {
      if (status) status.textContent = 'Failed';
    }
  } catch (err) {
    console.warn('clearLyricsCache failed:', err);
    if (status) status.textContent = 'Failed';
  } finally {
    if (btn) btn.disabled = false;
  }
}

// =========================================================
// Click-through
// Lets the overlay sit over a game or browser by ignoring mouse input. Turning
// it back off then needs a route that does not use the mouse, so the app
// refuses to enable it unless the global hotkey actually bound.
// =========================================================
let clickThrough = false;

window.setClickThrough = function(enabled) {
  clickThrough = !!enabled;
  // The pointer state has a different authority in each mode: this page's own
  // events while the window can be clicked, the host's probe while it cannot.
  // Drop the cached answer so neither mode starts out holding the other's, then
  // re-derive: the base applies until the new authority reports otherwise.
  hoverFadeInside = false;
  hoverFadeCtrl = false;
  applyWindowOpacity();
  syncSettingsPanel();
  // While click-through is on, the window cannot receive clicks — an open
  // settings panel would sit there forever, and the user's only way back is
  // Ctrl+Shift+T. Close it so re-enabling mouse input lands on a clean UI.
  if (clickThrough) openSettings(false);
};

function toggleClickThrough() {
  if (!window.pywebview || !window.pywebview.api || !window.pywebview.api.set_click_through) return;
  // Close the menu BEFORE enabling: the click that toggles must not be the one
  // the window then ignores, and a panel open under WS_EX_TRANSPARENT can never
  // be closed by mouse again.
  if (!clickThrough) openSettings(false);
  window.pywebview.api.set_click_through(!clickThrough).then((state) => {
    if (typeof state === 'boolean') window.setClickThrough(state);
  }).catch(() => {});
}

// =========================================================
// Local TTML library panel
// The user's own .ttml files, shown and managed here. Nothing about matching is
// re-derived on this side: the Python library returns a snapshot that already
// says which file is bound to the playing song, which one auto-matched it, and
// which files merely look like candidates — so the panel cannot disagree with
// the pipeline about what is being used.
// =========================================================
let ttmlSnapshot = null;
let ttmlBusy = false;
let ttmlRemoveArmed = "";   // file awaiting a second click to confirm removal
let ttmlStatusTimer = null;
let ttmlStatusText = "";

// The track the panel acts on: the one the card is showing. Album and duration
// are what the resolver reported for it, which is what the library keys on.
let currentTrackMeta = { title: "", artist: "" };

function ttmlTrackArgs() {
  const album = (diagnostics && diagnostics.album) || "";
  return [
    currentTrackMeta.title || "",
    currentTrackMeta.artist || "",
    album,
    sideTotalMs > 0 ? Math.round(sideTotalMs) : 0,
  ];
}

function ttmlBridge(name, ...args) {
  const api = window.pywebview && window.pywebview.api;
  if (!api || typeof api[name] !== "function") return Promise.reject(new Error("bridge"));
  return Promise.resolve(api[name](...args));
}

function setTtmlStatus(text) {
  ttmlStatusText = text || "";
  const el = document.getElementById('qp-ttml-status');
  if (el) el.textContent = ttmlStatusText;
  clearTimeout(ttmlStatusTimer);
  if (ttmlStatusText) {
    // Transient by design: a status line that never clears reads as a stuck
    // error the next time the panel opens.
    ttmlStatusTimer = setTimeout(() => {
      ttmlStatusText = "";
      const again = document.getElementById('qp-ttml-status');
      if (again) again.textContent = "";
    }, 6500);
  }
}

function setTtmlBusy(busy) {
  ttmlBusy = !!busy;
  ['qp-ttml-import', 'qp-ttml-rescan', 'qp-ttml-reveal'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.disabled = ttmlBusy;
  });
}

function refreshTtml() {
  if (!window.pywebview || !window.pywebview.api) return Promise.resolve();
  return ttmlBridge('ttml_list', ...ttmlTrackArgs())
    .then((snapshot) => { applyTtmlSnapshot(snapshot); })
    .catch(() => { /* no bridge yet (dev in a browser): panel stays empty */ });
}

function applyTtmlSnapshot(snapshot, status) {
  ttmlSnapshot = snapshot && typeof snapshot === 'object' ? snapshot : null;
  renderTtmlPanel();
  // The Local lyrics group counts this snapshot while it is closed, and this is
  // the one funnel every library change comes through.
  syncSettingsGroupSummaries();
  if (status !== undefined) setTtmlStatus(status);
}

// One mutation path for every action, so busy state, errors and the returned
// snapshot are handled in exactly one place.
function ttmlRun(name, args, busyLabel) {
  if (ttmlBusy) return Promise.resolve();
  setTtmlBusy(true);
  if (busyLabel) setTtmlStatus(busyLabel);
  return ttmlBridge(name, ...args)
    .then((snapshot) => { applyTtmlSnapshot(snapshot, (snapshot && snapshot.status) || ""); })
    .catch((err) => { setTtmlStatus('That did not work: ' + (err && err.message ? err.message : err)); })
    .then(() => { setTtmlBusy(false); });
}

function importTtml() {
  // The native picker blocks until the user chooses; the panel says so rather
  // than looking frozen.
  return ttmlRun('ttml_import', ttmlTrackArgs(), 'Waiting for the file picker…');
}

function rescanTtml() {
  return ttmlRun('ttml_rescan', ttmlTrackArgs());
}

function revealTtml(file) {
  return ttmlBridge('ttml_reveal', file || "").catch(() => {});
}

function bindTtml(file) {
  if (!currentTrackMeta.title) {
    setTtmlStatus('Play a song first — a file is bound to the track it belongs to.');
    return Promise.resolve();
  }
  return ttmlRun('ttml_bind', [file, ...ttmlTrackArgs()]);
}

function setTtmlEnabled(enabled) {
  if (!currentTrackMeta.title) return Promise.resolve();
  return ttmlRun('ttml_set_enabled', [!!enabled, ...ttmlTrackArgs()]);
}

function removeTtml(file) {
  // Two-step confirm instead of a modal: the sheet is already a full-window
  // dialog, and a native confirm() inside the webview would freeze it.
  if (ttmlRemoveArmed !== file) {
    ttmlRemoveArmed = file;
    renderTtmlPanel();
    setTtmlStatus('Click Remove again to move ' + file + ' to the .trash folder.');
    return Promise.resolve();
  }
  ttmlRemoveArmed = "";
  return ttmlRun('ttml_remove', [file, ...ttmlTrackArgs()]);
}

function ttmlFileRow(entry) {
  const row = document.createElement('div');
  row.className = 'ttml-row';
  row.dataset.file = entry.file;

  const main = document.createElement('div');
  main.className = 'ttml-row-main';

  const title = document.createElement('div');
  title.className = 'ttml-row-title';
  title.textContent = entry.title || entry.name;
  title.title = entry.title || entry.name;

  // The file name leads: it is the one thing the user manages on disk, and the
  // rest of the line degrades gracefully when the row is narrow.
  const sub = document.createElement('div');
  sub.className = 'ttml-row-sub';
  if (entry.error) {
    sub.textContent = '\u26a0 ' + entry.name + ' \u00b7 ' + entry.error;
  } else {
    const bits = [entry.name];
    if (entry.artist) bits.push(entry.artist);
    if (entry.timing) bits.push(entry.timing + ' timing');
    bits.push(String(entry.line_count || 0) + ' lines');
    sub.textContent = bits.join(' \u00b7 ');
  }
  main.appendChild(title);
  main.appendChild(sub);
  row.appendChild(main);

  const actions = document.createElement('div');
  actions.className = 'ttml-row-actions';

  if (entry.state === 'bound') {
    actions.appendChild(ttmlChip('Bound here', 'is-active'));
  } else if (entry.state === 'match') {
    actions.appendChild(ttmlChip('Auto-matched', 'is-active'));
  } else if (entry.state === 'off') {
    actions.appendChild(ttmlChip('Off for this song', 'is-warn'));
  } else if (entry.state === 'candidate') {
    actions.appendChild(ttmlChip('Looks like this song', 'is-warn'));
  }

  if (!entry.error && currentTrackMeta.title) {
    const use = document.createElement('button');
    use.className = 'ttml-act';
    use.dataset.action = 'use';
    use.textContent = entry.state === 'bound' ? 'Using' : 'Use here';
    use.disabled = entry.state === 'bound' || ttmlBusy;
    use.title = 'Use this file for “' + currentTrackMeta.title + '”';
    actions.appendChild(use);
  }

  const remove = document.createElement('button');
  remove.className = 'ttml-act ttml-act-danger';
  remove.dataset.action = 'remove';
  remove.textContent = ttmlRemoveArmed === entry.file ? 'Confirm' : 'Remove';
  remove.disabled = ttmlBusy;
  remove.title = 'Move to the .trash folder inside the library';
  actions.appendChild(remove);

  row.appendChild(actions);
  return row;
}

function ttmlChip(text, modifier) {
  const chip = document.createElement('span');
  chip.className = 'ttml-chip' + (modifier ? ' ' + modifier : '');
  chip.textContent = text;
  return chip;
}

function renderTtmlPanel() {
  const currentEl = document.getElementById('qp-ttml-current');
  const listEl = document.getElementById('qp-ttml-list');
  if (!currentEl || !listEl) return;

  const snap = ttmlSnapshot || {};
  const entries = Array.isArray(snap.entries) ? snap.entries : [];
  const current = snap.current || null;

  // ---- current track -----------------------------------------------------
  currentEl.replaceChildren();
  const stateText = { bound: 'Bound to this song', match: 'Auto-matched', off: 'Local lyrics off' };
  const head = document.createElement('div');
  head.className = 'ttml-current-row';
  const label = document.createElement('div');
  label.className = 'ttml-current-label';
  label.textContent = 'This song';
  label.style.flex = '1 1 auto';
  head.appendChild(label);

  if (current && current.kind && stateText[current.kind]) {
    head.appendChild(ttmlChip(stateText[current.kind],
      current.kind === 'off' ? 'is-warn' : 'is-active'));
  }
  if (current && (current.kind === 'bound' || current.kind === 'match' || current.kind === 'off')) {
    const toggle = document.createElement('button');
    toggle.className = 'ttml-act';
    toggle.textContent = current.kind === 'off' ? 'Allow local file' : 'Use online instead';
    toggle.disabled = ttmlBusy;
    toggle.onclick = () => setTtmlEnabled(current.kind === 'off');
    head.appendChild(toggle);
  }
  currentEl.appendChild(head);

  const value = document.createElement('div');
  value.className = 'ttml-current-value';
  if (!current) {
    value.textContent = 'No track playing';
    value.style.opacity = '0.6';
  } else if (current.kind === 'bound') {
    value.textContent = 'Using ' + (current.name || current.file);
  } else if (current.kind === 'match') {
    value.textContent = 'Using ' + (current.name || current.file) + ' (matched by title and artist)';
  } else if (current.kind === 'off') {
    value.textContent = 'Online lyrics for \u201c' + current.title + '\u201d';
  } else if (current.candidates && current.candidates.length) {
    value.textContent = current.candidates.length + ' file(s) look like \u201c' + current.title + '\u201d';
  } else {
    value.textContent = 'No local file for \u201c' + current.title + '\u201d';
  }
  currentEl.appendChild(value);

  // ---- library -----------------------------------------------------------
  listEl.replaceChildren();
  if (!ttmlSnapshot) {
    const empty = document.createElement('div');
    empty.className = 'ttml-empty';
    empty.textContent = 'Library unavailable.';
    listEl.appendChild(empty);
    return;
  }
  if (!entries.length) {
    const empty = document.createElement('div');
    empty.className = 'ttml-empty';
    empty.textContent = 'No local files yet. Import a .ttml export for a song the online lookup gets wrong.';
    listEl.appendChild(empty);
  } else {
    entries.forEach((entry) => listEl.appendChild(ttmlFileRow(entry)));
  }

  if (snap.trash > 0 && !ttmlStatusText) {
    setTtmlStatus(snap.trash + ' removed file(s) are in the library\u2019s .trash folder.');
  }
}

// Delegated from the list, so file names never end up inside an inline handler
// (they are user data: quotes and angle brackets included).
document.addEventListener('click', (e) => {
  const button = e.target && e.target.closest ? e.target.closest('.ttml-row-actions button') : null;
  if (!button) return;
  const row = button.closest('.ttml-row');
  if (!row || !row.dataset.file) return;
  e.stopPropagation();
  const action = button.dataset.action;
  if (action === 'use') bindTtml(row.dataset.file);
  else if (action === 'remove') removeTtml(row.dataset.file);
});

// =========================================================
// Spicy Lyrics API Key Settings Controller
// =========================================================
var providerPrefsState = {
  providers: [],
  order: ['spicy', 'binilyrics', 'better_lyrics', 'unison', 'better_lyrics_portato', 'amll', 'netease_yrc', 'qq_qrc', 'lrclib'],
  enabled: {
    spicy: true,
    binilyrics: true,
    better_lyrics: true,
    unison: true,
    better_lyrics_portato: true,
    amll: true,
    netease_yrc: true,
    qq_qrc: false,
    lrclib: true
  },
  preferred: ''
};
var providerPrefsWired = false;
function setProviderFeedback(text, modifier) {
  const fb = document.getElementById('provider-prefs-feedback');
  if (!fb) return;
  fb.className = 'spicy-key-feedback visible' + (modifier ? ' ' + modifier : '');
  fb.textContent = text;
  if (!modifier || modifier === 'is-success' || modifier === 'is-info') {
    setTimeout(() => {
      if (fb.textContent === text) fb.classList.remove('visible');
    }, 4000);
  }
}
function wireProviderControls() {
  if (providerPrefsWired) return;
  const saveBtn = document.getElementById('provider-prefs-save');
  const resetBtn = document.getElementById('provider-prefs-reset');
  const prefSel = document.getElementById('provider-preferred-select');
  if (saveBtn) saveBtn.addEventListener('click', () => saveProviderSettings(true));
  if (resetBtn) resetBtn.addEventListener('click', () => resetProviderSettings());
  if (prefSel) {
    prefSel.addEventListener('change', () => {
      providerPrefsState.preferred = prefSel.value || '';
      renderProviderSettings();
    });
  }
  providerPrefsWired = true;
}
function moveProviderOrder(pid, delta) {
  const order = providerPrefsState.order.slice();
  const idx = order.indexOf(pid);
  if (idx < 0) return;
  const target = idx + delta;
  if (target < 0 || target >= order.length) return;
  const tmp = order[idx];
  order[idx] = order[target];
  order[target] = tmp;
  providerPrefsState.order = order;
  renderProviderSettings();
}
function renderProviderSettings() {
  wireProviderControls();
  const listEl = document.getElementById('provider-order-list');
  const prefSel = document.getElementById('provider-preferred-select');
  const metaById = {};
  (providerPrefsState.providers || []).forEach((p) => {
    if (p && p.id) metaById[p.id] = p;
  });
  if (prefSel) {
    const current = providerPrefsState.preferred || '';
    prefSel.textContent = '';
    const autoOpt = document.createElement('option');
    autoOpt.value = '';
    autoOpt.textContent = 'Auto (follow priority order)';
    prefSel.appendChild(autoOpt);
    providerPrefsState.order.forEach((pid) => {
      const meta = metaById[pid] || { id: pid, label: pid };
      const opt = document.createElement('option');
      opt.value = pid;
      opt.textContent = meta.label || pid;
      prefSel.appendChild(opt);
    });
    prefSel.value = current;
  }
  if (typeof window.syncCustomSelects === 'function') window.syncCustomSelects();
  if (!listEl) return;
  listEl.textContent = '';
  providerPrefsState.order.forEach((pid, idx) => {
    const meta = metaById[pid] || { id: pid, label: pid, detail: '' };
    const isEnabled = Boolean(providerPrefsState.enabled[pid]);
    const isPreferred = Boolean(providerPrefsState.preferred && providerPrefsState.preferred === pid);
    const row = document.createElement('div');
    row.className = 'provider-item' + (isEnabled ? '' : ' is-disabled') + (isPreferred ? ' is-preferred' : '');
    row.setAttribute('role', 'listitem');

    const main = document.createElement('div');
    main.className = 'provider-item-main';

    const rank = document.createElement('span');
    rank.className = 'provider-rank';
    rank.textContent = String(idx + 1);
    main.appendChild(rank);

    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.className = 'provider-toggle';
    toggle.checked = isEnabled;
    toggle.setAttribute('aria-label', 'Enable ' + (meta.label || pid));
    toggle.addEventListener('change', () => {
      providerPrefsState.enabled[pid] = Boolean(toggle.checked);
      renderProviderSettings();
    });
    main.appendChild(toggle);

    const textWrap = document.createElement('div');
    textWrap.className = 'provider-item-text';
    const nameEl = document.createElement('span');
    nameEl.className = 'provider-name';
    nameEl.textContent = (meta.label || pid) + (isPreferred ? ' ★' : '');
    const detailEl = document.createElement('span');
    detailEl.className = 'provider-detail';
    detailEl.textContent = meta.detail || '';
    textWrap.appendChild(nameEl);
    textWrap.appendChild(detailEl);
    main.appendChild(textWrap);
    row.appendChild(main);

    const move = document.createElement('div');
    move.className = 'provider-move';
    const upBtn = document.createElement('button');
    upBtn.type = 'button';
    upBtn.className = 'provider-move-btn';
    upBtn.textContent = '↑';
    upBtn.title = 'Move up';
    upBtn.disabled = idx === 0;
    upBtn.addEventListener('click', () => moveProviderOrder(pid, -1));
    const downBtn = document.createElement('button');
    downBtn.type = 'button';
    downBtn.className = 'provider-move-btn';
    downBtn.textContent = '↓';
    downBtn.title = 'Move down';
    downBtn.disabled = idx === providerPrefsState.order.length - 1;
    downBtn.addEventListener('click', () => moveProviderOrder(pid, 1));
    move.appendChild(upBtn);
    move.appendChild(downBtn);
    row.appendChild(move);

    listEl.appendChild(row);
  });
}
function applyProviderSnapshot(res) {
  if (!res || res.ok === false) return;
  if (Array.isArray(res.providers)) providerPrefsState.providers = res.providers;
  if (Array.isArray(res.order)) providerPrefsState.order = res.order.slice();
  if (res.enabled && typeof res.enabled === 'object') providerPrefsState.enabled = Object.assign({}, res.enabled);
  providerPrefsState.preferred = typeof res.preferred === 'string' ? res.preferred : '';
  renderProviderSettings();
}
function refreshProviderSettings() {
  wireProviderControls();
  if (!window.pywebview || !window.pywebview.api || !window.pywebview.api.get_provider_settings) {
    return Promise.resolve();
  }
  return window.pywebview.api.get_provider_settings().then((res) => {
    applyProviderSnapshot(res);
  }).catch(() => {});
}
function saveProviderSettings(clearCache) {
  if (!window.pywebview || !window.pywebview.api || !window.pywebview.api.set_provider_settings) {
    setProviderFeedback('Native bridge unavailable in browser mode.', 'is-error');
    return;
  }
  const payload = {
    order: providerPrefsState.order.slice(),
    enabled: Object.assign({}, providerPrefsState.enabled),
    preferred: providerPrefsState.preferred || ''
  };
  setProviderFeedback('Saving provider settings…', 'is-info');
  window.pywebview.api.set_provider_settings(payload, Boolean(clearCache)).then((res) => {
    if (res && res.ok !== false) {
      applyProviderSnapshot(res);
      setProviderFeedback('Saved! Refetching current track…', 'is-success');
      flashOptionFeedback(document.getElementById('provider-prefs-card'), 'heal');
    } else {
      setProviderFeedback((res && res.error) || 'Could not save provider settings.', 'is-error');
      flashOptionFeedback(document.getElementById('provider-prefs-card'), 'damage');
    }
  }).catch((err) => {
    setProviderFeedback('Save failed: ' + (err && err.message ? err.message : err), 'is-error');
    flashOptionFeedback(document.getElementById('provider-prefs-card'), 'damage');
  });
}
function resetProviderSettings() {
  if (!window.pywebview || !window.pywebview.api || !window.pywebview.api.reset_provider_settings) {
    setProviderFeedback('Native bridge unavailable in browser mode.', 'is-error');
    return;
  }
  window.pywebview.api.reset_provider_settings().then((res) => {
    if (res && res.ok !== false) {
      applyProviderSnapshot(res);
      setProviderFeedback('Reset to default priority order.', 'is-info');
    } else {
      setProviderFeedback((res && res.error) || 'Could not reset provider settings.', 'is-error');
    }
  }).catch(() => {
    setProviderFeedback('Reset failed.', 'is-error');
  });
}
window.addEventListener('pywebviewready', () => refreshProviderSettings());

let spicyKeyVisible = false;
let spicyKeyBusy = false;

function refreshSpicyApiKey() {
  if (!window.pywebview || !window.pywebview.api || !window.pywebview.api.get_spicy_api_key) {
    return Promise.resolve();
  }
  return window.pywebview.api.get_spicy_api_key()
    .then((res) => {
      applySpicyKeyState(res);
    })
    .catch(() => {});
}

function applySpicyKeyState(res) {
  const badge = document.getElementById('spicy-key-badge');
  const status = document.getElementById('spicy-key-status');
  const input = document.getElementById('spicy-key-input');
  if (!badge || !status || !input) return;

  const isSet = Boolean(res && res.set);
  badge.classList.remove('is-connected', 'is-warning', 'is-error');
  if (isSet) {
    badge.classList.add('is-connected');
    badge.textContent = 'Configured';
    status.textContent = res.masked ? res.masked : 'Syllable sync active';
    if (!input.dataset.editing && res.key) {
      input.value = res.key;
    }
  } else {
    badge.textContent = 'Not configured';
    status.textContent = 'Using keyless lyric providers';
    if (!input.dataset.editing) {
      input.value = '';
    }
  }
  // The group's closed row reads this badge, so it has to follow it.
  syncSettingsGroupSummaries();
}

function saveSpicyApiKey() {
  const input = document.getElementById('spicy-key-input');
  if (!input || spicyKeyBusy) return;

  const keyVal = input.value.trim();
  spicyKeyBusy = true;
  setSpicyFeedback('Saving key…', 'is-info');

  if (window.pywebview && window.pywebview.api && window.pywebview.api.set_spicy_api_key) {
    window.pywebview.api.set_spicy_api_key(keyVal)
      .then((res) => {
        spicyKeyBusy = false;
        input.dataset.editing = '';
        const keyCard = document.getElementById('spicy-key-card');
        if (res && (res.success === false || res.ok === false || res.error)) {
          setSpicyFeedback(res.error || res.status || 'Invalid API key.', 'is-error');
          flashOptionFeedback(keyCard, 'damage');
        } else if (res && res.verified) {
          setSpicyFeedback(res.status || 'Key saved & verified!', 'is-success');
          flashOptionFeedback(keyCard, 'heal');
        } else if (res && res.key_set) {
          setSpicyFeedback(res.status || 'Key saved.', 'is-warning');
          flashOptionFeedback(keyCard, 'heal');
        } else {
          setSpicyFeedback(res.status || 'Key cleared.', 'is-info');
          flashOptionFeedback(keyCard, 'heal');
        }
        refreshSpicyApiKey();
      })
      .catch((err) => {
        spicyKeyBusy = false;
        setSpicyFeedback('Failed to save key: ' + (err && err.message ? err.message : err), 'is-error');
        flashOptionFeedback(document.getElementById('spicy-key-card'), 'damage');
      });
  } else {
    spicyKeyBusy = false;
    setSpicyFeedback('Native bridge unavailable in browser mode.', 'is-error');
    flashOptionFeedback(document.getElementById('spicy-key-card'), 'damage');
  }
}

function clearSpicyApiKey() {
  const input = document.getElementById('spicy-key-input');
  if (input) {
    input.value = '';
    input.dataset.editing = '';
  }
  saveSpicyApiKey();
}

function toggleSpicyKeyVisibility() {
  const input = document.getElementById('spicy-key-input');
  if (!input) return;
  spicyKeyVisible = !spicyKeyVisible;
  input.type = spicyKeyVisible ? 'text' : 'password';
}

function setSpicyFeedback(text, modifier) {
  const fb = document.getElementById('spicy-key-feedback');
  if (!fb) return;
  fb.className = 'spicy-key-feedback visible' + (modifier ? ' ' + modifier : '');
  fb.textContent = text;
  if (!modifier || modifier === 'is-success' || modifier === 'is-info') {
    setTimeout(() => {
      if (fb.textContent === text) {
        fb.classList.remove('visible');
      }
    }, 4500);
  }
}

function initSpicyKeySettings() {
  const saveBtn = document.getElementById('spicy-key-save');
  const clearBtn = document.getElementById('spicy-key-clear');
  const toggleBtn = document.getElementById('spicy-key-toggle');
  const input = document.getElementById('spicy-key-input');

  if (saveBtn) saveBtn.addEventListener('click', saveSpicyApiKey);
  if (clearBtn) clearBtn.addEventListener('click', clearSpicyApiKey);
  if (toggleBtn) toggleBtn.addEventListener('click', toggleSpicyKeyVisibility);
  if (input) {
    input.addEventListener('input', () => { input.dataset.editing = 'true'; });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        saveSpicyApiKey();
      }
    });
  }
}

// The settings page owns the whole window, so there is nothing to anchor it to
// and no click-outside to close it: it opens over everything and closes from its
// own button, Escape, or Ctrl+, again.
let settingsLastFocus = null;

// The sheet is four pages, and the last one read is where it opens next time —
// the set-once work (the TTML library) should not need finding again. The saved
// value is validated against the markup rather than trusted, the way motionStyle
// is, so a stale key from an older build cannot hide every page.
// =========================================================
// Collapsible settings groups
// Every page opens as a stack of summary rows you can scan, and each one
// expands in place. The rows are NOT moved into a wrapper: the settings search
// lifts rows in and out of the group node, so a group's children have to stay
// exactly where they are. Collapsing is therefore a class on the group (see
// .sp-group.collapsed in the stylesheet).
// =========================================================
const SP_GROUP_SUMMARY = {
  window: () => settingsGroupStateText('qp-layout-state'),
  'interface-elements': () => (Settings.get('cornerAttribution', '1') !== '0' && Settings.get('showTrackCard', '1') !== '0' && Settings.get('showQuickControls', '1') !== '0' && Settings.get('showCountdownChip', '1') !== '0') ? 'All On' : 'Custom',
  sync: () => settingsGroupStateText('latency-display'),
  lyrics: () => settingsGroupStateText('qp-linesync-state'),
  fonts: () => (faceById(lyricFontName) || { label: 'System' }).label,
  'spicy-lyrics-api': () => settingsGroupStateText('spicy-key-badge'),
  // The library's status line is transient by design, so the row counts what
  // the panel would list instead.
  'local-lyrics': () => {
    const entries = ttmlSnapshot && Array.isArray(ttmlSnapshot.entries)
      ? ttmlSnapshot.entries.length : 0;
    return entries ? entries + (entries === 1 ? ' file' : ' files') : '';
  },
  motion: () => `${EFFECT_LEVEL_LABELS[beatLevel] || 'Subtle'} \u00b7 ${settingsGroupStateText('qp-motion-style-state')}`,
  'dynamic-typography-lyrics': () => settingsGroupStateText('badge-cust-active-scale'),
  'visuals-particle-systems': () => {
    const sel = document.getElementById('cust-particle-type');
    return sel && sel.options && sel.selectedIndex >= 0 ? sel.options[sel.selectedIndex].text : '';
  },
  'audio-reactive-beat-sync-targets': () => settingsGroupStateText('cust-beatsync-state'),
  'spatial-layout-artwork': () => {
    const sel = document.getElementById('cust-orientation-select');
    return sel && sel.options && sel.selectedIndex >= 0 ? sel.options[sel.selectedIndex].text : '';
  },
  'color-theme-palette': () => {
    const sel = document.getElementById('cust-color-mode-select');
    return sel && sel.options && sel.selectedIndex >= 0 ? sel.options[sel.selectedIndex].text : '';
  },
};

function settingsGroupStateText(id) {
  const el = document.getElementById(id);
  return el ? (el.textContent || '').trim() : '';
}

function settingsGroupSlug(name) {
  return String(name || '').trim().toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function settingsGroupNode(slug) {
  return document.querySelector('#qp-body .sp-group[data-group="' + slug + '"]');
}

function settingsGroupOpen(slug) {
  return Settings.get('spGroup_' + slug, '1') === '1';
}

function applySettingsGroup(slug, open, persist) {
  const group = settingsGroupNode(slug);
  if (!group) return;
  const toggle = group.querySelector('.sp-group-toggle');
  if (toggle) toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (persist) Settings.set('spGroup_' + slug, open ? '1' : '0');

  const reduced = document.documentElement.classList.contains('reduce-motion');
  if (!persist || reduced) {
    group.classList.remove('is-animating-group', 'is-collapsing');
    group.style.height = '';
    group.classList.toggle('collapsed', !open);
    return;
  }

  // Complete any in-flight sheet/group animation before measuring start/end heights
  // so no previous .sp-group is left mid-flight or with stale dimensions.
  const isAlreadyTarget = open
    ? (!group.classList.contains('collapsed') && !group.classList.contains('is-collapsing'))
    : (group.classList.contains('collapsed') && !group.classList.contains('is-animating-group'));
  if (isAlreadyTarget) return;

  if (_sheetAnimState) flushSheetAnimation();

  const title = group.querySelector('.sp-group-title');
  const titleH = title ? title.getBoundingClientRect().height : 32;
  const cs = getComputedStyle(group);
  const borderPad = (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0);
  const curH = group.getBoundingClientRect().height;
  const sheet = document.querySelector('.sp-sheet');
  const startSheetH = sheet ? sheet.getBoundingClientRect().height : 0;
  const maxSheetH = sheet ? (parseFloat(getComputedStyle(sheet).maxHeight) || window.innerHeight * 0.88) : window.innerHeight * 0.88;

  const children = [...group.children].filter(
    (el) => el !== title && !el.classList.contains('sp-group-indicator')
  );

  // Measure the true natural .sp-sheet height with `group` temporarily in its target
  // state and `sheet.style.height = 'auto'`, then restore immediately in the same frame
  // so there is zero flash and zero clipping/snap on scroll-capped sheets.
  const measureTargetSheetHeight = (wantOpen) => {
    if (!sheet) return startSheetH;
    const prevSheetH = sheet.style.height;
    const prevGroupH = group.style.height;
    const prevCollapsed = group.classList.contains('collapsed');

    sheet.style.height = 'auto';
    if (wantOpen) {
      group.classList.remove('collapsed', 'is-collapsing');
      group.style.height = 'auto';
    } else {
      group.classList.remove('is-animating-group');
      group.classList.add('collapsed');
      group.style.height = '';
    }
    const measured = Math.min(maxSheetH, sheet.getBoundingClientRect().height);

    sheet.style.height = prevSheetH;
    group.style.height = prevGroupH;
    group.classList.toggle('collapsed', prevCollapsed);
    return measured;
  };

  if (open) {
    group.classList.remove('is-collapsing', 'collapsed');
    group.style.height = 'auto';
    const endH = group.scrollHeight + borderPad;
    const startH = Math.max(titleH + borderPad, curH);
    const targetSheetH = measureTargetSheetHeight(true);
    group.classList.add('is-animating-group');
    group.style.height = `${startH}px`;

    animateSheetHeight(
      startSheetH,
      targetSheetH,
      340,
      (e) => {
        group.style.height = `${(startH + (endH - startH) * e).toFixed(2)}px`;
        const op = Math.min(1, e * 1.25).toFixed(3);
        const dy = ((1 - e) * -8).toFixed(2);
        for (const ch of children) {
          ch.style.opacity = op;
          ch.style.transform = `translate3d(0, ${dy}px, 0)`;
        }
      },
      () => {
        group.classList.remove('is-animating-group');
        group.style.height = '';
        for (const ch of children) {
          ch.style.opacity = '';
          ch.style.transform = '';
        }
      }
    );
  } else {
    group.classList.remove('is-animating-group', 'collapsed');
    const startH = curH;
    const targetH = Math.ceil(titleH + borderPad);
    const targetSheetH = measureTargetSheetHeight(false);
    group.classList.add('is-collapsing');
    group.style.height = `${startH}px`;

    animateSheetHeight(
      startSheetH,
      targetSheetH,
      280,
      (e) => {
        group.style.height = `${(startH + (targetH - startH) * e).toFixed(2)}px`;
        const op = Math.max(0, 1 - e * 1.55).toFixed(3);
        const dy = (e * -7).toFixed(2);
        for (const ch of children) {
          ch.style.opacity = op;
          ch.style.transform = `translate3d(0, ${dy}px, 0)`;
        }
      },
      () => {
        group.classList.add('collapsed');
        group.classList.remove('is-collapsing');
        group.style.height = '';
        for (const ch of children) {
          ch.style.opacity = '';
          ch.style.transform = '';
        }
      }
    );
  }
}

function toggleSettingsGroup(slug) {
  const group = settingsGroupNode(slug);
  if (group) applySettingsGroup(slug, group.classList.contains('collapsed'), true);
}

// A closed group still says where it stands, using the state the panel sync
// already keeps, so closing a group hides controls and not information.
function syncSettingsGroupSummaries() {
  for (const [slug, read] of Object.entries(SP_GROUP_SUMMARY)) {
    const out = document.getElementById('sp-group-sum-' + slug);
    if (!out) continue;
    const text = read() || '';
    if (out.textContent !== text) out.textContent = text;
  }
}

// Built from the sheet's own markup at boot, so a group added to any page is a
// dropdown without new markup to keep in step.
function initSettingsGroups() {
  for (const group of document.querySelectorAll('#qp-body .sp-panel .sp-group')) {
    const title = group.querySelector('.sp-group-title');
    if (!title || group.dataset.group) continue;
    // A group that says so in the markup stays open, with no toggle at all. The
    // Diagnostics page is the case: its one row already carries the disclosure
    // (Resolve report → Show / Hide), so a dropdown on the heading would open
    // onto a single row that has a chevron of its own. Declared in the markup
    // (data-static) because which group that is is a fact about the page, not a
    // rule the script should hold.
    if (group.hasAttribute('data-static')) continue;
    const name = title.textContent.trim();
    const slug = settingsGroupSlug(name);
    if (!slug) continue;
    group.dataset.group = slug;
    group.dataset.groupName = name;
    if (!group.id) group.id = 'sp-group-' + slug;
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'sp-group-toggle';
    toggle.setAttribute('aria-expanded', 'false');
    toggle.setAttribute('aria-controls', group.id);
    const caret = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    caret.setAttribute('class', 'sp-group-caret');
    caret.setAttribute('viewBox', '0 0 24 24');
    caret.setAttribute('fill', 'none');
    caret.setAttribute('stroke', 'currentColor');
    caret.setAttribute('stroke-width', '2.4');
    caret.setAttribute('stroke-linecap', 'round');
    caret.setAttribute('stroke-linejoin', 'round');
    caret.setAttribute('aria-hidden', 'true');
    const stem = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    stem.setAttribute('d', 'M9 5l7 7-7 7');
    caret.appendChild(stem);
    const label = document.createElement('span');
    label.className = 'sp-group-name';
    label.textContent = name;
    const sum = document.createElement('span');
    sum.className = 'sp-group-sum';
    sum.id = 'sp-group-sum-' + slug;
    toggle.appendChild(caret);
    toggle.appendChild(label);
    toggle.appendChild(sum);
    // The title keeps its place as the group's first child; only its text moves
    // into the toggle, so the search still reads a heading off the group.
    toggle.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleSettingsGroup(slug);
    });
    title.textContent = '';
    title.appendChild(toggle);
    // Closed unless this group was opened before: the sheet opening short is
    // the point of the change.
    applySettingsGroup(slug, settingsGroupOpen(slug), false);
  }
  syncSettingsGroupSummaries();
}

let settingsTab = 'window';

// Gliding spring pill behind the active tab in #qp-tabs (GPU translate3d + exact settled width)
const SETTINGS_PILL_BASE_W = 100;
let _tabPillState = null;
let _tabPillRects = null;
let _tabPillResizeObserver = null;

function _measureSettingsTabRects(strip) {
  if (!strip) return null;
  const rects = {};
  const tabs = strip.querySelectorAll('.sp-tab');
  for (const t of tabs) {
    if (t.offsetWidth > 0) {
      rects[t.dataset.tab] = {
        x: t.offsetLeft,
        w: t.offsetWidth
      };
    }
  }
  return Object.keys(rects).length ? rects : null;
}

function syncSettingsTabPill(instant, forceMeasure) {
  const strip = document.getElementById('qp-tabs');
  if (!strip) return;
  const activeTab = strip.querySelector('.sp-tab[aria-selected="true"]');
  if (!activeTab) return;

  let pill = strip.querySelector('.sp-tab-pill');
  if (!pill) {
    pill = document.createElement('div');
    pill.className = 'sp-tab-pill';
    pill.style.width = `${SETTINGS_PILL_BASE_W}px`;
    pill.setAttribute('aria-hidden', 'true');
    strip.insertBefore(pill, strip.firstChild);
    _tabPillState = {
      x: UIMotion.createSpring(0, 420, 31, 0.2),
      w: UIMotion.createSpring(SETTINGS_PILL_BASE_W, 420, 31, 0.2),
      baseW: SETTINGS_PILL_BASE_W,
      raf: 0,
      lastTs: 0,
      placed: false
    };
    if (typeof ResizeObserver !== 'undefined' && !_tabPillResizeObserver) {
      _tabPillResizeObserver = new ResizeObserver(() => {
        _tabPillRects = null;
        syncSettingsTabPill(true, true);
      });
      _tabPillResizeObserver.observe(strip);
    }
    window.addEventListener('resize', () => {
      _tabPillRects = null;
      syncSettingsTabPill(true, true);
    }, { passive: true });
  }
  const st = _tabPillState;
  if (forceMeasure || !_tabPillRects) {
    _tabPillRects = _measureSettingsTabRects(strip);
  }
  const target = _tabPillRects && _tabPillRects[activeTab.dataset.tab];
  if (!target) return;

  // Set exact target width once per tab change so scaleX lands at 1.0000
  // (zero border thickness or corner-radius distortion at rest).
  if (st.baseW !== target.w) {
    st.baseW = target.w;
    pill.style.width = `${target.w.toFixed(2)}px`;
  }
  st.x.target = target.x;
  st.w.target = target.w;

  const paint = () => {
    const scaleX = st.baseW > 0 ? Math.max(0.1, st.w.x / st.baseW) : 1;
    pill.style.transform = `translate3d(${st.x.x.toFixed(2)}px, 0, 0) scaleX(${scaleX.toFixed(4)})`;
  };

  if (instant || !st.placed || UIMotion.prefersReducedMotion()) {
    st.x.x = st.x.target; st.x.v = 0;
    st.w.x = st.w.target; st.w.v = 0;
    st.placed = true;
    paint();
    return;
  }
  const tick = (ts) => {
    st.raf = 0;
    const minInterval = animFpsMode > 0 ? (1000 / animFpsMode) - 1.5 : 0;
    if (minInterval > 0 && st.lastTs && (ts - st.lastTs) < minInterval) {
      st.raf = requestAnimationFrame(tick);
      return;
    }
    const dt = st.lastTs ? Math.min(0.032, Math.max(0.001, (ts - st.lastTs) / 1000)) : 0.016;
    st.lastTs = ts;
    let moving = false;
    moving = UIMotion.stepSpring(st.x, dt) || moving;
    moving = UIMotion.stepSpring(st.w, dt) || moving;
    paint();
    if (moving) {
      st.raf = requestAnimationFrame(tick);
    } else {
      st.lastTs = 0;
    }
  };
  if (!st.raf) st.raf = requestAnimationFrame(tick);
}

let _settingsTabDeferRaf = 0;
function openSettingsTab(id) {
  const strip = document.getElementById('qp-tabs');
  if (!strip) return;
  const tabs = [...strip.querySelectorAll('.sp-tab')];
  const known = tabs.map((t) => t.dataset.tab);
  const prevIdx = known.indexOf(settingsTab);
  const want = known.includes(id) ? id : known[0];
  const nextIdx = known.indexOf(want);
  const dirClass = nextIdx > prevIdx ? 'is-enter-right' : (nextIdx < prevIdx ? 'is-enter-left' : '');

  let enteringPanel = null;
  for (const tab of tabs) {
    const on = tab.dataset.tab === want;
    tab.setAttribute('aria-selected', on ? 'true' : 'false');
    tab.tabIndex = on ? 0 : -1;
    const panel = document.getElementById('qp-panel-' + tab.dataset.tab);
    if (panel) {
      panel.classList.remove('is-enter-right', 'is-enter-left');
      panel.hidden = !on;
      if (on && dirClass) enteringPanel = panel;
    }
  }
  if (enteringPanel && dirClass) {
    requestAnimationFrame(() => {
      if (!enteringPanel.hidden) enteringPanel.classList.add(dirClass);
    });
  }
  settingsTab = want;
  Settings.set('settingsTab', want);
  syncSettingsTabPill(prevIdx === nextIdx, false);

  // Defer heavy panel DOM rebuilds until after frame 1 paints the tab switch
  if (_settingsTabDeferRaf) cancelAnimationFrame(_settingsTabDeferRaf);
  _settingsTabDeferRaf = requestAnimationFrame(() => {
    _settingsTabDeferRaf = 0;
    if (settingsTab !== want) return;
    if (want === 'profiles' && window.ProfileManager) {
      window.ProfileManager.renderProfilesPanel();
    } else if (window.toggleSettingsAddProfile) {
      window.toggleSettingsAddProfile(false);
    }
    if (want === 'diag') {
      renderCreditsInSettings();
      renderDiagnostics();
    }
    if (want === 'customization') {
      syncCustomizationSettingsUI();
    }
    if (want === 'lyrics') {
      refreshProviderSettings();
    }
    if (typeof window.syncCustomSelects === 'function') {
      window.syncCustomSelects();
    }
  });
}

function custColorToHex(colorStr) {
  if (!colorStr || typeof colorStr !== 'string') return '#ffffff';
  const trimmed = colorStr.trim();
  if (trimmed.startsWith('#')) {
    if (trimmed.length === 7) return trimmed;
    if (trimmed.length === 4) {
      return '#' + trimmed[1] + trimmed[1] + trimmed[2] + trimmed[2] + trimmed[3] + trimmed[3];
    }
    if (trimmed.length > 7) return trimmed.slice(0, 7);
  }
  const match = trimmed.match(/rgba?\s*\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (match) {
    const r = parseInt(match[1], 10).toString(16).padStart(2, '0');
    const g = parseInt(match[2], 10).toString(16).padStart(2, '0');
    const b = parseInt(match[3], 10).toString(16).padStart(2, '0');
    return `#${r}${g}${b}`;
  }
  return '#ffffff';
}

function syncCustomizationSettingsUI() {
  if (typeof window.renderCustomizationPanel === 'function') {
    window.renderCustomizationPanel();
  }

  const cust = window.customization;
  if (!cust || typeof document === 'undefined') return;

  // 1. Spatial Orientation & Layout
  const oriSelect = document.getElementById('cust-orientation-select') || document.getElementById('cust-orientation');
  if (oriSelect) {
    const ori = cust.get('layout.orientation') || 'horizontal';
    oriSelect.value = ori;
    if (window.customizationModules && window.customizationModules.typography) {
      window.customizationModules.typography.applyOrientation(ori);
    }
  }

  // 2. Artwork Shape & Spin
  const shapeSelect = document.getElementById('cust-artwork-shape-select') || document.getElementById('cust-artwork-shape');
  if (shapeSelect) {
    const shape = cust.get('layout.artwork_shape') || 'rounded';
    shapeSelect.value = shape;
    if (window.customizationModules && window.customizationModules.artwork) {
      window.customizationModules.artwork.applyShape(shape);
    }
  }

  const artSpinBadge = document.getElementById('cust-artwork-spin-state') || document.getElementById('cust-artspin-state');
  if (artSpinBadge) {
    const spin = Boolean(cust.get('layout.artwork_spin_enabled'));
    artSpinBadge.textContent = spin ? 'On' : 'Off';
  }

  // 3. Visuals & Particle Systems
  const partSizeSlider = document.getElementById('slider-cust-particle-size');
  const partSizeBadge = document.getElementById('badge-cust-particle-size');
  if (partSizeSlider) {
    const pSize = Number(cust.get('visuals.particle_size') !== undefined ? cust.get('visuals.particle_size') : 4.0);
    partSizeSlider.value = pSize;
    if (partSizeBadge) partSizeBadge.textContent = `${pSize.toFixed(1)}px`;
  }

  const partColorInput = document.getElementById('cust-particle-color');
  if (partColorInput) {
    partColorInput.value = custColorToHex(cust.get('visuals.particle_color') || '#ffffff');
  }

  const stasisBadge = document.getElementById('cust-breakdown-stasis-state') || document.getElementById('cust-stasis-state');
  if (stasisBadge) {
    const stasis = cust.get('visuals.breakdown_stasis_enabled') !== false;
    stasisBadge.textContent = stasis ? 'On' : 'Off';
  }

  const auroraBadge = document.getElementById('cust-aurora-mesh-state');
  if (auroraBadge) {
    const aurora = cust.get('visuals.aurora_mesh_enabled') !== false;
    auroraBadge.textContent = aurora ? 'On' : 'Off';
  }

  const ribbonBadge = document.getElementById('cust-visualizer-ribbon-state');
  if (ribbonBadge) {
    const ribbon = Boolean(cust.get('visuals.visualizer_ribbon_enabled'));
    ribbonBadge.textContent = ribbon ? 'On' : 'Off';
  }

  // 4. Kinetic Syllables & Shaders
  const stretchBadge = document.getElementById('cust-syllable-stretch-state');
  if (stretchBadge) {
    const stretch = cust.get('lyrics.syllable_stretch_enabled') !== false;
    stretchBadge.textContent = stretch ? 'On' : 'Off';
  }

  const popBadge = document.getElementById('cust-syllable-pop-state');
  if (popBadge) {
    const pop = cust.get('lyrics.syllable_pop_enabled') !== false;
    popBadge.textContent = pop ? 'On' : 'Off';
  }

  const bloomBadge = document.getElementById('cust-leading-edge-bloom-state');
  if (bloomBadge) {
    const bloom = cust.get('lyrics.leading_edge_bloom') === true;
    bloomBadge.textContent = bloom ? 'On' : 'Off';
  }

  const wipeBadge = document.getElementById('cust-gradient-wipe-state');
  if (wipeBadge) {
    const wipe = cust.get('lyrics.gradient_wipe_enabled') !== false;
    wipeBadge.textContent = wipe ? 'On' : 'Off';
  }

  // 5. Lyrics Dock, Offsets, Duet & Mini Ticker
  const dockSelect = document.getElementById('cust-lyrics-dock-select') || document.getElementById('cust-lyrics-dock');
  if (dockSelect) {
    const dock = cust.get('layout.lyrics_dock') || 'left';
    dockSelect.value = dock;
    if (window.customizationModules && window.customizationModules.typography) {
      window.customizationModules.typography.applyLyricsDock(dock);
    }
  }

  const offXSlider = document.getElementById('slider-cust-offset-x');
  const offXBadge = document.getElementById('badge-cust-offset-x');
  if (offXSlider) {
    const offX = Math.round(Number(cust.get('layout.lyrics_offset_x') || 0));
    offXSlider.value = offX;
    if (offXBadge) offXBadge.textContent = `${offX > 0 ? '+' : ''}${offX}px`;
  }

  const offYSlider = document.getElementById('slider-cust-offset-y');
  const offYBadge = document.getElementById('badge-cust-offset-y');
  if (offYSlider) {
    const offY = Math.round(Number(cust.get('layout.lyrics_offset_y') || 0));
    offYSlider.value = offY;
    if (offYBadge) offYBadge.textContent = `${offY > 0 ? '+' : ''}${offY}px`;
  }

  const splitDuetBadge = document.getElementById('cust-split-duet-state');
  if (splitDuetBadge) {
    const duet = Boolean(cust.get('layout.split_column_duet'));
    splitDuetBadge.textContent = duet ? 'On' : 'Off';
  }

  const miniTickerBadge = document.getElementById('cust-mini-ticker-state');
  if (miniTickerBadge) {
    const mini = Boolean(cust.get('layout.mini_ticker_mode'));
    miniTickerBadge.textContent = mini ? 'On' : 'Off';
  }

  // 6. Secondary & Ad-lib Scales (Phase 5)
  const secondarySlider = document.getElementById('slider-cust-secondary-scale');
  const secondaryBadge = document.getElementById('badge-cust-secondary-scale');
  if (secondarySlider) {
    const secScale = Number(cust.get('lyrics.secondary_scale') !== undefined ? cust.get('lyrics.secondary_scale') : 0.75);
    const secVal = Math.round(secScale * 100);
    secondarySlider.value = secVal;
    if (secondaryBadge) secondaryBadge.textContent = `${secVal}%`;
  }

  const adlibSlider = document.getElementById('slider-cust-adlib-scale');
  const adlibBadge = document.getElementById('badge-cust-adlib-scale');
  if (adlibSlider) {
    const adScale = Number(cust.get('lyrics.adlib_scale') !== undefined ? cust.get('lyrics.adlib_scale') : 0.70);
    const adVal = Math.round(adScale * 100);
    adlibSlider.value = adVal;
    if (adlibBadge) adlibBadge.textContent = `${adVal}%`;
  }

  // 7. Main Animation & Scroll Inertia Mode
  const mainAnimSelect = document.getElementById('cust-main-anim-style');
  if (mainAnimSelect) {
    mainAnimSelect.value = cust.get('lyrics.main_animation_style') || 'apple_flow';
  }

  const revealSelect = document.getElementById('cust-highlight-reveal');
  if (revealSelect) {
    revealSelect.value = cust.get('lyrics.highlight_reveal') || 'dynamic';
  }

  const settleSlider = document.getElementById('slider-cust-syllable-settle');
  const settleBadge = document.getElementById('badge-cust-syllable-settle');
  if (settleSlider) {
    const settleVal = Math.round(Number(cust.get('lyrics.syllable_settle_ms') || 520));
    settleSlider.value = settleVal;
    if (settleBadge) settleBadge.textContent = `${settleVal}ms`;
  }

  const wordMotionSlider = document.getElementById('slider-cust-word-motion');
  const wordMotionBadge = document.getElementById('badge-cust-word-motion');
  if (wordMotionSlider) {
    const wmVal = Number(cust.get('lyrics.word_motion_intensity') !== undefined ? cust.get('lyrics.word_motion_intensity') : 1.0);
    wordMotionSlider.value = wmVal;
    if (wordMotionBadge) wordMotionBadge.textContent = `${wmVal.toFixed(1)}x`;
  }

  const inertiaSelect = document.getElementById('cust-scroll-inertia') || document.getElementById('cust-scroll-inertia-select');
  if (inertiaSelect) {
    const mode = cust.get('lyrics.scroll_inertia_mode') || 'springy';
    inertiaSelect.value = mode;
  }

  // 8. Color & Theme Palette
  const colorModeSelect = document.getElementById('cust-color-mode-select');
  if (colorModeSelect) {
    colorModeSelect.value = cust.get('themes.color_mode') || 'artwork_adaptive';
  }

  const accentColorInput = document.getElementById('cust-accent-color');
  if (accentColorInput) {
    accentColorInput.value = custColorToHex(cust.get('themes.accent_color') || '#ff3366');
  }

  const glowTintInput = document.getElementById('cust-glow-tint');
  if (glowTintInput) {
    glowTintInput.value = custColorToHex(cust.get('themes.glow_tint') || '#ff3366');
  }

  const themeBgTintInput = document.getElementById('cust-theme-bg-tint');
  if (themeBgTintInput) {
    themeBgTintInput.value = custColorToHex(cust.get('themes.theme_bg_tint') || 'rgba(140, 100, 255, 0.20)');
  }

  syncSettingsGroupSummaries();
  if (typeof window.syncCustomSelects === 'function') {
    window.syncCustomSelects();
  }
}
window.syncCustomizationSettingsUI = syncCustomizationSettingsUI;

// Arrow keys move between tabs, Home/End jump to the ends — the ARIA tabs
// pattern, so the strip behaves the way the control it claims to be does.
function initSettingsTabs() {
  const strip = document.getElementById('qp-tabs');
  if (!strip) return;
  const tabs = [...strip.querySelectorAll('.sp-tab')];
  tabs.forEach((tab, i) => {
    tab.addEventListener('click', () => openSettingsTab(tab.dataset.tab));
    tab.addEventListener('keydown', (e) => {
      const last = tabs.length - 1;
      let next = null;
      if (e.key === 'ArrowRight') next = i === last ? 0 : i + 1;
      else if (e.key === 'ArrowLeft') next = i === 0 ? last : i - 1;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = last;
      if (next === null) return;
      e.preventDefault();
      openSettingsTab(tabs[next].dataset.tab);
      tabs[next].focus();
    });
  });
}

// =========================================================
// Settings search
// Four pages make a row reachable if you know its page; this makes it reachable
// by name. The results are CLONES of the live rows rendered under their own group
// heading, so filtering can never write a state value back into the sheet, and a
// query that matched a hint shows that hint — the reason a row is on screen is
// readable instead of guessed at.
//
// The resolve report is deliberately outside this: it reports what the pipeline
// did, it is not a setting, and a query naming a lyric source should not drag
// four report lines into the results.
// =========================================================
function settingsRowText(row) {
  return (row.textContent || '').toLowerCase();
}

// The rows a query can reach: the sheet's own rows, hints and TTML list, group by
// group so every result keeps the heading it came from.
function settingsSearchableRows() {
  const out = [];
  for (const panel of document.querySelectorAll('#qp-body .sp-panel')) {
    for (const group of panel.querySelectorAll('.sp-group')) {
      const title = group.querySelector('.sp-group-title');
      const rows = [...group.children].filter((el) =>
        el.classList.contains('qp-row') || el.classList.contains('ttml-bar') ||
        el.classList.contains('ttml-status') || el.classList.contains('ttml-current') ||
        el.classList.contains('ttml-list') || el.classList.contains('sp-hint') ||
        el.classList.contains('sp-slider-card') || el.classList.contains('spicy-key-card') ||
        el.classList.contains('font-bar') || el.classList.contains('font-list') ||
        el.classList.contains('profile-select-row') || el.classList.contains('profile-settings-card') ||
        el.classList.contains('source-mapping-list') || el.classList.contains('sp-credits-card') ||
        el.classList.contains('cust-preset-bar') || el.classList.contains('cust-live-preview') ||
        el.classList.contains('cust-target-section'));
      // The heading is named by the group itself, not by reading the title's
      // text: the title now carries a toggle whose summary the heading must not
      // pick up ("Sync+600ms").
      const name = group.dataset.groupName || (title ? title.textContent.trim() : '');
      if (rows.length) out.push({ title: name, group, rows });
    }
  }
  return out;
}

// Wraps the matched run by walking text nodes. A hint carries <code> and <kbd>,
// and rebuilding markup would either flatten that or invent structure, so the
// highlight is added to the text it is actually in.
function markSettingsText(root, query) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const node of nodes) {
    const text = node.nodeValue;
    const at = text.toLowerCase().indexOf(query);
    if (at < 0 || !node.parentNode) continue;
    const mark = document.createElement('span');
    mark.className = 'qp-mark';
    mark.textContent = text.slice(at, at + query.length);
    const after = node.splitText(at + query.length);
    node.nodeValue = text.slice(0, at);
    node.parentNode.insertBefore(mark, after);
  }
}

// Where the rows live when no query is up, plus the order they were in when the
// first one left. Restoring the group's child list wholesale is the way back: a
// row-by-row put-back would have to reason about siblings that moved with it.
let settingsSearchHomes = [];

// The results ARE the rows, moved into a result list rather than copied into one.
// A copy would put a second copy of every id in the document, would keep showing
// the state the row had when the copy was taken — so acting on a result looked
// like it did nothing — and would drop the handlers the TTML rows are wired with,
// because cloneNode carries markup and attributes but not an assigned onclick.
// The mark therefore has to be lifted again as a row goes home: it is the same
// node that serves as the row on its own page afterwards.
function restoreSettingsSearchRows() {
  for (const { group, order } of settingsSearchHomes) {
    for (const row of order) {
      for (const mark of row.querySelectorAll('.qp-mark')) {
        mark.replaceWith(document.createTextNode(mark.textContent));
      }
      row.normalize();
      group.appendChild(row);
    }
  }
  settingsSearchHomes = [];
}

function runSettingsSearch(raw) {
  const query = (raw || '').trim().toLowerCase();
  const body = document.getElementById('qp-body');
  const empty = document.getElementById('qp-empty');
  const strip = document.getElementById('qp-tabs');
  const searchRow = document.querySelector('.sp-search');
  if (!body || !strip) return;

  // Rows first, sections second: the rows are inside the sections while a query
  // is up, so dropping the sections first would drop the rows with them.
  restoreSettingsSearchRows();
  for (const el of body.querySelectorAll('.sp-result')) el.remove();
  if (empty) empty.hidden = true;
  if (searchRow) searchRow.classList.toggle('has-query', query.length > 0);

  if (!query) {
    // Back to the page that was up: the strip is the sheet's map again.
    strip.hidden = false;
    openSettingsTab(settingsTab);
    return;
  }
  strip.hidden = true;
  for (const panel of body.querySelectorAll('.sp-panel')) panel.hidden = true;

  let matches = 0;
  for (const { title, group, rows } of settingsSearchableRows()) {
    const hits = rows.filter((row) => settingsRowText(row).includes(query));
    if (!hits.length) continue;
    matches += hits.length;
    settingsSearchHomes.push({ group, order: [...group.children] });
    const section = document.createElement('section');
    section.className = 'sp-group sp-result';
    const heading = document.createElement('h2');
    heading.className = 'sp-group-title sp-result-head';
    const headingText = document.createElement('span');
    headingText.textContent = title;
    heading.appendChild(headingText);
    const parentPanel = group.closest('.sp-panel');
    if (parentPanel && parentPanel.id) {
      const tabId = parentPanel.id.replace('qp-panel-', '');
      const tabBtn = document.getElementById('qp-tab-' + tabId);
      if (tabBtn) {
        const srcBadge = document.createElement('span');
        srcBadge.className = 'sp-result-source';
        srcBadge.textContent = tabBtn.textContent.trim();
        heading.appendChild(srcBadge);
      }
    }
    section.appendChild(heading);
    for (const row of hits) {
      // The mark goes where the match actually is: a label when the row has one
      // and the label is what matched, otherwise anywhere in the row — a hint
      // that matched through its prose shows ITS sentence marked, and the file
      // list shows the file the query named.
      if (row.classList.contains('sp-credits-card')) {
        markSettingsText(row, query);
      } else {
        const label = row.querySelector('.qp-label');
        if (label && settingsRowText(label).includes(query)) markSettingsText(label, query);
        else markSettingsText(row, query);
      }
      section.appendChild(row);
    }
    body.appendChild(section);
  }

  if (!matches && empty) {
    empty.textContent = '';
    const lead = document.createElement('p');
    lead.textContent = `No settings match \u201c${raw.trim()}\u201d.`;
    const tail = document.createElement('p');
    tail.textContent = 'Local .ttml files live under Lyrics.';
    empty.appendChild(lead);
    empty.appendChild(tail);
    empty.hidden = false;
  }
}

function initSettingsSearch() {
  const search = document.getElementById('qp-search');
  const clear = document.getElementById('qp-search-clear');
  if (!search) return;
  search.addEventListener('input', () => runSettingsSearch(search.value));
  search.addEventListener('keydown', (e) => {
    // Escape backs out of the query first: the query is a layer INSIDE the sheet,
    // so a stray Escape should clear the search before it closes the whole thing.
    if (e.key === 'Escape' && search.value) {
      e.stopPropagation();
      search.value = '';
      runSettingsSearch('');
    }
    if (e.key === 'ArrowDown') {
      const first = document.querySelector('#qp-body .sp-result .qp-row, #qp-body .sp-result .ttml-act, #qp-body .sp-result .sp-range-slider, #qp-body .sp-result .sp-action-btn, #qp-body .sp-result .paprika-select-trigger, #qp-body .sp-result .sp-custom-select-trigger, #qp-body .sp-result .cust-preset-card');
      if (first) { e.preventDefault(); first.focus(); }
    }
  });
  if (clear) {
    clear.addEventListener('click', () => {
      search.value = '';
      runSettingsSearch('');
      search.focus();
    });
  }
}

function openSettings(open) {
  const panel = document.getElementById('quick-panel');
  if (!panel) return;
  // On close, focus leaves the sheet BEFORE aria-hidden flips: the browser
  // refuses aria-hidden on a subtree that still holds focus, so flipping first
  // would leave the sheet announced to assistive tech on its way out. Back to
  // the opener when it is still on screen, else the header gear, else the page
  // root (mini mode hides the gear).
  if (!open && panel.contains(document.activeElement)) {
    const opener = (settingsLastFocus && document.contains(settingsLastFocus) &&
                    !panel.contains(settingsLastFocus) &&
                    settingsLastFocus.offsetParent !== null &&
                    !settingsLastFocus.closest('.float-art-wrap, .side-art-wrap'))
      ? settingsLastFocus : null;
    // Never restore focus into the hover-only artwork overlay (#art-btn-settings):
    // programmatic .focus() triggers :has(:focus-visible) and leaves the artwork
    // controls/scrim stuck open when the window is focused without hovering.
    if (opener) opener.focus({ preventScroll: true });
    else document.activeElement.blur();
  }
  panel.classList.toggle('open', open);
  panel.setAttribute('aria-hidden', open ? 'false' : 'true');
  document.body.classList.toggle('settings-open', open);
  if (open && typeof window.concealSidebar === 'function') {
    window.concealSidebar();
  }
  if (!open && window.toggleSettingsAddProfile) {
    window.toggleSettingsAddProfile(false);
  }
  // The sheet is exempt from the hover dip, so opening or closing it can change
  // how see-through the window should be right now.
  applyWindowOpacity();
  const gear = document.getElementById('art-btn-settings');
  if (gear) gear.setAttribute('aria-expanded', open ? 'true' : 'false');
  const sbGear = document.getElementById('sidebar-btn-settings');
  if (sbGear) {
    sbGear.classList.toggle('active', open);
    sbGear.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  // Focus management for the modal dialog: move focus in on open, restore it
  // on close, and keep Tab cycling inside the sheet while it is up (the dialog
  // is aria-modal, so focus escaping it would announce hidden content).
  if (open) {
    settingsLastFocus = document.activeElement;
    // The library is re-read on every open: files can be dropped into the
    // folder, edited, or deleted between visits. Any armed removal is disarmed
    // with it, so a panel opened tomorrow does not greet the user with a
    // "Confirm" button they never pressed this session.
    ttmlRemoveArmed = "";
    // Re-applied on open, not only at boot: the page shown is read from the same
    // key every time, so a sheet reopened after a search is the page it was on.
    const search = document.getElementById('qp-search');
    if (search) search.value = '';
    runSettingsSearch('');
    _tabPillRects = null;
    openSettingsTab(settingsTab);
    // Defer non-critical reads/syncs past frame 1 so the modal opens smoothly.
    // syncCustomizationSettingsUI() is already triggered lazily by openSettingsTab()
    // when the Customization tab is active.
    const runOpenSync = () => {
      refreshTtml();
      refreshSpicyApiKey();
      refreshProviderSettings();
      refreshStartWithWindows();
      refreshUpdateStatus();
      syncSettingsTabPill(true, true);
      if (window.renderModalLatencyFader) {
        window.renderModalLatencyFader();
      }
    };
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(runOpenSync);
    } else {
      runOpenSync();
    }
    // Focus lands on the close button, which is where a dialog's focus belongs.
    // This can be synchronous only because the sheet's visibility flips with the
    // class rather than fading in behind it (see .settings-page in style.css): a
    // hidden subtree silently refuses focus, and a frame's wait would leave the
    // keyboard on the page behind the dialog until the next frame arrives — a
    // wait that never happens while the window is occluded and the page is not
    // being composited.
    const target = panel.querySelector('.sp-close');
    if (target) target.focus();
  } else {
    // The hop above already put focus back when the sheet held it; this only
    // covers focus that escaped the sheet some other way while it was open.
    if (settingsLastFocus && document.contains(settingsLastFocus) &&
        document.activeElement === document.body &&
        !settingsLastFocus.closest('.float-art-wrap, .side-art-wrap')) {
      settingsLastFocus.focus({ preventScroll: true });
    }
    settingsLastFocus = null;
  }
}

// Tab trap: cycles keyboard focus between the sheet's first and last focusable
// elements while the dialog is open.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Tab' || !document.body.classList.contains('settings-open')) return;
  const panel = document.getElementById('quick-panel');
  if (!panel) return;
  const focusables = [...panel.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
    .filter(el => !el.disabled && el.offsetParent !== null);
  if (!focusables.length) return;
  const first = focusables[0], last = focusables[focusables.length - 1];
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault(); last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault(); first.focus();
  }
});

window.openSettings = function(open, tab) {
  openSettings(!!open);
  if (open && tab && typeof openSettingsTab === 'function') {
    openSettingsTab(tab);
  }
};
window.closeSettings = function() { openSettings(false); };

let _startWithWindows = false;
let _latestUpdateStatus = {
  status: 'idle',
  current_version: '',
  latest_version: null,
  update_available: false,
  release_url: 'https://github.com/GZomeMain/paprika-lyrics/releases',
};

function renderStartWithWindowsState(enabled) {
  _startWithWindows = !!enabled;
  const el = document.getElementById('qp-autostart-state');
  if (el) setValueText(el, _startWithWindows ? 'On' : 'Off');
}

async function refreshStartWithWindows() {
  const api = window.pywebview && window.pywebview.api;
  if (!api || typeof api.get_start_with_windows !== 'function') return;
  try {
    const enabled = await api.get_start_with_windows();
    renderStartWithWindowsState(!!enabled);
  } catch (err) {
    console.warn('refreshStartWithWindows failed:', err);
  }
}

async function toggleStartWithWindows() {
  const api = window.pywebview && window.pywebview.api;
  const btn = document.getElementById('qp-autostart');
  if (!api || typeof api.set_start_with_windows !== 'function') return;
  const next = !_startWithWindows;
  if (btn) btn.disabled = true;
  try {
    const res = await api.set_start_with_windows(next);
    if (res && typeof res.enabled === 'boolean') {
      renderStartWithWindowsState(res.enabled);
    } else if (res && res.ok) {
      renderStartWithWindowsState(next);
    }
    if (res && !res.ok && typeof showToast === 'function') {
      showToast('Could not update Start with Windows');
    }
  } catch (err) {
    console.warn('toggleStartWithWindows failed:', err);
  } finally {
    if (btn) btn.disabled = false;
  }
}
window.toggleStartWithWindows = toggleStartWithWindows;

function renderUpdateStatus(info) {
  if (!info || typeof info !== 'object') return;
  _latestUpdateStatus = Object.assign({}, _latestUpdateStatus, info);
  const verEl = document.getElementById('qp-version-label');
  if (verEl && _latestUpdateStatus.current_version) {
    verEl.textContent = `v${_latestUpdateStatus.current_version}`;
  }
  const badgeEl = document.getElementById('qp-update-badge');
  const stateEl = document.getElementById('qp-update-state');
  const available = !!_latestUpdateStatus.update_available && !!_latestUpdateStatus.latest_version;
  if (badgeEl) {
    if (available) {
      badgeEl.hidden = false;
      badgeEl.textContent = `v${_latestUpdateStatus.latest_version} available`;
    } else {
      badgeEl.hidden = true;
    }
  }
  if (stateEl) {
    const st = _latestUpdateStatus.status;
    if (available) {
      setValueText(stateEl, `Update v${_latestUpdateStatus.latest_version}`);
    } else if (st === 'up_to_date') {
      setValueText(stateEl, 'Up to date');
    } else if (st === 'offline') {
      setValueText(stateEl, 'Offline');
    } else if (st === 'error') {
      setValueText(stateEl, 'Unavailable');
    } else if (st === 'checking') {
      setValueText(stateEl, 'Checking\u2026');
    } else {
      setValueText(stateEl, 'Check');
    }
  }
}
window.setUpdateStatus = renderUpdateStatus;

async function refreshUpdateStatus() {
  const api = window.pywebview && window.pywebview.api;
  if (!api || typeof api.get_update_status !== 'function') return;
  try {
    const info = await api.get_update_status();
    renderUpdateStatus(info);
  } catch (err) {
    console.warn('refreshUpdateStatus failed:', err);
  }
}

async function checkForUpdates() {
  const api = window.pywebview && window.pywebview.api;
  const btn = document.getElementById('qp-check-updates');
  if (!api || typeof api.check_for_updates !== 'function') {
    renderUpdateStatus({ status: 'error' });
    return;
  }
  if (btn) btn.disabled = true;
  renderUpdateStatus({ status: 'checking' });
  try {
    const info = await api.check_for_updates();
    renderUpdateStatus(info);
  } catch (err) {
    console.warn('checkForUpdates failed:', err);
    renderUpdateStatus({ status: 'offline' });
  } finally {
    if (btn) btn.disabled = false;
  }
}
window.checkForUpdates = checkForUpdates;

function openUpdateRelease() {
  const url = (_latestUpdateStatus && _latestUpdateStatus.release_url)
    || 'https://github.com/GZomeMain/paprika-lyrics/releases';
  if (typeof openExternalUrl === 'function') {
    openExternalUrl(url);
  }
}
window.openUpdateRelease = openUpdateRelease;

// Clicking the dimmed area behind the sheet closes it, the way any full-window
// sheet behaves. Clicks that land on the sheet itself must not.
document.addEventListener('click', (e) => {
  const panel = document.getElementById('quick-panel');
  if (panel && e.target === panel) openSettings(false);
});

function toggleSettings(e) {
  if (e) e.stopPropagation();
  const panel = document.getElementById('quick-panel');
  if (!panel) return;
  openSettings(!panel.classList.contains('open'));
}
window.toggleSettings = toggleSettings;

document.addEventListener('keydown', (e) => {
  // Escape backs out of whatever is on top: the settings sheet first, then the
  // Render Studio, then the mini player — a lyrics-only window has no other way
  // out but its own bar.
  if (e.key === 'Escape') {
    // Escape backs out of the topmost layer first:
    // open font dropdown -> open custom dropdown -> quick profile popup -> settings -> mini -> fullscreen.
    const openFontMenu = [...document.querySelectorAll('.font-dd-menu')].find(m => !m.hidden);
    if (openFontMenu) {
      e.preventDefault();
      e.stopPropagation();
      closeAllFontDropdowns(openFontMenu);
      return;
    }
    if (typeof window.closeAllCustomSelects === 'function' && window.closeAllCustomSelects({ restoreFocus: true })) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    const openMenu = [...document.querySelectorAll('.sp-custom-select-menu')].find(m => !m.hidden);
    if (openMenu) {
      e.preventDefault();
      e.stopPropagation();
      openMenu.hidden = true;
      const trig = openMenu.previousElementSibling;
      if (trig) {
        trig.classList.remove('active');
        trig.setAttribute('aria-expanded', 'false');
        trig.focus();
      }
      return;
    }
    const qpPopup = document.getElementById('quick-profile-popup');
    if (qpPopup && !qpPopup.hidden) {
      e.preventDefault();
      e.stopPropagation();
      closeQuickProfileMenu();
      return;
    }
    if (document.body.classList.contains('settings-open')) openSettings(false);
    else if (miniMode) setMiniMode(false);
    else if (isFullscreen) toggleFullscreen();
  }
  if (e.key === 'F11') {
    e.preventDefault();
    toggleFullscreen();
  }
  // `/` is the search field's own shortcut while the sheet is up: the sheet has
  // no scroll position or text selection worth protecting, and this is the
  // fastest way back to a row whose name you have and whose page you do not.
  if (e.key === '/' && document.body.classList.contains('settings-open')) {
    const field = document.getElementById('qp-search');
    if (field && document.activeElement !== field) {
      e.preventDefault();
      field.focus();
    }
  }
});

// If the user leaves fullscreen through the OS (e.g. Esc on some shells),
// the window size change is the source of truth — resync the layout state.
window.addEventListener('resize', () => {
  if (window.pywebview && window.pywebview.api) return; // native path reports its own state
  // Browser/dev fallback heuristic only.
  const fsLike = window.innerWidth === window.screen.width && window.innerHeight === window.screen.height;
  if (fsLike !== isFullscreen) setFullscreen(fsLike);
});

// A resize can re-wrap the track title, which changes how far the lyrics must
// stay clear of the floating card.
window.addEventListener('resize', syncLyricsClearance);

// ...and it re-wraps the lyrics themselves, so a narrower column may now need a line fitted
// that did not before (or may let one back to its full size). The text re-wraps by itself
// while the window is being dragged, so this only has to settle afterwards: a trailing
// debounce, not a pass per frame.
let lyricFitTimer = 0;
window.addEventListener('resize', () => {
  clearTimeout(lyricFitTimer);
  lyricFitTimer = setTimeout(() => {
    lyricFitTimer = 0;
    fitLyricLines();
    if (activeLineIdx >= 0) scrollToActiveCluster([activeLineIdx]);
  }, 140);
});

// =========================================================
// Ctrl + Wheel Zoom (18px - 60px) with persistence
// =========================================================
let lyricFontSize = 30;
try {
  const saved = localStorage.getItem('lyric_font_size');
  if (saved) lyricFontSize = parseFloat(saved);
} catch (e) {}

// =========================================================
// Lyric alignment: left / center / right, persisted.
// =========================================================
const LYRIC_ALIGNS = ['left', 'center', 'right'];
let lyricAlign = 'left';

function applyLyricAlign() {
  document.body.classList.remove('align-left', 'align-center', 'align-right');
  document.body.classList.add('align-' + lyricAlign);
  Settings.set('align', lyricAlign);
  const st = document.getElementById('qp-align-state');
  if (st) st.textContent = lyricAlign.charAt(0).toUpperCase() + lyricAlign.slice(1);
  // Width measurements were taken for the previous alignment box; rebuild.
  wakeRenderLoop();
  if (lyricDom && lyricDom.length) {
    resetAllLines();
    renderProgress(playheadMs + latencyOffsetMs);
  }
}

function cycleLyricAlign() {
  const idx = LYRIC_ALIGNS.indexOf(lyricAlign);
  lyricAlign = LYRIC_ALIGNS[(idx + 1) % LYRIC_ALIGNS.length];
  applyLyricAlign();
}

function applyZoom(size) {
  wakeRenderLoop();   // glyph metrics change -> the scroller re-anchors
  // Fullscreen applies a CSS multiplier on top of the user's zoom, so zoom
  // keeps working inside fullscreen too.
  lyricFontSize = Math.max(18, Math.min(60, size));
  document.documentElement.style.setProperty('--lyric-zoom', `${lyricFontSize}px`);
  try {
    localStorage.setItem('lyric_font_size', lyricFontSize);
  } catch (e) {}

  const typeSlider = document.getElementById('slider-typescale');
  if (typeSlider && parseInt(typeSlider.value, 10) !== lyricFontSize) {
    typeSlider.value = lyricFontSize;
  }
  const typeBadge = document.getElementById('badge-typescale');
  if (typeBadge) setValueText(typeBadge, `${lyricFontSize}px`);

  // A bigger lyric size can push a word past the column; a smaller one can let a fitted
  // line back to its full size.
  fitLyricLines();
}

// Initialize persisted preferences.
const osPrefersReducedMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
let motionPref = 'full';
try {
  const savedFont = Settings.get('font', null);
  if (savedFont) lyricFontName = savedFont;
  const savedUiFont = Settings.get('uiFont', null);
  if (savedUiFont) uiFontName = savedUiFont;
  const savedSecondaryFont = Settings.get('secondaryFont', null);
  if (savedSecondaryFont) secondaryFontName = savedSecondaryFont;
  showSecondary = Settings.get('secondary', '1') !== '0';
  audioReactiveMode = Settings.get('audio_mode', 'lyric-onset') === 'audio-reactive'
    ? 'audio-reactive'
    : 'lyric-onset';
  if (audioReactiveMode === 'audio-reactive') {
    applyAudioReactiveSetting();
  }
  motionPref = Settings.get('motion', osPrefersReducedMotion ? 'reduced' : 'full');
  const savedLayout = Settings.get('layout', 'compact');
  layoutMode = LAYOUTS.includes(savedLayout) ? savedLayout : 'compact';
  const savedAlign = Settings.get('align', 'left');
  if (LYRIC_ALIGNS.includes(savedAlign)) lyricAlign = savedAlign;
  const savedMotionStyle = Settings.get('motionStyle', 'auto');
  if (MOTION_STYLES.includes(savedMotionStyle)) motionStyle = savedMotionStyle;
  const savedBeatLevel = Settings.get('beatLevel', null);
  beatLevel = parseLevelSetting(savedBeatLevel !== null ? savedBeatLevel : Settings.get('beatMode', 'on'));
  beatMode = getLegacyMode(beatLevel);

  const savedChromaLevel = Settings.get('chromaLevel', null);
  chromaLevel = parseLevelSetting(savedChromaLevel !== null ? savedChromaLevel : 2);

  const savedMomentsLevel = Settings.get('momentLevel', null);
  momentLevel = parseLevelSetting(savedMomentsLevel !== null ? savedMomentsLevel : Settings.get('momentsMode', 'on'));
  momentsMode = getLegacyMode(momentLevel);

  const savedAmbientLevel = Settings.get('ambientLevel', null);
  ambientLevel = parseLevelSetting(savedAmbientLevel !== null ? savedAmbientLevel : Settings.get('ambientMode', 'on'));
  ambientMode = getLegacyMode(ambientLevel);

  const savedTiltLevel = Settings.get('tiltLevel', null);
  tiltLevel = parseLevelSetting(savedTiltLevel !== null ? savedTiltLevel : Settings.get('tiltMode', 'on'));
  tiltMode = getLegacyMode(tiltLevel);
  alwaysOnTop = Settings.get('ontop', '0') === '1';
  const savedCardPosition = Settings.get('cardPosition', 'left');
  if (CARD_POSITIONS.includes(savedCardPosition)) cardPosition = savedCardPosition;
  const savedHoverFade = Settings.get('hoverFade', 'off');
  if (HOVER_FADE_LEVELS.includes(savedHoverFade)) hoverFade = savedHoverFade;
  const savedOpacity = parseInt(Settings.get('opacity', '0'), 10);
  if (Number.isInteger(savedOpacity) && savedOpacity >= 0 && savedOpacity < OPACITY_LEVELS.length) {
    opacityIndex = savedOpacity;
  }
} catch (e) {}
reducedMotion = motionPref === 'reduced';
// The font folder is read before the saved faces are applied: an imported face can
// only be registered once the library has told us its file exists. The legacy
// handover runs between the two, so a font carried over can be applied in the same
// pass.
_bootingSettings = true;
refreshFonts().then(() => adoptLegacyFonts()).then(() => { applyFont(lyricFontName); applyUiFont(uiFontName); });
if (savedLineSync) lineSyncMode = LINESYNC_MODES.includes(savedLineSync) ? savedLineSync : 'auto';
applyZoom(lyricFontSize);
// A custom face is registered after its bytes arrive, and its metrics are what the fit is
// measured in: refit once the browser has the real font rather than the fallback's.
if (document.fonts && document.fonts.ready) {
  document.fonts.ready.then(() => fitLyricLines()).catch(() => {});
}
applyFont(lyricFontName);
applyUiFont(uiFontName);
applySecondaryFont(secondaryFontName);
applyLyricAlign();
applySecondaryVisibility();
applyMotionPreference();
applyLayoutState();
applyCardPosition();
applyAlwaysOnTopWhenReady();
applyCornerAttributionPreference();
applyTrackCardVisibility();
applyQuickControlsVisibility();
applyCountdownChipVisibility();
initFloatArt();
if (window.airPipeline) window.airPipeline.init();
applyAmbientMode();
applyTiltMode();
initHoverFade();
initPointerChrome();
initWindowDrag();
initArtTilt();
initCursorIdle();
pushHoverFadeSettingWhenReady();
initSettingsTabs();
initSettingsGroups();
initSettingsSearch();
initSpicyKeySettings();
_bootingSettings = false;
syncSettingsPanel();
openSettingsTab(Settings.get('settingsTab', 'window'));

window.addEventListener('wheel', (e) => {
  if (e.ctrlKey) {
    e.preventDefault();
    const delta = e.deltaY < 0 ? 2 : -2;
    applyZoom(lyricFontSize + delta);
  }
}, { passive: false });

var _backdropRenderer = null;
function getBackdropRenderer() {
  if (_backdropRenderer) return _backdropRenderer;
  const mods = typeof window !== 'undefined' ? window.__paprikaModules : null;
  if (!mods || typeof mods.createBackdropRenderer !== 'function') return null;
  _backdropRenderer = mods.createBackdropRenderer({
    doc: () => (typeof document !== 'undefined' ? document : null),
    getCustomization: () => (typeof window !== 'undefined' ? window.customization : null),
    getAirPipeline: () => (typeof window !== 'undefined' ? window.airPipeline : null),
    getMeshModule: () => (typeof window !== 'undefined' ? window.__paprikaModules : null),
    wakeRenderLoop: () => { if (typeof wakeRenderLoop === 'function') wakeRenderLoop(); },
    populateBakeSettings: (out) => {
      out.effectiveBgBlurPx = effectiveBgBlurPx;
      out.sliderBgDim = sliderBgDim;
      out.sliderBgContrast = sliderBgContrast;
      out.sliderBgPosterize = sliderBgPosterize;
      out.bgJitter = bgJitter;
    },
    populateMeshStepOpts: (out) => {
      const beatScale = (sliderBeat / 100) * (sliderBeatBg / 100);
      out.isPlaying = isPlaying;
      out.reducedMotion = reducedMotion;
      out.beatEnergy = Math.min(1, Math.abs(beatSpringPos) * beatScale);
      out.bgSpeed = sliderBgSpeed / 100;
      out.beatWarp = sliderBeatWarp / 100;
      out.blur = sliderBgBlur;
      out.contrast = sliderBgContrast / 100;
      out.posterize = sliderBgPosterize;
      out.posterizeStyle = posterizeStyle;
    },
  });
  return _backdropRenderer;
}

const COVER_BAKE_SIZE = (_paprikaMods && _paprikaMods.COVER_BAKE_SIZE) || 256;
const COVER_BAKE_PAD = (_paprikaMods && _paprikaMods.COVER_BAKE_PAD) || 32;
const MESH_SAMPLE_SIZE = (_paprikaMods && _paprikaMods.MESH_SAMPLE_SIZE) || 32;

function cleanupCoverLayer(el) { const r = getBackdropRenderer(); if (r) r.cleanupCoverLayer(el); }
function bakeCoverArtCanvas(canvas, image) { const r = getBackdropRenderer(); if (r) r.bakeCoverArtCanvas(canvas, image); }
function notifyBackdropMeshDirty() { const r = getBackdropRenderer(); if (r) r.notifyBackdropMeshDirty(); }
function scheduleCoverRebake() { const r = getBackdropRenderer(); if (r) r.scheduleCoverRebake(); }
window.scheduleCoverRebake = scheduleCoverRebake;
function fillMeshStepOpts() { const r = getBackdropRenderer(); return r ? r.fillMeshStepOpts() : null; }
function getBackdropMode() { const r = getBackdropRenderer(); return r ? r.getBackdropMode() : 'cover_aurora'; }
window.getBackdropMode = getBackdropMode;
function isMeshActive() { const r = getBackdropRenderer(); return r ? r.isMeshActive() : true; }
function isCoverBlurActive() { const r = getBackdropRenderer(); return r ? r.isCoverBlurActive() : true; }
function isAuroraMeshEnabled() { const r = getBackdropRenderer(); return r ? r.isAuroraMeshEnabled() : true; }
function applyMeshAccentAndParticles(palette) { const r = getBackdropRenderer(); if (r) r.applyMeshAccentAndParticles(palette); }
function sampleAndApplyMeshPalette(image) { const r = getBackdropRenderer(); return r ? r.sampleAndApplyMeshPalette(image) : false; }
function mountBakedCoverLayer(backdrop, image) { const r = getBackdropRenderer(); if (r) r.mountBakedCoverLayer(backdrop, image); }
function hideBakedCoverLayers() { const r = getBackdropRenderer(); if (r) r.hideBakedCoverLayers(); }
function syncBackdropMode() { const r = getBackdropRenderer(); if (r) r.syncBackdropMode(); }
window.syncBackdropMode = syncBackdropMode;

const trackArtEl = document.getElementById('track-art');

const sideArtEl = document.getElementById('side-art');

let headerArtToken = 0;
let accentToken = 0;

function updateHeaderArt(url) {
  if (!trackArtEl || !url) return;
  // Preload off-DOM so a slow hi-res fetch never flashes a broken/empty image.
  // The token makes the newest request win: two tracks resolving close together
  // could otherwise commit whichever image happened to finish loading last,
  // showing the previous song's cover on the new song.
  const token = ++headerArtToken;
  const probe = new Image();
  probe.onload = () => {
    if (token !== headerArtToken) return;
    trackArtEl.src = url;
    trackArtEl.classList.add('visible');
    if (sideArtEl) {
      sideArtEl.src = url;
      sideArtEl.classList.add('visible');
    }
  };
  probe.onerror = () => {};
  probe.src = url;
}

// =========================================================
// The artwork's own colour
// One accent, taken from the cover, that every light in the app is tinted with:
// the beat lamp around the sleeve and the moment veil over the room. It is read
// from the LOW-RES data: thumbnail the host pushes first — a data: URL can never
// taint a canvas, so this needs no CORS handling and cannot break on a CDN that
// forgot an Access-Control-Allow-Origin header.
//
// A 24x24 downscale is plenty: the accent is the colour of the artwork's LIGHT,
// not a pixel-accurate sample. Pixels with no hue to give (greys, near-blacks,
// blown-out whites) are dropped rather than averaged in, because averaging them
// is what turns a cover's colour into mud. The winner is then clamped to a band
// that always reads as light on a dark UI. A cover with nothing to give returns
// null and the theme's own lamp stays on — a result, not a failure.
// =========================================================
const ACCENT_GRID = 24;
let accentCanvas = null;

function extractAccent(pixels) {
  if (!pixels || !pixels.length) return null;
  const HUE_BUCKETS = 12;                       // 30 degrees each
  const weight = new Array(HUE_BUCKETS).fill(0);
  const sum = Array.from({ length: HUE_BUCKETS }, () => [0, 0, 0, 0]);
  let totalR = 0, totalG = 0, totalB = 0, totalCount = 0;
  for (let i = 0; i + 3 < pixels.length; i += 4) {
    if (pixels[i + 3] < 128) continue;
    const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
    totalR += r; totalG += g; totalB += b; totalCount++;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    const chroma = max - min;
    if (chroma < 20) continue;                  // grey: allow gentle hues
    if (max < 24) continue;                     // black: nothing to light with
    if (min > 235) continue;                    // blown out: white, not colour
    let hue;
    if (max === r) hue = ((g - b) / chroma + 6) % 6;
    else if (max === g) hue = (b - r) / chroma + 2;
    else hue = (r - g) / chroma + 4;
    const bucket = Math.floor((hue * 60) / (360 / HUE_BUCKETS)) % HUE_BUCKETS;
    weight[bucket] += chroma;                   // saturated pixels speak loudest
    const s = sum[bucket];
    s[0] += r; s[1] += g; s[2] += b; s[3] += 1;
  }
  let best = -1;
  for (let i = 0; i < HUE_BUCKETS; i++) {
    if (weight[i] > 0 && (best < 0 || weight[i] > weight[best])) best = i;
  }
  if (best >= 0) {
    const s = sum[best];
    return clampAccentToLight({
      r: Math.round(s[0] / s[3]),
      g: Math.round(s[1] / s[3]),
      b: Math.round(s[2] / s[3]),
    });
  }
  // Low-chroma / pale artwork fallback (e.g. Radiohead OK Computer)
  if (totalCount > 0) {
    return clampAccentToLight({
      r: Math.round(totalR / totalCount),
      g: Math.round(totalG / totalCount),
      b: Math.round(totalB / totalCount),
    });
  }
  return null;
}

// The winner has to read as a LIGHT on a near-black UI: a dark, muddy album
// colour would paint a smudge instead of a glow. Clamping saturation and
// lightness in HSL is the smallest way to say that without a colour-space
// dependency — hue, which is the part that carries the artwork, is untouched.
function clampAccentToLight(rgb) {
  const r = rgb.r / 255, g = rgb.g / 255, b = rgb.b / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  // If the artwork is mostly black or very dark (e.g. Kanye West Donda),
  // do not force it into a 60% lightness bright white halo!
  if (l < 0.12) {
    document.documentElement.style.setProperty('--art-glow', '0.06');
    return { r: 24, g: 28, b: 36 };
  }
  const d = max - min;
  let h = 0, s = 0;
  if (d > 0) {
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
    else if (max === g) h = ((b - r) / d + 2) / 6;
    else h = ((r - g) / d + 4) / 6;
  }
  const S = Math.min(0.72, Math.max(0.38, s));
  const L = Math.min(0.70, Math.max(0.44, l));
  document.documentElement.style.setProperty('--art-glow', '0.35');
  const hue2rgb = (p, q, t) => {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  const q = L < 0.5 ? L * (1 + S) : L + S - L * S;
  const p = 2 * L - q;
  return {
    r: Math.round(hue2rgb(p, q, h + 1 / 3) * 255),
    g: Math.round(hue2rgb(p, q, h) * 255),
    b: Math.round(hue2rgb(p, q, h - 1 / 3) * 255),
  };
}

window.extractAccent = extractAccent;

// The air takes TWO tints, one per vertical half of the cover, so motes share
// the hue of the artwork region they float in front of rather than one accent
// everywhere (reported: "they're only orange"). Same buckets as extractAccent,
// but the winner is read per half and NOT clamped to the light band: the mote
// dial in CSS does its own lightness work against the gradient behind it.
function extractPalette(pixels) {
  if (!pixels || !pixels.length) return null;
  const HUE_BUCKETS = 12;
  const rows = ACCENT_GRID;
  const picks = [];
  for (let half = 0; half < 2; half++) {
    const weight = new Array(HUE_BUCKETS).fill(0);
    const sum = Array.from({ length: HUE_BUCKETS }, () => [0, 0, 0, 0]);
    let halfR = 0, halfG = 0, halfB = 0, halfCount = 0;
    for (let y = half * rows / 2; y < (half + 1) * rows / 2; y++) {
      for (let x = 0; x < rows; x++) {
        const i = (y * rows + x) * 4;
        if (i + 3 >= pixels.length) continue;
        if (pixels[i + 3] < 128) continue;
        const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
        halfR += r; halfG += g; halfB += b; halfCount++;
        const max = Math.max(r, g, b), min = Math.min(r, g, b);
        const chroma = max - min;
        if (chroma < 20 || max < 24 || min > 235) continue;
        let hue;
        if (max === r) hue = ((g - b) / chroma + 6) % 6;
        else if (max === g) hue = (b - r) / chroma + 2;
        else hue = (r - g) / chroma + 4;
        const bucket = Math.floor((hue * 60) / (360 / HUE_BUCKETS)) % HUE_BUCKETS;
        weight[bucket] += chroma;
        const s = sum[bucket];
        s[0] += r; s[1] += g; s[2] += b; s[3] += 1;
      }
    }
    let best = -1;
    for (let i = 0; i < HUE_BUCKETS; i++) {
      if (weight[i] > 0 && (best < 0 || weight[i] > weight[best])) best = i;
    }
    if (best >= 0) {
      const s = sum[best];
      picks.push({
        r: Math.round(s[0] / s[3]),
        g: Math.round(s[1] / s[3]),
        b: Math.round(s[2] / s[3]),
      });
    } else if (halfCount > 0) {
      picks.push({
        r: Math.round(halfR / halfCount),
        g: Math.round(halfG / halfCount),
        b: Math.round(halfB / halfCount),
      });
    } else {
      picks.push(null);
    }
  }
  return picks;
}
window.extractPalette = extractPalette;

// The mote tints must read AGAINST the blurred artwork behind them (reported:
// "lighter or a bit darker than the gradient colour of the area"). A darker
// region wants a lighter mote and a bright region a darker one, so each tint is
// pushed away from its region's own luminance by the same amount every time —
// decided HERE, once per track, rather than per mote in CSS.
function offsetTintAgainstRegion(rgb, regionLuma) {
  const f = (v) => v / 255;
  const l = 0.2126 * f(rgb.r) + 0.7152 * f(rgb.g) + 0.0722 * f(rgb.b);
  // Toward white when the region is dark, toward black when it is bright; the
  // 0.16 step is a hint of contrast, not a new colour.
  const step = regionLuma < 0.45 ? 0.16 : -0.12;
  const mix = (v) => Math.round(255 * Math.min(1, Math.max(0, f(v) + step)));
  return `rgb(${mix(rgb.r)} ${mix(rgb.g)} ${mix(rgb.b)})`;
}
window.offsetTintAgainstRegion = offsetTintAgainstRegion;

// Average luminance of one vertical half of the artwork grid, 0..1, for the
// region contrast above.
function halfRegionLuma(pixels, half) {
  let total = 0, count = 0;
  for (let y = half * ACCENT_GRID / 2; y < (half + 1) * ACCENT_GRID / 2; y++) {
    for (let x = 0; x < ACCENT_GRID; x++) {
      const i = (y * ACCENT_GRID + x) * 4;
      if (i + 3 >= pixels.length) continue;
      total += (0.2126 * pixels[i] + 0.7152 * pixels[i + 1] + 0.0722 * pixels[i + 2]) / 255;
      count += 1;
    }
  }
  return count ? total / count : 0;
}
window.halfRegionLuma = halfRegionLuma;

// Downscale the thumbnail, read it back, publish. Every failure path is a no-op
// that leaves the accent where it was: a cover the canvas refuses is a reason to
// keep the current light, never a reason to throw inside a track change.
function applyCoverAccent(url) {
  if (typeof url !== 'string' || !url) return;
  const token = ++accentToken;
  if (!accentCanvas) {
    accentCanvas = document.createElement('canvas');
    accentCanvas.width = ACCENT_GRID;
    accentCanvas.height = ACCENT_GRID;
  }
  const image = new Image();
  image.crossOrigin = 'anonymous';
  image.onload = () => {
    if (token !== accentToken) return;
    let rgb = null;
    let tints = null;
    try {
      const ctx = accentCanvas.getContext('2d', { willReadFrequently: true });
      ctx.clearRect(0, 0, ACCENT_GRID, ACCENT_GRID);
      ctx.drawImage(image, 0, 0, ACCENT_GRID, ACCENT_GRID);
      const pixels = ctx.getImageData(0, 0, ACCENT_GRID, ACCENT_GRID).data;
      window._coverPixelGrid = pixels;
      if (window.airPipeline) {
        window.airPipeline.setCoverPixelGrid(pixels);
      }
      rgb = extractAccent(pixels);
      // The air's two region tints ride the same read: one canvas scan per
      // track change, no second image decode.
      const palette = extractPalette(pixels);
      if (palette && palette.some(Boolean)) {
        tints = palette.map((pick, half) => (
          pick ? offsetTintAgainstRegion(pick, halfRegionLuma(pixels, half)) : null));
      }
    } catch (e) { rgb = null; }
    if (!rgb) return;
    document.documentElement.style.setProperty('--art-accent', `rgb(${rgb.r} ${rgb.g} ${rgb.b})`);
    const root = document.documentElement;
    if (tints && tints[0]) root.style.setProperty('--mote-a', tints[0]); else root.style.removeProperty('--mote-a');
    if (tints && tints[1]) root.style.setProperty('--mote-b', tints[1]); else root.style.removeProperty('--mote-b');
    applyMoteTints();
  };
  image.src = url;
}

window.applyCoverAccent = applyCoverAccent;

window.setCoverArt = function(url, isHiRes) {
  const backdrop = document.querySelector('.ambient-backdrop');
  if (isHiRes) updateHeaderArt(url);

  if (!url) {
    ++headerArtToken;
    ++accentToken;
    ++coverLayerToken;
    lastBakedCoverImage = null;
    // Clear cover art, cancel pending rebakes, and reset mesh renderer.
    window._coverPixelGrid = null;
    if (window.airPipeline) {
      window.airPipeline.setCoverPixelGrid(null);
    }
    const root = document.documentElement;
    root.style.removeProperty('--art-accent');
    root.style.removeProperty('--mesh-accent-rgb');
    root.style.removeProperty('--mote-a');
    root.style.removeProperty('--mote-b');
    applyMoteTints();
    const _brClear = getBackdropRenderer();
    if (_brClear) _brClear.clearCoverState();
    if (trackArtEl) trackArtEl.classList.remove('visible');
    if (sideArtEl) sideArtEl.classList.remove('visible');
    return;
  }

  // The instant thumbnail also feeds the header art immediately, and it is the
  // copy the accent is read from.
  if (!isHiRes) {
    updateHeaderArt(url);
    applyCoverAccent(url);
  } else {
    applyCoverAccent(url);
  }

  if (!backdrop) return;

  const token = ++coverLayerToken;
  const img = new Image();
  let triedWithoutCors = false;
  img.crossOrigin = 'anonymous';
  img.onload = () => {
    if (token !== coverLayerToken) return;
    const _brLoad = getBackdropRenderer();
    if (_brLoad) _brLoad.handleCoverImageLoaded(backdrop, img);
  };
  img.onerror = () => {
    if (token !== coverLayerToken) return;
    if (!triedWithoutCors) {
      triedWithoutCors = true;
      img.removeAttribute('crossorigin');
      img.src = url;
    }
  };
  img.src = url;
};

// ---------- Revamped Quick Controls Style Bar ----------
function initLatencyRail() {
  const rail = document.getElementById('latency-rail');
  if (!rail) return;

  const tipEl = document.getElementById('sidebar-floating-tooltip');
  let hideTimer = null;
  let revealTimer = null;
  let isDraggingSlider = false;
  let isHoldingStep = false;
  window.sidebarPinned = false;
  window.islandExpanded = Settings.get('sidebarExpanded', '0') === '1';
  const savedIslandTab = Settings.get('sidebarTab', 'lyrics');
  window.islandTab = ['lyrics', 'window', 'hubs'].includes(savedIslandTab) ? savedIslandTab : 'lyrics';
  window._activeSidebarTipTarget = null;

  // ---------- Dynamic Island Damped-Spring Physics Engine (shared UIMotion) ----------
  const supportsRaf = typeof window.requestAnimationFrame === 'function';
  const prefersReducedMotion = UIMotion.prefersReducedMotion;
  const wingTargetWidth = () => Math.max(180, Math.min(256, (window.innerWidth || 900) - 84));
  const createSpring = UIMotion.createSpring;
  const stepSpring = UIMotion.stepSpring;

  const tabIndexOf = (t) => Math.max(0, ['lyrics', 'window', 'hubs'].indexOf(t));
  const islandSprings = {
    reveal: createSpring(0, 300, 27, 0.0015),         // 0 = tucked at edge, 1 = bloomed out
    expand: createSpring(window.islandExpanded ? 1 : 0, 275, 25, 0.0015), // 0 = slim spine, 1 = studio wing
    tab: createSpring(tabIndexOf(window.islandTab), 420, 31, 0.002),      // 0..2 continuous tab index
    readout: createSpring(1, 520, 24, 0.002),         // elastic micro-pop scale
    tipY: createSpring(0, 360, 30, 0.15),             // smooth vertical tooltip glide
    tipAlpha: createSpring(0, 320, 28, 0.005)         // smooth tooltip fade & scale
  };
  let tipDelayTimer = null;
  let tipIsOpen = false;
  let tipHasPos = false;
  let islandRaf = null;
  let islandLastTs = 0;
  if (supportsRaf && rail.classList && typeof rail.classList.add === 'function') {
    rail.classList.add('physics-live');
    if (tipEl && tipEl.classList && typeof tipEl.classList.add === 'function') {
      tipEl.classList.add('physics-live');
    }
  }

  const paintIslandPhysics = () => {
    const r = islandSprings.reveal.x;
    const rClamped = Math.max(0, Math.min(1, r));
    const e = islandSprings.expand.x;
    const eClamped = Math.max(0, Math.min(1, e));

    // 1. Island horizontal reveal + subtle organic bloom scale
    const tx = (1 - r) * 86;
    const rScale = 0.92 + rClamped * 0.08 + Math.min(0.035, Math.abs(islandSprings.reveal.v) * 0.006);
    rail.style.transform = `translate3d(${tx.toFixed(2)}%, 0, 0) scale(${rScale.toFixed(4)})`;
    rail.style.opacity = Math.max(0, Math.min(1, rClamped * 1.15)).toFixed(3);
    rail.style.borderRadius = `${(25 - 3 * eClamped).toFixed(2)}px`;
    if (rail.style) {
      rail.style.pointerEvents = rClamped > 0.35 ? 'auto' : 'none';
    }

    // 2. Wing width morph + whisper of liquid stretch while in motion
    const wing = document.getElementById('island-wing');
    const maxW = wingTargetWidth();
    if (wing) {
      const w = Math.max(0, e * maxW);
      wing.style.width = `${w.toFixed(2)}px`;
      wing.style.opacity = Math.max(0, Math.min(1, (eClamped - 0.14) / 0.82)).toFixed(3);
      wing.style.borderRightWidth = eClamped > 0.04 ? '1px' : '0px';
    }
    const shell = rail.querySelector ? rail.querySelector('.island-shell') : null;
    if (shell && shell.style) {
      // Dynamic Island vertical breathing squash inversely coupled to horizontal expansion speed
      const squash = Math.max(-0.024, Math.min(0.024, islandSprings.expand.v * 0.0075));
      const sy = 1 - Math.abs(squash) * 0.7;
      const sx = 1 + Math.abs(squash) * 0.35;
      shell.style.transform = Math.abs(squash) > 0.0005 ? `scale(${sx.toFixed(4)}, ${sy.toFixed(4)})` : '';
    }
    const chev = rail.querySelector ? rail.querySelector('.island-expand-chev') : null;
    if (chev && chev.style) {
      chev.style.transform = `rotate(${(e * 180).toFixed(2)}deg)`;
    }

    // 3. Liquid gliding tab pill with velocity-coupled horizontal stretch
    const pill = document.getElementById('island-tab-pill');
    if (pill && pill.style) {
      const pct = islandSprings.tab.x * 100;
      const stretch = 1 + Math.min(0.24, Math.abs(islandSprings.tab.v) * 0.032);
      pill.style.transform = `translate3d(${pct.toFixed(2)}%, 0, 0) scaleX(${stretch.toFixed(4)})`;
    }

    // 4. Sync readout elastic pop
    const compactEl = document.getElementById('island-sync-readout');
    if (compactEl && compactEl.style) {
      const s = islandSprings.readout.x;
      compactEl.style.transform = Math.abs(s - 1) > 0.003 ? `scale(${s.toFixed(4)})` : '';
    }

    // 5. Floating tooltip silky glide + gentle fade/scale
    if (tipEl && tipEl.style) {
      const a = Math.max(0, Math.min(1, islandSprings.tipAlpha.x));
      const txTip = (1 - a) * 8;
      const scTip = 0.94 + a * 0.06;
      tipEl.style.opacity = a.toFixed(3);
      tipEl.style.transform = `translate3d(${txTip.toFixed(2)}px, calc(${islandSprings.tipY.x.toFixed(2)}px - 50%), 0) scale(${scTip.toFixed(4)})`;
    }
  };

  const snapAllIslandSprings = () => {
    for (const key of Object.keys(islandSprings)) {
      const s = islandSprings[key];
      s.x = s.target;
      s.v = 0;
    }
    paintIslandPhysics();
  };

  const tickIslandPhysics = (ts) => {
    islandRaf = null;
    if (prefersReducedMotion()) {
      snapAllIslandSprings();
      return;
    }
    const dt = islandLastTs ? Math.min(0.032, Math.max(0.001, (ts - islandLastTs) / 1000)) : 0.016;
    islandLastTs = ts;
    let moving = false;
    moving = stepSpring(islandSprings.reveal, dt) || moving;
    moving = stepSpring(islandSprings.expand, dt) || moving;
    moving = stepSpring(islandSprings.tab, dt) || moving;
    moving = stepSpring(islandSprings.readout, dt) || moving;
    moving = stepSpring(islandSprings.tipY, dt) || moving;
    moving = stepSpring(islandSprings.tipAlpha, dt) || moving;
    paintIslandPhysics();
    if (moving) {
      islandRaf = window.requestAnimationFrame(tickIslandPhysics);
    } else {
      islandLastTs = 0;
      if (typeof window.updateSidebarFloatingTip === 'function') window.updateSidebarFloatingTip();
    }
  };

  const kickIslandPhysics = () => {
    if (!supportsRaf || prefersReducedMotion()) {
      snapAllIslandSprings();
      return;
    }
    if (islandRaf === null) {
      islandLastTs = 0;
      islandRaf = window.requestAnimationFrame(tickIslandPhysics);
    }
  };

  const pulseIslandReadout = () => {
    if (!supportsRaf || prefersReducedMotion()) return;
    islandSprings.readout.x = 1.22;
    islandSprings.readout.v = 0;
    islandSprings.readout.target = 1;
    kickIslandPhysics();
  };

  const formatIslandSync = (ms) => {
    const v = Math.round(ms || 0);
    if (v === 0) return '0';
    const sign = v > 0 ? '+' : '−';
    const abs = Math.abs(v);
    if (abs >= 1000) {
      const secs = (abs / 1000).toFixed(1).replace(/\.0$/, '');
      return `${sign}${secs}s`;
    }
    return `${sign}${abs}`;
  };

  const applyIslandTabUI = (tab) => {
    const valid = ['lyrics', 'window', 'hubs'].includes(tab) ? tab : 'lyrics';
    window.islandTab = valid;
    const idx = ['lyrics', 'window', 'hubs'].indexOf(valid);
    islandSprings.tab.target = idx;
    kickIslandPhysics();
    ['lyrics', 'window', 'hubs'].forEach((t) => {
      const tabBtn = document.getElementById(`island-tab-${t}`);
      const panel = document.getElementById(`island-panel-${t}`);
      const on = t === valid;
      if (tabBtn) {
        tabBtn.classList.toggle('is-active', on);
        tabBtn.setAttribute('aria-selected', on ? 'true' : 'false');
      }
      if (panel) panel.hidden = !on;
    });
    if (valid === 'hubs' && window.ProfileManager) {
      if (typeof window.ProfileManager.renderQuickSourcesList === 'function') window.ProfileManager.renderQuickSourcesList();
      if (typeof window.ProfileManager.renderQuickProfileList === 'function') window.ProfileManager.renderQuickProfileList();
    }
  };

  const applyIslandExpandedUI = (expanded) => {
    window.islandExpanded = !!expanded;
    rail.classList.toggle('is-expanded', window.islandExpanded);
    islandSprings.expand.target = window.islandExpanded ? 1 : 0;
    kickIslandPhysics();
    const wing = document.getElementById('island-wing');
    if (wing) wing.setAttribute('aria-hidden', window.islandExpanded ? 'false' : 'true');
    const expBtn = document.getElementById('sidebar-btn-expand');
    if (expBtn) {
      expBtn.setAttribute('aria-expanded', window.islandExpanded ? 'true' : 'false');
      expBtn.dataset.tooltip = window.islandExpanded ? 'Collapse quick controls' : 'Expand quick controls';
      expBtn.setAttribute('aria-label', expBtn.dataset.tooltip);
    }
    if (window.islandExpanded) {
      applyIslandTabUI(window.islandTab);
      if (typeof window.syncIslandControls === 'function') window.syncIslandControls();
      if (window.ProfileManager && typeof window.ProfileManager.renderQuickSourcesList === 'function') {
        window.ProfileManager.renderQuickSourcesList();
      }
      if (window.ProfileManager && typeof window.ProfileManager.renderQuickProfileList === 'function') {
        window.ProfileManager.renderQuickProfileList();
      }
    }
  };

  window.setIslandTab = (tab) => {
    applyIslandTabUI(tab);
    Settings.set('sidebarTab', window.islandTab);
  };

  window.setIslandExpanded = (expanded) => {
    applyIslandExpandedUI(expanded);
    Settings.set('sidebarExpanded', window.islandExpanded ? '1' : '0');
    if (window.islandExpanded && typeof window.revealSidebar === 'function') {
      window.revealSidebar();
    }
    if (typeof window.updateSidebarFloatingTip === 'function') window.updateSidebarFloatingTip();
  };

  window.toggleIslandExpanded = () => {
    window.setIslandExpanded(!window.islandExpanded);
  };

  window.openIslandHubs = (e) => {
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
    if (Settings.get('showQuickControls', '1') === '0') return;
    if (window.islandExpanded && window.islandTab === 'hubs') {
      window.setIslandExpanded(false);
    } else {
      window.setIslandTab('hubs');
      window.setIslandExpanded(true);
    }
  };

  window.setLyricAlignFromIsland = (align) => {
    if (!LYRIC_ALIGNS.includes(align)) return;
    lyricAlign = align;
    applyLyricAlign();
    if (typeof window.syncIslandControls === 'function') window.syncIslandControls();
  };

  window.toggleIslandAddProfile = (e) => {
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
    const row = document.getElementById('island-inline-add-row');
    const inp = document.getElementById('island-input-new-profile');
    if (!row) return;
    row.hidden = !row.hidden;
    if (!row.hidden && inp) {
      inp.value = '';
      setTimeout(() => inp.focus(), 40);
    }
  };

  window.onIslandAddProfileKeyDown = (e) => {
    if (!e) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      window.submitIslandAddProfile(e);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      const row = document.getElementById('island-inline-add-row');
      if (row) row.hidden = true;
    }
  };

  window.submitIslandAddProfile = (e) => {
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
    const inp = document.getElementById('island-input-new-profile');
    const row = document.getElementById('island-inline-add-row');
    const name = inp ? inp.value.trim() : '';
    if (!name) return;
    if (window.ProfileManager && typeof window.ProfileManager.createProfile === 'function') {
      window.ProfileManager.createProfile(name);
    }
    if (inp) inp.value = '';
    if (row) row.hidden = true;
  };

  window.syncIslandControls = () => {
    const defPill = document.getElementById('island-pill-default');
    const defState = document.getElementById('island-pill-default-state');
    if (defPill) defPill.classList.toggle('active', !!useDefaultLatency);
    if (defState) defState.textContent = useDefaultLatency ? 'On' : 'Off';

    const autoPill = document.getElementById('island-pill-auto');
    const autoState = document.getElementById('island-pill-auto-state');
    if (autoPill) autoPill.classList.toggle('active', autoLatency === 'on');
    if (autoState) {
      autoState.textContent = autoLatency !== 'on'
        ? 'Off'
        : (lastAutoLatencyMs ? `${lastAutoLatencyMs > 0 ? '+' : ''}${lastAutoLatencyMs}` : 'On');
    }

    const sbDef = document.getElementById('sidebar-btn-default-latency');
    if (sbDef) {
      sbDef.classList.toggle('active', !!useDefaultLatency);
      sbDef.dataset.tooltip = useDefaultLatency
        ? 'Default offset: On — fixed fallback for fresh tracks'
        : 'Default offset: Off — fresh tracks start at 0ms';
    }
    const sbAuto = document.getElementById('sidebar-btn-auto-latency');
    if (sbAuto) {
      sbAuto.classList.toggle('active', autoLatency === 'on');
      const learned = (autoLatency === 'on' && lastAutoLatencyMs)
        ? ` (${lastAutoLatencyMs > 0 ? '+' : ''}${lastAutoLatencyMs}ms learned)`
        : '';
      sbAuto.dataset.tooltip = autoLatency === 'on'
        ? `Auto sync: On${learned} — learns player timing error`
        : 'Auto sync: Off — click to learn player timing error';
    }

    const syncFancy = (el, val) => {
      if (!el) return;
      if (parseFloat(el.value) !== parseFloat(val)) el.value = val;
      const mn = parseFloat(el.min), mx = parseFloat(el.max);
      if (typeof el._fancySync === 'function' && mx > mn) {
        el._fancySync((parseFloat(val) - mn) / (mx - mn));
      }
    };

    const tSlider = document.getElementById('island-slider-typescale');
    syncFancy(tSlider, lyricFontSize);
    const tBadge = document.getElementById('island-badge-typescale');
    if (tBadge) tBadge.textContent = `${lyricFontSize}px`;

    document.querySelectorAll('[data-island-align]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.islandAlign === lyricAlign);
    });

    const transBtn = document.getElementById('sb-toggle-trans');
    const transState = document.getElementById('island-trans-state');
    if (transBtn) transBtn.classList.toggle('active', !!showSecondary);
    if (transState) transState.textContent = showSecondary ? 'On' : 'Off';

    const lsBtn = document.getElementById('island-btn-linesync');
    const lsState = document.getElementById('island-linesync-state');
    if (lsBtn) lsBtn.classList.toggle('active', lineSyncMode !== 'off');
    if (lsState) lsState.textContent = lineSyncMode.charAt(0).toUpperCase() + lineSyncMode.slice(1);

    const blurS = document.getElementById('island-slider-bg-blur');
    const blurB = document.getElementById('island-badge-bg-blur');
    if (typeof sliderBgBlur !== 'undefined') syncFancy(blurS, sliderBgBlur);
    if (blurB && typeof sliderBgBlur !== 'undefined') blurB.textContent = `${sliderBgBlur}px`;

    const beatS = document.getElementById('island-slider-beat');
    const beatB = document.getElementById('island-badge-beat');
    if (typeof sliderBeat !== 'undefined') syncFancy(beatS, sliderBeat);
    if (beatB && typeof sliderBeat !== 'undefined') beatB.textContent = sliderBeat === 0 ? 'Off' : `${sliderBeat}%`;

    const dimS = document.getElementById('island-slider-bg-dim');
    const dimB = document.getElementById('island-badge-bg-dim');
    if (typeof sliderBgDim !== 'undefined') syncFancy(dimS, sliderBgDim);
    if (dimB && typeof sliderBgDim !== 'undefined') dimB.textContent = `${sliderBgDim}%`;

    const motionBtn = document.getElementById('island-btn-motion');
    const motionState = document.getElementById('island-motion-state');
    if (motionBtn) motionBtn.classList.toggle('active', !reducedMotion);
    if (motionState) motionState.textContent = reducedMotion ? 'Reduced' : 'Full';

    const onTopBtn = document.getElementById('sb-toggle-ontop');
    const onTopState = document.getElementById('island-ontop-state');
    if (onTopBtn) onTopBtn.classList.toggle('active', !!alwaysOnTop);
    if (onTopState) onTopState.textContent = alwaysOnTop ? 'On' : 'Off';

    const ctBtn = document.getElementById('island-btn-clickthrough');
    const ctState = document.getElementById('island-clickthrough-state');
    if (ctBtn) ctBtn.classList.toggle('active', !!clickThrough);
    if (ctState) ctState.textContent = clickThrough ? 'On' : 'Off';

    const opState = document.getElementById('island-opacity-state');
    if (opState) opState.textContent = OPACITY_LABELS[opacityIndex] || 'Off';

    const hfState = document.getElementById('island-hover-fade-state');
    if (hfState) hfState.textContent = HOVER_FADE_LABELS[hoverFade] || 'Off';

    const cardOn = Settings.get('showTrackCard', '1') !== '0';
    const cardVisBtn = document.getElementById('island-btn-card-vis');
    const cardVisState = document.getElementById('island-card-vis-state');
    if (cardVisBtn) cardVisBtn.classList.toggle('active', cardOn);
    if (cardVisState) cardVisState.textContent = cardOn ? 'Shown' : 'Hidden';

    const cardPosState = document.getElementById('island-card-pos-state');
    if (cardPosState) cardPosState.textContent = cardPosition === 'center' ? 'Center' : 'Left';

    const layoutBtn = document.getElementById('sb-toggle-layout');
    const layoutState = document.getElementById('island-layout-state');
    if (layoutBtn) layoutBtn.classList.toggle('active', layoutMode === 'split');
    if (layoutState) layoutState.textContent = layoutMode === 'compact' ? 'Compact' : 'Split';

    const fsBtn = document.getElementById('sb-toggle-fs');
    const fsState = document.getElementById('island-fs-state');
    if (fsBtn) fsBtn.classList.toggle('active', !!isFullscreen);
    if (fsState) fsState.textContent = isFullscreen ? 'On' : 'Off';
  };

  // Wire live wing range sliders
  const bindIslandSlider = (id, onInput, onChange) => {
    const el = document.getElementById(id);
    if (!el || typeof el.addEventListener !== 'function') return;
    el.addEventListener('input', () => onInput(el.value));
    if (onChange) el.addEventListener('change', () => onChange(el.value));
  };
  bindIslandSlider('island-slider-typescale', (v) => onTypeScaleInput(v));
  bindIslandSlider('island-slider-bg-blur', (v) => onVisualSliderInput('bg-blur', v), (v) => onVisualSliderChange('bg-blur', v));
  bindIslandSlider('island-slider-beat', (v) => onVisualSliderInput('beat', v), (v) => onVisualSliderChange('beat', v));
  bindIslandSlider('island-slider-bg-dim', (v) => onVisualSliderInput('bg-dim', v), (v) => onVisualSliderChange('bg-dim', v));

  applyIslandTabUI(window.islandTab);
  applyIslandExpandedUI(window.islandExpanded);

  const updateTip = (target, immediateShow = false) => {
    if (!tipEl || !target) return;
    const tipText = target.dataset.tooltip || '';
    if (!tipText) {
      hideTip();
      return;
    }
    const rect = target.getBoundingClientRect();
    const railRect = rail.getBoundingClientRect();
    if (rect.bottom < railRect.top || rect.top > railRect.bottom || rect.left > window.innerWidth || rect.right < 0) {
      hideTip();
      return;
    }
    const targetY = rect.top + rect.height / 2;
    tipEl.textContent = tipText;
    tipEl.style.right = `${window.innerWidth - rect.left + 12}px`;
    if (!tipHasPos || (!tipIsOpen && islandSprings.tipAlpha.x < 0.04)) {
      islandSprings.tipY.x = targetY;
      islandSprings.tipY.v = 0;
      tipHasPos = true;
    }
    islandSprings.tipY.target = targetY;
    if (immediateShow || tipIsOpen) {
      tipIsOpen = true;
      tipEl.classList.add('visible');
      islandSprings.tipAlpha.target = 1;
      kickIslandPhysics();
    }
  };

  const scheduleTip = (target) => {
    clearTimeout(tipDelayTimer);
    tipDelayTimer = null;
    if (!target || !target.dataset.tooltip) {
      hideTip();
      return;
    }
    // Already visible? Glide smoothly with zero delay.
    if (tipIsOpen || islandSprings.tipAlpha.x > 0.15) {
      updateTip(target, true);
      return;
    }
    // First hover? Wait for gentle hover-intent before revealing so it never pops abruptly.
    tipDelayTimer = setTimeout(() => {
      tipDelayTimer = null;
      if (window._activeSidebarTipTarget === target) {
        updateTip(target, true);
      }
    }, 240);
  };

  const hideTip = () => {
    clearTimeout(tipDelayTimer);
    tipDelayTimer = null;
    window._activeSidebarTipTarget = null;
    tipIsOpen = false;
    islandSprings.tipAlpha.target = 0;
    if (tipEl) tipEl.classList.remove('visible');
    kickIslandPhysics();
  };

  window.updateSidebarFloatingTip = () => {
    if (window._activeSidebarTipTarget && tipIsOpen) updateTip(window._activeSidebarTipTarget, true);
  };

  rail.addEventListener('mouseover', (e) => {
    const target = e.target.closest('[data-tooltip]');
    if (!target || !rail.contains(target) || !target.dataset.tooltip) return;
    window._activeSidebarTipTarget = target;
    scheduleTip(target);
  });

  rail.addEventListener('mouseout', (e) => {
    const target = e.target.closest('[data-tooltip]');
    if (target && target === window._activeSidebarTipTarget) {
      if (e.relatedTarget && target.contains(e.relatedTarget)) return;
      hideTip();
    }
  });

  rail.addEventListener('focusin', (e) => {
    const target = e.target.closest('[data-tooltip]');
    if (!target || !rail.contains(target) || !target.dataset.tooltip) return;
    window._activeSidebarTipTarget = target;
    scheduleTip(target);
  });

  rail.addEventListener('focusout', (e) => {
    const target = e.target.closest('[data-tooltip]');
    if (target && target === window._activeSidebarTipTarget) hideTip();
  });

  const innerScrollEl = rail.querySelector('.sidebar-inner') || rail;
  innerScrollEl.addEventListener('scroll', () => {
    if (window._activeSidebarTipTarget) updateTip(window._activeSidebarTipTarget);
  }, { passive: true });
  rail.addEventListener('scroll', () => {
    if (window._activeSidebarTipTarget) updateTip(window._activeSidebarTipTarget);
  }, { capture: true, passive: true });

  const SIDEBAR_MIN_WIDTH = 340;
  const SIDEBAR_MIN_HEIGHT = 400;

  const isWindowTooSmallForSidebar = () => (
    window.innerWidth < SIDEBAR_MIN_WIDTH || window.innerHeight < SIDEBAR_MIN_HEIGHT
  );

  const isInWindowControlsZone = (e) => {
    if (!e) return false;
    // Hard top-right fallback so hovering near minimize/close never triggers the rail
    if (e.clientY <= 64 && e.clientX >= (window.innerWidth - 110)) return true;
    const ctrls = document.querySelector('#app-header .window-controls, .window-controls');
    if (ctrls && typeof ctrls.getBoundingClientRect === 'function') {
      const r = ctrls.getBoundingClientRect();
      if (r && r.width > 0 && r.height > 0) {
        const padX = 28;
        const padY = 20;
        if (
          e.clientX >= (r.left - padX) &&
          e.clientX <= (r.right + padX) &&
          e.clientY >= (r.top - padY) &&
          e.clientY <= (r.bottom + padY)
        ) {
          return true;
        }
      }
    }
    return false;
  };

  const syncSidebarSizeGuard = () => {
    const tooSmall = isWindowTooSmallForSidebar();
    document.body.classList.toggle('sidebar-disabled-small', tooSmall);
    if (tooSmall) {
      clearTimeout(revealTimer);
      revealTimer = null;
      clearTimeout(hideTimer);
      hideTimer = null;
      hideTip();
      document.body.classList.remove('latency-rail-hot');
      islandSprings.reveal.target = 0;
      kickIslandPhysics();
    }
    return tooSmall;
  };

  syncSidebarSizeGuard();
  window.addEventListener('resize', syncSidebarSizeGuard, { passive: true });

  const reveal = () => {
    if (Settings.get('showQuickControls', '1') === '0') return;
    if (isWindowTooSmallForSidebar()) return;
    clearTimeout(hideTimer);
    hideTimer = null;
    clearTimeout(revealTimer);
    revealTimer = null;
    document.body.classList.add('latency-rail-hot');
    islandSprings.reveal.target = 1;
    kickIslandPhysics();
    if (window.ProfileManager && typeof window.ProfileManager.renderSidebar === 'function') {
      window.ProfileManager.renderSidebar();
    }
  };

  const conceal = () => {
    clearTimeout(revealTimer);
    revealTimer = null;
    hideTip();
    const qpPopup = document.getElementById('quick-profile-popup');
    const islandInp = document.getElementById('island-input-new-profile');
    const typingInIsland = islandInp && document.activeElement === islandInp;
    if (window.sidebarPinned || isDraggingSlider || isHoldingStep || typingInIsland || (qpPopup && !qpPopup.hidden)) return;
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      const pop = document.getElementById('quick-profile-popup');
      const inp = document.getElementById('island-input-new-profile');
      const typing = inp && document.activeElement === inp;
      if (window.sidebarPinned || isDraggingSlider || isHoldingStep || typing || (pop && !pop.hidden)) return;
      document.body.classList.remove('latency-rail-hot');
      islandSprings.reveal.target = 0;
      kickIslandPhysics();
      hideTimer = null;
    }, 280);
  };

  // Trigger if cursor is within 12px of the actual right window border and vertically near the bar (+/- 20px)
  const pointerAtEdge = (e) => {
    if (!e || miniMode || document.body.classList.contains('resizing') || document.body.classList.contains('settings-open')) return false;
    if (Settings.get('showQuickControls', '1') === '0') return false;
    if (isWindowTooSmallForSidebar() || isInWindowControlsZone(e)) return false;
    const atEdgeX = e.clientX >= (window.innerWidth - 12);
    if (!atEdgeX) return false;

    const rect = rail ? rail.getBoundingClientRect() : null;
    const pad = 20;
    const topBound = Math.max(64, (rect && rect.height > 0) ? (rect.top - pad) : (window.innerHeight * 0.5 - 160));
    const bottomBound = Math.min(window.innerHeight - 22, (rect && rect.height > 0) ? (rect.bottom + pad) : (window.innerHeight * 0.5 + 160));
    return e.clientY >= topBound && e.clientY <= bottomBound;
  };
  window._pointerAtEdge = pointerAtEdge;

  // Active hover region when the bar is popped open: includes the margin gap between rail and window edge
  const isNearRail = (e) => {
    if (!e || Settings.get('showQuickControls', '1') === '0' || isWindowTooSmallForSidebar()) return false;
    const rect = rail ? rail.getBoundingClientRect() : null;
    const pad = 20;
    const topBound = Math.max(64, (rect && rect.height > 0) ? (rect.top - pad) : (window.innerHeight * 0.5 - 160));
    const bottomBound = Math.min(window.innerHeight - 22, (rect && rect.height > 0) ? (rect.bottom + pad) : (window.innerHeight * 0.5 + 160));
    
    // The spine is 56px wide at right: 14px; when expanded, include the 256px wing too.
    const fallbackWidth = window.islandExpanded ? 350 : 92;
    const leftBound = (rect && rect.left > 0) ? Math.min(rect.left - pad, window.innerWidth - fallbackWidth) : (window.innerWidth - fallbackWidth);
    return e.clientX >= leftBound && e.clientY >= topBound && e.clientY <= bottomBound;
  };

  window.addEventListener('mousemove', (e) => {
    if (isWindowTooSmallForSidebar()) {
      if (revealTimer) {
        clearTimeout(revealTimer);
        revealTimer = null;
      }
      return;
    }
    const isOpen = document.body.classList.contains('latency-rail-hot');
    const isHoveringRail = rail && typeof rail.matches === 'function' ? rail.matches(':hover') : false;
    if (isOpen) {
      if (isHoveringRail || isNearRail(e) || pointerAtEdge(e) || isDraggingSlider || isHoldingStep) {
        clearTimeout(hideTimer);
        hideTimer = null;
      } else {
        conceal();
      }
    } else {
      if (isInWindowControlsZone(e)) {
        if (revealTimer) {
          clearTimeout(revealTimer);
          revealTimer = null;
        }
        return;
      }
      if (pointerAtEdge(e)) {
        if (!revealTimer) {
          revealTimer = setTimeout(reveal, 60);
        }
      } else {
        if (revealTimer) {
          clearTimeout(revealTimer);
          revealTimer = null;
        }
      }
    }
  }, { passive: true });

  rail.addEventListener('mouseenter', reveal);
  rail.addEventListener('mouseleave', (e) => {
    if (window.sidebarPinned || isDraggingSlider || isHoldingStep) return;
    if (e && (isNearRail(e) || pointerAtEdge(e))) return;
    conceal();
  });

  document.addEventListener('mouseleave', () => {
    if (!window.sidebarPinned && !isDraggingSlider && !isHoldingStep) {
      conceal();
    }
  });

  window.addEventListener('blur', () => {
    if (isDraggingSlider) {
      isDraggingSlider = false;
      const sl = document.getElementById('latency-slider');
      if (sl) sl.classList.remove('dragging');
    }
    if (isHoldingStep) {
      isHoldingStep = false;
    }
    hideTip();
    if (!window.sidebarPinned) {
      clearTimeout(revealTimer);
      revealTimer = null;
      document.body.classList.remove('latency-rail-hot');
      islandSprings.reveal.target = 0;
      kickIslandPhysics();
    }
  });

  window.revealSidebar = reveal;
  window.concealSidebar = () => {
    window.sidebarPinned = false;
    rail.classList.remove('pinned');
    const btn = document.getElementById('sidebar-btn-pin');
    if (btn) btn.classList.remove('active');
    document.body.classList.remove('latency-rail-hot');
    islandSprings.reveal.target = 0;
    kickIslandPhysics();
    hideTip();
  };
  window.toggleSidebarPin = () => {
    if (Settings.get('showQuickControls', '1') === '0') return;
    window.sidebarPinned = !window.sidebarPinned;
    rail.classList.toggle('pinned', window.sidebarPinned);
    const btn = document.getElementById('sidebar-btn-pin');
    if (btn) btn.classList.toggle('active', window.sidebarPinned);
    if (window.sidebarPinned) {
      reveal();
      if (window.showProfileToast) window.showProfileToast('Sidebar pinned open');
    } else {
      if (window.showProfileToast) window.showProfileToast('Sidebar unpinned');
    }
    if (window.ProfileManager && typeof window.ProfileManager.renderSidebar === 'function') {
      window.ProfileManager.renderSidebar();
    }
  };

  const minus = document.getElementById('latency-rail-minus');
  const plus = document.getElementById('latency-rail-plus');
  const bindHold = (el, delta) => {
    if (!el) return;
    let repeat = null;
    let lastPointerAt = -Infinity;
    const stop = () => {
      if (repeat !== null) {
        clearTimeout(repeat);
        repeat = null;
      }
      if (isHoldingStep) {
        isHoldingStep = false;
        if (!rail.matches(':hover') && !window.sidebarPinned) {
          conceal();
        }
      }
    };
    const start = (e) => {
      if (e && e.type === 'pointerdown') {
        lastPointerAt = Date.now();
      } else if (e && e.type === 'mousedown' && (Date.now() - lastPointerAt) < 500) {
        return;
      }
      if (e && e.pointerType === 'mouse' && e.button !== 0) return;
      if (e && e.button && e.button !== 0) return;
      if (e && typeof e.preventDefault === 'function') e.preventDefault();
      if (repeat !== null) {
        clearTimeout(repeat);
        repeat = null;
      }
      isHoldingStep = true;
      window.adjustLatency(delta);
      repeat = setTimeout(function tick() {
        window.adjustLatency(delta);
        repeat = setTimeout(tick, 90);
      }, 420);
    };
    el.addEventListener('pointerdown', start);
    if (typeof window.PointerEvent === 'undefined') {
      el.addEventListener('mousedown', start);
    }
    el.addEventListener('click', (e) => {
      if (e && e.detail === 0) {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        window.adjustLatency(delta);
      }
    });
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        window.adjustLatency(delta);
      }
    });
    ['pointerup', 'pointercancel', 'pointerleave', 'mouseup', 'mouseleave'].forEach(ev => el.addEventListener(ev, stop));
    window.addEventListener('pointerup', stop);
    window.addEventListener('mouseup', stop);
    window.addEventListener('blur', stop);
  };
  bindHold(minus, -50);
  bindHold(plus, 50);
  const handleResetLatency = (e) => {
    if (e && typeof e.preventDefault === 'function') {
      e.preventDefault();
      e.stopPropagation();
    }
    if (typeof window.resetLatencyToZero === 'function') {
      window.resetLatencyToZero();
    } else if (latencyOffsetMs !== 0) {
      window.adjustLatency(-latencyOffsetMs);
    }
    const rst = document.getElementById('sidebar-btn-rst');
    if (rst) {
      rst.classList.remove('active');
      void rst.offsetWidth;
      rst.classList.add('active');
      setTimeout(() => rst.classList.remove('active'), 180);
    }
  };
  const rstBtn = document.getElementById('sidebar-btn-rst');
  if (rstBtn) rstBtn.addEventListener('click', handleResetLatency);

  // ---- Vertical sync slider (−3000..+3000 ms, zero at the middle) ----
  const slider = document.getElementById('latency-slider');
  if (!slider) return;
  const LAT_MIN = -3000, LAT_MAX = 3000;

  // Create velocity-linked specular sheen matching the Settings Sync Dock
  const vTrack = slider.querySelector ? slider.querySelector('.latency-slider-track') : null;
  let vSheen = vTrack && vTrack.querySelector ? vTrack.querySelector('.latency-slider-sheen') : null;
  if (vTrack && !vSheen && typeof document.createElement === 'function') {
    vSheen = document.createElement('div');
    vSheen.className = 'latency-slider-sheen';
    vSheen.setAttribute('aria-hidden', 'true');
    vTrack.appendChild(vSheen);
  }

  let _vSyncCur = (Math.max(LAT_MIN, Math.min(LAT_MAX, latencyOffsetMs)) - LAT_MIN) / (LAT_MAX - LAT_MIN);
  let _vSyncTarget = _vSyncCur;
  let _vSyncVel = 0;
  let _vSyncRaf = 0;
  let _vSyncLastTs = 0;
  let _prevVDetent = latencyOffsetMs === 0;

  const paintVerticalSyncBar = (frac) => {
    const h = slider.clientHeight || 98;
    if (!h) return;
    const p = Math.max(0, Math.min(1, frac));
    const thumbY = (1 - p) * h;
    const zeroY = h / 2;
    const top = Math.min(thumbY, zeroY);
    const height = Math.max(2, Math.abs(zeroY - thumbY));
    const fill = document.getElementById('latency-slider-fill');
    const thumb = document.getElementById('latency-slider-thumb');
    if (fill) {
      fill.style.top = top + 'px';
      fill.style.height = height + 'px';
    }
    if (thumb) {
      thumb.style.top = thumbY + 'px';
    }
    if (vSheen && vSheen.style) {
      const speed = Math.min(1, Math.abs(_vSyncVel) * 1.4);
      const lag = Math.max(-16, Math.min(16, _vSyncVel * 5.5));
      const stretch = 0.55 + speed * 0.8;
      vSheen.style.transform = `translate3d(0, ${(thumbY + lag).toFixed(2)}px, 0) scaleY(${stretch.toFixed(3)})`;
      vSheen.style.opacity = isDraggingSlider ? (0.14 + speed * 0.48).toFixed(3) : (speed * 0.6).toFixed(3);
    }
  };

  const vSyncTick = (ts) => {
    _vSyncRaf = 0;
    const minInterval = (typeof animFpsMode !== 'undefined' && animFpsMode > 0) ? (1000 / animFpsMode) - 1.5 : 0;
    if (minInterval > 0 && _vSyncLastTs && (ts - _vSyncLastTs) < minInterval) {
      _vSyncRaf = window.requestAnimationFrame(vSyncTick);
      return;
    }
    const dt = Math.min(0.05, _vSyncLastTs ? (ts - _vSyncLastTs) / 1000 : 0.016);
    _vSyncLastTs = ts;
    // Exact same damped-spring tuning as Settings Sync Dock
    const k = isDraggingSlider ? 420 : 250;
    const c = isDraggingSlider ? 38 : 28;
    _vSyncVel += ((_vSyncTarget - _vSyncCur) * k - _vSyncVel * c) * dt;
    _vSyncCur += _vSyncVel * dt;
    if (Math.abs(_vSyncTarget - _vSyncCur) < 0.0008 && Math.abs(_vSyncVel) < 0.005) {
      _vSyncCur = _vSyncTarget;
      _vSyncVel = 0;
      _vSyncLastTs = 0;
      paintVerticalSyncBar(_vSyncCur);
      return;
    }
    paintVerticalSyncBar(_vSyncCur);
    _vSyncRaf = window.requestAnimationFrame(vSyncTick);
  };

  const kickVerticalSyncBar = () => {
    if (!supportsRaf || prefersReducedMotion()) {
      _vSyncCur = _vSyncTarget;
      _vSyncVel = 0;
      paintVerticalSyncBar(_vSyncCur);
      return;
    }
    if (!_vSyncRaf) {
      _vSyncLastTs = 0;
      _vSyncRaf = window.requestAnimationFrame(vSyncTick);
    }
  };

  window.renderLatencySlider = function() {
    const clampedLat = Math.max(LAT_MIN, Math.min(LAT_MAX, latencyOffsetMs));
    const txt = `${clampedLat > 0 ? '+' : ''}${clampedLat}ms`;
    const isZero = clampedLat === 0;
    const valEl = document.getElementById('latency-rail-value');
    if (valEl) {
      valEl.textContent = txt;
    }
    const compactEl = document.getElementById('island-sync-readout');
    if (compactEl) {
      const nextCompact = formatIslandSync(clampedLat);
      const changed = compactEl.textContent !== nextCompact;
      compactEl.textContent = nextCompact;
      compactEl.classList.toggle('is-zero', isZero);
      compactEl.classList.toggle('is-positive', clampedLat > 0);
      compactEl.classList.toggle('is-negative', clampedLat < 0);
      compactEl.title = isZero ? 'Synced (0ms)' : `${txt} — click to reset to 0ms`;
      if (changed && !isDraggingSlider) pulseIslandReadout();
    }
    const rstBtnEl = document.getElementById('sidebar-btn-rst');
    if (rstBtnEl) {
      rstBtnEl.classList.toggle('is-zero', isZero);
      rstBtnEl.classList.toggle('is-nonzero', !isZero);
    }
    const zeroChip = document.getElementById('island-btn-sync-zero');
    if (zeroChip) {
      zeroChip.classList.toggle('is-nonzero', !isZero);
      zeroChip.textContent = isZero ? '0ms' : txt;
    }
    const footSync = document.getElementById('island-foot-sync');
    if (footSync) {
      footSync.textContent = isZero ? 'Synced' : txt;
    }
    if (isZero && !_prevVDetent && !prefersReducedMotion()) {
      slider.classList.remove('is-detent-wave');
      void slider.offsetWidth;
      slider.classList.add('is-detent-wave');
      clearTimeout(slider._waveTimer);
      slider._waveTimer = setTimeout(() => slider.classList.remove('is-detent-wave'), 560);
    }
    _prevVDetent = isZero;

    _vSyncTarget = (clampedLat - LAT_MIN) / (LAT_MAX - LAT_MIN); // 0 at -3000ms, 0.5 at 0ms, 1 at +3000ms
    kickVerticalSyncBar();
    slider.classList.toggle('zero', Math.abs(clampedLat) < 25);
    slider.classList.toggle('is-negative', clampedLat < -25);
    slider.setAttribute('aria-valuenow', clampedLat);
    slider.setAttribute('aria-valuetext', txt);
  };

  const setFromEvent = (e) => {
    const rect = slider.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, 1 - (e.clientY - rect.top) / Math.max(1, rect.height)));
    let rawTarget = LAT_MIN + frac * (LAT_MAX - LAT_MIN);
    let target = Math.round(rawTarget / 10) * 10;
    // Silky magnetic snap at 0ms within +/-35ms
    if (Math.abs(target) <= 35) target = 0;
    const clamped = Math.max(LAT_MIN, Math.min(LAT_MAX, target));
    if (clamped !== latencyOffsetMs) {
      window.adjustLatency(clamped - latencyOffsetMs);
    }
  };

  const onDragMove = (e) => {
    if (!isDraggingSlider) return;
    e.preventDefault();
    setFromEvent(e);
  };
  const onDragEnd = (e) => {
    if (!isDraggingSlider) return;
    isDraggingSlider = false;
    slider.classList.remove('dragging');
    if (e && e.pointerId !== undefined && slider.releasePointerCapture) {
      try { slider.releasePointerCapture(e.pointerId); } catch (_) {}
    }
    window.removeEventListener('pointermove', onDragMove);
    window.removeEventListener('pointerup', onDragEnd);
    window.removeEventListener('pointercancel', onDragEnd);
    window.removeEventListener('mousemove', onDragMove);
    window.removeEventListener('mouseup', onDragEnd);
    slider.removeEventListener('pointermove', onDragMove);
    slider.removeEventListener('pointerup', onDragEnd);
    slider.removeEventListener('pointercancel', onDragEnd);
    slider.removeEventListener('lostpointercapture', onDragEnd);
    updateLatencyUI();
    if (!rail.matches(':hover') && !pointerAtEdge(e) && !window.sidebarPinned) {
      conceal();
    }
  };
  const onDragStart = (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.button && e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    isDraggingSlider = true;
    slider.classList.add('dragging');
    if (e.pointerId !== undefined && slider.setPointerCapture) {
      try { slider.setPointerCapture(e.pointerId); } catch (_) {}
    }
    setFromEvent(e);
    window.addEventListener('pointermove', onDragMove);
    window.addEventListener('pointerup', onDragEnd);
    window.addEventListener('pointercancel', onDragEnd);
    window.addEventListener('mousemove', onDragMove);
    window.addEventListener('mouseup', onDragEnd);
    slider.addEventListener('pointermove', onDragMove);
    slider.addEventListener('pointerup', onDragEnd);
    slider.addEventListener('pointercancel', onDragEnd);
    slider.addEventListener('lostpointercapture', onDragEnd);
  };
  slider.addEventListener('pointerdown', onDragStart);
  slider.addEventListener('mousedown', onDragStart);
  const sliderCol = slider.closest('.sidebar-sync-slider-col');
  if (sliderCol) {
    sliderCol.addEventListener('pointerdown', onDragStart);
    sliderCol.addEventListener('mousedown', onDragStart);
  }

  slider.addEventListener('wheel', (e) => {
    e.preventDefault();
    const delta = e.deltaY < 0 ? 50 : -50;
    window.adjustLatency(delta);
  }, { passive: false });

  slider.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowUp' || e.key === 'ArrowRight') {
      e.preventDefault();
      window.adjustLatency(50);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') {
      e.preventDefault();
      window.adjustLatency(-50);
    } else if (e.key === 'PageUp') {
      e.preventDefault();
      window.adjustLatency(200);
    } else if (e.key === 'PageDown') {
      e.preventDefault();
      window.adjustLatency(-200);
    } else if (e.key === 'Home' || e.key === 'End' || e.key === '0') {
      e.preventDefault();
      handleResetLatency(e);
    }
  });

  slider.addEventListener('dblclick', handleResetLatency);
  const valEl = document.getElementById('latency-rail-value');
  if (valEl) {
    valEl.addEventListener('dblclick', handleResetLatency);
    valEl.style.cursor = 'pointer';
    valEl.title = 'Double-click to reset sync to 0ms';
  }

  window.renderLatencySlider();
  paintIslandPhysics();
  window.addEventListener('resize', () => {
    window.renderLatencySlider();
    paintIslandPhysics();
    if (typeof window.updateSidebarFloatingTip === 'function') {
      window.updateSidebarFloatingTip();
    }
  });
}
initLatencyRail();

function initModalLatencyFader() {
  const fader = document.getElementById('modal-latency-fader');
  const track = document.getElementById('modal-fader-track');
  const knob = document.getElementById('modal-fader-knob');
  const fill = document.getElementById('modal-fader-fill');
  const channel = document.getElementById('sp-latency-channel');
  if (!fader || !track || !knob) return;

  const LAT_MIN = -3000, LAT_MAX = 3000;
  let isDragging = false;

  const isFaderHorizontal = () => true;

  const syncDockInput = document.getElementById('sync-dock-input');
  if (syncDockInput && !syncDockInput.dataset.bound) {
    syncDockInput.dataset.bound = '1';
    const commitDockInput = () => {
      const raw = syncDockInput.value.trim().replace(/ms$/i, '');
      const parsed = Number(raw);
      if (raw === '' || Number.isNaN(parsed) || !Number.isFinite(parsed)) {
        syncDockInput.value = String(latencyOffsetMs);
        flashOptionFeedback(channel || syncDockInput, 'damage');
        return;
      }
      const clamped = Math.max(LAT_MIN, Math.min(LAT_MAX, Math.round(parsed)));
      if (clamped !== parsed) {
        flashOptionFeedback(channel || syncDockInput, 'damage');
      } else {
        flashOptionFeedback(channel || syncDockInput, 'heal');
      }
      if (clamped !== latencyOffsetMs) window.adjustLatency(clamped - latencyOffsetMs);
      syncDockInput.value = String(clamped);
    };
    syncDockInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        commitDockInput();
        syncDockInput.blur();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        syncDockInput.value = String(latencyOffsetMs);
        syncDockInput.blur();
      }
    });
    syncDockInput.addEventListener('blur', () => {
      if (syncDockInput.dataset.dirty === '1') {
        syncDockInput.dataset.dirty = '';
        commitDockInput();
      } else {
        syncDockInput.value = String(latencyOffsetMs);
      }
    });
    syncDockInput.addEventListener('input', () => { syncDockInput.dataset.dirty = '1'; });
    syncDockInput.addEventListener('focus', () => { syncDockInput.select(); });
  }

  // Create velocity-linked specular sheen on the Sync Dock track
  let syncSheen = track.querySelector('.sp-fader-sheen');
  if (!syncSheen) {
    syncSheen = document.createElement('div');
    syncSheen.className = 'sp-fader-sheen';
    syncSheen.setAttribute('aria-hidden', 'true');
    track.appendChild(syncSheen);
  }

  let _syncCur = (Math.max(LAT_MIN, Math.min(LAT_MAX, latencyOffsetMs)) - LAT_MIN) / (LAT_MAX - LAT_MIN);
  let _syncTarget = _syncCur;
  let _syncVel = 0;
  let _syncRaf = 0;
  let _syncLastTs = 0;

  const paintSyncBar = (frac) => {
    const w = track.clientWidth || 240;
    const p = Math.max(0, Math.min(1, frac));
    const px = p * w;
    if (fill) {
      const startFrac = Math.min(p, 0.5);
      const spanFrac = Math.max(0, Math.abs(p - 0.5));
      fill.style.transform = `translate3d(${(startFrac * 100).toFixed(3)}%, 0, 0) scaleX(${spanFrac.toFixed(4)})`;
    }
    if (knob) {
      const scale = isDragging ? 1.2 : 1;
      knob.style.transform = `translate3d(${px.toFixed(2)}px, -50%, 0) scale(${scale})`;
    }
    if (syncSheen) {
      const speed = Math.min(1, Math.abs(_syncVel) * 1.4);
      const lag = Math.max(-16, Math.min(16, -_syncVel * 5.5));
      const stretch = 0.55 + speed * 0.8;
      syncSheen.style.transform = `translate3d(${(px + lag).toFixed(2)}px, 0, 0) scaleX(${stretch.toFixed(3)})`;
      syncSheen.style.opacity = isDragging ? (0.14 + speed * 0.48).toFixed(3) : (speed * 0.6).toFixed(3);
    }
  };

  const syncTick = (ts) => {
    _syncRaf = 0;
    const minInterval = animFpsMode > 0 ? (1000 / animFpsMode) - 1.5 : 0;
    if (minInterval > 0 && _syncLastTs && (ts - _syncLastTs) < minInterval) {
      _syncRaf = requestAnimationFrame(syncTick);
      return;
    }
    const dt = Math.min(0.05, _syncLastTs ? (ts - _syncLastTs) / 1000 : 0.016);
    _syncLastTs = ts;
    const k = isDragging ? 420 : 250;
    const c = isDragging ? 38 : 28;
    _syncVel += ((_syncTarget - _syncCur) * k - _syncVel * c) * dt;
    _syncCur += _syncVel * dt;
    if (Math.abs(_syncTarget - _syncCur) < 0.0008 && Math.abs(_syncVel) < 0.005) {
      _syncCur = _syncTarget;
      _syncVel = 0;
      _syncLastTs = 0;
      paintSyncBar(_syncCur);
      return;
    }
    paintSyncBar(_syncCur);
    _syncRaf = requestAnimationFrame(syncTick);
  };

  const kickSyncBar = () => {
    if (document.documentElement.classList.contains('reduce-motion')) {
      _syncCur = _syncTarget; _syncVel = 0;
      paintSyncBar(_syncCur);
      return;
    }
    if (!_syncRaf) _syncRaf = requestAnimationFrame(syncTick);
  };

  let _prevDetent = latencyOffsetMs === 0;
  window.renderModalLatencyFader = function() {
    const clampedLat = Math.max(LAT_MIN, Math.min(LAT_MAX, latencyOffsetMs));
    const frac = (clampedLat - LAT_MIN) / (LAT_MAX - LAT_MIN); // 0 at -3000, 0.5 at 0, 1 at +3000
    const isDetent = Math.abs(clampedLat) === 0;

    fader.setAttribute('aria-valuenow', clampedLat);
    fader.setAttribute('aria-valuetext', `${clampedLat > 0 ? '+' : ''}${clampedLat}ms`);
    fader.classList.toggle('detent-zero', isDetent);
    if (channel) {
      channel.classList.toggle('detent-zero', isDetent);
      channel.classList.toggle('is-positive', clampedLat > 0);
      channel.classList.toggle('is-negative', clampedLat < 0);
    }
    if (isDetent && !_prevDetent && track) {
      track.classList.remove('is-detent-wave');
      void track.offsetWidth;
      track.classList.add('is-detent-wave');
      clearTimeout(track._waveTimer);
      track._waveTimer = setTimeout(() => track.classList.remove('is-detent-wave'), 560);
    }
    _prevDetent = isDetent;

    const displayTag = document.getElementById('latency-display');
    if (displayTag) displayTag.textContent = `${clampedLat > 0 ? '+' : ''}${clampedLat}ms`;
    if (syncDockInput && document.activeElement !== syncDockInput) {
      syncDockInput.value = clampedLat > 0 ? `+${clampedLat}` : String(clampedLat);
    }

    const detentTag = document.getElementById('sp-detent-indicator');
    if (detentTag) {
      detentTag.classList.toggle('active', isDetent);
      const txt = detentTag.querySelector('.sp-detent-text');
      if (txt) txt.textContent = isDetent ? '0ms DETENT' : (clampedLat > 0 ? `+${clampedLat}ms` : `${clampedLat}ms`);
    }

    _syncTarget = frac;
    kickSyncBar();
  };

  if (window.ResizeObserver) {
    new ResizeObserver(() => paintSyncBar(_syncCur)).observe(track);
  }

  const setFromPointer = (e) => {
    const isHorizontal = isFaderHorizontal();
    const rect = track.getBoundingClientRect();
    let frac = 0.5;
    if (isHorizontal) {
      frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    } else {
      frac = Math.max(0, Math.min(1, 1 - (e.clientY - rect.top) / Math.max(1, rect.height)));
    }
    const rawTarget = LAT_MIN + frac * (LAT_MAX - LAT_MIN);
    let target = Math.round(rawTarget / 10) * 10;
    // Magnetic center detent snap near 0ms
    if (Math.abs(target) <= 35) {
      target = 0;
      knob.classList.add('snapping');
      if (fill) fill.classList.add('snapping');
    } else {
      knob.classList.remove('snapping');
      if (fill) fill.classList.remove('snapping');
    }
    const clamped = Math.max(LAT_MIN, Math.min(LAT_MAX, target));
    if (clamped !== latencyOffsetMs) {
      window.adjustLatency(clamped - latencyOffsetMs);
    }
  };

  const onPointerMove = (e) => {
    if (!isDragging) return;
    e.preventDefault();
    setFromPointer(e);
  };

  const onPointerEnd = (e) => {
    if (!isDragging) return;
    isDragging = false;
    fader.classList.remove('dragging');
    knob.classList.remove('snapping');
    if (fill) fill.classList.remove('snapping');
    if (e && e.pointerId !== undefined) {
      try { fader.releasePointerCapture(e.pointerId); } catch (_) {}
    }
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerEnd);
    window.removeEventListener('pointercancel', onPointerEnd);
    window.removeEventListener('mousemove', onPointerMove);
    window.removeEventListener('mouseup', onPointerEnd);
    updateLatencyUI();
  };

  const onPointerStart = (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.button && e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    try { fader.focus({ preventScroll: true }); } catch (_) {}
    isDragging = true;
    fader.classList.add('dragging');
    if (e.pointerId !== undefined) {
      try { fader.setPointerCapture(e.pointerId); } catch (_) {}
    }
    setFromPointer(e);
    if (e.pointerId !== undefined) {
      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', onPointerEnd);
      window.addEventListener('pointercancel', onPointerEnd);
    } else {
      window.addEventListener('mousemove', onPointerMove);
      window.addEventListener('mouseup', onPointerEnd);
    }
  };

  if (window.PointerEvent) {
    fader.addEventListener('pointerdown', onPointerStart);
    fader.addEventListener('lostpointercapture', onPointerEnd);
  } else {
    fader.addEventListener('mousedown', onPointerStart);
  }

  fader.addEventListener('wheel', (e) => {
    e.preventDefault();
    let dir = 0;
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      dir = e.deltaX > 0 ? 1 : -1;
    } else if (e.deltaY !== 0) {
      dir = e.deltaY < 0 ? 1 : -1;
    }
    if (dir === 0) return;
    const delta = (e.shiftKey ? 10 : 50) * dir;
    window.adjustLatency(delta);
  }, { passive: false });

  fader.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 10 : 50;
    if (e.key === 'ArrowUp' || e.key === 'ArrowRight' || e.key === '+' || e.key === '=') {
      e.preventDefault();
      window.adjustLatency(step);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === '-' || e.key === '_') {
      e.preventDefault();
      window.adjustLatency(-step);
    } else if (e.key === 'PageUp') {
      e.preventDefault();
      window.adjustLatency(200);
    } else if (e.key === 'PageDown') {
      e.preventDefault();
      window.adjustLatency(-200);
    } else if (e.key === 'Home' || e.key === 'End' || e.key === '0') {
      e.preventDefault();
      resetLatencyToZero();
    }
  });

  fader.addEventListener('dblclick', (e) => {
    e.preventDefault();
    resetLatencyToZero();
  });

  const displayEl = document.getElementById('latency-display');
  if (displayEl) {
    displayEl.addEventListener('click', (e) => {
      e.preventDefault();
      resetLatencyToZero();
    });
    displayEl.addEventListener('dblclick', (e) => {
      e.preventDefault();
      resetLatencyToZero();
    });
    displayEl.style.cursor = 'pointer';
    displayEl.title = 'Click to reset to 0ms';
  }

  const detentIndicatorEl = document.getElementById('sp-detent-indicator');
  if (detentIndicatorEl) {
    detentIndicatorEl.addEventListener('click', (e) => {
      e.preventDefault();
      resetLatencyToZero();
    });
    detentIndicatorEl.style.cursor = 'pointer';
    detentIndicatorEl.title = 'Click to reset to 0ms';
  }

  window.renderModalLatencyFader();
  window.addEventListener('resize', () => {
    if (window.renderModalLatencyFader) window.renderModalLatencyFader();
  });
}
initModalLatencyFader();

// Upgrade every slider card's badge into a direct-entry editable numeric input.
function initEditableSliderValues() {
  document.querySelectorAll('.sp-slider-card').forEach((card) => {
    const slider = card.querySelector('input[type="range"]');
    const badge = card.querySelector('.sp-slider-badge');
    if (!slider || !badge || badge.dataset.editableInit === '1') return;
    badge.dataset.editableInit = '1';

    const parseUnit = (text) => {
      const m = String(text || '').trim().match(/^[+-]?\d+(?:\.\d+)?(.*)$/);
      return m ? m[1] : '';
    };
    const parseNum = (text) => {
      const m = String(text || '').trim().match(/^[+-]?\d+(?:\.\d+)?/);
      return m ? parseFloat(m[0]) : NaN;
    };

    const min = parseFloat(slider.min);
    const max = parseFloat(slider.max);
    const step = parseFloat(slider.step) || 1;
    const initialUnit = parseUnit(badge.textContent);
    const isScaledPct = initialUnit.trim() === '%' && max <= 1.0 && min >= 0;

    const wrap = document.createElement('label');
    wrap.className = 'sp-num-wrap';
    wrap.title = 'Click to type a value';

    const input = document.createElement('input');
    input.type = 'text';
    input.inputMode = 'decimal';
    input.className = 'sp-num-input';
    input.setAttribute('aria-label', (slider.getAttribute('aria-label') || 'Value') + ' numeric input');

    const unitSpan = document.createElement('span');
    unitSpan.className = 'sp-num-unit';
    unitSpan.textContent = initialUnit;

    const syncRangeFill = () => {
      const val = parseFloat(slider.value);
      const pct = (!Number.isNaN(val) && max > min) ? ((val - min) / (max - min)) * 100 : 0;
      const clampedPct = Math.max(0, Math.min(100, pct));
      slider.style.setProperty('--range-pct', `${clampedPct}%`);
      if (slider._fancySync) slider._fancySync(clampedPct / 100);
    };

    const syncFromBadge = () => {
      syncRangeFill();
      if (document.activeElement === input) return;
      const txt = badge.textContent.trim();
      const num = parseNum(txt);
      if (txt.toLowerCase() === 'off') {
        input.value = '0';
        unitSpan.textContent = initialUnit;
      } else if (!Number.isNaN(num)) {
        input.value = String(num);
        const u = parseUnit(txt);
        if (u) unitSpan.textContent = u;
      } else {
        input.value = txt;
      }
    };
    slider.addEventListener('input', syncRangeFill);
    slider.addEventListener('change', syncRangeFill);
    syncFromBadge();

    badge.classList.add('sr-only');
    wrap.appendChild(input);
    wrap.appendChild(unitSpan);
    badge.parentNode.insertBefore(wrap, badge.nextSibling);

    const observer = new MutationObserver(syncFromBadge);
    observer.observe(badge, { childList: true, characterData: true, subtree: true });

    const commit = () => {
      const raw = input.value.trim();
      const parsed = Number(raw);
      if (raw === '' || Number.isNaN(parsed) || !Number.isFinite(parsed)) {
        syncFromBadge();
        flashOptionFeedback(card, 'damage');
        return;
      }
      let targetSliderVal = isScaledPct ? parsed / 100 : parsed;
      const outOfRange = targetSliderVal < min || targetSliderVal > max;
      targetSliderVal = Math.max(min, Math.min(max, targetSliderVal));
      // Snap cleanly to step precision
      const decimals = (String(step).split('.')[1] || '').length;
      targetSliderVal = Number((Math.round(targetSliderVal / step) * step).toFixed(decimals));

      slider.value = String(targetSliderVal);
      slider.dispatchEvent(new Event('input', { bubbles: true }));
      slider.dispatchEvent(new Event('change', { bubbles: true }));
      syncFromBadge();
      flashOptionFeedback(card, outOfRange ? 'damage' : 'heal');
    };

    input.addEventListener('focus', () => input.select());
    input.addEventListener('input', () => { input.dataset.dirty = '1'; });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        input.dataset.dirty = '';
        commit();
        input.blur();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        input.dataset.dirty = '';
        syncFromBadge();
        input.blur();
      }
    });
    input.addEventListener('blur', () => {
      if (input.dataset.dirty === '1') {
        input.dataset.dirty = '';
        commit();
      } else {
        syncFromBadge();
      }
    });
  });
}
initEditableSliderValues();

// Singular damped-spring row indicator per Settings section (.sp-group)
function initSettingsGroupIndicators() {
  const ROW_SEL = '.qp-row, .sp-slider-card, .font-dd-row, .source-mapping-row';
  const bindGroup = (group) => {
    if (!group || group.dataset.indicatorBound === '1') return;
    group.dataset.indicatorBound = '1';

    const ind = document.createElement('div');
    ind.className = 'sp-group-indicator';
    ind.setAttribute('aria-hidden', 'true');
    group.appendChild(ind);

    let y = 0, h = 24, w = 4, sx = 0.25;
    let vy = 0, vh = 0, vw = 0, vsx = 0;
    let ty = 0, th = 24, tw = 4, tsx = 0.25;
    let hasPlaced = false;
    let visible = false;
    let raf = 0;
    let lastTs = 0;

    const writeInd = () => {
      const stretch = Math.min(0.32, Math.abs(vy) / 2400);
      const drawW = Math.max(2.4, w * (1 - stretch));
      ind.style.width = `${drawW.toFixed(2)}px`;
      ind.style.height = `${Math.max(10, h).toFixed(2)}px`;
      ind.style.transform = `translate3d(0, ${y.toFixed(2)}px, 0) scaleX(${Math.max(0.05, sx).toFixed(3)})`;
    };

    const tick = (ts) => {
      raf = 0;
      const minInterval = animFpsMode > 0 ? (1000 / animFpsMode) - 1.5 : 0;
      if (minInterval > 0 && lastTs && (ts - lastTs) < minInterval) {
        raf = requestAnimationFrame(tick);
        return;
      }
      const dt = Math.min(0.05, lastTs ? (ts - lastTs) / 1000 : 0.016);
      lastTs = ts;

      // Smooth critically-damped spring for position, height, width, and enter/exit bloom
      const kPos = 190, cPos = 26;
      const kShape = 210, cShape = 24;
      vy  += ((ty  - y)  * kPos   - vy  * cPos)   * dt;
      vh  += ((th  - h)  * kPos   - vh  * cPos)   * dt;
      vw  += ((tw  - w)  * kShape - vw  * cShape) * dt;
      vsx += ((tsx - sx) * kShape - vsx * cShape) * dt;
      y  += vy  * dt;
      h  += vh  * dt;
      w  += vw  * dt;
      sx += vsx * dt;

      writeInd();

      const settled =
        Math.abs(ty - y) < 0.25 && Math.abs(vy) < 1 &&
        Math.abs(th - h) < 0.25 && Math.abs(vh) < 1 &&
        Math.abs(tw - w) < 0.05 && Math.abs(vw) < 0.5 &&
        Math.abs(tsx - sx) < 0.01 && Math.abs(vsx) < 0.08;

      if (!settled) {
        raf = requestAnimationFrame(tick);
      } else {
        y = ty; h = th; w = tw; sx = tsx;
        vy = 0; vh = 0; vw = 0; vsx = 0;
        lastTs = 0;
        writeInd();
        if (!visible) hasPlaced = false;
      }
    };

    const aimAt = (row, instant) => {
      if (!row || !group.contains(row) || group.classList.contains('collapsed')) return;
      if (row.closest('.sp-sub-card') && row.closest('.sp-sub-section[hidden]')) return;
      const gRect = group.getBoundingClientRect();
      const rRect = row.getBoundingClientRect();
      if (!rRect.height) return;
      const pad = 7;
      const nextY = (rRect.top - gRect.top) + pad;
      const nextH = Math.max(12, rRect.height - pad * 2);
      // Slightly wider on compact action rows, balanced on tall slider cards
      const nextW = nextH <= 36 ? 4.8 : 4;
      ty = nextY;
      th = nextH;
      tw = nextW;
      tsx = 1;

      if (instant || document.documentElement.classList.contains('reduce-motion')) {
        y = ty; h = th; w = tw; sx = 1;
        vy = 0; vh = 0; vw = 0; vsx = 0;
        hasPlaced = true;
        writeInd();
      } else if (!hasPlaced) {
        // First appearance: bloom in smoothly at the target with a tiny glide
        y = ty + (nextH * 0.08);
        h = th * 0.72;
        w = 2.6;
        sx = 0.25;
        vy = 0; vh = 0; vw = 0; vsx = 0;
        hasPlaced = true;
        writeInd();
      }
      visible = true;
      ind.classList.add('is-visible');
      if (!raf) raf = requestAnimationFrame(tick);
    };

    const hide = () => {
      visible = false;
      tsx = 0.2;
      tw = 2.6;
      ind.classList.remove('is-visible');
      if (document.documentElement.classList.contains('reduce-motion')) {
        sx = 0.2; hasPlaced = false; writeInd();
        return;
      }
      if (hasPlaced && !raf) raf = requestAnimationFrame(tick);
    };

    group.addEventListener('pointerover', (e) => {
      if (e.target.closest('.sp-group-title')) { hide(); return; }
      const row = e.target.closest(ROW_SEL);
      if (row && group.contains(row)) {
        // Prefer the outermost matched row inside this group (so sub-sliders don't double-jump)
        const direct = row.closest('.sp-group > .qp-row, .sp-group > .sp-slider-card, .sp-group > .font-dd-row, .source-mapping-row') || row;
        aimAt(direct, false);
      }
    }, { passive: true });

    group.addEventListener('focusin', (e) => {
      const row = e.target.closest(ROW_SEL);
      if (row && group.contains(row)) aimAt(row, false);
    });

    group.addEventListener('pointerleave', hide);
    group.addEventListener('focusout', (e) => {
      if (!group.contains(e.relatedTarget)) hide();
    });
  };

  document.querySelectorAll('#qp-body .sp-group').forEach(bindGroup);
  const body = document.getElementById('qp-body');
  if (body) {
    new MutationObserver((muts) => {
      for (const m of muts) {
        m.addedNodes.forEach((n) => {
          if (n.nodeType === 1 && n.matches && n.matches('.sp-group')) bindGroup(n);
        });
      }
    }).observe(body, { childList: true });
  }
}
initSettingsGroupIndicators();

// GPU-composited smooth spring sliders over native <input type="range">
function initFancySliders() {
  document.querySelectorAll('.sp-slider-card input[type="range"].sp-range-slider, .island-control input[type="range"].island-range').forEach((slider) => {
    if (slider.dataset.fancyInit === '1') return;
    slider.dataset.fancyInit = '1';

    const min = parseFloat(slider.min);
    const max = parseFloat(slider.max);
    const wrap = document.createElement('div');
    wrap.className = 'sp-fancy-slider';

    const track = document.createElement('div');
    track.className = 'sp-fancy-track';

    const fill = document.createElement('div');
    fill.className = 'sp-fancy-fill';

    const sheen = document.createElement('div');
    sheen.className = 'sp-fancy-sheen';
    track.appendChild(fill);
    track.appendChild(sheen);

    const thumb = document.createElement('div');
    thumb.className = 'sp-fancy-thumb';

    slider.parentNode.insertBefore(wrap, slider);
    wrap.appendChild(slider);
    wrap.appendChild(track);
    wrap.appendChild(thumb);

    const getTarget = () => {
      const v = parseFloat(slider.value);
      return (!Number.isNaN(v) && max > min) ? Math.max(0, Math.min(1, (v - min) / (max - min))) : 0;
    };

    let cur = getTarget();
    let target = cur;
    let vel = 0;
    let dragging = false;
    let raf = 0;
    let lastTs = 0;
    let idleTimer = 0;

    const paint = (p) => {
      const w = track.clientWidth || wrap.clientWidth || 0;
      const clamped = Math.max(0, Math.min(1, p));
      fill.style.transform = `scaleX(${clamped.toFixed(4)})`;
      fill.style.setProperty('--slider-energy', clamped.toFixed(3));
      const scale = dragging ? 1.18 : 1;
      if (w > 0) {
        const px = clamped * w;
        thumb.style.transform = `translate3d(${px.toFixed(2)}px, -50%, 0) scale(${scale})`;
        // Align specular highlight directly to the thumb, stretched subtly by velocity
        const speed = Math.min(1, Math.abs(vel) * 1.4);
        const lag = Math.max(-18, Math.min(18, -vel * 6));
        const sheenStretch = 0.55 + speed * 0.85;
        sheen.style.transform = `translate3d(${(px + lag).toFixed(2)}px, 0, 0) scaleX(${sheenStretch.toFixed(3)})`;
        sheen.style.opacity = dragging ? (0.18 + speed * 0.52).toFixed(3) : (speed * 0.65).toFixed(3);
      } else {
        thumb.style.transform = `translate3d(0px, -50%, 0) scale(${scale})`;
        sheen.style.opacity = '0';
      }
    };

    const tick = (ts) => {
      raf = 0;
      const minInterval = animFpsMode > 0 ? (1000 / animFpsMode) - 1.5 : 0;
      if (minInterval > 0 && lastTs && (ts - lastTs) < minInterval) {
        raf = requestAnimationFrame(tick);
        return;
      }
      const dt = Math.min(0.05, lastTs ? (ts - lastTs) / 1000 : 0.016);
      lastTs = ts;

      // Faster responsive follow while dragging, silky critically-damped glide on jumps
      const k = dragging ? 420 : 240;
      const c = dragging ? 38 : 28;
      vel += ((target - cur) * k - vel * c) * dt;
      cur += vel * dt;

      if (Math.abs(target - cur) < 0.0008 && Math.abs(vel) < 0.005) {
        cur = target;
        vel = 0;
        lastTs = 0;
        paint(cur);
        return;
      }
      paint(cur);
      raf = requestAnimationFrame(tick);
    };

    const kick = () => {
      if (document.documentElement.classList.contains('reduce-motion')) {
        cur = target;
        vel = 0;
        paint(cur);
        return;
      }
      if (!raf) raf = requestAnimationFrame(tick);
    };

    const wakeActive = () => {
      wrap.classList.add('is-active');
      clearTimeout(idleTimer);
      if (!dragging) {
        idleTimer = setTimeout(() => wrap.classList.remove('is-active'), 480);
      }
    };

    slider._fancySync = (p) => {
      target = Math.max(0, Math.min(1, p));
      kick();
    };

    slider.addEventListener('pointerdown', () => {
      dragging = true;
      wrap.classList.add('is-active');
      clearTimeout(idleTimer);
      paint(cur);
    });

    const endDrag = () => {
      if (!dragging) return;
      dragging = false;
      idleTimer = setTimeout(() => wrap.classList.remove('is-active'), 360);
      kick();
    };
    window.addEventListener('pointerup', endDrag, { passive: true });
    window.addEventListener('pointercancel', endDrag, { passive: true });

    slider.addEventListener('input', () => {
      target = getTarget();
      wakeActive();
      kick();
    });
    slider.addEventListener('change', () => {
      target = getTarget();
      kick();
    });

    // Repaint smoothly whenever hidden tabs/groups expand and gain width
    if (window.ResizeObserver) {
      new ResizeObserver(() => paint(cur)).observe(track);
    }

    paint(cur);
  });
}
initFancySliders();

syncSettingsPanel();

if (container) {
  container.addEventListener('wheel', () => {
    userScrolledRecently = true;
    scrollVelocity = 0;
    clearTimeout(userScrollTimer);
    userScrollTimer = setTimeout(() => {
      userScrolledRecently = false;
      wakeRenderLoop();
    }, 2400);
  }, { passive: true });
}

function togglePlayback() {
  if (window.pywebview && window.pywebview.api) {
    window.pywebview.api.toggle_playback();
  }
}
const toggleSimpMusicPlay = togglePlayback;

function skipNext() {
  if (window.pywebview && window.pywebview.api && window.pywebview.api.skip_next) {
    window.pywebview.api.skip_next();
  }
}

function skipPrevious() {
  if (window.pywebview && window.pywebview.api && window.pywebview.api.skip_previous) {
    window.pywebview.api.skip_previous();
  }
}

// (The old #latency-bar slider block was removed with the element.)

function formatTime(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

// The on-art row prints M:SS — the reference shows "0:01" / "3:33", so minutes
// there are unpadded while the split panel keeps its padded MM:SS.
function formatTimeShort(ms) {
  return formatTime(ms).replace(/^0/, '');
}

function updateTimer(ms) {
  const second = Math.max(0, Math.floor(ms / 1000));
  if (second !== lastDisplayedSecond) {
    lastDisplayedSecond = second;
    updateArtProgress(ms);
    updateSideTransport(ms);
  }
}

// On-art transport — the only progress row left: elapsed / fill / duration.
function updateArtProgress(ms) {
  // One clock read per call, so every throttled fill advances on the same
  // second. `second` used to be declared inside each `if` block while the last
  // line read it from outside them — a ReferenceError thrown on every tick,
  // which killed loadLyrics mid-render (empty lyric view) and the render loop.
  const second = Math.floor(ms / 1000);
  const artFill = document.getElementById('art-progress-fill');
  if (artFill && sideTotalMs > 0 && second !== lastArtFillSecond) {
    lastArtFillSecond = second;
    const pct = Math.max(0, Math.min(100, (ms / sideTotalMs) * 100));
    artFill.style.width = pct.toFixed(2) + '%';
    // The playhead dot rides this same 1 Hz tick: its 1 s linear `left`
    // transition (see .art-thumb) is what turns those steps into one
    // continuous sweep, so nothing has to run per frame.
    const thumb = document.getElementById('art-thumb');
    if (thumb) thumb.style.left = pct.toFixed(2) + '%';
  }
  // The total is `setTrackDuration`'s to write, and only its: a tick that painted
  // the length here would let a render that never consulted the host put a number
  // on screen — and the two writers could disagree about the format.
  const artNowEl = document.getElementById('art-timer-display');
  if (artNowEl) artNowEl.textContent = formatTimeShort(ms);
}

// Split-layout transport + on-art transport state.
let sideTotalMs = 0;
let lastSideFillSecond = -1;
let lastArtFillSecond = -1;

// The position to restore if the player refuses a seek.
let seekRollback = null;

// `ms` is null/absent when the player publishes no duration. That is a fact, not
// a zero: the labels clear and the seek bar turns inert instead of keeping the
// previous track's length on screen (which is what made the duration look
// "wrong" for players like SimpMusic) or inviting a seek that cannot be mapped
// to a fraction.
window.setTrackDuration = function(ms) {
  const known = typeof ms === 'number' && isFinite(ms) && ms > 0;
  sideTotalMs = known ? ms : 0;

  const totalEl = document.getElementById('side-time-total');
  if (totalEl) totalEl.textContent = known ? formatTime(sideTotalMs).replace(/^0/, '') : '--:--';
  const artDurEl = document.getElementById('art-duration-display');
  if (artDurEl) artDurEl.textContent = known ? formatTimeShort(sideTotalMs) : '--:--';
  document.body.classList.toggle('duration-unknown', !known);

  // Both fills are throttled to one update per displayed second; a new total has
  // to invalidate that memory so the bar is repainted for this track.
  lastSideFillSecond = -1;
  lastArtFillSecond = -1;
  if (!known) {
    const artFill = document.getElementById('art-progress-fill');
    if (artFill) artFill.style.width = '0%';
    const thumb = document.getElementById('art-thumb');
    if (thumb) thumb.style.left = '0%';
    const sideFill = document.getElementById('side-progress-fill');
    if (sideFill) sideFill.style.width = '0%';
  }
};

// The player's transport capabilities, pushed by the bridge whenever they change
// (source app, whether it publishes a timeline at all, whether it knows the
// track length). Shown in the resolve report so a dead timeline reads as a fact
// about the player rather than as the overlay being broken.
window.setTransportState = function(state) {
  transportState = (state && typeof state === 'object') ? state : null;
  if (window.ProfileManager && state) {
    window.ProfileManager.onSourceDetected(state.source, state);
  }
  renderDiagnostics();
};

// The outcome of a transport command we sent. A failure is surfaced instead of
// being swallowed, and a refused seek is rolled back rather than leaving the
// playhead where the player never went.
window.transportResult = function(result) {
  const r = (result && typeof result === 'object') ? result : {};
  const action = r.action || 'transport';
  const ok = r.ok !== false;
  const detail = r.detail || '';

  if (ok) {
    transportNotice = `${action}: accepted`
      + (r.verified === false ? ' (unverified \u2014 player publishes no timeline)' : '');
  } else {
    transportNotice = `${action}: refused${detail ? ' \u2014 ' + detail : ''}`;
    console.warn('[transport] command failed:', action, detail);
  }

  // A seek that was ACCEPTED retires its rollback target. Leaving it armed meant
  // a late or duplicate refusal arriving after the seek had already landed yanked
  // the playhead back to where it came from — the player's word about a seek that
  // is over cannot be allowed to move the overlay.
  if (ok && action === 'seek') seekRollback = null;

  if (!ok && action === 'seek' && seekRollback) {
    const back = seekRollback;
    seekRollback = null;
    playheadMs = back.ms;
    renderMs = back.ms;
    targetDriftMs = 0;
    anchorPosMs = back.ms;
    anchorWallMs = performance.now();
    // Drop the pre-seek echo guard: the seek never happened, so the player's
    // real position is the truth from now on.
    lastUserSeekAt = -Infinity;
    lastDisplayedSecond = -1;
    lastSideFillSecond = -1;
    lastArtFillSecond = -1;
    resetAllLines();
    lastActiveSig = "";
    updateTimer(back.ms);
    renderProgress(playheadMs + latencyOffsetMs);
  }

  renderDiagnostics();
};

function transportSummary() {
  if (!transportState) return '\u2014';
  const parts = [];
  if (transportState.timeline) parts.push('timeline live');
  else parts.push('no timeline from player');
  parts.push(transportState.duration ? 'duration known' : 'duration unknown');
  return parts.join(' \u00b7 ');
}

function updateSideTransport(ms) {
  if (!document.body.classList.contains('layout-split')) return;
  const nowEl = document.getElementById('side-time-now');
  if (nowEl) nowEl.textContent = formatTime(ms).replace(/^0/, '');
  if (sideTotalMs > 0) {
    const fill = document.getElementById('side-progress-fill');
    if (fill) {
      const pct = Math.max(0, Math.min(100, (ms / sideTotalMs) * 100));
      // 1 Hz updates are enough; avoid restyling every frame.
      const second = Math.floor(ms / 1000);
      if (second !== lastSideFillSecond) {
        lastSideFillSecond = second;
        fill.style.width = pct.toFixed(2) + '%';
      }
    }
  }
}

// Click-to-seek (and drag-to-seek) shared by the vertical rail, the on-art
// progress bar and the split-panel progress bar. The vertical rail fills
// bottom→top, so its fraction is measured from the bottom edge.
function seekFromFraction(el, evt, vertical) {
  if (!el || sideTotalMs <= 0) return;
  const rect = el.getBoundingClientRect();
  const frac = vertical
    ? (rect.bottom - evt.clientY) / Math.max(1, rect.height)
    : (evt.clientX - rect.left) / Math.max(1, rect.width);
  applySeek(Math.max(0, Math.min(1, frac)) * sideTotalMs);
}

function applySeek(targetMs) {
  wakeRenderLoop();
  // A seek is 1:1 with the pointer, so the playhead dot must land rather than
  // glide after it. The class is dropped again once the new position is applied.
  const artProgress = document.getElementById('art-progress');
  if (artProgress) {
    artProgress.classList.add('no-thumb-slide');
    setTimeout(() => artProgress.classList.remove('no-thumb-slide'), 80);
  }
  // Remembered for window.transportResult: if the player refuses the seek, the
  // UI goes back to where playback actually is.
  seekRollback = { ms: isPlaying ? predictedPlayhead() : playheadMs };
  playheadMs = targetMs;
  // The user's own seek is 1:1 with the pointer: the wipe may land on it, and it
  // resets the forward-only paint.
  renderMs = targetMs;
  targetDriftMs = 0;
  anchorPosMs = targetMs;
  anchorWallMs = performance.now();
  // The user's own seek is 1:1 with the pointer and lands outright, so no glide
  // of ours may still be travelling when it does.
  glideUntilMs = 0;
  // Open the guard window against pre-seek position echoes (see syncPlayhead).
  lastUserSeekAt = performance.now();
  userScrolledRecently = false;
  if (lineCascadeEngine) lineCascadeEngine.clearAll();
  resetAllLines();
  lastActiveSig = "";
  // Force every throttled display (on-art + side fills) to refresh now.
  lastDisplayedSecond = -1;
  lastSideFillSecond = -1;
  lastArtFillSecond = -1;
  updateTimer(targetMs);
  renderProgress(playheadMs + latencyOffsetMs);
  if (window.pywebview && window.pywebview.api && window.pywebview.api.seek_position) {
    window.pywebview.api.seek_position(targetMs);
  }
}

function initSeekBars() {
  const attach = (el, vertical) => {
    if (!el) return;
    let dragging = false;
    const onMove = (e) => {
      if (!dragging) return;
      e.preventDefault();
      seekFromFraction(el, e, vertical);
    };
    const onUp = () => {
      if (!dragging) return;
      dragging = false;
      document.body.classList.remove('seeking');
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    el.addEventListener('mousedown', (e) => {
      dragging = true;
      document.body.classList.add('seeking');
      seekFromFraction(el, e, vertical);
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });
  };
  attach(document.getElementById('art-progress'), false);
  attach(document.querySelector('.side-progress-track'), false);
}
initSeekBars();

function updateSpringScroll(deltaMs) {
  if (!container) return true;
  const isVerticalCol = (typeof document !== 'undefined') &&
    (document.documentElement.getAttribute('data-orientation') === 'vertical-column');
  if (userScrolledRecently) {
    currentScrollY = isVerticalCol ? container.scrollLeft : container.scrollTop;
    scrollVelocity = 0;
    lastWrittenScrollTop = -1;
    lastWrittenScrollLeft = -1;
    if (lineCascadeEngine) lineCascadeEngine.clearAll();
    return false;   // manual scrolling: keep the loop alive until it ends
  }

  const inertiaMode = (window.customization && typeof window.customization.get === 'function')
    ? (window.customization.get('lyrics.scroll_inertia_mode') || 'springy')
    : 'springy';
  if ((inertiaMode === 'off' || reducedMotion) && lineCascadeEngine) {
    lineCascadeEngine.clearAll();
  }

  let k = SPRING_K;
  let d = SPRING_D;
  if (typeof window !== 'undefined' && window.__paprikaModules &&
      typeof window.__paprikaModules.resolveScrollPreset === 'function') {
    const scrollPreset = window.__paprikaModules.resolveScrollPreset(inertiaMode);
    k = scrollPreset.k;
    d = scrollPreset.c;
  } else if (inertiaMode === 'smooth') {
    k = 78; d = 17.66;
  } else if (inertiaMode === 'subtle') {
    k = 115; d = 21.45;
  } else if (inertiaMode === 'off') {
    k = 280; d = 33.47;
  }

  const clampedMs = Math.max(0.1, Math.min(deltaMs, 45));
  const steps = clampedMs > 16.67 ? Math.ceil(clampedMs / 16.67) : 1;
  const dt = (clampedMs / 1000) / steps;
  for (let i = 0; i < steps; i++) {
    const displacement = currentScrollY - targetScrollY;
    const springForce = -k * displacement;
    const dampingForce = -d * scrollVelocity;
    const acceleration = (springForce + dampingForce) / SPRING_M;
    scrollVelocity += acceleration * dt;
    currentScrollY += scrollVelocity * dt;
  }

  const finalDisplacement = currentScrollY - targetScrollY;
  const settled = Math.abs(finalDisplacement) < 0.25 && Math.abs(scrollVelocity) < 0.4;
  if (settled) {
    currentScrollY = targetScrollY;
    scrollVelocity = 0;
  }

  const nextScroll = Math.max(0, currentScrollY);
  if (isVerticalCol) {
    if (Math.abs(nextScroll - lastWrittenScrollLeft) > 0.05) {
      container.scrollLeft = nextScroll;
      lastWrittenScrollLeft = nextScroll;
    }
  } else {
    if (Math.abs(nextScroll - lastWrittenScrollTop) > 0.05) {
      container.scrollTop = nextScroll;
      lastWrittenScrollTop = nextScroll;
    }
  }
  return settled;
}

function scrollToActiveCluster(indices) {
  if (!indices || indices.length === 0 || !lyricDom || lyricDom.length === 0 || !container) return;
  const firstLine = lyricDom[indices[0]];
  const lastLine = lyricDom[indices[indices.length - 1]];
  if (!firstLine || !lastLine || !firstLine.element || !lastLine.element) return;

  // Compute target strictly from untransformed layout geometry (never getBoundingClientRect,
  // which is polluted by live CSS scale and translate).
  const isVerticalCol = (typeof document !== 'undefined') &&
    (document.documentElement.getAttribute('data-orientation') === 'vertical-column');
  if (isVerticalCol) {
    const clusterLeft = firstLine.element.offsetLeft;
    const clusterRight = lastLine.element.offsetLeft + (lastLine.element.offsetWidth || lastLine.element.clientWidth);
    const clusterCenterX = (clusterLeft + clusterRight) / 2;
    const rawTargetX = Math.max(0, clusterCenterX - (container.clientWidth / 2));
    const maxScrollX = container.scrollWidth > 0
      ? Math.max(0, container.scrollWidth - (container.clientWidth || 0))
      : Infinity;
    targetScrollY = Math.min(rawTargetX, maxScrollX);
  } else {
    const lineHeight = firstLine.element.offsetHeight || firstLine.element.clientHeight || 0;
    const lineCenterY = firstLine.element.offsetTop + lineHeight * 0.5;
    const anchorY = container.clientHeight * 0.32;
    const rawActiveScale = (window.customization && typeof window.customization.get === 'function')
      ? Number(window.customization.get('lyrics.active_scale'))
      : NaN;
    const activeScale = (Number.isFinite(rawActiveScale) && rawActiveScale >= 1) ? rawActiveScale : 1.08;
    const fadeTop = parseFloat(getComputedStyle(container).getPropertyValue('--lyrics-fade-top')) || 0;
    // Account for the 36px top mask feather + active-line upward scale expansion so
    // row 1 of tall wrapped lyrics never clips into or above the top fade in any mode.
    const scaleExpandTop = Math.max(0, activeScale - 1) * 0.5 * lineHeight;
    const safeTop = Math.min(
      fadeTop + 36 + scaleExpandTop + 4,
      Math.max(fadeTop + 8, container.clientHeight * 0.65)
    );
    const maxTopTargetY = firstLine.element.offsetTop - safeTop;
    const rawTargetY = Math.max(0, Math.min(lineCenterY - anchorY, maxTopTargetY));
    const maxScroll = container.scrollHeight > 0
      ? Math.max(0, container.scrollHeight - (container.clientHeight || 0))
      : Infinity;
    targetScrollY = Math.min(rawTargetY, maxScroll);
  }

  const primaryIdx = indices[0];
  if (primaryIdx !== activeScrollLineIdx) {
    const prevIdx = activeScrollLineIdx;
    activeScrollLineIdx = primaryIdx;
    // Fallback onset pulse when no tempo-locked beatPlan exists in Lyric onset mode
    if (!beatPlan && audioReactiveMode !== 'audio-reactive' && isPlaying && !reducedMotion && sliderBeat > 0 && beatLevel > 0 && prevIdx >= 0) {
      const onsetNow = performance.now();
      if ((onsetNow - lastLyricOnsetAt) > 180) {
        lastLyricOnsetAt = onsetNow;
        triggerBeatTransient(0.38, false);
      }
    }
    if (lineCascadeEngine) {
      if (isVerticalCol) {
        lineCascadeEngine.clearAll();
      } else {
        const inertiaMode = (window.customization && typeof window.customization.get === 'function')
          ? (window.customization.get('lyrics.scroll_inertia_mode') || 'springy')
          : 'springy';
        if (inertiaMode === 'off' || reducedMotion || userScrolledRecently) {
          lineCascadeEngine.clearAll();
        } else {
          lineCascadeEngine.setScrollTarget(
            lyricDom,
            primaryIdx,
            prevIdx,
            targetScrollY,
            currentScrollY,
            { mode: inertiaMode, reducedMotion }
          );
        }
      }
    }
  }

  wakeRenderLoop();
}

// Multi-Line Cinematic Depth of Field (Optimized for locked 60/120Hz)
function updateLineDepthOfField(activeIndices) {
  if (!lyricDom || lyricDom.length === 0) return;

  if (window.customizationModules && window.customizationModules.typography) {
    // Read active lyric rect BEFORE applyDepthOfField() mutates classes/tabIndex/transform.
    let activeEl = null;
    let activeRect = null;
    if (window.customizationModules.reactive && activeIndices) {
      const primaryIdx = Array.isArray(activeIndices) ? activeIndices[0] : activeIndices;
      if (primaryIdx !== undefined && lyricDom[primaryIdx]) {
        activeEl = lyricDom[primaryIdx].element;
        if (activeEl && window.customizationModules.visuals && typeof activeEl.getBoundingClientRect === 'function') {
          activeRect = activeEl.getBoundingClientRect();
        }
      }
    }
    if (window.customizationModules.typography.applyDepthOfField(lyricDom, activeIndices)) {
      if (activeEl && window.customizationModules.reactive) {
        window.customizationModules.reactive.setActiveLyricElement(activeEl);
        if (activeRect && activeRect.width > 0 && activeRect.height > 0 && window.customizationModules.visuals) {
          window.customizationModules.visuals.setActiveLyricPosition(activeRect.left + activeRect.width / 2, activeRect.top + activeRect.height / 2);
        }
      }
      return;
    }
  }

  const indices = Array.isArray(activeIndices)
    ? activeIndices
    : (typeof activeIndices === 'number' && activeIndices >= 0 ? [activeIndices] : []);

  for (let i = 0; i < lyricDom.length; i++) {
    const lDom = lyricDom[i];
    if (!lDom || !lDom.element) continue;

    // Marks the live line so the per-word pop and bloom only apply there.
    const isActiveLine = indices.includes(i);
    lDom.element.classList.toggle('is-active', isActiveLine);
    // Roving tabindex: exactly the active line(s) are reachable by Tab, so the
    // song does not become hundreds of stops for keyboard users.
    lDom.element.tabIndex = isActiveLine ? 0 : -1;
    // Screen readers: announce the active line as it changes. aria-live is
    // only set on the active line(s) — putting it on the container would
    // re-announce the entire song every time the highlight moved.
    if (lDom.element.getAttribute('aria-live') !== (indices.includes(i) ? 'polite' : null)) {
      if (indices.includes(i)) lDom.element.setAttribute('aria-live', 'polite');
      else lDom.element.removeAttribute('aria-live');
    }

    let tier = 'far';
    if (indices.length === 0) {
      tier = 'idle';
    } else if (indices.includes(i)) {
      tier = 'active';
    } else {
      let minDist = Infinity;
      for (let a = 0; a < indices.length; a++) {
        const d = Math.abs(i - indices[a]);
        if (d < minDist) minDist = d;
      }
      tier = minDist === 1 ? 'near' : (minDist === 2 ? 'mid' : 'far');
    }

    // A 200-line song has thousands of styled elements. Only rewrite the lines
    // whose depth bucket actually changed instead of restyling every line each
    // time the active cluster moves.
    if (lDom.dofTier === tier) continue;
    lDom.dofTier = tier;

    if (tier === 'idle') {
      lDom.element.style.filter = 'none';
      lDom.element.style.opacity = '0.35';
      lDom.element.style.transform = 'scale(0.965)';
      lDom.element.style.textShadow = 'none';
    } else if (tier === 'active') {
      lDom.element.style.filter = 'none';
      lDom.element.style.opacity = '1';
      lDom.element.style.transform = 'scale(1.025) translateX(2px)';
      lDom.element.style.textShadow = 'none';
    } else if (tier === 'near') {
      lDom.element.style.filter = reducedMotion ? 'none' : 'blur(1.0px)';
      lDom.element.style.opacity = '0.50';
      lDom.element.style.transform = 'scale(0.985)';
      lDom.element.style.textShadow = 'none';
    } else if (tier === 'mid') {
      lDom.element.style.filter = reducedMotion ? 'none' : 'blur(2.0px)';
      lDom.element.style.opacity = '0.36';
      lDom.element.style.transform = 'scale(0.97)';
      lDom.element.style.textShadow = 'none';
    } else {
      lDom.element.style.filter = reducedMotion ? 'none' : 'blur(3.2px)';
      lDom.element.style.opacity = '0.24';
      lDom.element.style.transform = 'scale(0.955)';
      lDom.element.style.textShadow = 'none';
    }
  }
}

let lastFrameDeltaMs = 16.6;
function tick() {
  if (typeof document !== 'undefined' && document.hidden) {
    renderLoopActive = false;
    return;
  }
  const now = performance.now();
  const delta = now - lastTick;
  lastTick = now;
  lastFrameDeltaMs = delta;

  let springSettled = false;
  try {
    if (isPlaying) {
      let gliding = false;
      let landingGlide = false;
      if (_playbackClock) {
        _playbackClock.anchorPosMs = anchorPosMs;
        _playbackClock.anchorWallMs = anchorWallMs;
        _playbackClock.targetDriftMs = targetDriftMs;
        _playbackClock.glideUntilMs = glideUntilMs;
        const frame = _playbackClock.advanceFrame(delta, now);
        anchorPosMs = _playbackClock.anchorPosMs;
        anchorWallMs = _playbackClock.anchorWallMs;
        targetDriftMs = _playbackClock.targetDriftMs;
        glideUntilMs = _playbackClock.glideUntilMs;
        gliding = frame.gliding;
        landingGlide = frame.landingGlide;
        playheadMs = frame.playheadMs;
      } else {
        playheadMs = predictedPlayhead();
      }
      // The wipe only ever moves forward while playing: a soft correction that
      // lands behind the fade, or a stale player number that slips through, must
      // not re-sweep letters already sung. A snap, a seek and a track load each
      // reset it outright (see syncPlayhead / applySeek / loadLyrics).
      //
      // A glide is the one exception, and it has to be: it is a move the user made
      // in the player, which the bridge measured and bounded, and its whole travel
      // is meant to be seen. Held forward-only, a seek BACKWARDS left the wipe
      // pinned where it was and the lyrics never followed the player at all — the
      // "I moved the progress bar and the lyrics did not update" report. So while
      // a glide is in flight the wipe rides the eased position in either
      // direction, and the frame that lands it paints the landed position.
      if (gliding || landingGlide) renderMs = playheadMs;
      else if (playheadMs > renderMs) renderMs = playheadMs;
      updateTimer(playheadMs);
      if (lyrics.length > 0) {
        renderProgress(renderMs + latencyOffsetMs);
      }
      if (window.audioDspClock) {
        const syncedMs = renderMs + latencyOffsetMs;
        window.audioDspClock.recordJitter(syncedMs, delta);
        window.audioDspClock.process(syncedMs, delta);
      }
    }

    springSettled = updateSpringScroll(delta);
    const syllableSpringsSettled = lyricSpringEngine ? lyricSpringEngine.step(delta) : true;
    // Use the cached sub-pixel scroll offset instead of reading container.scrollTop,
    // which forces a synchronous layout flush right after updateSpringScroll writes it
    // and introduces integer-pixel rounding jitter during cascade scrolling.
    const actualScrollY = lastWrittenScrollTop >= 0 ? lastWrittenScrollTop : currentScrollY;
    const lineCascadeSettled = lineCascadeEngine ? lineCascadeEngine.step(delta, actualScrollY) : true;
    const beatEnvSettled = updateBeatEnvelope(delta);
    const beatSpringSettled = updateBeatSprings(delta);
    if (window.customizationModules && window.customizationModules.reactive) {
      window.customizationModules.reactive.update(delta);
    }
    if (window.customizationModules && window.customizationModules.artwork) {
      window.customizationModules.artwork.update(delta, isPlaying);
    }
    if (window.airPipeline) window.airPipeline.updateAndRender(delta, now);
    const reactiveSettled = !(window.customizationModules && window.customizationModules.reactive)
      || window.customizationModules.reactive._allSettled;
    const custArtwork = window.customizationModules && window.customizationModules.artwork;
    const artworkSettled = !custArtwork || (!custArtwork._homing && custArtwork.angularVel === 0);
    const _brStep = getBackdropRenderer();
    const meshSettled = _brStep ? _brStep.stepMesh(delta) : true;
    springSettled = springSettled && syllableSpringsSettled && lineCascadeSettled && beatSpringSettled && beatEnvSettled && reactiveSettled && artworkSettled && meshSettled;
  } catch (err) {
    // One thrown frame used to kill the whole animation loop: the rAF chain was
    // never re-scheduled and renderLoopActive stayed true, so every later
    // wakeRenderLoop() became a no-op and the overlay only ever came back on a
    // direct repaint (pausing, clicking a lyric, a seek) — which is exactly the
    // "it fixes when I pause or click" report. A bad frame must never cost the
    // user their lyrics: say so once, keep the loop alive.
    reportRenderLoopError(err);
  }

  // Idle parking: when playback is stopped AND the spring has settled, nothing
  // below this point can change until an event (play, seek, media sync) wakes
  // the loop again — so stop scheduling frames instead of burning 60-144 Hz on
  // a static overlay. `lastTick = now` above means the wake-up frame sees a
  // sane delta. Any state-changing path calls wakeRenderLoop(). A frame that
  // threw leaves `springSettled` false, so the loop keeps running and heals.
  if (!isPlaying && springSettled) {
    renderLoopActive = false;
    return;
  }
  requestAnimationFrame(tick);
}

// Reports the first failing frame (and only the first of each kind), so a broken
// frame is visible without spamming the log 60 times a second.
let renderLoopErrorLogged = '';
function reportRenderLoopError(err) {
  const msg = (err && (err.stack || err.message)) || String(err);
  if (msg === renderLoopErrorLogged) return;
  renderLoopErrorLogged = msg;
  console.error('[paprika] render frame failed; the loop was kept alive:', err);
}

// Idempotent: safe to call from any event path, as often as it likes.
function wakeRenderLoop() {
  if (renderLoopActive) return;
  if (typeof document !== 'undefined' && document.hidden) return;
  renderLoopActive = true;
  lastTick = performance.now();
  requestAnimationFrame(tick);
}

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('visibilitychange', () => {
    const hidden = Boolean(document.hidden);
    if (window.pywebview && window.pywebview.api && typeof window.pywebview.api.set_window_hidden === 'function') {
      try { window.pywebview.api.set_window_hidden(hidden); } catch (_) {}
    }
    if (!hidden) wakeRenderLoop();
  });
}

// The loop starts active; wakeRenderLoop() keeps every later wake-up correct.
renderLoopActive = true;
requestAnimationFrame(tick);

window.showLoading = function(title, artist) {
  wakeRenderLoop();
  const titleEl = document.getElementById('title');
  const artistEl = document.getElementById('artist');

  if (titleEl) titleEl.textContent = title;
  if (artistEl) artistEl.textContent = artist;
  const sideTitleEl = document.getElementById('side-title');
  if (sideTitleEl) sideTitleEl.textContent = title;
  const sideArtistEl = document.getElementById('side-artist');
  if (sideArtistEl) sideArtistEl.textContent = artist;

  glideUntilMs = 0;
  seekRollback = null;
  playheadMs = 0;
  renderMs = 0;
  targetDriftMs = 0;
  anchorPosMs = 0;
  anchorWallMs = performance.now();
  // Start of the window auto-latency measures: this is the track change, so the
  // interval to loadLyrics is the time the audio plays before the lyrics (and
  // the song's clock) exist on screen.
  lyricLoadStartedAt = performance.now();
  lastDisplayedSecond = -1;
  // Fresh track: clear per-second throttle state so the on-art/side fills
  // always repaint, even if the new track starts at the same second.
  lastSideFillSecond = -1;
  lastArtFillSecond = -1;
  updateTimer(0);

  activeLineIdx = -1;
  activeScrollLineIdx = -1;
  lastActiveSig = "";
  if (lyricSpringEngine) lyricSpringEngine.clearAll();
  if (lineCascadeEngine) lineCascadeEngine.clearAll();
  lastRenderEnd = 0;
  lastWrittenScrollTop = -1;
  lastWrittenScrollLeft = -1;
  cachedIntroDotsEl = null;
  cachedIntroDotsDisplay = '';
  lyrics = [];
  lyricDom = [];
  userScrolledRecently = false;
  scrollVelocity = 0;

  currentScrollY = 0;
  targetScrollY = 0;
  beatPlan = null;
  beatBpm = 0;
  stopBeatEngine();
  stopMomentEngine();
  if (window.customizationModules && window.customizationModules.stasis) {
    window.customizationModules.stasis.exitStasis();
  }
  hideGapIndicator();
  currentAttribution = null;
  renderCornerAttribution();
  renderCreditsInSettings();

  if (container) {
    container.scrollTop = 0;
    // Let the outgoing song's words fade before the loading state fades in.
    // fadeInView() also cancels this, so a cache-fast swap can never be wiped.
    fadeOutView(() => {
      container.replaceChildren();
      const box = document.createElement('div');
      box.className = 'loading-box';
      const spinner = document.createElement('div');
      spinner.className = 'loading-spinner';
      const msg = document.createElement('div');
      msg.textContent = 'Loading synchronized lyrics...';
      box.appendChild(spinner);
      box.appendChild(msg);
      container.appendChild(box);
      fadeInView();
    });
  }
};

// Scripts that write no spaces between words: one character is one syllable, and a token in
// one of them can be split there. Latin and every other spaced script is left alone.
const SPACELESS_SCRIPT = /[\u0E00-\u0E7F\u0E80-\u0EFF\u1000-\u109F\u1780-\u17FF\u3040-\u30FF\u31F0-\u31FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/;

function splitWordSyllables(token) {
  const clean = token.replace(/[^a-zA-Z]/g, '');
  if (clean.length <= 3) {
    // A space-less token has to be given its syllable boundaries, or it is one unbreakable
    // run: too long for the column and it can only be scaled down (unreadably so) instead
    // of wrapping onto the next row at its own characters, which is how it is read anyway.
    return SPACELESS_SCRIPT.test(token) ? Array.from(token) : [token];
  }

  const parts = [];
  const matches = [...token.matchAll(/[^aeiouy]*[aeiouy]+(?:[^aeiouy]+(?=$|[^aeiouy]))?/gi)];

  if (matches.length <= 1) return [token];

  let lastIdx = 0;
  for (let i = 0; i < matches.length - 1; i++) {
    const endIdx = matches[i].index + matches[i][0].length;
    parts.push(token.slice(lastIdx, endIdx));
    lastIdx = endIdx;
  }
  parts.push(token.slice(lastIdx));
  return parts.filter(p => p.length > 0);
}

function prepareLineFallbackWords(line) {
  if (line.words && line.words.length > 0) {
    return line.words;
  }
  const rawTokens = (line.text || "").split(/\s+/).filter(t => t.length > 0);
  const totalDuration = Math.max(1200, (line.endTimeMs - line.startTimeMs));

  const weights = rawTokens.map(w => {
    const vowels = (w.match(/[aeiouy]/gi) || []).length;
    return Math.max(1, (w.length * 0.5) + (vowels * 1.5));
  });
  const totalWeight = weights.reduce((a, b) => a + b, 0) || 1;

  let curStart = line.startTimeMs;
  const words = [];

  rawTokens.forEach((token, idx) => {
    const wordDuration = (weights[idx] / totalWeight) * totalDuration;
    const wordEnd = curStart + wordDuration;

    const subSyllables = splitWordSyllables(token);
    const subDuration = wordDuration / subSyllables.length;
    let sStart = curStart;

    const syllables = subSyllables.map(sText => {
      const sEnd = sStart + subDuration;
      const sObj = {
        text: sText,
        startTimeMs: sStart,
        endTimeMs: sEnd,
        isExtended: subDuration >= 550
      };
      sStart = sEnd;
      return sObj;
    });

    words.push({
      startTimeMs: curStart,
      endTimeMs: wordEnd,
      text: token,
      syllables: syllables
    });
    curStart = wordEnd;
  });

  return words;
}

// =========================================================
// Per-letter reveal (used only when the payload supplies letter timing)
// =========================================================
function setCharFill(sylDom, idx, frac) {
  const hc = sylDom.highlightChars[idx];
  if (!hc) return;
  const safe = Number.isFinite(frac) ? frac : 0;
  const f = Math.max(0, Math.min(1, safe));
  const fills = sylDom.charFills || (sylDom.charFills = []);
  const prev = fills[idx];
  if (f >= 1) {
    if (prev !== 1 || hc.classList.contains('letter-fill')) {
      hc.classList.remove('letter-fill');
      hc.style.removeProperty('--lfill');
      fills[idx] = 1;
    }
    return;
  }
  if (prev === undefined || (f === 0 && prev !== 0) || Math.abs(f - prev) >= 0.005) {
    hc.classList.add('letter-fill');
    hc.style.setProperty('--lfill', `${(f * 100).toFixed(2)}%`);
    fills[idx] = f;
  }
}

// =========================================================
// 3-Mode Reveal quantized DOM helpers (`pop` & `letter-rise`)
// Threshold 0.02 with exact 0 and 1 endpoints to minimize style writes.
// =========================================================
function setWordPopOpacity(sylDom, opacity) {
  const he = sylDom && sylDom.highlightEl;
  if (!he || !he.style) return;
  const o = Math.max(0, Math.min(1, Number.isFinite(opacity) ? opacity : 0));
  const prev = sylDom.lastPopOpacity;
  if (prev === undefined ||
      ((o === 0 || o === 1) && prev !== o) ||
      Math.abs(o - prev) >= 0.02) {
    he.style.opacity = o.toFixed(2);
    sylDom.lastPopOpacity = o;
  }
}

function setCharRevealOpacity(sylDom, idx, opacity) {
  const hc = sylDom && sylDom.highlightChars && sylDom.highlightChars[idx];
  if (!hc || !hc.style) return;
  const o = Math.max(0, Math.min(1, Number.isFinite(opacity) ? opacity : 0));
  const ops = sylDom.charRevealOpacities || (sylDom.charRevealOpacities = []);
  const prev = ops[idx];
  if (prev === undefined ||
      ((o === 0 || o === 1) && prev !== o) ||
      Math.abs(o - prev) >= 0.02) {
    hc.style.opacity = o.toFixed(2);
    ops[idx] = o;
    sylDom._hasCharRevealOpacity = true;
  }
}

function clearRevealInlineStyles(sylDom) {
  if (!sylDom) return;
  if (sylDom.lastPopOpacity !== undefined) {
    sylDom.lastPopOpacity = undefined;
    if (sylDom.highlightEl && sylDom.highlightEl.style) {
      sylDom.highlightEl.style.opacity = '';
    }
  }
  if (sylDom._hasCharRevealOpacity) {
    sylDom._hasCharRevealOpacity = false;
    const ops = sylDom.charRevealOpacities;
    if (ops) ops.length = 0;
    const hChars = sylDom.highlightChars;
    if (hChars) {
      for (let c = 0; c < hChars.length; c++) {
        if (hChars[c] && hChars[c].style) hChars[c].style.opacity = '';
      }
    }
  }
}

// =========================================================
// Continuous line sweep
// The previous wipe was a linear ramp restarted at every word, so the leading
// edge jumped back to the left of each word and its speed changed instantly.
// Instead we model ONE continuous position along the line and derive every
// syllable's fill from it, interpolated with a monotone cubic spline so speed
// eases through each word boundary instead of snapping.
// =========================================================
function buildLineMotion(lDom) {
  if (!lDom || !lDom.words) {
    if (lDom) lDom.motion = null;
    return;
  }

  const items = [];
  for (let wIdx = 0; wIdx < lDom.words.length; wIdx++) {
    const wDom = lDom.words[wIdx];
    for (let sIdx = 0; sIdx < wDom.syllables.length; sIdx++) {
      const sDom = wDom.syllables[sIdx];
      let width = 0;
      try { width = sDom.element.getBoundingClientRect().width || 0; } catch (e) { width = 0; }
      if (!(width > 0)) width = Math.max(1, sDom.numChars || 1) * 8; // layout fallback
      items.push({ sDom: sDom, width: width });
    }
  }
  if (items.length === 0) { lDom.motion = null; return; }

  // Key points: (start, d0) then (end, d1) per syllable. Contiguous syllables
  // collapse to a single point; a real gap parks the edge until the next start.
  const ts = [];
  const ds = [];
  const push = (t, d) => {
    const lastT = ts.length ? ts[ts.length - 1] : -Infinity;
    const lastD = ds.length ? ds[ds.length - 1] : -Infinity;
    if (t <= lastT + 1e-3) {
      if (d <= lastD + 1e-3) return;   // duplicate boundary
      t = lastT + 1e-3;                // same instant, further along the line
    }
    ts.push(t);
    ds.push(d);
  };

  let acc = 0;
  for (let i = 0; i < items.length; i++) {
    const sDom = items[i].sDom;
    const w = items[i].width;
    sDom.motionD0 = acc;
    sDom.motionW = w;
    push(sDom.startTimeMs, acc);
    acc += w;
    push(sDom.endTimeMs, acc);
  }

  const n = ts.length;
  if (n < 2) { lDom.motion = null; return; }

  // Fritsch-Carlson monotone cubic tangents: continuous velocity, no overshoot.
  const delta = new Array(n - 1);
  for (let i = 0; i < n - 1; i++) delta[i] = (ds[i + 1] - ds[i]) / (ts[i + 1] - ts[i]);
  const m = new Array(n);
  m[0] = delta[0];
  m[n - 1] = delta[n - 2];
  for (let i = 1; i < n - 1; i++) {
    if (delta[i - 1] * delta[i] <= 0) { m[i] = 0; continue; }
    m[i] = (delta[i - 1] + delta[i]) / 2;
    const a = m[i] / delta[i - 1];
    const b = m[i] / delta[i];
    const s = a * a + b * b;
    if (s > 9) m[i] = (3 / Math.sqrt(s)) * a * delta[i - 1];
  }

  lDom.motion = { ts: ts, ds: ds, m: m, n: n, total: acc };
}

function lineDistanceAt(motion, ms) {
  const ts = motion.ts, ds = motion.ds, m = motion.m, n = motion.n;
  if (ms <= ts[0]) return ds[0];
  if (ms >= ts[n - 1]) return ds[n - 1];

  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (ts[mid] <= ms) lo = mid; else hi = mid;
  }

  const h = ts[hi] - ts[lo];
  const t = h > 0 ? (ms - ts[lo]) / h : 0;
  const t2 = t * t;
  const t3 = t2 * t;
  return (2 * t3 - 3 * t2 + 1) * ds[lo]
       + (t3 - 2 * t2 + t) * h * m[lo]
       + (-2 * t3 + 3 * t2) * ds[hi]
       + (t3 - t2) * h * m[hi];
}

function rebuildLineMotion() {
  // Only materialized lines have measurable glyph widths; the rest measure
  // themselves the first time they enter the render window.
  for (let i = 0; i < lyricDom.length; i++) {
    const lDom = lyricDom[i];
    if (lDom && lDom.hydrated) buildLineMotion(lDom);
  }
}

// =========================================================
// Lazy glyph hydration
// Splitting every syllable into per-character spans up front meant a long song
// built tens of thousands of never-visible elements before the first frame.
// A line now splits itself the first time it enters the render window, so the
// initial build cost no longer scales with song length.
// =========================================================
function hydrateSyllable(sylDom) {
  if (!sylDom || sylDom.hydrated || !sylDom.text) return;
  sylDom.hydrated = true;

  const chars = Array.from(sylDom.text);
  const baseChars = [];
  const highlightChars = [];

  for (let i = 0; i < chars.length; i++) {
    const bChar = document.createElement('span');
    bChar.className = 'char-glyph';
    bChar.textContent = chars[i];
    baseChars.push(bChar);

    const hChar = document.createElement('span');
    hChar.className = 'char-glyph';
    hChar.textContent = chars[i];
    highlightChars.push(hChar);
  }

  sylDom.baseEl.replaceChildren(...baseChars);
  sylDom.highlightEl.replaceChildren(...highlightChars);
  sylDom.baseChars = baseChars;
  sylDom.highlightChars = highlightChars;
  sylDom.numChars = chars.length;

  // Letter timing is only trusted when it lines up 1:1 with the rendered glyphs.
  const rawLetters = sylDom.pendingLetters;
  if (rawLetters && rawLetters.length === chars.length) {
    sylDom.hasLetters = true;
    sylDom.letters = rawLetters;
    sylDom.element.classList.add('has-letters');
  }
}

function hydrateLine(lDom) {
  if (!lDom || lDom.hydrated) return;
  lDom.hydrated = true;

  const durs = [];
  let prevSyl = null;
  for (let wIdx = 0; wIdx < lDom.words.length; wIdx++) {
    const wDom = lDom.words[wIdx];
    const wordSylCount = wDom.syllables.length;
    for (let sIdx = 0; sIdx < wordSylCount; sIdx++) {
      const sDom = wDom.syllables[sIdx];
      hydrateSyllable(sDom);
      sDom.prevSyl = prevSyl;
      sDom.isMultiSyllableWord = wordSylCount > 1;
      sDom.sylIdxInWord = sIdx;
      const rawText = (sDom.text || (sDom.element && sDom.element.textContent) || '').trim();
      sDom.isPhraseEnd = /[.,?!;:—…]$/.test(rawText);
      prevSyl = sDom;
      if (Number.isFinite(sDom.durationMs) && sDom.durationMs > 0) {
        durs.push(sDom.durationMs);
      }
    }
  }
  if (prevSyl) {
    prevSyl.isPhraseEnd = true;
  }
  lDom.lineSylCount = durs.length;
  if (durs.length > 0) {
    durs.sort((a, b) => a - b);
    const mid = durs.length >> 1;
    lDom.lineMedianDurMs = (durs.length & 1) === 1
      ? durs[mid]
      : (durs[mid - 1] + durs[mid]) / 2;
  } else {
    lDom.lineMedianDurMs = 0;
  }

  buildLineMotion(lDom);
}

// Chorus detection: a line whose words repeat elsewhere in the song is almost
// always a hook. Runs once per track, before hydration, so the pools are right.
function detectChorusSections(lines) {
  const counts = new Map();
  const norm = (l) => (l.words || []).map(w => (w.text || '').trim().toLowerCase()).join(' ')
    .replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();

  for (let i = 0; i < lines.length; i++) {
    const key = norm(lines[i]);
    if (key.length < 8) continue; // too short to be a reliable repeat ("oh", "yeah")
    counts.set(key, (counts.get(key) || 0) + 1);
  }

  let chorusLines = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const key = norm(line);
    const repeats = counts.get(key) || 0;
    // Two or more performances of the same lyric = a chorus/hook.
    line.isChorus = key.length >= 8 && repeats >= 2;
    const textWords = String(line.text || '').trim().split(/\s+/).filter(Boolean).length;
    const wordCount = Math.max(textWords, (line.words || []).length);
    const durMs = (line.endTimeMs || 0) - (line.startTimeMs || 0);
    // A short, quick timed line that never repeats reads as an ad-lib. Repeats
    // are hooks (a chorus), long one-word lines are held notes, and untimed or
    // static lines (durMs <= 0) must never be misclassified as ad-libs.
    line.isAdlib = !line.isStatic && !line.isChorus && !line.isBackground &&
      wordCount > 0 && wordCount <= 2 && repeats < 2 &&
      durMs > 0 && durMs <= 2000;
    if (line.isChorus) chorusLines++;
  }
  return chorusLines;
}

// =========================================================
// Song moments: where they are
// Two things in this app already know when something happens — the rhythm plan
// knows where a drop lands and how hard (its phases carry the level the pulse
// reaches), and the chorus detector above knows which lines are hooks. Neither is
// a moment on its own: a hook is a FLAG on a repeated line, so one chorus can
// carry eight of them, and firing per flag would fire eight times at the same
// arrival. This layer turns both into arrivals, and it is pure: the lines and the
// plan go in, the moments come out.
// =========================================================
const MOMENT_HOOK_GAP_MS = 3500;    // a silence this long ends a hook block
const MOMENT_HOOK_HOLD_MS = 4000;   // no plan to read a length from
const MOMENT_MAX_HOLD_MS = 8000;    // no moment outstays this, whatever the plan says
const MOMENT_NEUTRAL_STRENGTH = 0.7;

// The index of every chorus line that STARTS a hook block. A block is continuous:
// two or more non-chorus lines between two hooks, or a silence longer than gapMs,
// means the first block ended and a new one began. Adjacent chorus lines therefore
// never re-fire — a hook is an arrival, not a flag.
function momentHooks(lines, gapMs = MOMENT_HOOK_GAP_MS) {
  const out = [];
  let prev = -1;
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].isChorus) continue;
    const separate = prev < 0 || (i - prev) >= 3 ||
      ((lines[i].startTimeMs || 0) - (lines[prev].endTimeMs || 0)) > gapMs;
    if (separate) out.push(i);
    prev = i;
  }
  return out;
}

// The run strength at `ms`, so a hook grades with the music around it; a track
// with no plan gets the neutral grade, which is a result rather than a fallback.
function momentStrengthAt(plan, ms) {
  const runs = plan && plan.runs;
  if (!runs) return MOMENT_NEUTRAL_STRENGTH;
  for (const [start, end, level] of runs) {
    if (ms < start) break;
    if (ms <= end) return Math.max(0, Math.min(1, level));
  }
  return MOMENT_NEUTRAL_STRENGTH;
}

// Every moment in the track, in order. Drops come straight from the plan's phase
// spans; hooks come from the line indices above, and a hook that arrives while a
// drop is open IS the drop — one arrival, one moment.
function momentStarts(lines, plan) {
  const out = [];
  const phases = (plan && plan.phases) || [];
  const MIN_MOMENT_SEP_MS = 12000;
  let lastMomentEnd = -99999;

  for (const phase of phases) {
    if (phase[2] !== 'drop') continue;
    const strength = Math.max(0, Math.min(1, phase[3] || 0));
    // Only genuine musical drops with high conviction
    if (strength < 0.50) continue;
    const startMs = phase[0];
    if (startMs - lastMomentEnd < MIN_MOMENT_SEP_MS) continue;
    const holdMs = Math.min(MOMENT_MAX_HOLD_MS, Math.max(2500, phase[1] - startMs));
    out.push({ ms: startMs, endMs: startMs + holdMs, kind: 'drop', strength });
    lastMomentEnd = startMs + holdMs;
  }

  const hookLines = lines || [];
  for (const index of momentHooks(hookLines)) {
    const line = hookLines[index];
    const startMs = line.startTimeMs || 0;
    if (out.some((m) => Math.abs(startMs - m.ms) < MIN_MOMENT_SEP_MS || (startMs >= m.ms && startMs <= m.endMs))) continue;
    const hookStrength = momentStrengthAt(plan, startMs);
    if (hookStrength < 0.55) continue;
    const holdMs = plan
      ? Math.min(MOMENT_MAX_HOLD_MS, Math.max(2000, 2 * plan.periodMs))
      : MOMENT_HOOK_HOLD_MS;
    out.push({ ms: startMs, endMs: startMs + holdMs, kind: 'hook', strength: hookStrength });
  }
  out.sort((a, b) => a.ms - b.ms);
  return out;
}

// =========================================================
// Motion Variant Engine
// Every syllable animation is one "variant" with a stable id per line. Six
// contexts (types) each have their own pool, so a fast rap run, a long held
// note, a backing vocal and a chorus hook never move the same way. Pools are
// walked with a rotating index, so a line never repeats one motion twice in a
// row; the style setting scales the whole thing (subtle → wild).
//
// Only transforms are written per frame — the compositor handles them — while
// the glow work stays in CSS classes.
// =========================================================
function motionScaleFactor() {
  let base = 1.0;
  switch (motionStyle) {
    case 'subtle': base = 0.55; break;
    case 'lively': base = 1.5; break;
    case 'wild': base = 2.1; break;
    default: base = 1.0; break;
  }
  if (window.customization && typeof window.customization.get === 'function') {
    const animStyle = window.customization.get('lyrics.main_animation_style') || 'apple_flow';
    const intensityRaw = window.customization.get('lyrics.word_motion_intensity');
    const intensity = (intensityRaw !== undefined && intensityRaw !== null) ? Number(intensityRaw) : 1.0;
    let styleMult = 1.0;
    if (animStyle === 'kinetic_bounce') styleMult = 1.35;
    else if (animStyle === 'silk_glide') styleMult = 0.72;
    else if (animStyle === 'minimal_fade') styleMult = 0.0;
    return base * styleMult * (Number.isFinite(intensity) ? intensity : 1.0);
  }
  return base;
}

// The macro envelope of the song, as a multiplier on every motion. The backdrop
// already breathes with this number (--beat-strength, from the rhythm plan in
// core/beat.py); scaling the words by it too is what makes a driven chorus move
// more than a quiet verse WITHOUT a second motion model — the words and the
// background are then visibly one system. The band is deliberately narrow
// (0.9 - 1.15): it colours the movement rather than changing it, and a resting
// stretch or Beat sync Off is exactly 1.
let sectionDrive = 1;

function updateSectionDrive(ms) {
  if (beatLevel === 0 || reducedMotion || !beatPlan) { sectionDrive = 1; return; }
  const run = beatRunAt(ms);
  const scale = BEAT_LEVEL_SCALES[beatLevel] || 0.75;
  sectionDrive = run ? 0.9 + Math.max(0, Math.min(1, run[2])) * 0.25 * scale : 1;
}

// =========================================================
// Unified Critically-Damped Syllable State Driver
// Reads user customization flags directly and hands targets to
// lyricSpringEngine (which owns .syllable style.transform exclusively).
// =========================================================
function getActiveLyricFontSizePx() {
  const cust = (typeof window !== 'undefined' && window.customization && typeof window.customization.get === 'function')
    ? window.customization
    : null;
  const scale = cust ? (Number(cust.get('lyrics.font_size_scale')) || 1.0) : 1.0;
  let baseZoom = 30;
  if (typeof document !== 'undefined' && document.documentElement && typeof getComputedStyle === 'function') {
    const raw = getComputedStyle(document.documentElement).getPropertyValue('--lyric-zoom');
    const parsed = parseFloat(raw);
    if (Number.isFinite(parsed) && parsed > 0) baseZoom = parsed;
  }
  const fsMult = isFullscreen ? 1.7 : 1.0;
  const px = baseZoom * scale * fsMult;
  return (Number.isFinite(px) && px > 0) ? px : 36;
}

function getSyllableSpringOpts(sylDom, progress, lDom, isLineActive = false) {
  const cust = (typeof window !== 'undefined' && window.customization && typeof window.customization.get === 'function')
    ? window.customization
    : null;
  const mainAnimationStyle = cust ? (cust.get('lyrics.main_animation_style') || 'apple_flow') : 'apple_flow';
  const highlightReveal = cust ? (cust.get('lyrics.highlight_reveal') || 'dynamic') : 'dynamic';
  const rawIntensity = cust ? cust.get('lyrics.word_motion_intensity') : 1.0;
  const wordMotionIntensity = (rawIntensity !== undefined && rawIntensity !== null) ? Number(rawIntensity) : 1.0;
  const rawSettle = cust ? cust.get('lyrics.syllable_settle_ms') : 520;
  const syllableSettleMs = (rawSettle !== undefined && rawSettle !== null) ? Number(rawSettle) : 520;
  const syllablePopEnabled = cust ? (cust.get('lyrics.syllable_pop_enabled') !== false) : true;
  const syllableStretchEnabled = cust ? (cust.get('lyrics.syllable_stretch_enabled') !== false) : true;
  const fontSizePx = getActiveLyricFontSizePx();
  const lineIdx = (lDom && Number.isInteger(lDom.index))
    ? lDom.index
    : (sylDom && Number.isInteger(sylDom.lineIdx) ? sylDom.lineIdx : undefined);
  const wordIdx = (sylDom && Number.isInteger(sylDom.wordIdx)) ? sylDom.wordIdx : undefined;
  return {
    durationMs: (sylDom && sylDom.durationMs) || 250,
    progress: progress !== null ? progress : 0.5,
    fontSizePx,
    lineIdx,
    wordIdx,
    isChorus: Boolean(lDom && lDom.isChorus),
    isBackground: Boolean(lDom && lDom.isBackground),
    isAdlib: Boolean(lDom && lDom.isAdlib),
    isLineActive: Boolean(isLineActive),
    mainAnimationStyle,
    highlightReveal,
    wordMotionIntensity,
    syllableSettleMs,
    syllablePopEnabled,
    syllableStretchEnabled,
    reducedMotion,
  };
}

function setSyllableState(sylDom, state, fillPct, progress = null, ms = null, lDom = null, isLineActive = false) {
  if (sylDom.state !== state) {
    sylDom.element.classList.remove('future', 'singing', 'passed');
    sylDom.element.classList.add(state);
    sylDom.element.classList.toggle('has-letters', Boolean(sylDom.hasLetters));
    sylDom.state = state;
  }

  const springOpts = getSyllableSpringOpts(sylDom, progress, lDom, isLineActive);
  const revealMode = pickWordRevealModeFn
    ? pickWordRevealModeFn({
        durationMs: sylDom.durationMs,
        numChars: sylDom.numChars,
        highlightReveal: springOpts.highlightReveal,
        mainAnimationStyle: springOpts.mainAnimationStyle,
        reducedMotion,
        hasLetters: Boolean(sylDom.hasLetters),
        isLineSync: lineSyncActive,
        isMultiSyllableWord: Boolean(sylDom.isMultiSyllableWord),
        isPhraseEnd: Boolean(sylDom.isPhraseEnd),
        lineIdx: springOpts.lineIdx,
        wordIdx: springOpts.wordIdx,
        prevDurationMs: sylDom.prevSyl ? sylDom.prevSyl.durationMs : undefined,
        lineMedianDurMs: lDom ? lDom.lineMedianDurMs : undefined,
        lineSylCount: lDom ? lDom.lineSylCount : undefined,
        prevRevealMode: sylDom.prevSyl ? sylDom.prevSyl.revealMode : undefined,
      })
    : 'sweep';
  springOpts.revealMode = revealMode;

  if (sylDom.revealMode !== revealMode) {
    if (sylDom.revealMode === 'letter-rise' && sylDom._hasCharWave) {
      clearCharWaveTransforms(sylDom);
    } else {
      clearRevealInlineStyles(sylDom);
    }
    sylDom.element.setAttribute('data-reveal', revealMode);
    sylDom.revealMode = revealMode;
  }

  if (revealMode === 'sweep' && fillPct !== null) {
    // --fill is a unitless 0..1 fraction; the CSS mask does the padding math.
    const fill = Math.max(0, Math.min(1, fillPct / 100));
    const prevFill = sylDom.fill;
    // Quantize intermediate writes (< 0.005 delta) while preserving exact 0 and 1 endpoints.
    if (prevFill === undefined ||
        ((fill === 0 || fill === 1) && prevFill !== fill) ||
        Math.abs(fill - prevFill) >= 0.005) {
      const fillStr = fill.toFixed(4);
      sylDom.highlightEl.style.setProperty('--fill', fillStr);
      sylDom.fill = fill;
    }
  } else if (revealMode === 'pop') {
    if (state === 'singing') {
      const p = progress !== null ? progress : springOpts.progress;
      const popOp = computeWordPopOpacityFn ? computeWordPopOpacityFn(p) : 1;
      setWordPopOpacity(sylDom, popOp);
    } else if (sylDom.lastPopOpacity !== undefined) {
      sylDom.lastPopOpacity = undefined;
      if (sylDom.highlightEl && sylDom.highlightEl.style) {
        sylDom.highlightEl.style.opacity = '';
      }
    }
  } else if (revealMode === 'bloom') {
    if (state === 'singing') {
      const p = progress !== null ? progress : springOpts.progress;
      const bloomOp = computeWordBloomOpacityFn ? computeWordBloomOpacityFn(p) : 1;
      setWordPopOpacity(sylDom, bloomOp);
    } else if (sylDom.lastPopOpacity !== undefined) {
      sylDom.lastPopOpacity = undefined;
      if (sylDom.highlightEl && sylDom.highlightEl.style) {
        sylDom.highlightEl.style.opacity = '';
      }
    }
  } else if (revealMode === 'letter-rise') {
    if (state === 'singing') {
      const p = progress !== null ? progress : springOpts.progress;
      const intensity = Math.max(0, Math.min(2.0, springOpts.wordMotionIntensity));
      sylDom._hasCharWave = true;
      for (let c = 0; c < sylDom.numChars; c++) {
        const lp = computeLetterRevealProgressFn
          ? computeLetterRevealProgressFn(c, sylDom.numChars, p)
          : p;
        setCharRevealOpacity(sylDom, c, lp);
        if (computeLetterRevealLiftFn && intensity > 0 && springOpts.syllableStretchEnabled !== false) {
          const { y, s } = computeLetterRevealLiftFn(
            c,
            sylDom.numChars,
            p,
            springOpts.fontSizePx,
            intensity,
            springOpts.mainAnimationStyle,
            springOpts.lineIdx ?? 0,
            springOpts.wordIdx ?? 0
          );
          const tf = (Math.abs(y) > 0.05 || Math.abs(s - 1.0) > 0.0005)
            ? `translate3d(0, ${y.toFixed(2)}px, 0) scale(${s.toFixed(4)})`
            : '';
          if (sylDom.baseChars && sylDom.baseChars[c]) sylDom.baseChars[c].style.transform = tf;
          if (sylDom.highlightChars && sylDom.highlightChars[c]) sylDom.highlightChars[c].style.transform = tf;
        } else if (sylDom._hasCharWave) {
          if (sylDom.baseChars && sylDom.baseChars[c]) sylDom.baseChars[c].style.transform = '';
          if (sylDom.highlightChars && sylDom.highlightChars[c]) sylDom.highlightChars[c].style.transform = '';
        }
      }
    } else if (sylDom._hasCharRevealOpacity || sylDom._hasCharWave) {
      clearCharWaveTransforms(sylDom);
    }
  }

  // Optional throttled acoustic ripple on sustained notes when particleType === 'ripples'.
  if (state === 'singing' && sylDom.durationMs >= 400 && !sylDom._rippleEmitted &&
      typeof window !== 'undefined' &&
      window.customizationModules && window.customizationModules.visuals &&
      window.customizationModules.visuals.options.particleType === 'ripples' &&
      typeof window.customizationModules.visuals.emitSustainedNoteRipple === 'function') {
    sylDom._rippleEmitted = true;
    window.customizationModules.visuals.emitSustainedNoteRipple(null, null, sylDom.durationMs);
  } else if (state !== 'singing' && sylDom._rippleEmitted) {
    sylDom._rippleEmitted = false;
  }

  // Per-letter timing: drive each glyph's own mask instead of the syllable-wide fill.
  if (sylDom.hasLetters) {
    if (state === 'passed') {
      for (let c = 0; c < sylDom.numChars; c++) setCharFill(sylDom, c, 1);
    } else if (state === 'future') {
      for (let c = 0; c < sylDom.numChars; c++) setCharFill(sylDom, c, 0);
    } else if (state === 'singing' && typeof ms === 'number') {
      for (let c = 0; c < sylDom.numChars; c++) {
        const L = sylDom.letters[c];
        let f;
        if (!L || !Number.isFinite(L.startTimeMs) || !Number.isFinite(L.endTimeMs)) {
          f = (fillPct || 0) / 100;
        } else if (ms >= L.endTimeMs) {
          f = 1;
        } else if (ms <= L.startTimeMs) {
          f = 0;
        } else {
          f = (ms - L.startTimeMs) / (L.endTimeMs - L.startTimeMs);
        }
        setCharFill(sylDom, c, f);
      }
    }
  }

  // Route Classic Dynamic (Legacy) to its isolated module so modern spring presets stay pure.
  if (springOpts.mainAnimationStyle === 'classic_vibrato' && !reducedMotion && applyLegacySyllableMotionFn) {
    if (lyricSpringEngine) lyricSpringEngine.clearOne(sylDom);
    if (sylDom._hasCharWave || sylDom._hasCharRevealOpacity) clearCharWaveTransforms(sylDom);
    applyLegacySyllableMotionFn(sylDom, state, {
      progress: progress !== null ? progress : springOpts.progress,
      ms,
      lDom,
      amp: motionScaleFactor() * sectionDrive,
      reducedMotion,
    });
    return;
  }

  // Switching away from Classic Dynamic (Legacy): ensure zero leftover legacy transforms.
  if (clearLegacySyllableTransformsFn && (sylDom._hasLegacyMotion || sylDom.anticipation)) {
    clearLegacySyllableTransformsFn(sylDom);
  }

  // Feed the unified expressive spring engine (zero transform writes when reducedMotion).
  if (lyricSpringEngine) {
    lyricSpringEngine.setTarget(sylDom, state, springOpts);
  }

  // In `letter-rise` mode, per-letter wave lift is already driven in lockstep with
  // per-letter opacity above so the rise and illumination never diverge.
  // In `bloom` mode, the whole word swells as one luminous unit without conflicting char waves.
  if (revealMode === 'letter-rise' || revealMode === 'bloom') return;

  // Smooth duration-blended single-pass held-note char effect with Hann boundary fade.
  const sustainWeight = computeSustainWeightFn
    ? computeSustainWeightFn(sylDom.durationMs)
    : (sylDom.durationMs >= 650 ? 1 : 0);
  if (state === 'singing' && !reducedMotion && computeCharHoldTransformFn &&
      sustainWeight > 0.05 && sylDom.numChars > 1 &&
      springOpts.mainAnimationStyle !== 'minimal_fade' &&
      springOpts.mainAnimationStyle !== 'classic_vibrato' &&
      springOpts.wordMotionIntensity > 0) {
    sylDom._hasCharWave = true;
    const p = springOpts.progress;
    const intensity = Math.max(0, Math.min(2.0, springOpts.wordMotionIntensity));
    const effectId = pickHoldEffectFn
      ? pickHoldEffectFn(springOpts.lineIdx ?? 0, springOpts.wordIdx ?? 0)
      : 'wave_glide';
    for (let c = 0; c < sylDom.numChars; c++) {
      const { y, s } = computeCharHoldTransformFn(
        effectId,
        c,
        sylDom.numChars,
        p,
        sustainWeight,
        springOpts.fontSizePx,
        intensity
      );
      const tf = (Math.abs(y) > 0.05 || Math.abs(s - 1.0) > 0.0005)
        ? `translate3d(0, ${y.toFixed(2)}px, 0) scale(${s.toFixed(4)})`
        : '';
      if (sylDom.baseChars && sylDom.baseChars[c]) sylDom.baseChars[c].style.transform = tf;
      if (sylDom.highlightChars && sylDom.highlightChars[c]) sylDom.highlightChars[c].style.transform = tf;
    }
  } else if (state === 'singing' && !reducedMotion && computeCharWaveBumpFn &&
      sustainWeight > 0.05 && sylDom.numChars > 1 &&
      springOpts.mainAnimationStyle !== 'minimal_fade' &&
      springOpts.mainAnimationStyle !== 'classic_vibrato' &&
      springOpts.wordMotionIntensity > 0) {
    sylDom._hasCharWave = true;
    const p = springOpts.progress;
    const intensity = Math.max(0, Math.min(2.0, springOpts.wordMotionIntensity));
    for (let c = 0; c < sylDom.numChars; c++) {
      const bump = computeCharWaveBumpFn(c, sylDom.numChars, p, sylDom.durationMs) * intensity;
      const tf = bump > 0.002
        ? `translate3d(0, ${(-0.055 * springOpts.fontSizePx * bump).toFixed(2)}px, 0) scale(${(1 + 0.035 * bump).toFixed(4)})`
        : '';
      if (sylDom.baseChars && sylDom.baseChars[c]) sylDom.baseChars[c].style.transform = tf;
      if (sylDom.highlightChars && sylDom.highlightChars[c]) sylDom.highlightChars[c].style.transform = tf;
    }
  } else if (sylDom._hasCharWave) {
    clearCharWaveTransforms(sylDom);
  }
}

// =========================================================
// Instrumental break countdown
// Long instrumental sections used to look like a frozen app: nothing was being
// sung and nothing on screen moved. A quiet countdown fills those breaks.
// =========================================================
const GAP_MIN_MS = (_paprikaMods && _paprikaMods.GAP_MIN_MS) || 3200;
const GAP_ARRIVE_MS = 400;
const GAP_EXIT_MS = 460;
const _computeInterludeDotsState = _paprikaMods && typeof _paprikaMods.computeInterludeDotsState === 'function'
  ? _paprikaMods.computeInterludeDotsState
  : null;
const _shouldShowInterlude = _paprikaMods && typeof _paprikaMods.shouldShowInterlude === 'function'
  ? _paprikaMods.shouldShowInterlude
  : null;
const _interludeOut = _paprikaMods && typeof _paprikaMods.createInterludeDotsOutput === 'function'
  ? _paprikaMods.createInterludeDotsOutput()
  : {
      envelope: 0,
      breath: 1,
      dots: [
        { fill: 0, opacity: 0, scale: 1 },
        { fill: 0, opacity: 0, scale: 1 },
        { fill: 0, opacity: 0, scale: 1 },
      ],
    };

let gapChip = null;      // the live 3-dot interlude row
let gapChipDots = null;  // cached [dot0, dot1, dot2] elements
let gapSpanMs = 0;       // remaining ms when it appeared, minus arrival window
let gapSpanIdx = -1;     // the next line the span was measured against
let gapArrived = false;  // the collapse has started
let gapStartMs = 0;      // start of the active interlude for elapsedMs / breath
let gapLastOp = ['', '', ''];
let gapLastTf = ['', '', ''];
let gapLastGlow = ['', '', ''];
let introDotsEls = null;
let introLastOp = ['', '', ''];
let introLastTf = ['', '', ''];
let introLastGlow = ['', '', ''];

const GAP_CHIP_HTML = '<span class="gap-dot"></span><span class="gap-dot"></span><span class="gap-dot"></span>';

function applyInterludeDots(dotEls, lastOp, lastTf, progress, elapsedMs, remainingMs, lastGlow) {
  if (!dotEls || dotEls.length < 3 || !_computeInterludeDotsState) return;
  const st = _computeInterludeDotsState(
    {
      progress,
      elapsedMs,
      remainingMs,
      isPlaying,
      reducedMotion,
    },
    _interludeOut
  );
  for (let i = 0; i < 3; i++) {
    const el = dotEls[i];
    if (!el || !el.style) continue;
    const d = st.dots[i];
    const opStr = d.opacity.toFixed(3);
    if (lastOp[i] !== opStr) {
      lastOp[i] = opStr;
      el.style.opacity = opStr;
    }
    const scStr = d.scale.toFixed(3);
    const yStr = (d.y || 0).toFixed(2);
    const tfStr = reducedMotion ? 'none' : `translate3d(0, ${yStr}px, 0) scale3d(${scStr}, ${scStr}, 1)`;
    if (lastTf[i] !== tfStr) {
      lastTf[i] = tfStr;
      el.style.transform = tfStr;
    }
    if (lastGlow && typeof el.style.setProperty === 'function') {
      const glowStr = (d.glow || 0).toFixed(2);
      if (lastGlow[i] !== glowStr) {
        lastGlow[i] = glowStr;
        el.style.setProperty('--dot-glow', glowStr);
      }
    }
  }
}

function hideGapIndicator() {
  gapChip = null;
  gapChipDots = null;
  gapSpanMs = 0;
  gapSpanIdx = -1;
  gapArrived = false;
  gapStartMs = 0;
  gapLastOp[0] = gapLastOp[1] = gapLastOp[2] = '';
  gapLastTf[0] = gapLastTf[1] = gapLastTf[2] = '';
  gapLastGlow[0] = gapLastGlow[1] = gapLastGlow[2] = '';
  document.querySelectorAll('.gap-indicator').forEach(el => el.remove());
  document.body.classList.remove('gap-active');
}

function ensureGapChip(nextLineElement) {
  if (Settings.get('showCountdownChip', '1') === '0') return null;
  let el = (gapChip && gapChip.isConnected) ? gapChip : document.getElementById('gap-indicator');
  const revived = !!el && el !== gapChip;
  const fresh = !el;
  if (fresh) {
    el = document.createElement('div');
    el.id = 'gap-indicator';
    el.className = 'gap-indicator';
    el.setAttribute('aria-hidden', 'true');
    el.innerHTML = GAP_CHIP_HTML;
    gapChip = el;
    gapChipDots = el.querySelectorAll ? Array.from(el.querySelectorAll('.gap-dot')) : null;
    gapLastOp[0] = gapLastOp[1] = gapLastOp[2] = '';
    gapLastTf[0] = gapLastTf[1] = gapLastTf[2] = '';
  } else if (revived) {
    gapChip = el;
    gapChipDots = el.querySelectorAll ? Array.from(el.querySelectorAll('.gap-dot')) : null;
    el.classList.remove('leaving', 'arrived', 'sizing');
    el.style.height = '';
  } else if (!gapChipDots && el.querySelectorAll) {
    gapChipDots = Array.from(el.querySelectorAll('.gap-dot'));
  }

  const parent = nextLineElement ? nextLineElement.parentNode : null;
  if (parent === container && el.nextElementSibling !== nextLineElement) {
    container.insertBefore(el, nextLineElement);
  } else if (!el.isConnected) {
    container.appendChild(el);
  }
  if (!el.classList.contains('visible')) el.classList.add('visible');

  if (fresh || revived) {
    if (container) document.body.classList.add('gap-active');
    el.style.height = 'auto';
    const natural = el.offsetHeight;
    el.classList.add('sizing');
    el.style.transition = 'none';
    el.style.height = '0px';
    el.offsetHeight;
    el.style.transition = '';
    el.addEventListener('transitionend', function onGrow(event) {
      if (event.propertyName !== 'height') return;
      el.removeEventListener('transitionend', onGrow);
      if (!el.classList.contains('arrived') && !el.classList.contains('leaving')) {
        el.style.height = '';
        el.classList.remove('sizing');
      }
    });
    requestAnimationFrame(() => {
      if (el.isConnected && el.style.height === '0px') {
        el.style.height = `${natural}px`;
      }
    });
  }
  return el;
}

function closeGapChip() {
  const el = gapChip;
  gapChip = null;
  gapChipDots = null;
  gapSpanMs = 0;
  gapSpanIdx = -1;
  gapStartMs = 0;
  gapLastOp[0] = gapLastOp[1] = gapLastOp[2] = '';
  gapLastTf[0] = gapLastTf[1] = gapLastTf[2] = '';
  gapLastGlow[0] = gapLastGlow[1] = gapLastGlow[2] = '';
  const arrived = gapArrived;
  gapArrived = false;
  document.body.classList.remove('gap-active');
  if (!el || !el.isConnected) return;
  if (arrived) {
    setTimeout(() => el.remove(), GAP_EXIT_MS);
    return;
  }
  el.classList.remove('sizing');
  el.classList.add('leaving', 'sizing');
  el.style.height = '0px';
  setTimeout(() => el.remove(), GAP_EXIT_MS);
}

function updateGapIndicator(ms) {
  if (!container) return;
  if (Settings.get('showCountdownChip', '1') === '0') {
    if (gapChip) closeGapChip();
    return;
  }

  if (syncGlideInFlight()) {
    if (gapChip) closeGapChip();
    return;
  }

  const info = _shouldShowInterlude
    ? _shouldShowInterlude(ms, lyrics, { isPlaying, wasShowing: !!gapChip, gapMinMs: GAP_MIN_MS })
    : { show: false, kind: 'none', nextIdx: -1, elapsedMs: 0, remainingMs: 0, gapLengthMs: 0 };

  // Intro gaps are rendered exclusively by #intro-dots — never render both.
  if (!info.show || info.kind !== 'mid') {
    if (gapChip) closeGapChip();
    return;
  }

  const { nextIdx, remainingMs } = info;
  if (gapChip && gapSpanIdx !== nextIdx) closeGapChip();

  const nextDom = lyricDom[nextIdx];
  const el = ensureGapChip(nextDom && nextDom.element);
  if (!el) return;

  if (gapSpanIdx !== nextIdx || gapSpanMs <= 0) {
    gapSpanIdx = nextIdx;
    gapSpanMs = Math.max(1, remainingMs - GAP_ARRIVE_MS);
    gapStartMs = ms;
    gapArrived = false;
  }

  const progress = Math.min(1, Math.max(0, 1 - (remainingMs - GAP_ARRIVE_MS) / gapSpanMs));
  const elapsedMs = Math.max(0, ms - gapStartMs);
  applyInterludeDots(gapChipDots, gapLastOp, gapLastTf, progress, elapsedMs, remainingMs, gapLastGlow);

  if (!gapArrived && progress >= 1) {
    gapArrived = true;
    el.classList.add('arrived', 'sizing');
    el.style.height = '0px';
  }
}

function resetLineToFuture(lDom) {
  if (!lDom) return;
  if (lDom.element && lDom.element.classList) lDom.element.classList.remove('is-settling');
  if (lDom.isFuture && !lDom.isPassed) return;
  lDom.isPassed = false;
  lDom.isFuture = true;
  for (let wIdx = 0; wIdx < lDom.words.length; wIdx++) {
    const wDom = lDom.words[wIdx];
    for (let sIdx = 0; sIdx < wDom.syllables.length; sIdx++) {
      const sDom = wDom.syllables[sIdx];
      clearCharWaveTransforms(sDom);
      if (lyricSpringEngine) lyricSpringEngine.clearOne(sDom);
      setSyllableState(sDom, 'future', 0, null, null, lDom);
    }
  }
}

// Used on hard playhead jumps / seeks so no stale "sung" styling survives.
function resetAllLines() {
  for (let i = 0; i < lyricDom.length; i++) resetLineToFuture(lyricDom[i]);
  lastRenderEnd = 0;
  lastActiveSig = "";
}

// =========================================================
// Fitting a line to the column
//
// The lyric column CLIPS sideways (`#lyrics-container` is `overflow-x: clip`), so a run the
// column cannot hold simply loses its tail with no way to reach it — "a word or two goes
// beyond the screen". Wrapping already covers every run with a space in it. What is left
// cannot be broken by any CSS: the syllables are `inline-block`s inside an `inline-flex`
// word, so a long word and a line-synced line in a script that writes no spaces at all
// (Japanese, Chinese) are each ONE run.
//
// Two remedies, one per thing that overflows:
//
//   * a WORD wider than the whole column wraps between its syllables at full size, as a
//     block of its own (`.is-wrapped`, see .word-group in style.css), and
//   * a single SYLLABLE wider than the row it is on — which no break can help — is scaled,
//     through `--line-fit`, a ratio multiplied into the shared lyric size for that line
//     only (see .line in style.css), so the translation and backing-vocal layers follow it
//     and a zoom, a fullscreen multiplier or a font change keeps composing on top.
//
// Both are decided from canvas metrics: the DOM lays an inline-block syllable out by its own
// advance width, which is what `measureText` returns for it, so no line has to be laid out
// to be fitted — the half of a 400-line song that `content-visibility: auto` is deliberately
// skipping stays skipped. The translation layer is not measured: it is real text with
// `overflow-wrap: anywhere`, so it breaks rather than overflowing whatever the script.
const LYRIC_FIT_HEADROOM = 0.93;   // slack for the active line's 1.025 scale and a sung syllable's pop
const LYRIC_FIT_MIN = 0.05;        // a floor only so a pathological line cannot reach 0
let lyricFitCanvas = null;         // one canvas, reused: allocating one per pass is the whole cost

// The width of each word (the sum of its syllables) and of the widest single syllable, in px
// at the size the line would have unfitted.
function lyricFitMetrics(ctx, lDom, sizePx, italic, spacingEm) {
  // `letterSpacing` on a canvas context is Chromium 99+; where it is missing the spacing
  // is added by hand, so the estimate is never the smaller of the two.
  const spaced = 'letterSpacing' in ctx;
  ctx.font = `${italic ? 'italic ' : ''}${ctx.lyricWeight} ${sizePx}px ${ctx.lyricFamily}`;
  if (spaced) ctx.letterSpacing = (spacingEm * sizePx) + 'px';
  const spacePx = ctx.measureText(' ').width || (sizePx * 0.25);

  const words = [];
  let widest = 0;
  let totalLine = 0;
  for (const word of (lDom && lDom.words) || []) {
    let total = 0;
    for (const syl of word.syllables) {
      const text = syl.text || '';
      if (!text) continue;
      const width = ctx.measureText(text).width
        + (spaced ? 0 : spacingEm * sizePx * Array.from(text).length);
      total += width;
      if (width > widest) widest = width;
    }
    words.push(total);
    totalLine += total + spacePx;
  }
  return { words, widest, totalLineWidth: Math.max(0, totalLine - spacePx) };
}

// Fits every line to the column it is in. Idempotent and cheap: no line is laid out, and a
// line that already fits is never written to (a song must not change size line by line).
// In PiP and small windows, pre-factors --cust-lyrics-active-scale and active offsets
// so active lines never clip off-screen or truncate at the right edge.
function fitLyricLines() {
  const container = document.getElementById('lyrics-container');
  if (!container || !lyricDom || !lyricDom.length) return;
  const sample = lyricDom.find((l) => l && l.element && l.element.parentElement === container);
  if (!sample) return;

  // The column and the type it is measured in: one style read and one width read for the
  // whole pass, not one per line.
  const info = getComputedStyle(sample.element);
  const baseSize = parseFloat(info.fontSize) / (sample.fit || 1);
  const column = sample.element.clientWidth;
  if (!baseSize || !isFinite(baseSize) || !column) return;   // folded away: nothing to fit to

  // Retrieve active line scale and active offset to prevent clipping in small/PiP windows
  let activeScale = 1.08;
  let activeOffsetX = 2;
  if (window.customization && typeof window.customization.get === 'function') {
    activeScale = Number(window.customization.get('lyrics.active_scale') || 1.08);
    activeOffsetX = Number(window.customization.get('lyrics.active_offset_x') || 2);
  } else if (typeof document !== 'undefined') {
    const rootStyle = getComputedStyle(document.documentElement);
    const scaleCss = rootStyle.getPropertyValue('--cust-lyrics-active-scale')
      || rootStyle.getPropertyValue('--cust-lyric-active-scale');
    if (scaleCss) {
      const parsedScale = parseFloat(scaleCss);
      if (parsedScale > 0) activeScale = parsedScale;
    }
    const offCss = getComputedStyle(document.documentElement).getPropertyValue('--cust-lyric-active-offset-x');
    if (offCss) {
      const parsedOff = parseFloat(offCss);
      if (!isNaN(parsedOff)) activeOffsetX = Math.max(0, parsedOff);
    }
  }

  const ctx = lyricFitCanvas || (lyricFitCanvas = document.createElement('canvas').getContext('2d'));
  ctx.lyricFamily = info.fontFamily;
  ctx.lyricWeight = info.fontWeight;
  const spacingEm = 0.01;   // .line's letter-spacing, in em
  ctx.font = `${info.fontWeight} ${baseSize}px ${info.fontFamily}`;
  if ('letterSpacing' in ctx) ctx.letterSpacing = (spacingEm * baseSize) + 'px';
  const spacePx = ctx.measureText(' ').width || baseSize * 0.25;

  const usable = Math.max(1, column - spacePx - Math.abs(activeOffsetX));
  const effectiveColumn = Math.max(1, usable / Math.max(1.0, activeScale));

  // The widths depend on the type, never on the column, so they are cached per line and
  // reused for every resize: dragging a window edge would otherwise re-measure a whole
  // song on each frame (24ms for 400 lines, measured), to answer a question whose answer
  // only changes when the COLUMN changed.
  const typeKey = `${baseSize}|${info.fontFamily}|${info.fontWeight}`;
  for (const lDom of lyricDom) {
    if (!lDom || !lDom.element) continue;
    const sizePx = baseSize * (lDom.isBackground ? 0.72 : 1);
    const lineKey = typeKey + (lDom.isBackground ? '|italic' : '');
    if (lDom.fitKey !== lineKey) {
      lDom.fitMetrics = lyricFitMetrics(ctx, lDom, sizePx, lDom.isBackground, spacingEm);
      lDom.fitKey = lineKey;
    }
    const metrics = lDom.fitMetrics;
    // A word wider than the available column gets its own block and wraps between syllables.
    // Toggled rather than rebuilt, and only when the answer changes, so a resize that
    // changes nothing writes nothing: `word.element` holds the syllables the wipe and the
    // motion work on, and moving them would rebuild what this is protecting.
    const words = lDom.words || [];
    for (let w = 0; w < words.length; w++) {
      const want = metrics.words[w] > effectiveColumn;
      if (want !== !!words[w].wrapped) {
        words[w].wrapped = want;
        words[w].element.classList.toggle('is-wrapped', want);
      }
    }

    // Precalculate widest unbroken segment accounting for active-line scale
    let widestBlock = metrics.widest * activeScale;
    for (let w = 0; w < words.length; w++) {
      if (!words[w].wrapped) {
        const wordW = (metrics.words[w] || 0) * activeScale;
        if (wordW > widestBlock) widestBlock = wordW;
      }
    }

    // In small / PiP windows, prevent single unbroken lines from clipping past column
    if (words.length <= 1 && !(words[0] && words[0].wrapped) && metrics.totalLineWidth) {
      const totalW = metrics.totalLineWidth * activeScale;
      if (totalW > widestBlock) widestBlock = totalW;
    }

    const fit = widestBlock > usable ? (usable * LYRIC_FIT_HEADROOM) / widestBlock : 1;
    const current = lDom.fit || 1;
    if (fit < 1) {
      // Only write when the ratio moves: a resize that changed nothing else must not
      // rewrite hundreds of inline styles.
      const wanted = Math.max(LYRIC_FIT_MIN, fit);
      if (Math.abs(current - wanted) > 0.001) {
        lDom.element.style.setProperty('--line-fit', wanted.toFixed(4));
        lDom.fit = wanted;
      }
    } else if (current !== 1) {
      lDom.element.style.removeProperty('--line-fit');
      lDom.fit = 1;
    }
  }
}

window.loadLyrics = function(data, title, artist, sourceName, initialElapsedMs, trackKey, savedLatencyOffset, plan, offsetIsDefault, attribution) {
  currentLyricsSource = sourceName || "";
  if (attribution && typeof attribution === 'object') {
    currentAttribution = attribution;
  } else {
    currentAttribution = null;
  }
  renderCreditsInSettings();
  wakeRenderLoop();
  activeScrollLineIdx = -1;
  if (lyricSpringEngine) lyricSpringEngine.clearAll();
  if (lineCascadeEngine) lineCascadeEngine.clearAll();
  lastWrittenScrollTop = -1;
  lastWrittenScrollLeft = -1;
  cachedIntroDotsEl = null;
  cachedIntroDotsDisplay = '';
  try {
    const titleEl = document.getElementById('title');
    const artistEl = document.getElementById('artist');

    if (titleEl) titleEl.textContent = title;
    if (artistEl) artistEl.textContent = artist;
    const sideTitleEl = document.getElementById('side-title');
    if (sideTitleEl) sideTitleEl.textContent = title;
    const sideArtistEl = document.getElementById('side-artist');
    if (sideArtistEl) sideArtistEl.textContent = artist;

    currentTrackKey = trackKey || "";
    // What the local-TTML panel acts on: the library keys bindings on the
    // title/artist/album/duration the resolver sees, so keep them here.
    currentTrackMeta = { title: title || "", artist: artist || "" };
    if (document.body.classList.contains('settings-open')) refreshTtml();
    currentTrackOffsetIsDefault = !!offsetIsDefault;
    latencyOffsetMs = (typeof savedLatencyOffset === 'number' && !isNaN(savedLatencyOffset)) ? savedLatencyOffset : DEFAULT_LATENCY_MS;
    // Latency precedence:
    // 1. Saved per-track nudge: always wins if track was nudged explicitly
    // 2. Active profile baseline latency: applies if no per-track nudge exists
    // 3. True 0ms if default latency is off and profile is 0ms
    if (!offsetIsDefault) {
      // Saved per-track nudge: always wins, switch or no switch.
    } else {
      const profLatency = (window.ProfileManager && typeof window.ProfileManager.getActiveProfileLatency === 'function')
        ? window.ProfileManager.getActiveProfileLatency()
        : null;
      if (typeof profLatency === 'number') {
        latencyOffsetMs = profLatency;
      } else if (!useDefaultLatency) {
        latencyOffsetMs = 0;
      }
    }
    // Auto latency runs last, so it can only ever replace the host's DEFAULT for
    // this track — never an offset the user chose, and never with a live
    // timeline to correct against. See takeAutoLatency.
    lastAutoLatencyMs = 0;
    lastAutoTrackKey = "";
    const autoOffset = takeAutoLatency(offsetIsDefault);
    if (typeof autoOffset === 'number') {
      latencyOffsetMs = autoOffset;
      lastAutoLatencyMs = autoOffset;
      // Remember which track opened on the auto value: a later manual nudge on
      // this same track is the measured residual for this player, and teaches
      // the trim (see window.adjustLatency). Any other track's nudge is just a
      // preference and must not move it.
      lastAutoTrackKey = currentTrackKey || "";
    }
    if (window.renderLatencySlider) window.renderLatencySlider();
    syncSettingsPanel();

    glideUntilMs = 0;
    seekRollback = null;
    playheadMs = typeof initialElapsedMs === 'number' ? initialElapsedMs : 0;
    // A new track is a landing: the wipe may start anywhere.
    renderMs = playheadMs;
    targetDriftMs = 0;
    anchorPosMs = playheadMs;
    anchorWallMs = performance.now();
    lastDisplayedSecond = -1;
    // Fresh track: clear per-second throttle state before updateTimer so the
    // on-art/side fills always repaint, even at the same second.
    lastSideFillSecond = -1;
    lastArtFillSecond = -1;
    updateTimer(playheadMs);

    activeLineIdx = -1;
    lastActiveSig = "";
    lastRenderEnd = 0;
    userScrolledRecently = false;
    scrollVelocity = 0;
    lyrics = [];
    lyricDom = [];
    hideGapIndicator();

    if (!container) return;
    if (data !== null && data !== undefined && !Array.isArray(data)) {
      throw new TypeError('Invalid lyrics payload');
    }
    const validLines = Array.isArray(data)
      ? data.filter((line) => line && typeof line === 'object' && (Array.isArray(line.words) || typeof line.text === 'string'))
      : [];

    cancelViewFade();
    container.replaceChildren();

    if (validLines.length === 0) {
      document.body.classList.remove('static-lyrics');
      chorusCount = 0;
      beatPlan = null;
      beatBpm = 0;
      stopBeatEngine();
      stopMomentEngine();
      if (window.customizationModules && window.customizationModules.stasis) {
        window.customizationModules.stasis.exitStasis();
      }
      const box = document.createElement('div');
      box.className = 'lyrics-empty';
      const icon = document.createElement('div');
      icon.className = 'lyrics-empty-icon';
      const msg = document.createElement('div');
      msg.className = 'lyrics-empty-text';
      msg.textContent = 'No lyrics available for this track';
      const hint = document.createElement('div');
      hint.className = 'lyrics-empty-hint';
      hint.textContent = 'The resolver could not find a synced source.';
      box.appendChild(icon);
      box.appendChild(msg);
      box.appendChild(hint);
      container.appendChild(box);
      fadeInView();
      renderCornerAttribution();
      return;
    }

    const isStaticTrack = validLines.length > 0 && validLines.every((l) => Boolean(l && l.isStatic));
    document.body.classList.toggle('static-lyrics', isStaticTrack);

    // Defensive line normalization (ensure .words and word .syllables exist)
    lyrics = validLines.map((rawLine) => {
      const line = Object.assign({}, rawLine);
      const startMs = Number.isFinite(line.startTimeMs) ? line.startTimeMs : 0;
      const endMs = Number.isFinite(line.endTimeMs) ? line.endTimeMs : startMs + 4000;
      line.startTimeMs = startMs;
      line.endTimeMs = endMs;
      const rawWords = Array.isArray(line.words) ? line.words : [];
      if (rawWords.length === 0 && typeof line.text === 'string' && line.text.trim()) {
        line.words = line.text.trim().split(/\s+/).map((tok) => ({
          text: tok,
          startTimeMs: startMs,
          endTimeMs: endMs,
          syllables: [{ text: tok, startTimeMs: startMs, endTimeMs: endMs }]
        }));
      } else {
        line.words = rawWords.map((w) => {
          const word = (w && typeof w === 'object') ? Object.assign({}, w) : { text: String(w || '') };
          const wStart = Number.isFinite(word.startTimeMs) ? word.startTimeMs : startMs;
          const wEnd = Number.isFinite(word.endTimeMs) ? word.endTimeMs : endMs;
          word.startTimeMs = wStart;
          word.endTimeMs = wEnd;
          if (!Array.isArray(word.syllables) || word.syllables.length === 0) {
            word.syllables = [{ text: word.text || '', startTimeMs: wStart, endTimeMs: wEnd }];
          }
          return word;
        });
      }
      return line;
    });

    lyrics = data.map(line => {
      line.words = prepareLineFallbackWords(line);

      // Connect words across natural pauses so the wipe glides continuously without teleporting
      const allSyllables = [];
      line.words.forEach(w => w.syllables.forEach(s => allSyllables.push(s)));
      for (let k = 0; k < allSyllables.length - 1; k++) {
        const cur = allSyllables[k];
        const next = allSyllables[k + 1];
        const gap = next.startTimeMs - cur.endTimeMs;
        if (gap > 0 && gap <= MAX_GAP_BRIDGE_MS) {
          cur.endTimeMs = next.startTimeMs; // Seamlessly hand off to the next word
        }
      }

      return line;
    });

    // Structure pass: hooks (repeated lines) get their own animation pool, and
    // one/two-word asides are treated as ad-libs.
    const chorusLineCount = detectChorusSections(lyrics);

    const dotsEl = document.createElement('div');
    dotsEl.className = 'intro-dots';
    dotsEl.id = 'intro-dots';
    dotsEl.appendChild(document.createElement('span')).className = 'dot';
    dotsEl.appendChild(document.createElement('span')).className = 'dot';
    dotsEl.appendChild(document.createElement('span')).className = 'dot';
    container.appendChild(dotsEl);
    cachedIntroDotsEl = dotsEl;
    cachedIntroDotsDisplay = '';
    introDotsEls = dotsEl.querySelectorAll ? Array.from(dotsEl.querySelectorAll('.dot')) : null;
    introLastOp[0] = introLastOp[1] = introLastOp[2] = '';
    introLastTf[0] = introLastTf[1] = introLastTf[2] = '';

    ensureLyricsDelegation(container);

    lyricDom = lyrics.map((line, lIdx) => {
      const lineDiv = document.createElement('div');
      lineDiv.className = 'line'
        + (line.isBackground ? ' backing-vocal' : '')
        + (line.isChorus ? ' is-chorus' : '')
        + (line.isAdlib ? ' is-adlib' : '');
      lineDiv.id = `line-${lIdx}`;
      // Keyboard seeking: lines are focusable buttons for assistive tech, but
      // only the active line is a tab stop (roving tabindex). Giving every line
      // tabIndex=0 made a 150-line song 150 tab stops between the header and the
      // transport. updateLineDepthOfField sets the active line back to 0.
      lineDiv.tabIndex = -1;
      lineDiv.setAttribute('role', 'button');
      lineDiv.setAttribute('data-line-idx', String(lIdx));

      const wordsDom = line.words.map((w, wIdx) => {
        const wordSpan = document.createElement('span');
        wordSpan.className = 'word-group';
        wordSpan.id = `w-${lIdx}-${wIdx}`;

        const syllablesDom = w.syllables.map((s, sIdx) => {
          const sylSpan = document.createElement('span');
          sylSpan.className = 'syllable future';
          sylSpan.id = `s-${lIdx}-${wIdx}-${sIdx}`;

          const baseSpan = document.createElement('span');
          baseSpan.className = 'syllable-base';
          baseSpan.textContent = s.text;

          const highlightSpan = document.createElement('span');
          highlightSpan.className = 'syllable-highlight';
          highlightSpan.textContent = s.text;

          sylSpan.appendChild(baseSpan);
          sylSpan.appendChild(highlightSpan);
          wordSpan.appendChild(sylSpan);

          // Glyphs are NOT split here: most lines are never on screen, and a long
          // song would otherwise build tens of thousands of spans up front. Each
          // line splits itself the first time it enters the render window.
          const rawLetters = Array.isArray(s.letters) ? s.letters : null;

          return {
            element: sylSpan,
            baseEl: baseSpan,
            highlightEl: highlightSpan,
            baseChars: [],
            highlightChars: [],
            numChars: Array.from(s.text).length,
            state: 'future',
            fill: 0,
            lineIdx: lIdx,
            wordIdx: wIdx,
            isExtended: s.isExtended,
            durationMs: Math.max(150, (s.endTimeMs - s.startTimeMs) || 0),
            startTimeMs: s.startTimeMs,
            endTimeMs: s.endTimeMs,
            motionD0: 0,
            motionW: 0,
            hasLetters: false,
            hydrated: false,
            letters: null,
            pendingLetters: rawLetters,
            text: s.text
          };
        });

        lineDiv.appendChild(wordSpan);

        if (wIdx < line.words.length - 1) {
          const spaceSpan = document.createElement('span');
          spaceSpan.className = 'word-space';
          spaceSpan.textContent = ' ';
          lineDiv.appendChild(spaceSpan);
        }

        return {
          element: wordSpan,
          syllables: syllablesDom
        };
      });

      // Subordinate translation / transliteration layer (hidden when toggled off).
      if (!line.isBackground) {
        if (line.transliteration) {
          const secRomaji = document.createElement('div');
          secRomaji.className = 'line-secondary line-romaji';
          secRomaji.textContent = line.transliteration;
          lineDiv.appendChild(secRomaji);
        }
        if (line.translation && line.translation !== line.transliteration) {
          const secTrans = document.createElement('div');
          secTrans.className = 'line-secondary line-trans';
          secTrans.textContent = line.translation;
          lineDiv.appendChild(secTrans);
        }
      }

      container.appendChild(lineDiv);

      const lineDomObj = {
        element: lineDiv,
        index: lIdx,
        isActive: false,
        isPassed: false,
        isFuture: true,
        isChorus: !!line.isChorus,
        isAdlib: !!line.isAdlib,
        isBackground: !!line.isBackground,
        specialsUsed: 0,
        hydrated: false,
        dofTier: null,
        words: wordsDom
      };

      if (window.customizationModules && window.customizationModules.typography) {
        window.customizationModules.typography.onLineCreated(lineDomObj);
      }

      return lineDomObj;
    });

    // On-screen contribution & credit attribution at bottom of lyrics container (Section 6)
    appendLyricsCredits(container, currentAttribution, sourceName);
    renderCornerAttribution();

    // Reported in Diagnostics so the pools can be verified per track.
    chorusCount = chorusLineCount;

    // Beat-synced pulse: adopt the rhythm plan resolved on the Python side
    // (core/beat.py) and (re)start the engine. A track with too little
    // rhythmic evidence to justify a pulse arrives as null and stays silent.
    beatPlan = (plan && Array.isArray(plan.runs) && plan.runs.length > 0) ? plan : null;
    beatBpm = beatPlan ? beatPlan.bpm : 0;
    startBeatEngine();
    // The moments are derived here, where both inputs exist: the rhythm plan and
    // the freshly flagged chorus lines. A track change therefore rebuilds them in
    // the same move that rebuilds the pulse.
    startMomentEngine();

    applySecondaryVisibility();
    // The card now shows this track's title/artist, so its height may have changed.
    syncLyricsClearance();
    // A new track must paint at its own elapsed and scroll to its own line even
    // while paused: the render loop exits when playback stops, and without this
    // the fresh lyrics sit at the inherited playhead of the PREVIOUS song — off
    // screen, unsynced — until the user clicks a line (which forces a hydrated
    // render at the click position). Seeding the active window before painting
    // keeps the paused render one-shot: this paints once, then sleeps again.
    // Every line is fitted to the column before the first paint and before computing
    // scroll anchors: a line whose widest word does not fit would otherwise clip
    // and leave targetScrollY stale after font-size fitting.
    fitLyricLines();
    if (isStaticTrack) {
      container.scrollTop = 0;
      container.scrollLeft = 0;
      renderProgress(playheadMs + latencyOffsetMs);
    } else {
      updateLineDepthOfField([0]);
      renderProgress(playheadMs + latencyOffsetMs);
      if (activeLineIdx >= 0 && lyricDom[activeLineIdx]) {
        scrollToActiveCluster([activeLineIdx]);
        updateLineDepthOfField([activeLineIdx]);
      } else {
        scrollToActiveCluster([0]);
        updateLineDepthOfField(activeLineIdx >= 0 ? [activeLineIdx] : []);
      }
    }
    fadeInView();
    // A fresh payload may change what the track's timing actually is;
    // re-resolve the line lighting under the (persisted) preference now
    // that the lines exist and the first paint has landed.
    resolveLineSync();
  } catch (err) {
    console.error("Error in loadLyrics:", err);
    if (container) {
      container.replaceChildren();
      const box = document.createElement('div');
      box.className = 'lyrics-empty';
      const msg = document.createElement('div');
      msg.className = 'lyrics-empty-text';
      msg.textContent = 'Unable to display lyrics';
      const hint = document.createElement('div');
      hint.className = 'lyrics-empty-hint';
      hint.textContent = 'Skip or reload the track to retry.';
      box.appendChild(msg);
      box.appendChild(hint);
      container.appendChild(box);
      fadeInView();
    }
  }
};

function activateLineByIndex(lIdx) {
  const line = lyrics[lIdx];
  if (!line) return;
  const targetSeekMs = Math.max(0, line.startTimeMs - latencyOffsetMs);
  glideUntilMs = 0;
  playheadMs = targetSeekMs;
  renderMs = targetSeekMs;
  targetDriftMs = 0;
  anchorPosMs = targetSeekMs;
  anchorWallMs = performance.now();
  // Open the guard window: bridge readings for the next ~900 ms are
  // pre-seek echoes of the old position, not corrections.
  lastUserSeekAt = performance.now();
  userScrolledRecently = false;
  if (lineCascadeEngine) lineCascadeEngine.clearAll();
  lastDisplayedSecond = -1;
  lastSideFillSecond = -1;
  lastArtFillSecond = -1;
  resetAllLines();
  activeLineIdx = lIdx;
  lastActiveSig = String(lIdx);
  scrollToActiveCluster([lIdx]);
  updateLineDepthOfField([lIdx]);
  updateTimer(targetSeekMs);
  renderProgress(targetSeekMs + latencyOffsetMs);
  wakeRenderLoop();
  if (window.pywebview && window.pywebview.api) {
    window.pywebview.api.seek_position(targetSeekMs);
  }
}

function ensureLyricsDelegation(targetContainer) {
  if (!targetContainer || targetContainer._lyricsDelegationBound) return;
  if (typeof targetContainer.addEventListener !== 'function') return;
  targetContainer._lyricsDelegationBound = true;

  // Only the words are a seek target. A line is a full-width block with
  // generous leading plus a 28px margin, so most of its box has no glyphs on
  // it. Delegating on #lyrics-container avoids 3 closures per line.
  targetContainer.addEventListener('click', (e) => {
    const target = e.target;
    const lineEl = target && target.closest ? target.closest('.line') : null;
    if (!lineEl) return;
    const rawIdx = typeof lineEl.getAttribute === 'function' ? lineEl.getAttribute('data-line-idx') : null;
    const lIdx = rawIdx !== null ? parseInt(rawIdx, 10) : NaN;
    const line = Number.isFinite(lIdx) ? lyrics[lIdx] : null;
    if (!line || line.isStatic) return;
    const onWord = !!(target.closest && target.closest('.word-group, .line-secondary'));
    if (!onWord) return;
    e.stopPropagation();
    e.preventDefault();
    activateLineByIndex(lIdx);
  });

  targetContainer.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const target = e.target;
    const lineEl = target && target.closest ? target.closest('.line') : null;
    if (!lineEl) return;
    const rawIdx = typeof lineEl.getAttribute === 'function' ? lineEl.getAttribute('data-line-idx') : null;
    const lIdx = rawIdx !== null ? parseInt(rawIdx, 10) : NaN;
    const line = Number.isFinite(lIdx) ? lyrics[lIdx] : null;
    if (!line) return;
    e.stopPropagation();
    e.preventDefault();
    activateLineByIndex(lIdx);
  });
}

window.applyTrackBundle = function(bundle) {
  if (!bundle || typeof bundle !== 'object') return;
  window.loadLyrics(
    bundle.lines,
    bundle.title,
    bundle.artist,
    bundle.source,
    bundle.elapsedMs,
    bundle.trackKey,
    bundle.savedOffset,
    bundle.beatPlan,
    bundle.offsetIsDefault,
    bundle.attribution
  );
  if (bundle.attribution !== undefined && typeof window.setAttribution === 'function') {
    window.setAttribution(bundle.attribution);
  }
  if (bundle.diagnostics !== undefined && typeof window.setDiagnostics === 'function') {
    window.setDiagnostics(bundle.diagnostics);
  }
  if (bundle.playing !== undefined && typeof window.setPlaybackState === 'function') {
    window.setPlaybackState(Boolean(bundle.playing));
  }
};

window.applySecondaryLines = function(trackKey, patches) {
  if (!Array.isArray(patches) || patches.length === 0) return;
  if (trackKey && typeof currentTrackKey === 'string' && currentTrackKey && trackKey !== currentTrackKey) {
    return;
  }
  for (let i = 0; i < patches.length; i++) {
    const patch = patches[i];
    if (!patch || typeof patch.index !== 'number') continue;
    const idx = patch.index;
    const line = lyrics[idx];
    const domObj = lyricDom[idx];
    if (!line || !domObj || !domObj.element || line.isBackground) continue;

    if (patch.transliteration && typeof patch.transliteration === 'string') {
      line.transliteration = patch.transliteration;
      let romEl = domObj.element.querySelector ? domObj.element.querySelector('.line-romaji') : null;
      if (!romEl) {
        romEl = document.createElement('div');
        romEl.className = 'line-secondary line-romaji';
        domObj.element.appendChild(romEl);
      }
      romEl.textContent = patch.transliteration;
    }

    if (patch.translation && typeof patch.translation === 'string' && patch.translation !== line.transliteration) {
      line.translation = patch.translation;
      let transEl = domObj.element.querySelector ? domObj.element.querySelector('.line-trans') : null;
      if (!transEl) {
        transEl = document.createElement('div');
        transEl.className = 'line-secondary line-trans';
        domObj.element.appendChild(transEl);
      }
      transEl.textContent = patch.translation;
    }
  }
  applySecondaryVisibility();
};

window.applyAudioFrame = function(frame) {
  if (!frame || typeof frame !== 'object') return;
  if (!frame.active || audioReactiveMode !== 'audio-reactive') {
    liveAudioFrame.active = false;
    lastLiveAudioFrameAt = 0;
    return;
  }
  const now = performance.now();
  const prevLiveSub = liveAudioFrame.sub || 0;
  const sub = Math.max(0, Math.min(1, Number(frame.sub) || 0));
  const mid = Math.max(0, Math.min(1, Number(frame.mid) || 0));
  const high = Math.max(0, Math.min(1, Number(frame.high) || 0));
  const flux = Math.max(0, Math.min(1, Number(frame.flux) || 0));
  liveAudioFrame = { sub, mid, high, flux, active: true };
  lastLiveAudioFrameAt = now;

  if (reducedMotion || !isPlaying || (typeof document !== 'undefined' && document.hidden)) return;
  if (sliderBeat === 0 || beatLevel === 0) return;

  const strength = Math.min(1, Math.max(sub * 0.85, mid * 0.45 + flux * 0.65));
  beatTargetStrength = strength;
  const strengthStr = strength.toFixed(3);
  if (typeof document !== 'undefined' && document.body && document.body.style) {
    setBodyBeatStrength(document.body, strengthStr);
    document.body.classList.toggle('beat-live', strength > 0.12);
  }

  const fluxHit = flux > 0.22;
  const subHit = sub > 0.45 && (sub - prevLiveSub) > 0.12;
  let isDropHit = false;
  if ((fluxHit || subHit) && (now - lastAudioBeatImpulseAt) > 130) {
    lastAudioBeatImpulseAt = now;
    const impulse = Math.min(1, Math.max(flux * 0.9 + sub * 0.35, subHit ? sub * 0.72 : 0));
    isDropHit = sub > 0.68 && flux > 0.40;
    triggerBeatTransient(impulse, isDropHit);
  } else if (high > 0.35 && (now - lastAudioBeatImpulseAt) > 90 && sliderBeat >= 35) {
    subSpringVel = Math.min(1.2, subSpringVel + high * 0.45);
  }
  if (typeof updateLiveAudioMoment === 'function') {
    updateLiveAudioMoment(now, sub, mid, high, flux, isDropHit);
  }
  wakeRenderLoop();
};

window.setPlaybackState = function(playing) {
  const wasPlaying = isPlaying;
  wakeRenderLoop();   // paused->playing resumes the loop; the reverse closes the chip
  const now = performance.now();

  if (playing && !isPlaying) {
    // Resuming: re-anchor from wherever the highlight currently sits.
    anchorPosMs = playheadMs;
    anchorWallMs = now;
    targetDriftMs = 0;
  } else if (!playing && isPlaying) {
    // Pausing: freeze at the wall-clock position before we stop advancing, and
    // collapse any correction that was still easing in — a paused overlay has no
    // sweep left to hide it in, so a pending drift would sit there visibly wrong.
    // Freeze at whichever of the two is further along, so the painted position
    // never steps backwards because a capped correction was still pending.
    playheadMs = Math.max(predictedPlayhead(), renderMs);
    targetDriftMs = 0;
    anchorPosMs = playheadMs;
    anchorWallMs = now;
  }

  if (playing !== isPlaying) {
    // A play/pause edge is a landing the bridge also snaps: the wipe may move on it.
    renderMs = playheadMs;
  }

  isPlaying = playing;
  // The bridge pushes this AFTER loadLyrics on a track change, so a song that
  // starts playing arrives while the loop still believes the previous track's
  // paused state. A freshly resumed transport must paint at the seeded
  // playhead now — not sit frozen until the next heartbeat or click — and a
  // freshly paused one must not keep advancing on the old anchor.
  if (isPlaying && !wasPlaying && lyrics.length > 0) {
    renderProgress(playheadMs + latencyOffsetMs);
  }
  if (!isPlaying && wasPlaying) {
    updateTimer(playheadMs);
    if (lyrics.length > 0) {
      renderProgress(playheadMs + latencyOffsetMs);
    }
  }
  // A paused transport stops the render loop, and the countdown chip is only ever
  // taken down from inside it — so pausing mid-break used to leave a chip sitting
  // there with its count frozen. Close it on the pause transition instead; the
  // exit animation is CSS, so it still plays with the loop idle.
  if (!isPlaying && gapChip) closeGapChip();
  // Icon swap is CSS-driven (two SVGs); never render emoji glyphs, which Windows
  // paints with its blue emoji presentation instead of our theme colour.
  playBtns.forEach(b => b.classList.toggle('is-playing', isPlaying));
  // The beat pulse follows playback: a paused track should not keep glowing.
  document.body.classList.toggle('beat-paused', !isPlaying);
  if (playing !== wasPlaying && window.ProfileManager && typeof window.ProfileManager.renderSidebar === 'function') {
    window.ProfileManager.renderSidebar();
  }
  lastTick = now;
};

// Wall-clock instant of the last user-initiated seek, and how long position
// reports are distrusted afterwards. Only the UI's OWN optimistic move needs
// this: the bridge suppresses the player's post-seek echo itself (it knows when
// it sent the seek and when the player agreed), but a report it read in the
// meantime can still arrive here, and obeying it would snap the lyrics back to
// where the seek came from.
const SEEK_GUARD_MS = (_paprikaMods && _paprikaMods.SEEK_GUARD_MS) || 900;
let lastUserSeekAt = -Infinity;
const SYNC_IGNORE_MS = (_paprikaMods && _paprikaMods.SYNC_IGNORE_MS) || 50;
const SYNC_SNAP_MS = (_paprikaMods && _paprikaMods.SYNC_SNAP_MS) || 1200;
const SYNC_GLIDE_MS = (_paprikaMods && _paprikaMods.SYNC_GLIDE_MS) || 320;
const SYNC_GLIDE_TAU_MS = (_paprikaMods && _paprikaMods.SYNC_GLIDE_TAU_MS) || 90;

window.syncPlayhead = function(ms, mode) {
  if (!_playbackClock) return;
  const now = performance.now();
  _playbackClock.anchorPosMs = anchorPosMs;
  _playbackClock.anchorWallMs = anchorWallMs;
  _playbackClock.targetDriftMs = targetDriftMs;
  _playbackClock.glideUntilMs = glideUntilMs;
  _playbackClock.lastUserSeekAt = lastUserSeekAt;

  const res = _playbackClock.sync(ms, mode, {
    isPlaying,
    playheadMs,
    renderMs,
    now,
  });

  if (res.action === 'ignore') return;

  anchorPosMs = _playbackClock.anchorPosMs;
  anchorWallMs = _playbackClock.anchorWallMs;
  targetDriftMs = _playbackClock.targetDriftMs;
  glideUntilMs = _playbackClock.glideUntilMs;

  if (res.action === 'snap') {
    playheadMs = res.ms;
    renderMs = res.ms;
    if (window.audioDspClock) window.audioDspClock.reset();
    lastDisplayedSecond = -1;
    lastSideFillSecond = -1;
    lastArtFillSecond = -1;
    updateTimer(res.ms);
    if (res.movedBackward) resetAllLines();
    lastActiveSig = "";
    if (lyrics.length > 0) renderProgress(res.ms + latencyOffsetMs);
    wakeRenderLoop();
    return;
  }

  wakeRenderLoop();

  if (res.action === 'drift') return;

  playheadMs = res.ms;
  renderMs = res.ms;
  if (window.audioDspClock) window.audioDspClock.reset();
  lastDisplayedSecond = -1;
  lastSideFillSecond = -1;
  lastArtFillSecond = -1;
  updateTimer(res.ms);
  lastActiveSig = "";
  if (lyrics.length > 0) renderProgress(res.ms + latencyOffsetMs);
};

function renderProgress(ms) {
  if (!lyrics || lyrics.length === 0 || !lyricDom || lyricDom.length === 0) return;

  const setIntroDotsDisplay = (val) => {
    const el = cachedIntroDotsEl || (cachedIntroDotsEl = document.getElementById('intro-dots'));
    if (el && cachedIntroDotsDisplay !== val) {
      el.style.display = val;
      cachedIntroDotsDisplay = val;
    }
  };

  if (lyrics.every((l) => Boolean(l && l.isStatic))) {
    setIntroDotsDisplay('none');
    updateBeatLive(ms);
    updateMoment(ms);
    return;
  }

  updateGapIndicator(ms);
  // Art pulse runs only inside the plan's driven runs (see core/beat.py).
  updateBeatLive(ms);
  // Moments read the same plan and the same playhead, so they belong on the same
  // frame as the pulse rather than on a timer of their own.
  updateMoment(ms);
  // Same plan, same frame: the words' amplitude follows the section envelope.
  updateSectionDrive(ms);

  const isIntro = (lyrics.length > 0 && ms < lyrics[0].startTimeMs);

  if (isIntro) {
    const firstStart = lyrics[0].startTimeMs;
    if (firstStart > GAP_MIN_MS && Settings.get('showCountdownChip', '1') !== '0') {
      setIntroDotsDisplay('flex');
      const introProgress = Math.min(1, Math.max(0, ms / Math.max(1, firstStart)));
      applyInterludeDots(introDotsEls, introLastOp, introLastTf, introProgress, Math.max(0, ms), Math.max(0, firstStart - ms), introLastGlow);
    } else {
      setIntroDotsDisplay('none');
    }
    if (lastActiveSig !== "-1") {
      resetAllLines();
      lastActiveSig = "-1";
      activeLineIdx = -1;
      scrollToActiveCluster([0]);
      updateLineDepthOfField([]);
    }
    lastRenderEnd = 0;
    return;
  } else {
    setIntroDotsDisplay('none');
  }

  if (window.customizationModules && window.customizationModules.stasis && lyrics.length > 0) {
    let curr = null;
    let next = null;
    for (let i = 0; i < lyrics.length; i++) {
      if (ms >= lyrics[i].startTimeMs && ms < lyrics[i].endTimeMs + 600) {
        curr = lyrics[i];
        next = lyrics[i + 1] || null;
        break;
      }
      if (ms < lyrics[i].startTimeMs) {
        next = lyrics[i];
        curr = lyrics[i - 1] || null;
        break;
      }
    }
    if (curr && next) {
      window.customizationModules.stasis.checkGap(curr, next, ms, lastFrameDeltaMs);
    } else {
      window.customizationModules.stasis.exitStasis();
    }
  }

  const currentActiveIndices = [];
  const leadActiveIndices = [];
  for (let i = 0; i < lyrics.length; i++) {
    const line = lyrics[i];
    if (ms >= line.startTimeMs - 160 && ms < line.endTimeMs + 260) {
      currentActiveIndices.push(i);
      if (!line.isBackground) leadActiveIndices.push(i);
    }
  }

  if (currentActiveIndices.length > 0) {
    const sig = currentActiveIndices.join(',');
    const activeChanged = sig !== lastActiveSig;
    if (activeChanged) {
      lastActiveSig = sig;
      activeLineIdx = currentActiveIndices[0];
      updateLineDepthOfField(currentActiveIndices);
    }
    // Single-trigger scroll anchor: pick the newest active lead line so the 420ms
    // [N, N+1] -> [N+1] overlap never triggers scrollToActiveCluster twice.
    const scrollAnchorIdx = leadActiveIndices.length > 0
      ? leadActiveIndices[leadActiveIndices.length - 1]
      : currentActiveIndices[currentActiveIndices.length - 1];
    if (scrollAnchorIdx !== activeScrollLineIdx) {
      scrollToActiveCluster([scrollAnchorIdx]);
    }
  }

  const renderStart = Math.max(0, (activeLineIdx >= 0 ? activeLineIdx - 2 : 0));
  // Before the first active line the window stays small on purpose: materializing
  // every line up front would undo the lazy glyph splitting.
  const renderEnd = activeLineIdx >= 0
    ? Math.min(lyrics.length, activeLineIdx + 4)
    : Math.min(lyrics.length, 6);

  // Materialize the window. Splitting + width measurement happens once per line.
  for (let lIdx = renderStart; lIdx < renderEnd; lIdx++) {
    hydrateLine(lyricDom[lIdx]);
  }

  // Backward seek / rewind: lines past the new window must revert to unsung.
  const resetStop = Math.min(lastRenderEnd - 1, lyrics.length - 1);
  for (let lIdx = renderEnd; lIdx <= resetStop; lIdx++) {
    const lDom = lyricDom[lIdx];
    if (lDom && lDom.isPassed) resetLineToFuture(lDom);
  }

  for (let lIdx = 0; lIdx < renderStart; lIdx++) {
    const lDom = lyricDom[lIdx];
    if (lDom && lDom.element && lDom.element.classList) lDom.element.classList.remove('is-settling');
    if (!lDom.isPassed) {
      lDom.isFuture = false;
      for (let wIdx = 0; wIdx < lDom.words.length; wIdx++) {
        const wDom = lDom.words[wIdx];
        for (let sIdx = 0; sIdx < wDom.syllables.length; sIdx++) {
          setSyllableState(wDom.syllables[sIdx], 'passed', 100, null, null, lDom);
        }
      }
      lDom.isPassed = true;
    }
  }

  for (let lIdx = renderStart; lIdx < renderEnd; lIdx++) {
    const line = lyrics[lIdx];
    const lDom = lyricDom[lIdx];
    if (!lDom) continue;

    const isLineActive = currentActiveIndices.includes(lIdx);

    if (isLineActive) {
      if (lDom.element && lDom.element.classList) lDom.element.classList.remove('is-settling');
      lDom.isPassed = false;
      lDom.isFuture = false;
      // One continuous leading-edge position feeds every syllable on the line.
      const p = lDom.motion ? lineDistanceAt(lDom.motion, ms) : null;

      for (let wIdx = 0; wIdx < line.words.length; wIdx++) {
        const w = line.words[wIdx];
        const wDom = lDom.words[wIdx];
        for (let sIdx = 0; sIdx < w.syllables.length; sIdx++) {
          const s = w.syllables[sIdx];
          const sDom = wDom.syllables[sIdx];

          const sStart = s.startTimeMs;
          let fillPct;
          if (p !== null && sDom.motionW > 0) {
            fillPct = ((p - sDom.motionD0) / sDom.motionW) * 100;
          } else {
            // Fallback when layout widths were unavailable.
            const sEnd = (s.endTimeMs && s.endTimeMs > sStart) ? s.endTimeMs : sStart + 350;
            fillPct = ((ms - sStart) / (sEnd - sStart)) * 100;
          }
          const fill = Math.max(0, Math.min(100, fillPct));

          if (ms < sStart) {
            setSyllableState(sDom, 'future', 0, null, ms, lDom, true);
          } else if (fill >= 100) {
            setSyllableState(sDom, 'passed', 100, null, ms, lDom, true);
          } else {
            setSyllableState(sDom, 'singing', fill, fill / 100, ms, lDom, true);
          }
        }
      }
    } else if (ms >= line.endTimeMs) {
      const keepSettling = activeLineIdx >= 0 && lIdx === activeLineIdx - 1;
      if (lDom.element && lDom.element.classList) {
        lDom.element.classList.toggle('is-settling', keepSettling);
      }
      if (!lDom.isPassed) {
        lDom.isFuture = false;
        for (let wIdx = 0; wIdx < lDom.words.length; wIdx++) {
          const wDom = lDom.words[wIdx];
          for (let sIdx = 0; sIdx < wDom.syllables.length; sIdx++) {
            setSyllableState(wDom.syllables[sIdx], 'passed', 100, null, null, lDom);
          }
        }
        lDom.isPassed = true;
      }
    } else {
      resetLineToFuture(lDom);
    }
  }

  lastRenderEnd = renderEnd;
}

window.adjustLatency = function(deltaMs) {
  if (typeof deltaMs !== 'number' || isNaN(deltaMs)) return;
  currentTrackOffsetIsDefault = false;

  latencyOffsetMs = Math.max(-3000, Math.min(3000, latencyOffsetMs + deltaMs));
  // A nudge on a track that opened on the auto offset is the residual error of
  // the auto estimate for this player — fold half of it into the per-player
  // trim so the next song on the same player opens closer. Half, not all: a
  // single rough keypress should improve the estimate, not swing it. Nudges on
  // any other track are personal preference and leave the trim alone.
  if (lastAutoTrackKey && currentTrackKey
      && currentTrackKey === lastAutoTrackKey
      && autoLatencyEligible()) {
    const player = autoLatencyPlayer();
    setAutoTrim(player, getAutoTrim(player) + deltaMs / 2);
  }
  if (window.renderLatencySlider) window.renderLatencySlider();
  updateLatencyUI();
  syncSettingsPanel();

  clearTimeout(latencySaveTimer);
  if (currentTrackKey && window.pywebview && window.pywebview.api) {
    latencySaveTimer = setTimeout(() => {
      window.pywebview.api.save_latency(currentTrackKey, latencyOffsetMs);
    }, 300);
  }

  if (lyrics.length > 0) {
    renderProgress(playheadMs + latencyOffsetMs);
  }
};

window.addEventListener('keydown', (e) => {
  const t = e.target;
  const typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
  if (typing) return; // don't hijack keys while a form control has focus

  const isBracketLeft = e.ctrlKey && (e.key === '[' || e.key === '{' || e.code === 'BracketLeft');
  const isBracketRight = e.ctrlKey && (e.key === ']' || e.key === '}' || e.code === 'BracketRight');
  const isZeroReset = e.ctrlKey && (e.key === '0' || e.code === 'Digit0' || e.key === '\\' || e.code === 'Backslash');

  if (isBracketLeft && !globalHotkeysBound) {
    e.preventDefault();
    // Allow continuous hold to keep reducing latency without spamming
    window.adjustLatency(-50);
  } else if (isBracketRight && !globalHotkeysBound) {
    e.preventDefault();
    // Allow continuous hold to keep advancing latency without spamming
    window.adjustLatency(50);
  } else if (isZeroReset) {
    e.preventDefault();
    resetLatencyToZero();
  } else if (e.ctrlKey && e.key === ',') {
    e.preventDefault();
    toggleSettings();
  } else if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 't' || e.key === 'T')) {
    e.preventDefault();
    toggleTranslations();
  }
});

(function initResizeHandles() {
  const handles = document.querySelectorAll('.resize-handle');
  if (!handles.length) return;

  // Mirrors WindowApi's clamps, including the much smaller one the lyrics-only
  // mini player runs in. Both sides clamp so the window comes to rest exactly
  // where the pointer stopped instead of drifting on every dispatch.
  const NORMAL_BOUNDS = { minW: 320, maxW: 1400, minH: 380, maxH: 1600 };
  const MINI_BOUNDS = { minW: 320, maxW: 900, minH: 380, maxH: 1200 };

  handles.forEach((handle) => {
    const dir = handle.dataset.dir || 'se';

    let dragging = false;
    let startX = 0, startY = 0, startW = 0, startH = 0;
    let pendingW = 0, pendingH = 0;
    let lastW = 0, lastH = 0, lastDispatch = 0, rafId = null;

    const dispatch = () => {
      const api = window.pywebview && window.pywebview.api;
      if (api && api.resize_window) api.resize_window(pendingW, pendingH, dir);
    };

    const onMove = (e) => {
      if (!dragging) return;
      const dx = e.screenX - startX;
      const dy = e.screenY - startY;
      const b = miniMode ? MINI_BOUNDS : NORMAL_BOUNDS;

      if (dir.includes('e')) pendingW = Math.max(b.minW, Math.min(b.maxW, Math.round(startW + dx)));
      if (dir.includes('w')) pendingW = Math.max(b.minW, Math.min(b.maxW, Math.round(startW - dx)));
      if (dir.includes('s')) pendingH = Math.max(b.minH, Math.min(b.maxH, Math.round(startH + dy)));
      if (dir.includes('n')) pendingH = Math.max(b.minH, Math.min(b.maxH, Math.round(startH - dy)));

      if (!rafId) {
        rafId = requestAnimationFrame(() => {
          rafId = null;
          const now = performance.now();
          const changed = Math.abs(pendingW - lastW) >= 4 || Math.abs(pendingH - lastH) >= 4;
          if (!changed || now - lastDispatch < 30) return;
          lastW = pendingW; lastH = pendingH; lastDispatch = now;
          dispatch();
        });
      }
    };

    const endDrag = () => {
      if (!dragging) return;
      dragging = false;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', endDrag);
      window.removeEventListener('blur', endDrag);
      document.body.classList.remove('resizing', 'resizing-e', 'resizing-w', 'resizing-s', 'resizing-n', 'resizing-se', 'resizing-sw', 'resizing-ne', 'resizing-nw');
      dispatch();
      const api = window.pywebview && window.pywebview.api;
      if (api && api.save_window_size) api.save_window_size(pendingW, pendingH);
    };

    handle.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      dragging = true;
      startX = e.screenX; startY = e.screenY;
      startW = window.innerWidth; startH = window.innerHeight;
      pendingW = startW; pendingH = startH;
      lastW = startW; lastH = startH;
      lastDispatch = 0;
      document.body.classList.add('resizing', 'resizing-' + dir);
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', endDrag);
      window.addEventListener('blur', endDrag);
    });
  });
})();


// =========================================================
// Profile System & Source Realization Architecture
// =========================================================

const SOURCE_ICONS = {
  spotify: '<svg viewBox="0 0 24 24" width="13" height="13" fill="#1db954"><path d="M12 0C5.4 0 0 5.4 0 12s5.4 12 12 12 12-5.4 12-12S18.66 0 12 0zm5.521 17.34c-.24.359-.66.48-1.021.24-2.82-1.74-6.36-2.101-10.561-1.141-.418.122-.779-.179-.899-.539-.12-.421.18-.78.54-.9 4.56-1.021 8.52-.6 11.64 1.32.42.18.479.659.301 1.02zm1.44-3.3c-.301.42-.841.6-1.262.3-3.239-1.98-8.159-2.58-11.939-1.38-.479.12-1.02-.12-1.14-.6-.12-.48.12-1.021.6-1.141C9.6 9.9 15 10.561 18.72 12.84c.361.181.54.78.241 1.2zm.12-3.36C15.24 8.4 8.82 8.16 5.16 9.301c-.6.179-1.2-.181-1.38-.721-.18-.601.18-1.2.72-1.381 4.26-1.26 11.28-1.02 15.721 1.621.539.3.719 1.02.419 1.56-.299.421-1.02.599-1.559.3z"/></svg>',
  simpmusic: '<svg viewBox="0 0 24 24" width="13" height="13" fill="#ff4081"><path d="M12 3v10.55c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4V7h4V3h-6z"/></svg>',
  youtube: '<svg viewBox="0 0 24 24" width="13" height="13" fill="#ff0000"><path d="M23.498 6.186a3.016 3.016 0 0 0-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 0 0 .502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 0 0 2.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 0 0 2.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z"/></svg>',
  browser: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>',
  vlc: '<svg viewBox="0 0 24 24" width="13" height="13" fill="#ff8800"><path d="M13.2 2.1a1.4 1.4 0 0 0-2.4 0l-2.1 4.2h6.6zm-2.7 5.4-2.1 4.2h7.2l-2.1-4.2zm-2.7 5.4-2.7 5.4h12.4l-2.7-5.4zm-3.3 6.6-1.5 3c-.3.6.1 1.5.9 1.5h16.2c.8 0 1.2-.9.9-1.5l-1.5-3z"/></svg>',
  apple: '<svg viewBox="0 0 24 24" width="13" height="13" fill="#fc3c44"><path d="M18.71 19.5c-.83 1.24-1.71 2.45-3.05 2.47-1.34.03-1.77-.79-3.29-.79-1.53 0-2 .77-3.27.82-1.31.05-2.3-1.32-3.14-2.53C4.25 17 2.94 12.45 4.7 9.39c.87-1.52 2.43-2.48 4.12-2.51 1.28-.02 2.5.87 3.29.87.78 0 2.26-1.07 3.81-.91.65.03 2.47.26 3.64 1.98-.09.06-2.17 1.28-2.15 3.81.03 3.02 2.65 4.03 2.68 4.04-.03.07-.42 1.44-1.38 2.83M15.97 6.84c.64-.78 1.08-1.87.96-2.96-.93.04-2.07.62-2.73 1.4-.58.67-1.09 1.77-.96 2.84 1.04.08 2.1-.5 2.73-1.28z"/></svg>',
  apple_music: '<svg viewBox="0 0 24 24" width="13" height="13" fill="#fc3c44"><path d="M18.71 19.5c-.83 1.24-1.71 2.45-3.05 2.47-1.34.03-1.77-.79-3.29-.79-1.53 0-2 .77-3.27.82-1.31.05-2.3-1.32-3.14-2.53C4.25 17 2.94 12.45 4.7 9.39c.87-1.52 2.43-2.48 4.12-2.51 1.28-.02 2.5.87 3.29.87.78 0 2.26-1.07 3.81-.91.65.03 2.47.26 3.64 1.98-.09.06-2.17 1.28-2.15 3.81.03 3.02 2.65 4.03 2.68 4.04-.03.07-.42 1.44-1.38 2.83M15.97 6.84c.64-.78 1.08-1.87.96-2.96-.93.04-2.07.62-2.73 1.4-.58.67-1.09 1.77-.96 2.84 1.04.08 2.1-.5 2.73-1.28z"/></svg>',
  generic: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>'
};

const CANONICAL_SOURCES = [
  { id: 'spotify', name: 'Spotify', icon: 'spotify', dot: '#1db954' },
  { id: 'simpmusic', name: 'SimpMusic', icon: 'simpmusic', dot: '#ff4081' },
  { id: 'youtube', name: 'YouTube / Browser', icon: 'youtube', dot: '#ff0000' },
  { id: 'vlc', name: 'VLC Media Player', icon: 'vlc', dot: '#ff8800' },
  { id: 'apple_music', name: 'Apple Music', icon: 'apple', dot: '#fc3c44' },
  { id: 'generic', name: 'Other Players', icon: 'generic', dot: '#00d2ff' }
];

const BUILTIN_PROFILES = {
  default: {
    id: "default",
    name: "Default",
    isBuiltin: true,
    latencyOffsetMs: 0,
    layout: "compact",
    lyricFont: "system",
    uiFont: "inter",
    beatLevel: 2,
    chromaLevel: 2,
    momentLevel: 2,
    ambientLevel: 2,
    tiltLevel: 2,
    sliderBeat: 45,
    sliderChroma: 30,
    sliderArt: 40,
    sliderParticles: 28,
    sliderParticleOpacity: 80,
    sliderParticleSize: 70,
    sliderMoments: 35,
    sliderTilt: 50,
    sliderBgBlur: 14,
    sliderBgPosterize: 0,
    sliderBgContrast: 128,
    sliderBgDim: 74,
    posterizeStyle: "off",
    bgJitter: false
  },
  vivid: {
    id: "vivid",
    name: "Vivid",
    isBuiltin: true,
    latencyOffsetMs: 0,
    layout: "compact",
    lyricFont: "system",
    uiFont: "inter",
    beatLevel: 4,
    chromaLevel: 3,
    momentLevel: 3,
    ambientLevel: 3,
    tiltLevel: 3,
    sliderBeat: 85,
    sliderChroma: 60,
    sliderArt: 50,
    sliderParticles: 48,
    sliderParticleOpacity: 90,
    sliderParticleSize: 85,
    sliderMoments: 65,
    sliderTilt: 75,
    sliderBgBlur: 10,
    sliderBgPosterize: 75,
    sliderBgContrast: 155,
    sliderBgDim: 82,
    posterizeStyle: "pop"
  },
  minimal: {
    id: "minimal",
    name: "Minimal",
    isBuiltin: true,
    latencyOffsetMs: 0,
    layout: "compact",
    lyricFont: "system",
    uiFont: "inter",
    beatLevel: 1,
    chromaLevel: 0,
    momentLevel: 0,
    ambientLevel: 0,
    tiltLevel: 0,
    sliderBeat: 20,
    sliderChroma: 0,
    sliderArt: 30,
    sliderParticles: 0,
    sliderParticleOpacity: 0,
    sliderParticleSize: 50,
    sliderMoments: 0,
    sliderTilt: 0,
    sliderBgBlur: 32,
    sliderBgPosterize: 0,
    sliderBgContrast: 100,
    sliderBgDim: 65,
    posterizeStyle: "off"
  },
  youtube: {
    id: "youtube",
    name: "YouTube & Web",
    isBuiltin: true,
    latencyOffsetMs: 180,
    layout: "compact",
    lyricFont: "system",
    uiFont: "inter",
    beatLevel: 2,
    chromaLevel: 2,
    momentLevel: 2,
    ambientLevel: 2,
    tiltLevel: 2,
    sliderBeat: 45,
    sliderChroma: 30,
    sliderArt: 40,
    sliderParticles: 28,
    sliderParticleOpacity: 80,
    sliderParticleSize: 70,
    sliderMoments: 35,
    sliderTilt: 50,
    sliderBgBlur: 14,
    sliderBgPosterize: 0,
    sliderBgContrast: 128,
    sliderBgDim: 74,
    posterizeStyle: "off",
    bgJitter: false
  },
  split: {
    id: "split",
    name: "Split Mode",
    isBuiltin: true,
    latencyOffsetMs: 0,
    layout: "split",
    lyricFont: "system",
    uiFont: "inter",
    beatLevel: 2,
    chromaLevel: 2,
    momentLevel: 2,
    ambientLevel: 2,
    tiltLevel: 2,
    sliderBeat: 45,
    sliderChroma: 30,
    sliderArt: 40,
    sliderParticles: 28,
    sliderParticleOpacity: 80,
    sliderParticleSize: 70,
    sliderMoments: 35,
    sliderTilt: 50,
    sliderBgBlur: 14,
    sliderBgPosterize: 55,
    sliderBgContrast: 128,
    sliderBgDim: 74,
    posterizeStyle: "silk"
  }
};

const DEFAULT_SOURCE_MAP = {
  "spotify": "default",
  "simpmusic": "default",
  "youtube": "youtube",
  "browser": "youtube",
  "vlc": "default",
  "apple_music": "default",
  "generic": "default"
};

const ProfileManager = {
  profiles: {},
  activeProfileId: 'default',
  sourceMap: Object.assign({}, DEFAULT_SOURCE_MAP),
  autoSwitch: true,
  currentSource: null,
  availableSources: [],
  lockedSourceKey: null,
  lastAutoSwitchedSourceId: null,
  _saveTimer: null,

  init() {
    const storedProfiles = Settings.get('profiles_data', null);
    if (!storedProfiles) {
      this.profiles = JSON.parse(JSON.stringify(BUILTIN_PROFILES));
      const def = this.profiles.default;
      def.sliderBeat = parseInt(Settings.get('sliderBeat', '45'), 10);
      def.sliderChroma = parseInt(Settings.get('sliderChroma', '30'), 10);
      def.sliderArt = parseInt(Settings.get('sliderArt', '40'), 10);
      def.sliderParticles = parseInt(Settings.get('sliderParticles', '28'), 10);
      def.sliderParticleOpacity = parseInt(Settings.get('sliderParticleOpacity', '80'), 10);
      def.sliderParticleSize = parseInt(Settings.get('sliderParticleSize', '70'), 10);
      def.sliderMoments = parseInt(Settings.get('sliderMoments', '35'), 10);
      def.sliderTilt = parseInt(Settings.get('sliderTilt', '50'), 10);
      def.beatLevel = parseLevelSetting(Settings.get('beatLevel', 2));
      def.chromaLevel = parseLevelSetting(Settings.get('chromaLevel', 2));
      def.momentLevel = parseLevelSetting(Settings.get('momentLevel', 2));
      def.ambientLevel = parseLevelSetting(Settings.get('ambientLevel', 2));
      def.tiltLevel = parseLevelSetting(Settings.get('tiltLevel', 2));
      def.layout = Settings.get('layout', 'compact');
      this.save();
    } else {
      try {
        this.profiles = JSON.parse(storedProfiles);
        for (const [k, v] of Object.entries(BUILTIN_PROFILES)) {
          if (!this.profiles[k]) {
            this.profiles[k] = JSON.parse(JSON.stringify(v));
          }
        }
      } catch (e) {
        this.profiles = JSON.parse(JSON.stringify(BUILTIN_PROFILES));
      }
    }

    const savedActive = Settings.get('activeProfileId', 'default');
    this.activeProfileId = this.profiles[savedActive] ? savedActive : 'default';

    const storedMap = Settings.get('profile_source_map', null);
    if (storedMap) {
      try {
        this.sourceMap = Object.assign({}, DEFAULT_SOURCE_MAP, JSON.parse(storedMap));
      } catch (e) {
        this.sourceMap = Object.assign({}, DEFAULT_SOURCE_MAP);
      }
    } else {
      this.sourceMap = Object.assign({}, DEFAULT_SOURCE_MAP);
    }

    this.autoSwitch = Settings.get('autoSwitchSources', '1') === '1';

    const syncFromBackend = () => {
      const api = window.pywebview && window.pywebview.api;
      if (api && api.get_profiles) {
        api.get_profiles().then((data) => {
          if (data && typeof data === 'object' && Object.keys(data).length > 0) {
            if (data.profiles) this.profiles = Object.assign({}, this.profiles, data.profiles);
            if (data.sourceMap) this.sourceMap = Object.assign({}, this.sourceMap, data.sourceMap);
            if (typeof data.autoSwitch === 'boolean') this.autoSwitch = data.autoSwitch;
            if (data.activeProfileId && this.profiles[data.activeProfileId]) {
              if (data.activeProfileId !== this.activeProfileId) {
                this.applyProfile(data.activeProfileId, false);
              } else {
                this.activeProfileId = data.activeProfileId;
              }
            }
            this.renderPills();
            this.renderProfilesPanel();
          }
        }).catch(() => {});
      }
    };

    if (window.pywebview && window.pywebview.api) {
      syncFromBackend();
    } else {
      window.addEventListener('pywebviewready', syncFromBackend);
    }

    this.renderPills();
    this.renderProfilesPanel();
    this.renderSidebar();
  },

  getActiveProfile() {
    return this.profiles[this.activeProfileId] || this.profiles.default || BUILTIN_PROFILES.default;
  },

  getActiveProfileLatency() {
    const prof = this.getActiveProfile();
    return typeof prof.latencyOffsetMs === 'number' ? prof.latencyOffsetMs : 0;
  },

  updateActiveProfile(updates) {
    const active = this.getActiveProfile();
    Object.assign(active, updates);
    this.save();
    this.renderPills();
  },

  syncFromCurrentVisuals() {
    this.updateActiveProfile({
      sliderBeat,
      beatLevel,
      sliderChroma,
      chromaLevel,
      sliderArt,
      sliderParticles,
      ambientLevel,
      sliderParticleOpacity,
      sliderParticleSize,
      sliderMoments,
      momentLevel,
      sliderTilt,
      tiltLevel,
      sliderBgBlur,
      sliderBgPosterize,
      sliderBgContrast,
      sliderBgDim,
      posterizeStyle,
      bgJitter
    });
  },

  applyProfile(id, notify = false, reason = '') {
    if (!this.profiles[id]) id = 'default';
    this.activeProfileId = id;
    const p = this.profiles[id];

    sliderBeat = p.sliderBeat ?? 45;
    beatLevel = p.beatLevel ?? 2;
    sliderChroma = p.sliderChroma ?? 30;
    chromaLevel = p.chromaLevel ?? 2;
    sliderArt = p.sliderArt ?? 40;
    sliderParticles = p.sliderParticles ?? 28;
    ambientLevel = p.ambientLevel ?? 2;
    sliderParticleOpacity = p.sliderParticleOpacity ?? 80;
    sliderParticleSize = p.sliderParticleSize ?? 70;
    sliderMoments = p.sliderMoments ?? 35;
    momentLevel = p.momentLevel ?? 2;
    sliderTilt = p.sliderTilt ?? 50;
    tiltLevel = p.tiltLevel ?? 2;
    sliderBgBlur = p.sliderBgBlur ?? 14;
    sliderBgPosterize = p.sliderBgPosterize ?? 0;
    sliderBgContrast = p.sliderBgContrast ?? 128;
    sliderBgDim = p.sliderBgDim ?? 74;
    posterizeStyle = p.posterizeStyle ?? 'off';
    bgJitter = p.bgJitter ?? false;

    Settings.set('sliderBeat', sliderBeat);
    Settings.set('beatLevel', beatLevel);
    Settings.set('sliderChroma', sliderChroma);
    Settings.set('chromaLevel', chromaLevel);
    Settings.set('sliderArt', sliderArt);
    Settings.set('sliderParticles', sliderParticles);
    Settings.set('ambientLevel', ambientLevel);
    Settings.set('sliderParticleOpacity', sliderParticleOpacity);
    Settings.set('sliderParticleSize', sliderParticleSize);
    Settings.set('sliderMoments', sliderMoments);
    Settings.set('momentLevel', momentLevel);
    Settings.set('sliderTilt', sliderTilt);
    Settings.set('tiltLevel', tiltLevel);
    Settings.set('sliderBgBlur', sliderBgBlur);
    Settings.set('sliderBgPosterize', sliderBgPosterize);
    Settings.set('sliderBgContrast', sliderBgContrast);
    Settings.set('sliderBgDim', sliderBgDim);
    Settings.set('posterizeStyle', posterizeStyle);
    Settings.set('bgJitter', bgJitter ? 'on' : 'off');

    if (p.layout && LAYOUTS.includes(p.layout)) {
      layoutMode = p.layout;
      applyLayoutState();
    }

    if (p.lyricFont && typeof applyFont === 'function') applyFont(p.lyricFont);
    if (p.uiFont && typeof applyUiFont === 'function') applyUiFont(p.uiFont);

    if (currentTrackOffsetIsDefault) {
      latencyOffsetMs = typeof p.latencyOffsetMs === 'number' ? p.latencyOffsetMs : 0;
      updateLatencyUI();
      if (lyrics.length > 0) {
        renderProgress((isPlaying ? predictedPlayhead() : playheadMs) + latencyOffsetMs);
      }
    }

    if (window.syncVisualSliders) window.syncVisualSliders();
    startBeatEngine();
    startMomentEngine();
    applyAmbientMode();
    applyTiltMode();
    document.documentElement.style.setProperty('--beat-bg-scale', (sliderBeatBg / 100).toFixed(2));
  document.documentElement.style.setProperty('--beat-art-scale', (sliderBeatArt / 100).toFixed(2));
  document.documentElement.style.setProperty('--art-slider-scale', (sliderArt / 100).toFixed(2));
    document.documentElement.style.setProperty('--tilt-amp', String((sliderTilt / 100) * 1.2));

    this.save();
    this.renderPills();
    this.renderProfilesPanel();
    syncSettingsPanel();
    wakeRenderLoop();

    if (notify) {
      showProfileToast(`Profile: ${p.name}${reason ? ' • ' + reason : ''}`);
    }
  },

  onSourceDetected(source, state) {
    if (state) {
      if (Array.isArray(state.available_sources)) {
        this.availableSources = state.available_sources;
      }
      this.lockedSourceKey = state.locked_source_key || null;
    }
    if (source && typeof source === 'object') {
      this.currentSource = source;
    }
    this.renderPills();

    const popup = document.getElementById('quick-profile-popup');
    if (popup && !popup.hidden) {
      this.renderQuickSourcesList();
    }
    if (document.body.classList.contains('settings-open')) {
      this.renderLockDropdown();
    }

    // Check auto-switching
    if (this.autoSwitch && !this.lockedSourceKey && source && source.id) {
      const targetProfileId = this.sourceMap[source.id] || this.sourceMap[source.group] || this.sourceMap['generic'];
      if (targetProfileId && targetProfileId !== this.activeProfileId && this.profiles[targetProfileId]) {
        if (this.lastAutoSwitchedSourceId !== source.id) {
          this.lastAutoSwitchedSourceId = source.id;
          this.applyProfile(targetProfileId, true, `Auto-switched for ${source.name}`);
        }
      } else {
        this.lastAutoSwitchedSourceId = source.id;
      }
    }
  },

  switchAndLockSource(sourceKey, sourceName) {
    this.lockedSourceKey = sourceKey;
    const api = window.pywebview && window.pywebview.api;
    if (api && api.lock_source) {
      api.lock_source(sourceKey);
    }
    const matched = this.availableSources.find(s => s.key === sourceKey || s.app_id === sourceKey);
    if (matched && matched.source) {
      this.currentSource = matched.source;
      if (this.autoSwitch) {
        const targetProf = this.sourceMap[matched.source.id] || this.sourceMap[matched.source.group] || this.sourceMap['generic'];
        if (targetProf && this.profiles[targetProf] && targetProf !== this.activeProfileId) {
          this.applyProfile(targetProf, false);
        }
      }
    }
    this.renderPills();
    this.renderQuickSourcesList();
    this.renderLockDropdown();
    showProfileToast(`Locked to ${sourceName || 'player'} (keeps playing even if others play)`);
  },

  unlockSource() {
    this.lockedSourceKey = null;
    const api = window.pywebview && window.pywebview.api;
    if (api && api.unlock_source) {
      api.unlock_source();
    }
    this.renderPills();
    this.renderQuickSourcesList();
    this.renderLockDropdown();
    showProfileToast('Auto-following active music player');
  },

  createProfile(name) {
    name = (name || '').trim();
    if (!name) return;
    const newId = 'profile_' + Date.now().toString(36);
    const active = this.getActiveProfile();
    const newProfile = Object.assign({}, active, {
      id: newId,
      name: name,
      isBuiltin: false
    });
    this.profiles[newId] = newProfile;
    this.applyProfile(newId, true, 'Created profile');
    showProfileToast(`Created & activated profile "${name}"`);
    this.renderQuickProfileList();
    this.renderProfilesPanel();
  },

  deleteProfile(id) {
    const p = this.profiles[id];
    if (!p) return;
    if (p.isBuiltin) {
      showProfileToast('Built-in profiles cannot be deleted');
      return;
    }
    delete this.profiles[id];

    for (const src of Object.keys(this.sourceMap)) {
      if (this.sourceMap[src] === id) {
        this.sourceMap[src] = 'default';
      }
    }

    if (this.activeProfileId === id) {
      this.applyProfile('default', true, 'Fallback after deletion');
    } else {
      this.save();
      this.renderQuickProfileList();
      this.renderProfilesPanel();
    }
    showProfileToast(`Deleted profile "${p.name}"`);
  },

  setSourceMapping(sourceId, profileId) {
    this.sourceMap[sourceId] = profileId;
    if (sourceId === 'youtube') {
      this.sourceMap['browser'] = profileId;
    }
    this.save();
    const pName = this.profiles[profileId] ? this.profiles[profileId].name : profileId;
    const sObj = CANONICAL_SOURCES.find(s => s.id === sourceId);
    showProfileToast(`Mapped ${sObj ? sObj.name : sourceId} → ${pName}`);
  },

  save() {
    Settings.set('profiles_data', JSON.stringify(this.profiles));
    Settings.set('activeProfileId', this.activeProfileId);
    Settings.set('profile_source_map', JSON.stringify(this.sourceMap));
    Settings.set('autoSwitchSources', this.autoSwitch ? '1' : '0');

    if (this._saveTimer) clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => {
      const api = window.pywebview && window.pywebview.api;
      if (api && api.save_profiles) {
        api.save_profiles({
          activeProfileId: this.activeProfileId,
          autoSwitch: this.autoSwitch,
          profiles: this.profiles,
          sourceMap: this.sourceMap
        }).catch(() => {});
      }
    }, 500);
  },

  renderSidebar() {
    const src = this.currentSource || {
      id: 'generic',
      name: 'Media Player',
      icon: 'generic'
    };
    const iconSvg = SOURCE_ICONS[src.icon] || SOURCE_ICONS[src.id] || SOURCE_ICONS.generic;
    const isLocked = !!this.lockedSourceKey;

    // 1. Media Source Indicator
    const sourceCard = document.getElementById('sidebar-current-source');
    const iconEl = document.getElementById('sidebar-source-icon');
    if (iconEl) iconEl.innerHTML = iconSvg;
    if (sourceCard) {
      const trackText = (currentTrackMeta && currentTrackMeta.title)
        ? `${currentTrackMeta.title}${currentTrackMeta.artist ? ' • ' + currentTrackMeta.artist : ''}`
        : (isPlaying ? 'Playing audio' : 'Waiting for track...');
      sourceCard.dataset.tooltip = `${src.name || 'Media Player'} • ${trackText}`;
      sourceCard.classList.toggle('is-locked', isLocked);
    }

    // 2. Functional Lock Toggle Button & Morphing Vector SVG
    const lockBtn = document.getElementById('sidebar-lock-btn');
    const lockLocked = document.getElementById('sidebar-lock-locked');
    const lockUnlocked = document.getElementById('sidebar-lock-unlocked');
    if (lockBtn) {
      lockBtn.classList.toggle('active', isLocked);
      lockBtn.dataset.tooltip = isLocked
        ? `Locked: ${src.name || 'Player'} (Click to auto-follow)`
        : `Auto-follow: ${src.name || 'Player'} (Click to lock)`;
    }
    if (lockLocked) lockLocked.hidden = !isLocked;
    if (lockUnlocked) lockUnlocked.hidden = isLocked;

    // 3. Quick Action Buttons
    const tTrans = document.getElementById('sb-toggle-trans');
    if (tTrans) {
      tTrans.classList.toggle('active', !!showSecondary);
      tTrans.dataset.tooltip = showSecondary ? 'Pronunciation / Romaji: On' : 'Pronunciation / Romaji: Off';
    }

    const tLayout = document.getElementById('sb-toggle-layout');
    if (tLayout) {
      const isSplit = layoutMode === 'split';
      tLayout.classList.toggle('active', isSplit);
      tLayout.dataset.tooltip = isSplit ? 'Layout: Split' : 'Layout: Compact';
    }

    const tTop = document.getElementById('sb-toggle-ontop');
    if (tTop) {
      tTop.classList.toggle('active', !!alwaysOnTop);
      tTop.dataset.tooltip = alwaysOnTop ? 'Always on Top: On' : 'Always on Top: Off';
    }

    const tFs = document.getElementById('sb-toggle-fs');
    if (tFs) {
      tFs.classList.toggle('active', !!isFullscreen);
      tFs.dataset.tooltip = isFullscreen ? 'Fullscreen: On (F11)' : 'Fullscreen: Off (F11)';
    }

    // Pin Button State
    const pinBtn = document.getElementById('sidebar-btn-pin');
    if (pinBtn) {
      pinBtn.classList.toggle('active', !!window.sidebarPinned);
      pinBtn.dataset.tooltip = window.sidebarPinned ? 'Unpin island' : 'Pin island open';
    }
    const rail = document.getElementById('latency-rail');
    if (rail) {
      rail.classList.toggle('pinned', !!window.sidebarPinned);
    }

    // Island Footer Context (active player + active profile)
    const footCtx = document.getElementById('island-foot-context');
    if (footCtx) {
      const pObj = this.profiles && this.profiles[this.activeProfileId];
      const pName = pObj ? pObj.name : 'Default';
      footCtx.textContent = `${src.name || 'Media Player'} · ${pName}`;
    }

    // Sync Wing Controls & inline Hubs if available
    if (typeof window.syncIslandControls === 'function') {
      window.syncIslandControls();
    }

    // Latency Numeric Readout & Slider
    const valEl = document.getElementById('latency-rail-value');
    if (valEl) {
      valEl.textContent = `${latencyOffsetMs > 0 ? '+' : ''}${latencyOffsetMs}ms`;
    }
    if (window.renderLatencySlider) window.renderLatencySlider();
    if (typeof window.updateSidebarFloatingTip === 'function') {
      window.updateSidebarFloatingTip();
    }
  },

  renderPills() {
    if (typeof this.renderSidebar === 'function') {
      this.renderSidebar();
    }
  },

  renderQuickSourcesList() {
    const autoBtn = document.getElementById('qp-btn-auto-source');
    if (autoBtn) autoBtn.classList.toggle('active', !this.lockedSourceKey);
    const islandAutoBtn = document.getElementById('island-btn-auto-source');
    if (islandAutoBtn) islandAutoBtn.classList.toggle('active', !this.lockedSourceKey);

    const list = (this.availableSources && this.availableSources.length > 0)
      ? this.availableSources
      : (this.currentSource ? [{
          key: this.currentSource.raw_app_id || this.currentSource.id,
          app_id: this.currentSource.raw_app_id || this.currentSource.id,
          title: (currentTrackMeta && currentTrackMeta.title) || 'Active Track',
          artist: (currentTrackMeta && currentTrackMeta.artist) || '',
          playing: isPlaying,
          source: this.currentSource,
          is_current: true,
          is_locked: !!this.lockedSourceKey
        }] : []);

    const populate = (container, isIsland) => {
      if (!container) return;
      container.innerHTML = '';
      if (list.length === 0) {
        const empty = document.createElement('div');
        empty.className = isIsland ? 'island-hub-item' : 'qp-source-card';
        empty.style.opacity = '0.6';
        empty.style.cursor = 'default';
        empty.innerHTML = isIsland
          ? `<div class="island-hub-left"><span class="island-hub-icon">${SOURCE_ICONS.generic}</span><div class="island-hub-meta"><span class="island-hub-name">No active player</span><span class="island-hub-sub">Play music to begin</span></div></div>`
          : `<div class="qp-source-left"><span class="qp-source-icon">${SOURCE_ICONS.generic}</span><div class="qp-source-meta"><span class="qp-source-name">No active player detected</span><span class="qp-source-track">Play audio in Spotify, YouTube, etc.</span></div></div>`;
        container.appendChild(empty);
        return;
      }

      list.forEach((s) => {
        const card = document.createElement('div');
        const sInfo = s.source || {};
        const sId = sInfo.id || 'generic';
        const sIcon = SOURCE_ICONS[sInfo.icon] || SOURCE_ICONS[sId] || SOURCE_ICONS.generic;
        const sName = sInfo.name || s.app_id || 'Media Player';
        const isLocked = this.lockedSourceKey && (this.lockedSourceKey === s.key || this.lockedSourceKey === s.app_id || this.lockedSourceKey === sId);
        const isCur = s.is_current || (this.currentSource && this.currentSource.id === sId);

        card.className = isIsland
          ? `island-hub-item ${isCur ? 'active' : ''} ${isLocked ? 'locked' : ''}`
          : `qp-source-card ${isCur ? 'current' : ''} ${isLocked ? 'locked' : ''}`;
        card.onclick = (e) => {
          e.stopPropagation();
          this.switchAndLockSource(s.key, sName);
        };

        const escTrack = s.title ? escapeHtml(s.title + (s.artist ? ' • ' + s.artist : '')) : (s.playing ? 'Playing' : 'Ready');
        const badgeText = isLocked ? 'Locked' : (isCur ? 'Active' : (s.playing ? 'Playing' : 'Switch'));
        card.innerHTML = isIsland
          ? `<div class="island-hub-left"><span class="island-hub-icon">${sIcon}</span><div class="island-hub-meta"><span class="island-hub-name">${escapeHtml(sName)}</span><span class="island-hub-sub">${escTrack}</span></div></div><span class="island-hub-badge">${badgeText}</span>`
          : `<div class="qp-source-left"><span class="qp-source-icon">${sIcon}</span><div class="qp-source-meta"><span class="qp-source-name">${escapeHtml(sName)}</span><span class="qp-source-track">${escTrack}</span></div></div><div class="qp-source-status-badge">${isLocked ? '<span>🔒 Locked</span>' : (isCur ? '<span>Active</span>' : (s.playing ? '<span>▶ Playing</span>' : '<span>Switch</span>'))}</div>`;
        container.appendChild(card);
      });
    };

    populate(document.getElementById('quick-sources-list'), false);
    populate(document.getElementById('island-sources-list'), true);
  },

  renderQuickProfileList() {
    const activeId = this.activeProfileId;

    const populate = (list, isIsland) => {
      if (!list) return;
      list.innerHTML = '';
      Object.values(this.profiles).forEach((prof) => {
        const row = document.createElement('div');
        row.className = isIsland
          ? `island-hub-item ${prof.id === activeId ? 'active' : ''}`
          : `qp-popup-item ${prof.id === activeId ? 'active' : ''}`;
        row.onclick = (e) => {
          e.stopPropagation();
          this.applyProfile(prof.id, true);
          if (!isIsland) closeQuickProfileMenu();
        };

        const nameSpan = document.createElement('span');
        nameSpan.textContent = prof.name;
        nameSpan.style.flex = '1';
        nameSpan.style.minWidth = '0';
        nameSpan.style.overflow = 'hidden';
        nameSpan.style.textOverflow = 'ellipsis';
        nameSpan.style.whiteSpace = 'nowrap';
        row.appendChild(nameSpan);

        if (prof.id === activeId) {
          const check = document.createElement('span');
          check.className = isIsland ? 'island-hub-badge' : 'qp-popup-item-check';
          check.textContent = '✓';
          row.appendChild(check);
        }

        if (!prof.isBuiltin) {
          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = isIsland ? 'island-hub-del' : 'qp-profile-del-btn';
          delBtn.innerHTML = '&times;';
          delBtn.title = `Delete "${prof.name}"`;
          delBtn.onclick = (e) => {
            e.stopPropagation();
            deleteProfileById(prof.id, e);
          };
          row.appendChild(delBtn);
        }

        list.appendChild(row);
      });
    };

    populate(document.getElementById('quick-profile-list'), false);
    populate(document.getElementById('island-profile-list'), true);
  },

  renderLockDropdown() {
    const select = document.getElementById('profile-source-lock-select');
    if (!select) return;
    select.innerHTML = '<option value="">Auto-Follow (Active Player)</option>';

    const sources = this.availableSources || [];
    sources.forEach((s) => {
      const opt = document.createElement('option');
      opt.value = s.key;
      const sName = (s.source && s.source.name) || s.app_id || 'Player';
      opt.textContent = `${sName}${s.title ? ': ' + s.title : ''}${s.playing ? ' (Playing)' : ''}`;
      if (this.lockedSourceKey && (this.lockedSourceKey === s.key || this.lockedSourceKey === s.app_id)) {
        opt.selected = true;
      }
      select.appendChild(opt);
    });

    if (this.lockedSourceKey && !sources.some(s => s.key === this.lockedSourceKey || s.app_id === this.lockedSourceKey)) {
      const opt = document.createElement('option');
      opt.value = this.lockedSourceKey;
      opt.textContent = `Locked: ${this.lockedSourceKey}`;
      opt.selected = true;
      select.appendChild(opt);
    }
    if (typeof window.syncCustomSelects === 'function') window.syncCustomSelects();
  },

  renderProfilesPanel() {
    const select = document.getElementById('profile-select');
    if (!select) return;

    select.innerHTML = '';
    Object.values(this.profiles).forEach((p) => {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.name + (p.isBuiltin ? ' (Built-in)' : '');
      if (p.id === this.activeProfileId) opt.selected = true;
      select.appendChild(opt);
    });

    const active = this.getActiveProfile();

    const delBtn = document.getElementById('btn-delete-profile');
    if (delBtn) {
      delBtn.disabled = !!active.isBuiltin;
      delBtn.style.opacity = active.isBuiltin ? '0.4' : '1';
      delBtn.style.cursor = active.isBuiltin ? 'not-allowed' : 'pointer';
    }

    const latDisplay = document.getElementById('profile-latency-display');
    if (latDisplay) {
      const lat = active.latencyOffsetMs || 0;
      latDisplay.textContent = `${lat > 0 ? '+' : ''}${lat}ms`;
    }

    const layoutCtrl = document.getElementById('profile-layout-control');
    if (layoutCtrl) {
      const btns = layoutCtrl.querySelectorAll('.seg-btn');
      btns.forEach((b) => {
        const isLayout = b.dataset.layout === (active.layout || 'compact');
        b.classList.toggle('active', isLayout);
      });
    }

    const autoToggle = document.getElementById('profile-autoswitch-toggle');
    if (autoToggle) {
      autoToggle.checked = !!this.autoSwitch;
    }

    this.renderLockDropdown();

    const mappingList = document.getElementById('source-mapping-list');
    if (mappingList) {
      mappingList.innerHTML = '';
      CANONICAL_SOURCES.forEach((src) => {
        const row = document.createElement('div');
        row.className = 'qp-row qp-static source-mapping-row';

        const info = document.createElement('div');
        info.className = 'source-mapping-info';
        info.innerHTML = `
          <span class="source-mapping-icon">${SOURCE_ICONS[src.icon] || SOURCE_ICONS.generic}</span>
          <span class="source-mapping-name">${src.name}</span>
        `;

        const valWrap = document.createElement('div');
        valWrap.className = 'qp-val';

        const selWrap = document.createElement('div');
        selWrap.className = 'sp-select-wrap';
        const sel = document.createElement('select');
        sel.className = 'sp-select';
        sel.onchange = (e) => {
          this.setSourceMapping(src.id, e.target.value);
        };

        const currentMappedProfile = this.sourceMap[src.id] || 'default';
        Object.values(this.profiles).forEach((p) => {
          const opt = document.createElement('option');
          opt.value = p.id;
          opt.textContent = p.name;
          if (p.id === currentMappedProfile) opt.selected = true;
          sel.appendChild(opt);
        });
        selWrap.appendChild(sel);
        valWrap.appendChild(selWrap);

        row.appendChild(info);
        row.appendChild(valWrap);
        mappingList.appendChild(row);
      });
    }
    if (typeof initCustomSelects === 'function') initCustomSelects();
  }
};


// =========================================================
// Custom Tactile Obsidian Plum Dropdown Implementation
// Replaces native OS select boxes with custom hardware dropdowns
// =========================================================
function initCustomSelects() {
  // Delegates to `frontend/src/custom-select.js` (portal-mounted dark glass popovers).
  // Keeps legacy `.sp-custom-select-trigger` / `.sp-custom-select-menu` markers for compatibility.
  if (typeof window.syncCustomSelects === 'function') {
    window.syncCustomSelects();
  }
}

// Global click listener to dismiss dropdowns (Escape is handled in priority order above)
if (!window._customSelectsGlobalBound) {
  window._customSelectsGlobalBound = true;
  window.addEventListener('click', () => {
    document.querySelectorAll('.sp-custom-select-menu').forEach(m => {
      m.hidden = true;
      m.previousElementSibling?.classList.remove('active');
      m.previousElementSibling?.setAttribute('aria-expanded', 'false');
    });
  });
}

window.initCustomSelects = initCustomSelects;

window.ProfileManager = ProfileManager;
ProfileManager.init();

// Global UI Event Bridges
let _qpLastTrigger = null;
window.toggleQuickProfileMenu = function(e) {
  if (e) e.stopPropagation();
  const popup = document.getElementById('quick-profile-popup');
  if (!popup) return;
  const isOpening = popup.hidden;
  if (isOpening) {
    const target = (e && e.currentTarget) || document.getElementById('sidebar-current-source') || document.getElementById('source-pill');
    _qpLastTrigger = target || null;
    const addRow = document.getElementById('qp-inline-add-row');
    if (addRow) addRow.hidden = true;
    ProfileManager.renderQuickSourcesList();
    ProfileManager.renderQuickProfileList();
    popup.hidden = false;
    if (target) {
      const rect = target.getBoundingClientRect();
      const popupWidth = popup.offsetWidth || 270;
      const popupHeight = Math.min(popup.offsetHeight || 320, window.innerHeight - 24);
      let left = rect.left;
      let top = rect.bottom + 8;
      if (rect.left > window.innerWidth / 2) {
        // Target is in the sidebar on the right side of window
        left = Math.max(12, rect.left - popupWidth - 10);
        top = Math.max(12, Math.min(rect.top - 12, window.innerHeight - popupHeight - 12));
      } else {
        // Target is in header on left/center
        if (left + popupWidth > window.innerWidth - 12) {
          left = Math.max(12, window.innerWidth - popupWidth - 12);
        }
        if (top + popupHeight > window.innerHeight - 12) {
          top = Math.max(12, window.innerHeight - popupHeight - 12);
        }
      }
      popup.style.left = `${Math.max(12, left)}px`;
      popup.style.top = `${Math.max(12, top)}px`;
    }
    const firstActive = popup.querySelector('.qp-popup-item.active, .qp-popup-item, .qp-popup-close');
    if (firstActive && typeof firstActive.focus === 'function') firstActive.focus({ preventScroll: true });
  } else {
    closeQuickProfileMenu();
  }
};

window.closeQuickProfileMenu = function() {
  const popup = document.getElementById('quick-profile-popup');
  if (popup) popup.hidden = true;
  if (_qpLastTrigger && document.contains(_qpLastTrigger) && typeof _qpLastTrigger.focus === 'function') {
    _qpLastTrigger.focus({ preventScroll: true });
  }
  _qpLastTrigger = null;
};

window.openProfilesSettings = function() {
  closeQuickProfileMenu();
  openSettings(true);
  openSettingsTab('profiles');
};

window.deleteProfileById = function(id, e) {
  if (e) e.stopPropagation();
  ProfileManager.deleteProfile(id);
};

window.toggleQuickAddProfileInput = function(e) {
  if (e) e.stopPropagation();
  const row = document.getElementById('qp-inline-add-row');
  if (!row) return;
  row.hidden = !row.hidden;
  if (!row.hidden) {
    const input = document.getElementById('qp-input-new-profile');
    if (input) {
      input.value = '';
      input.focus();
    }
  }
};

window.onQuickAddKeyDown = function(e) {
  if (e.key === 'Enter') {
    e.preventDefault();
    submitQuickAddProfile(e);
  } else if (e.key === 'Escape') {
    const row = document.getElementById('qp-inline-add-row');
    if (row) row.hidden = true;
  }
};

window.submitQuickAddProfile = function(e) {
  if (e) e.stopPropagation();
  const input = document.getElementById('qp-input-new-profile');
  if (!input) return;
  const val = input.value.trim();
  if (val) {
    ProfileManager.createProfile(val);
    input.value = '';
    const row = document.getElementById('qp-inline-add-row');
    if (row) row.hidden = true;
  }
};

window.promptNewProfile = function() {
  const row = document.getElementById('settings-inline-create-row');
  if (row) {
    row.hidden = false;
    const input = document.getElementById('settings-new-profile-input');
    if (input) {
      input.value = '';
      input.focus();
    }
  }
};

window.toggleSettingsAddProfile = function(show) {
  const row = document.getElementById('settings-inline-create-row');
  if (row) row.hidden = !show;
};

window.submitSettingsAddProfile = function() {
  const input = document.getElementById('settings-new-profile-input');
  if (!input) return;
  const val = input.value.trim();
  if (val) {
    ProfileManager.createProfile(val);
    input.value = '';
    window.toggleSettingsAddProfile(false);
  }
};

window.onSettingsAddKeyDown = function(e) {
  if (e.key === 'Enter') {
    e.preventDefault();
    submitSettingsAddProfile();
  } else if (e.key === 'Escape') {
    e.preventDefault();
    toggleSettingsAddProfile(false);
  }
};

window.duplicateCurrentProfile = function() {
  const active = ProfileManager.getActiveProfile();
  ProfileManager.createProfile(`${active.name} (Copy)`);
};

window.deleteCurrentProfile = function() {
  const active = ProfileManager.getActiveProfile();
  if (active.isBuiltin) {
    showProfileToast('Built-in profiles cannot be deleted');
    return;
  }
  ProfileManager.deleteProfile(active.id);
};

window.resetActiveProfileToDefaults = function() {
  const active = ProfileManager.getActiveProfile();
  if (BUILTIN_PROFILES[active.id]) {
    ProfileManager.profiles[active.id] = JSON.parse(JSON.stringify(BUILTIN_PROFILES[active.id]));
    ProfileManager.applyProfile(active.id, true, 'Reset to factory defaults');
  } else {
    const def = BUILTIN_PROFILES.default;
    Object.assign(ProfileManager.profiles[active.id], {
      latencyOffsetMs: def.latencyOffsetMs,
      layout: def.layout,
      beatLevel: def.beatLevel,
      chromaLevel: def.chromaLevel,
      momentLevel: def.momentLevel,
      ambientLevel: def.ambientLevel,
      tiltLevel: def.tiltLevel,
      sliderBeat: def.sliderBeat,
      sliderChroma: def.sliderChroma,
      sliderArt: def.sliderArt,
      sliderParticles: def.sliderParticles,
      sliderParticleOpacity: def.sliderParticleOpacity,
      sliderParticleSize: def.sliderParticleSize,
      sliderMoments: def.sliderMoments,
      sliderTilt: def.sliderTilt,
      sliderBgBlur: def.sliderBgBlur ?? 14,
      sliderBgPosterize: def.sliderBgPosterize ?? 0,
      sliderBgContrast: def.sliderBgContrast ?? 128,
      sliderBgDim: def.sliderBgDim ?? 74,
      posterizeStyle: def.posterizeStyle ?? 'off',
      bgJitter: def.bgJitter ?? false
    });
    ProfileManager.applyProfile(active.id, true, 'Reset values to defaults');
  }
};

window.onProfileDropdownChange = function(val) {
  ProfileManager.applyProfile(val, true);
};

window.onSourceLockSelectChange = function(val) {
  if (!val) {
    ProfileManager.unlockSource();
  } else {
    const s = ProfileManager.availableSources.find(src => src.key === val || src.app_id === val);
    const sName = (s && s.source && s.source.name) || val;
    ProfileManager.switchAndLockSource(val, sName);
  }
};

window.unlockSource = function(e) {
  if (e) e.stopPropagation();
  ProfileManager.unlockSource();
};

window.adjustProfileLatency = function(delta) {
  const prof = ProfileManager.getActiveProfile();
  const current = prof.latencyOffsetMs || 0;
  const next = Math.max(-2000, Math.min(2000, current + delta));
  ProfileManager.updateActiveProfile({ latencyOffsetMs: next });
  ProfileManager.renderProfilesPanel();
  if (currentTrackOffsetIsDefault) {
    latencyOffsetMs = next;
    updateLatencyUI();
    if (lyrics.length > 0) renderProgress((isPlaying ? predictedPlayhead() : playheadMs) + latencyOffsetMs);
  }
};

window.setProfileLayout = function(layout) {
  ProfileManager.updateActiveProfile({ layout });
  layoutMode = layout;
  applyLayoutState();
  syncSettingsPanel();
  ProfileManager.renderProfilesPanel();
};

window.toggleAutoSwitch = function(enabled) {
  ProfileManager.autoSwitch = !!enabled;
  ProfileManager.save();
  showProfileToast(enabled ? 'Auto-switching enabled' : 'Auto-switching disabled');
};

let toastTimer = null;
window.showProfileToast = function(msg, duration = 2400) {
  const toast = document.getElementById('profile-toast');
  if (!toast) return;
  toast.textContent = msg;
  toast.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.classList.remove('show');
    toastTimer = null;
  }, duration);
};

document.addEventListener('click', (e) => {
  const popup = document.getElementById('quick-profile-popup');
  if (popup && !popup.hidden && !popup.contains(e.target) && !e.target.closest('.source-pill')) {
    popup.hidden = true;
  }
});

// Sidebar Bridge Helpers
window.toggleCurrentSourceLock = function(e) {
  if (e) e.stopPropagation();
  if (ProfileManager.lockedSourceKey) {
    ProfileManager.unlockSource();
  } else {
    const cur = ProfileManager.currentSource;
    let key = (cur && cur.raw_app_id) || (cur && cur.id);
    if (Array.isArray(ProfileManager.availableSources) && ProfileManager.availableSources.length > 0) {
      const activeEntry = ProfileManager.availableSources.find(s => s.playing) || ProfileManager.availableSources[0];
      if (activeEntry && activeEntry.key) {
        key = activeEntry.key;
      }
    }
    key = key || 'media';
    ProfileManager.switchAndLockSource(key, (cur && cur.name) || 'Current Player');
  }
};

// Expose inline-HTML handlers and UI regression entrypoints on `window`
// because esbuild wraps classic output in an IIFE.
if (typeof window !== 'undefined') {
  Object.assign(window, {
    applyAmbientMode,
    applyFont,
    applySeek,
    applySettingsGroup,
    applyTiltMode,
    applyWindowOpacity,
    clearLyricsCache,
    cycleAmbient,
    cycleAutoLatency,
    cycleBeatMode,
    cycleCardPosition,
    cycleDefaultLatency,
    cycleHoverFade,
    cycleLayout,
    cycleLineSync,
    cycleLyricAlign,
    cycleMoments,
    cycleMotionStyle,
    cycleTilt,
    cycleWindowOpacity,
    importFonts,
    importTtml,
    momentHooks,
    momentStarts,
    openSettingsTab,
    predictedPlayhead,
    refreshFonts,
    refreshTtml,
    renderDiagnostics,
    renderFontPanel,
    renderTtmlPanel,
    reportRenderLoopError,
    rescanTtml,
    resetAllLines,
    resetTilt,
    revealFonts,
    revealTtml,
    runSettingsSearch,
    setFullscreen,
    setMiniBarRevealed,
    setMiniMode,
    setSyllableState,
    settingsGroupOpen,
    skipNext,
    skipPrevious,
    startBeatEngine,
    startMomentEngine,
    syncSettingsPanel,
    tick,
    toggleAlwaysOnTop,
    toggleClickThrough,
    toggleDiagnostics,
    toggleFullscreen,
    toggleMiniMode,
    toggleMotion,
    togglePlayback,
    toggleSimpMusicPlay,
    toggleTranslations,
    updateArtProgress,
    updateLineDepthOfField,
    updateMoment,
    wakeRenderLoop,
    windowAlphaTarget,
  });
  Object.defineProperties(window, {
    ACCENT_GRID: { get: () => ACCENT_GRID, configurable: true },
    SOFT_BACK_MAX_MS: { get: () => SOFT_BACK_MAX_MS, configurable: true },
    SYNC_GLIDE_MS: { get: () => SYNC_GLIDE_MS, configurable: true },
    SYNC_SNAP_MS: { get: () => SYNC_SNAP_MS, configurable: true },
    airPipeline: { get: () => airPipeline, configurable: true },
    fontFacePromises: { get: () => fontFacePromises, configurable: true },
    fontFaceState: { get: () => fontFaceState, configurable: true },
    tiltRects: { get: () => tiltRects, configurable: true },
    activeLineIdx: { get: () => activeLineIdx, set: (v) => { activeLineIdx = v; }, configurable: true },
    ambientLevel: { get: () => ambientLevel, set: (v) => { ambientLevel = v; }, configurable: true },
    anchorPosMs: { get: () => anchorPosMs, set: (v) => { anchorPosMs = v; }, configurable: true },
    anchorWallMs: { get: () => anchorWallMs, set: (v) => { anchorWallMs = v; }, configurable: true },
    appliedAlpha: { get: () => appliedAlpha, set: (v) => { appliedAlpha = v; }, configurable: true },
    beatLevel: { get: () => beatLevel, set: (v) => { beatLevel = v; }, configurable: true },
    beatPlan: { get: () => beatPlan, set: (v) => { beatPlan = v; }, configurable: true },
    clickThrough: { get: () => clickThrough, set: (v) => { clickThrough = v; }, configurable: true },
    currentTrackMeta: { get: () => currentTrackMeta, set: (v) => { currentTrackMeta = v; }, configurable: true },
    diagnostics: { get: () => diagnostics, set: (v) => { diagnostics = v; }, configurable: true },
    fontLibrary: { get: () => fontLibrary, set: (v) => { fontLibrary = v; }, configurable: true },
    fontListSig: { get: () => fontListSig, set: (v) => { fontListSig = v; }, configurable: true },
    fontStatusText: { get: () => fontStatusText, set: (v) => { fontStatusText = v; }, configurable: true },
    glideUntilMs: { get: () => glideUntilMs, set: (v) => { glideUntilMs = v; }, configurable: true },
    hoverFade: { get: () => hoverFade, set: (v) => { hoverFade = v; }, configurable: true },
    hoverFadeCtrl: { get: () => hoverFadeCtrl, set: (v) => { hoverFadeCtrl = v; }, configurable: true },
    hoverFadeInside: { get: () => hoverFadeInside, set: (v) => { hoverFadeInside = v; }, configurable: true },
    isFullscreen: { get: () => isFullscreen, set: (v) => { isFullscreen = v; }, configurable: true },
    isPlaying: { get: () => isPlaying, set: (v) => { isPlaying = v; }, configurable: true },
    lastActiveSig: { get: () => lastActiveSig, set: (v) => { lastActiveSig = v; }, configurable: true },
    lastTick: { get: () => lastTick, set: (v) => { lastTick = v; }, configurable: true },
    lastUserSeekAt: { get: () => lastUserSeekAt, set: (v) => { lastUserSeekAt = v; }, configurable: true },
    latencyOffsetMs: { get: () => latencyOffsetMs, set: (v) => { latencyOffsetMs = v; }, configurable: true },
    lineSyncMode: { get: () => lineSyncMode, set: (v) => { lineSyncMode = v; }, configurable: true },
    lyricDom: { get: () => lyricDom, set: (v) => { lyricDom = v; }, configurable: true },
    lyricFontName: { get: () => lyricFontName, set: (v) => { lyricFontName = v; }, configurable: true },
    lyrics: { get: () => lyrics, set: (v) => { lyrics = v; }, configurable: true },
    miniMode: { get: () => miniMode, set: (v) => { miniMode = v; }, configurable: true },
    momentLevel: { get: () => momentLevel, set: (v) => { momentLevel = v; }, configurable: true },
    momentPlan: { get: () => momentPlan, set: (v) => { momentPlan = v; }, configurable: true },
    opacityIndex: { get: () => opacityIndex, set: (v) => { opacityIndex = v; }, configurable: true },
    playheadMs: { get: () => playheadMs, set: (v) => { playheadMs = v; }, configurable: true },
    renderLoopActive: { get: () => renderLoopActive, set: (v) => { renderLoopActive = v; }, configurable: true },
    renderMs: { get: () => renderMs, set: (v) => { renderMs = v; }, configurable: true },
    savedLineSync: { get: () => savedLineSync, set: (v) => { savedLineSync = v; }, configurable: true },
    sliderParticles: { get: () => sliderParticles, set: (v) => { sliderParticles = v; }, configurable: true },
    targetDriftMs: { get: () => targetDriftMs, set: (v) => { targetDriftMs = v; }, configurable: true },
    tiltFrame: { get: () => tiltFrame, set: (v) => { tiltFrame = v; }, configurable: true },
    tiltLevel: { get: () => tiltLevel, set: (v) => { tiltLevel = v; }, configurable: true },
    tiltMode: { get: () => tiltMode, set: (v) => { tiltMode = v; }, configurable: true },
    ttmlSnapshot: { get: () => ttmlSnapshot, set: (v) => { ttmlSnapshot = v; }, configurable: true },
  });
}

