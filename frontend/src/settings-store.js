// @ts-check
/**
 * Unified persistent settings wrapper (`sl_` localStorage namespace) plus
 * reconciliation helpers for resolving overlapping legacy Settings and
 * `core/customization.py` values without breaking saved user state.
 */

export const LEGACY_SETTINGS_PREFIX = 'sl_';
export const UNIFIED_SCHEMA_VERSION = 2;

export const SettingsStore = {
  /**
   * @param {string} key
   * @param {string} fallback
   * @returns {string}
   */
  get(key, fallback) {
    try {
      const v = localStorage.getItem(LEGACY_SETTINGS_PREFIX + key);
      return v === null ? fallback : v;
    } catch (_) {
      return fallback;
    }
  },
  /**
   * @param {string} key
   * @param {string | number | boolean} value
   */
  set(key, value) {
    try {
      localStorage.setItem(LEGACY_SETTINGS_PREFIX + key, String(value));
    } catch (_) {}
  },
  /**
   * @param {string} key
   */
  remove(key) {
    try {
      localStorage.removeItem(LEGACY_SETTINGS_PREFIX + key);
    } catch (_) {}
  },
};

/**
 * Resolves effective background blur in px without letting a boot-time
 * customization default (`20px`) silently mask the user's legacy slider.
 *
 * @param {number} legacyBlurPx
 * @param {number | null | undefined} customBlurPx
 * @param {boolean} hasExplicitCustomOverride
 * @returns {number}
 */
export function resolveEffectiveBgBlur(legacyBlurPx, customBlurPx, hasExplicitCustomOverride) {
  if (hasExplicitCustomOverride && typeof customBlurPx === 'number' && Number.isFinite(customBlurPx)) {
    return Math.max(0, Math.min(100, customBlurPx));
  }
  return Math.max(0, Math.min(60, Number.isFinite(legacyBlurPx) ? legacyBlurPx : 14));
}

/**
 * Converts customization scrim dim (`0..1`, higher = darker) to legacy
 * backdrop brightness (`0.2..1.0`, higher = brighter).
 *
 * @param {number} customScrimDim
 * @returns {number}
 */
export function scrimDimToBrightness(customScrimDim) {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(customScrimDim) ? customScrimDim : 0));
  return Math.max(0.2, Math.min(1.0, 1 - clamped));
}

/**
 * Guards against the historical double-scaling bug where `_migrateLegacySettings`
 * divided `lyric_font_size` by 30 into `lyrics.font_size_scale` without resetting
 * `lyric_font_size` (`--lyric-zoom`).
 *
 * @param {number} legacyFontSizePx
 * @param {number} customFontScale
 * @returns {{ legacyFontSizePx: number, customFontScale: number, repaired: boolean }}
 */
export function repairDoubleScaledFontSize(legacyFontSizePx, customFontScale) {
  const px = Number.isFinite(legacyFontSizePx) ? Math.max(18, Math.min(60, legacyFontSizePx)) : 30;
  const scale = Number.isFinite(customFontScale) ? customFontScale : 1.0;
  if (px !== 30 && Math.abs(scale - px / 30) < 0.01) {
    return { legacyFontSizePx: px, customFontScale: 1.0, repaired: true };
  }
  return { legacyFontSizePx: px, customFontScale: scale, repaired: false };
}

/**
 * Resolves effective lyric alignment from legacy `sl_align` and customization
 * `layout.lyrics_alignment` / `layout.lyrics_dock`.
 *
 * @param {string} legacyAlign
 * @param {string | undefined} customAlign
 * @param {boolean} hasExplicitCustomOverride
 * @returns {'left' | 'center' | 'right'}
 */
export function resolveLyricAlignment(legacyAlign, customAlign, hasExplicitCustomOverride) {
  const valid = (v) => v === 'left' || v === 'center' || v === 'right';
  if (hasExplicitCustomOverride && valid(customAlign)) return /** @type {'left' | 'center' | 'right'} */ (customAlign);
  if (valid(legacyAlign)) return /** @type {'left' | 'center' | 'right'} */ (legacyAlign);
  return 'left';
}
