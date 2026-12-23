/**
 * Stage 2 frontend entry point compiled by esbuild (`frontend/build.mjs`)
 * into `ui/app.js` (classic IIFE, zero runtime frameworks, Chrome/WebView2 target).
 *
 * Typed modules are extracted incrementally from `./legacy-app.js` while
 * keeping every Python -> JS `window.*` contract and performance invariant intact.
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

import './legacy-app.js';
