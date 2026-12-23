'use strict';

const fs = require('fs');
const path = require('path');

const SRC_DIR = path.resolve(__dirname, '..', '..', 'frontend', 'src');

/**
 * Returns the readable unbundled frontend source from `frontend/src/`.
 * Source-text and VM-lexical tests read this helper instead of the esbuild
 * IIFE bundle (`ui/app.js`), because esbuild wraps top-level bindings in an
 * IIFE and normalizes quote style/whitespace.
 *
 * The compiled `ui/app.js` bundle itself is exercised directly by
 * `tests/test_frontend_modules.js`.
 */
function readAppSource() {
  const parts = [
    'ipc.js',
    'settings-store.js',
    'ui-motion.js',
    'lyric-spring-engine.js',
    'customization-bridge.js',
    'playback-clock.js',
    'backdrop-renderer.js',
    'legacy-app.js',
  ];
  return parts
    .filter((name) => fs.existsSync(path.join(SRC_DIR, name)))
    .map((name) => fs.readFileSync(path.join(SRC_DIR, name), 'utf8'))
    .join('\n');
}

module.exports = { readAppSource, SRC_DIR };
