/**
 * Stage 2 frontend entry point compiled by esbuild (`frontend/build.mjs`)
 * into `ui/app.js` (classic IIFE, zero runtime frameworks, Chrome/WebView2 target).
 *
 * `bootstrap-modules.js` MUST be imported first so `window.__paprikaModules`
 * and `window.UIMotion` are populated before `./legacy-app.js` executes.
 */

import './bootstrap-modules.js';
import './legacy-app.js';
