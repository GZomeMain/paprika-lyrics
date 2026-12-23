/**
 * Registers typed Stage 2 modules onto `window.__paprikaModules` and `window.UIMotion`
 * BEFORE `./legacy-app.js` evaluates.
 *
 * Kept in its own imported module because ES module static imports evaluate in
 * depth-first order prior to the importing module's body.
 */

import { ipc, HOST_IPC_ENTRYPOINTS, verifyInboundContracts } from './ipc.js';
import { SettingsStore, UNIFIED_SCHEMA_VERSION } from './settings-store.js';
import { UIMotion } from './ui-motion.js';
import { customizationContract } from './customization-bridge.js';
import {
  createLyricSpringEngine,
  createLineCascadeEngine,
  computeCharWaveBump,
  resolveScrollPreset,
  resolveSyllablePreset,
  computeSyllableTarget,
  LINE_CASCADE_PRESETS,
} from './lyric-spring-engine.js';

if (typeof window !== 'undefined') {
  window.__paprikaModules = {
    ipc,
    HOST_IPC_ENTRYPOINTS,
    verifyInboundContracts,
    SettingsStore,
    UNIFIED_SCHEMA_VERSION,
    customizationContract,
    createLyricSpringEngine,
    createLineCascadeEngine,
    computeCharWaveBump,
    resolveScrollPreset,
    resolveSyllablePreset,
    computeSyllableTarget,
    LINE_CASCADE_PRESETS,
  };
  if (!window.UIMotion) {
    window.UIMotion = UIMotion;
  }
}
