// @ts-check
/**
 * Adapter mediating between `app.js` and the standalone `customization.js` /
 * `customization_modules.js` scripts loaded ahead of it in `ui/index.html`.
 */

import {
  repairDoubleScaledFontSize,
  resolveEffectiveBgBlur,
  resolveLyricAlignment,
  scrimDimToBrightness,
} from './settings-store.js';

/**
 * Reads a customization value safely even when customization.js failed to load.
 *
 * @template T
 * @param {string} path
 * @param {T} fallback
 * @returns {T}
 */
export function getCustomSetting(path, fallback) {
  if (typeof window === 'undefined' || !window.customization || typeof window.customization.get !== 'function') {
    return fallback;
  }
  const value = window.customization.get(path, fallback);
  return value === undefined ? fallback : /** @type {T} */ (value);
}

/**
 * Returns the live customization modules registry if loaded.
 * @returns {Record<string, Record<string, unknown>> | null}
 */
export function getCustomModules() {
  if (typeof window === 'undefined') return null;
  return window.customizationModules || null;
}

/**
 * Triggers the customization settings panel re-render if available.
 */
export function renderCustomizationPanelSafe() {
  if (typeof window !== 'undefined' && typeof window.renderCustomizationPanel === 'function') {
    window.renderCustomizationPanel();
  }
}

export const customizationContract = {
  getCustomSetting,
  getCustomModules,
  renderCustomizationPanelSafe,
  repairDoubleScaledFontSize,
  resolveEffectiveBgBlur,
  resolveLyricAlignment,
  scrimDimToBrightness,
};
