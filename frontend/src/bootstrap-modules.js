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
import {
  BackdropMesh,
  MESH_SIZE,
  FRAME_INTERVAL_MS,
  CROSSFADE_DURATION_MS,
  extractMeshPalette,
  createBackdropMeshRenderer,
} from './backdrop-mesh.js';
import {
  CustomSelect,
  upgradeCustomSelects,
  syncCustomSelects,
  closeAllCustomSelects,
  initCustomSelectAutoUpgrade,
} from './custom-select.js';
import { customizationContract } from './customization-bridge.js';
import {
  createLyricSpringEngine,
  createLineCascadeEngine,
  computeCharWaveBump,
  computeCharHoldTransform,
  pickWordAccent,
  pickHoldEffect,
  WORD_ACCENTS,
  HOLD_EFFECT_IDS,
  computeSustainWeight,
  computeFastWeight,
  resolveScrollPreset,
  resolveSyllablePreset,
  computeSyllableTarget,
  LINE_CASCADE_PRESETS,
} from './lyric-spring-engine.js';
import {
  MOTION_VARIANTS,
  QUIET_FALLBACKS,
  variantPoolFor,
  pickVariant,
  anticipationBias,
  leanTransform,
  leanRelease,
  applyLegacySyllableMotion,
  clearLegacySyllableTransforms,
} from './legacy-lyric-motion.js';

if (typeof window !== 'undefined') {
  window.__paprikaModules = {
    ipc,
    HOST_IPC_ENTRYPOINTS,
    verifyInboundContracts,
    SettingsStore,
    UNIFIED_SCHEMA_VERSION,
    customizationContract,
    customSelect: CustomSelect,
    backdropMesh: BackdropMesh,
    MESH_SIZE,
    FRAME_INTERVAL_MS,
    CROSSFADE_DURATION_MS,
    extractMeshPalette,
    createBackdropMeshRenderer,
    createLyricSpringEngine,
    createLineCascadeEngine,
    computeCharWaveBump,
    computeCharHoldTransform,
    pickWordAccent,
    pickHoldEffect,
    WORD_ACCENTS,
    HOLD_EFFECT_IDS,
    computeSustainWeight,
    computeFastWeight,
    resolveScrollPreset,
    resolveSyllablePreset,
    computeSyllableTarget,
    LINE_CASCADE_PRESETS,
    MOTION_VARIANTS,
    QUIET_FALLBACKS,
    variantPoolFor,
    pickVariant,
    anticipationBias,
    leanTransform,
    leanRelease,
    applyLegacySyllableMotion,
    clearLegacySyllableTransforms,
  };
  if (!window.UIMotion) {
    window.UIMotion = UIMotion;
  }
  window.syncCustomSelects = syncCustomSelects;
  window.upgradeCustomSelects = upgradeCustomSelects;
  window.closeAllCustomSelects = closeAllCustomSelects;
  initCustomSelectAutoUpgrade();
}
