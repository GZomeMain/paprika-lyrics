// @ts-check
/**
 * Low-RAM 4-color fluid mesh backdrop renderer (pure ES module, Node-importable).
 *
 * Design budget:
 * - Single persistent 128x128 RGBA Canvas2D (~64 KB backing store), GPU bilinear
 *   upscaled via CSS to 100%x100% (no full-viewport canvas, no backdrop-filter).
 * - Throttled to ~24fps (>= 41ms) inside the shared rAF loop.
 * - Pre-allocated typed arrays and plain blob config objects: zero per-frame
 *   heap allocations in the steady-state render path.
 * - Smooth 1.2s track-change color crossfade in place and clean idle parking
 *   when hidden, paused & settled, reducedMotion, or disabled.
 */

export const MESH_SIZE = 128;
export const FRAME_INTERVAL_MS = 41;
export const CROSSFADE_DURATION_MS = 1200;

/** @type {[number, number, number]} */
const DEFAULT_BASE = [14, 15, 22];
/** @type {[[number, number, number], [number, number, number], [number, number, number], [number, number, number]]} */
const DEFAULT_BLOBS = [
  [36, 42, 68],
  [54, 34, 62],
  [28, 52, 66],
  [44, 38, 54],
];

/**
 * @param {number} v
 * @param {number} lo
 * @param {number} hi
 */
function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Converts RGB (0..255) to HSL (h: 0..1, s: 0..1, l: 0..1).
 * @param {number} r
 * @param {number} g
 * @param {number} b
 * @returns {[number, number, number]}
 */
export function rgbToHsl(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) * 0.5;
  const d = max - min;
  if (d < 1e-6) return [0, 0, l];
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) {
    h = (gn - bn) / d + (gn < bn ? 6 : 0);
  } else if (max === gn) {
    h = (bn - rn) / d + 2;
  } else {
    h = (rn - gn) / d + 4;
  }
  return [h / 6, s, l];
}

/**
 * Converts HSL (h: 0..1, s: 0..1, l: 0..1) to integer RGB (0..255).
 * @param {number} h
 * @param {number} s
 * @param {number} l
 * @returns {[number, number, number]}
 */
export function hslToRgb(h, s, l) {
  if (s <= 1e-6) {
    const v = Math.round(clamp(l, 0, 1) * 255);
    return [v, v, v];
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hue2rgb = (t) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  return [
    Math.round(clamp(hue2rgb(h + 1 / 3), 0, 1) * 255),
    Math.round(clamp(hue2rgb(h), 0, 1) * 255),
    Math.round(clamp(hue2rgb(h - 1 / 3), 0, 1) * 255),
  ];
}

/**
 * Extracts 1 deep dark base anchor + 4 spatial quadrant mesh colors from raw RGBA
 * pixel data with anti-washout HSL shaping so white lyrics stay crisp on bright,
 * pastel, grey, or monochrome artwork.
 *
 * @param {Uint8ClampedArray | Uint8Array | number[]} pixelData
 * @param {number} width
 * @param {number} height
 * @returns {{ base: [number, number, number], blobs: [[number, number, number], [number, number, number], [number, number, number], [number, number, number]], accent: [number, number, number] }}
 */
export function extractMeshPalette(pixelData, width, height) {
  if (!pixelData || pixelData.length < 4 || width <= 0 || height <= 0) {
    return {
      base: [DEFAULT_BASE[0], DEFAULT_BASE[1], DEFAULT_BASE[2]],
      blobs: [
        [DEFAULT_BLOBS[0][0], DEFAULT_BLOBS[0][1], DEFAULT_BLOBS[0][2]],
        [DEFAULT_BLOBS[1][0], DEFAULT_BLOBS[1][1], DEFAULT_BLOBS[1][2]],
        [DEFAULT_BLOBS[2][0], DEFAULT_BLOBS[2][1], DEFAULT_BLOBS[2][2]],
        [DEFAULT_BLOBS[3][0], DEFAULT_BLOBS[3][1], DEFAULT_BLOBS[3][2]],
      ],
      accent: [DEFAULT_BLOBS[0][0], DEFAULT_BLOBS[0][1], DEFAULT_BLOBS[0][2]],
    };
  }

  const w = width | 0;
  const h = height | 0;
  const halfW = w * 0.5;
  const halfH = h * 0.5;

  // Quadrant accumulators: sumR, sumG, sumB, weightSum
  const qSumR = [0, 0, 0, 0];
  const qSumG = [0, 0, 0, 0];
  const qSumB = [0, 0, 0, 0];
  const qWeight = [0, 0, 0, 0];
  const qFallbackR = [0, 0, 0, 0];
  const qFallbackG = [0, 0, 0, 0];
  const qFallbackB = [0, 0, 0, 0];
  const qFallbackCount = [0, 0, 0, 0];

  let totalR = 0;
  let totalG = 0;
  let totalB = 0;
  let totalSat = 0;
  let totalCount = 0;

  // Step through pixels; for very large buffers stride down so sampling stays cheap
  const totalPixels = w * h;
  const stride = totalPixels > 2048 ? Math.max(1, Math.floor(Math.sqrt(totalPixels / 1024))) : 1;

  for (let y = 0; y < h; y += stride) {
    const qy = y < halfH ? 0 : 2;
    for (let x = 0; x < w; x += stride) {
      const idx = (y * w + x) * 4;
      if (idx + 3 >= pixelData.length) continue;
      const a = pixelData[idx + 3];
      if (a < 100) continue;

      const r = pixelData[idx];
      const g = pixelData[idx + 1];
      const b = pixelData[idx + 2];
      const max = r > g ? (r > b ? r : b) : (g > b ? g : b);
      const min = r < g ? (r < b ? r : b) : (g < b ? g : b);
      const chroma = (max - min) / 255;
      const lum = (max + min) / 510;
      const sat = max > 0 ? (max - min) / max : 0;

      const q = qy + (x < halfW ? 0 : 1);
      qFallbackR[q] += r;
      qFallbackG[q] += g;
      qFallbackB[q] += b;
      qFallbackCount[q]++;

      // Penalize blown-out whites and pure blacks in saturation-weighted scoring
      const lumWeight = lum > 0.90 ? 0.18 : lum < 0.08 ? 0.22 : 1.0;
      const weight = (0.12 + chroma * 3.2 + sat * 1.4) * lumWeight;
      qSumR[q] += r * weight;
      qSumG[q] += g * weight;
      qSumB[q] += b * weight;
      qWeight[q] += weight;

      totalR += r;
      totalG += g;
      totalB += b;
      totalSat += chroma;
      totalCount++;
    }
  }

  if (totalCount === 0) {
    return {
      base: [DEFAULT_BASE[0], DEFAULT_BASE[1], DEFAULT_BASE[2]],
      blobs: [
        [DEFAULT_BLOBS[0][0], DEFAULT_BLOBS[0][1], DEFAULT_BLOBS[0][2]],
        [DEFAULT_BLOBS[1][0], DEFAULT_BLOBS[1][1], DEFAULT_BLOBS[1][2]],
        [DEFAULT_BLOBS[2][0], DEFAULT_BLOBS[2][1], DEFAULT_BLOBS[2][2]],
        [DEFAULT_BLOBS[3][0], DEFAULT_BLOBS[3][1], DEFAULT_BLOBS[3][2]],
      ],
      accent: [DEFAULT_BLOBS[0][0], DEFAULT_BLOBS[0][1], DEFAULT_BLOBS[0][2]],
    };
  }

  const avgR = totalR / totalCount;
  const avgG = totalG / totalCount;
  const avgB = totalB / totalCount;
  const avgChroma = totalSat / totalCount;
  const isMonochrome = avgChroma < 0.09;

  // Deep dark base anchor clamped to L in [0.06, 0.13]
  const [baseH, baseS, baseL] = rgbToHsl(avgR, avgG, avgB);
  const clampedBaseS = isMonochrome ? Math.min(baseS, 0.08) : clamp(baseS * 0.85, 0.18, 0.55);
  const clampedBaseL = clamp(baseL * 0.24 + 0.05, 0.06, 0.13);
  const base = hslToRgb(baseH, clampedBaseS, clampedBaseL);

  /** @type {[[number, number, number], [number, number, number], [number, number, number], [number, number, number]]} */
  const blobs = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];

  // Subtle tonal offsets for monochrome covers so they remain rich slate/charcoal, never flat grey
  const monoOffsets = [0.0, 0.05, -0.04, 0.03];

  for (let q = 0; q < 4; q++) {
    let rawR = avgR;
    let rawG = avgG;
    let rawB = avgB;
    if (qWeight[q] > 0) {
      rawR = qSumR[q] / qWeight[q];
      rawG = qSumG[q] / qWeight[q];
      rawB = qSumB[q] / qWeight[q];
    } else if (qFallbackCount[q] > 0) {
      rawR = qFallbackR[q] / qFallbackCount[q];
      rawG = qFallbackG[q] / qFallbackCount[q];
      rawB = qFallbackB[q] / qFallbackCount[q];
    }

    const [hVal, sVal, lVal] = rgbToHsl(rawR, rawG, rawB);
    let outS = sVal;
    let outL = lVal;

    if (isMonochrome) {
      // Preserve neutral slate/charcoal mood without washing out white lyrics
      outS = clamp(sVal * 0.5, 0.0, 0.10);
      outL = clamp(lVal * 0.30 + 0.16 + monoOffsets[q], 0.18, 0.44);
    } else {
      // Boost chromatic saturation (1.35x) and raise lightness cap (0.58) so colors glow vividly
      outS = clamp(sVal * 1.35, 0.28, 0.90);
      outL = clamp(lVal * 0.56 + 0.14, 0.20, 0.58);
    }

    blobs[q] = hslToRgb(hVal, outS, outL);
  }

  return { base, blobs, accent: pickAccentColor(blobs) };
}

/**
 * Picks the highest-chroma, well-lit blob color from a palette for beat bloom
 * and harmonized particle tinting.
 *
 * @param {Array<[number, number, number]>} blobs
 * @returns {[number, number, number]}
 */
export function pickAccentColor(blobs) {
  if (!blobs || !blobs.length) return [185, 205, 255];
  let best = blobs[0];
  let bestScore = -1;
  for (let i = 0; i < blobs.length; i++) {
    const c = blobs[i];
    if (!c) continue;
    const [, s, l] = rgbToHsl(c[0], c[1], c[2]);
    // Prefer saturated, mid-bright highlights
    const score = s * 1.4 + l * 0.65;
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return [best[0], best[1], best[2]];
}

/**
 * Creates a low-RAM 128x128 fluid mesh backdrop renderer bound to a single
 * persistent `<canvas>` element.
 *
 * @param {HTMLCanvasElement} canvas
 */
export function createBackdropMeshRenderer(canvas) {
  if (canvas) {
    if (canvas.width !== MESH_SIZE) canvas.width = MESH_SIZE;
    if (canvas.height !== MESH_SIZE) canvas.height = MESH_SIZE;
  }
  const ctx = canvas && typeof canvas.getContext === 'function'
    ? canvas.getContext('2d', { alpha: false })
    : null;

  // Pre-allocated RGB float buffers: [base(3), blob0(3), blob1(3), blob2(3), blob3(3)]
  const startRgb = new Float32Array(15);
  const currentRgb = new Float32Array(15);
  const targetRgb = new Float32Array(15);

  const writePaletteInto = (arr, palette) => {
    const b = (palette && palette.base) || DEFAULT_BASE;
    arr[0] = b[0]; arr[1] = b[1]; arr[2] = b[2];
    const bl = (palette && palette.blobs) || DEFAULT_BLOBS;
    for (let i = 0; i < 4; i++) {
      const c = bl[i] || DEFAULT_BLOBS[i];
      const o = 3 + i * 3;
      arr[o] = c[0];
      arr[o + 1] = c[1];
      arr[o + 2] = c[2];
    }
  };

  writePaletteInto(startRgb, { base: DEFAULT_BASE, blobs: DEFAULT_BLOBS });
  writePaletteInto(currentRgb, { base: DEFAULT_BASE, blobs: DEFAULT_BLOBS });
  writePaletteInto(targetRgb, { base: DEFAULT_BASE, blobs: DEFAULT_BLOBS });

  // Cached rounded CSS strings to avoid per-frame allocations when colors hold steady
  const cachedIntRgb = new Int16Array(15);
  cachedIntRgb.fill(-1);
  const cachedSolid = new Array(5).fill('');
  const cachedFadeIn = new Array(5).fill('');
  const cachedFadeMid = new Array(5).fill('');
  const cachedFadeOut = new Array(5).fill('');
  let lastContrastKey = -1;

  // Pre-allocated Lissajous blob motion configs (5 blobs: 4 corners + 1 soft center bridge)
  const blobConfigs = [
    { colorIdx: 1, baseX: 0.24, baseY: 0.26, ampX: 0.22, ampY: 0.18, fx: 0.27, fy: 0.19, px: 0.0, py: 0.8, radius: 0.78, alpha: 0.86 },
    { colorIdx: 2, baseX: 0.76, baseY: 0.24, ampX: 0.20, ampY: 0.22, fx: 0.21, fy: 0.31, px: 1.7, py: 0.2, radius: 0.74, alpha: 0.80 },
    { colorIdx: 3, baseX: 0.26, baseY: 0.78, ampX: 0.24, ampY: 0.16, fx: 0.18, fy: 0.29, px: 3.1, py: 2.0, radius: 0.80, alpha: 0.78 },
    { colorIdx: 4, baseX: 0.76, baseY: 0.76, ampX: 0.22, ampY: 0.20, fx: 0.25, fy: 0.17, px: 4.5, py: 1.3, radius: 0.76, alpha: 0.82 },
    { colorIdx: 2, baseX: 0.50, baseY: 0.50, ampX: 0.20, ampY: 0.16, fx: 0.15, fy: 0.23, px: 2.3, py: 3.8, radius: 0.64, alpha: 0.42 },
  ];

  // No internal dark vignette: .ambient-backdrop::after already provides the legibility scrim,
  // so removing the redundant double-vignette keeps the mesh vibrant like Apple Music / Spicy Lyrics.
  let phase = 0;
  let fadeElapsedMs = CROSSFADE_DURATION_MS;
  let accumMs = FRAME_INTERVAL_MS; // allow immediate first draw
  let needsStaticDraw = true;
  let disposed = false;

  // Lightweight state snapshot updated in place (zero per-frame allocations)
  const lastRenderState = {
    phase: 0,
    baseColor: '',
    radiusScale: 1,
    warpActive: false,
    posterizeBands: 0,
    stopCount: 3,
    contrast: 1,
    blur: 14,
  };

  /**
   * @param {number} posterizePct
   * @param {string} posterizeStyle
   * @returns {number} 0 when off, otherwise 3..8 contour bands
   */
  const computePosterizeBands = (posterizePct, posterizeStyle) => {
    const p = clamp(posterizePct || 0, 0, 100);
    if (p <= 0) return 0;
    const t = p / 100;
    if (posterizeStyle === 'graphic') {
      return Math.max(3, Math.round(5 - t * 2));
    }
    if (posterizeStyle === 'pop') {
      return Math.max(3, Math.round(6 - t * 2.5));
    }
    // 'silk' or generic posterize
    return Math.max(3, Math.round(8 - t * 4));
  };

  const refreshColorCache = (contrast) => {
    const c = clamp(contrast === undefined ? 1 : contrast, 0.5, 2.0);
    const contrastKey = Math.round(c * 100);
    const contrastChanged = contrastKey !== lastContrastKey;
    if (contrastChanged) lastContrastKey = contrastKey;

    for (let slot = 0; slot < 5; slot++) {
      const o = slot * 3;
      const r = Math.round(clamp(128 + (currentRgb[o] - 128) * c, 0, 255));
      const g = Math.round(clamp(128 + (currentRgb[o + 1] - 128) * c, 0, 255));
      const b = Math.round(clamp(128 + (currentRgb[o + 2] - 128) * c, 0, 255));
      if (contrastChanged || cachedIntRgb[o] !== r || cachedIntRgb[o + 1] !== g || cachedIntRgb[o + 2] !== b) {
        cachedIntRgb[o] = r;
        cachedIntRgb[o + 1] = g;
        cachedIntRgb[o + 2] = b;
        cachedSolid[slot] = `rgb(${r},${g},${b})`;
        cachedFadeIn[slot] = `rgba(${r},${g},${b},1)`;
        cachedFadeMid[slot] = `rgba(${r},${g},${b},0.46)`;
        cachedFadeOut[slot] = `rgba(${r},${g},${b},0)`;
      }
    }
  };

  const renderFrame = (beatEnergy, beatWarp, blurPx, contrast, posterizePct, posterizeStyle) => {
    if (!ctx || disposed) return;
    const cVal = clamp(contrast === undefined ? 1.0 : contrast, 0.5, 2.0);
    const blurVal = clamp(blurPx === undefined ? 14 : blurPx, 0, 60);
    const warpAmt = clamp(beatWarp || 0, 0, 1);
    const beatBoost = clamp(beatEnergy || 0, 0, 1);

    refreshColorCache(cVal);

    // Base deep fill
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = cachedSolid[0];
    ctx.fillRect(0, 0, MESH_SIZE, MESH_SIZE);

    // Map Background Blur (0..60px) to blob softness & radius (pure gradient geometry)
    const softness = 0.55 + (blurVal / 60) * 0.75;
    const radiusScale = softness * (1 + beatBoost * 0.18); // 0..18% beat breathing swell
    const alphaBoost = 1 + beatBoost * 0.14;               // 0..14% beat warmth
    const bands = computePosterizeBands(posterizePct || 0, posterizeStyle || 'off');
    const isGraphic = posterizeStyle === 'graphic';
    const isPop = posterizeStyle === 'pop';
    const useWarp = warpAmt > 0.005 && typeof ctx.save === 'function' && typeof ctx.restore === 'function';
    const midStop = 0.45 - warpAmt * 0.11;
    const beatKickAmp = beatBoost * 0.09 * MESH_SIZE;

    let lastStops = 3;
    for (let i = 0; i < blobConfigs.length; i++) {
      const cfg = blobConfigs[i];
      const kickAng = phase * 0.9 + i * 1.57;
      const cx = (cfg.baseX + Math.sin(phase * cfg.fx + cfg.px) * cfg.ampX) * MESH_SIZE + Math.cos(kickAng) * beatKickAmp;
      const cy = (cfg.baseY + Math.cos(phase * cfg.fy + cfg.py) * cfg.ampY) * MESH_SIZE + Math.sin(kickAng) * beatKickAmp;
      const rad = cfg.radius * radiusScale * MESH_SIZE;

      if (useWarp) {
        const wWave = Math.sin(phase * 1.85 + i * 1.35) * 0.28 + beatBoost * 0.42;
        const w = clamp(wWave * warpAmt, -0.55, 0.75);
        const sx = 1 + w;
        const sy = Math.max(0.45, 1 - w * 0.65);
        const rot = (Math.cos(phase * 1.35 + i * 1.1) * 0.35 + beatBoost * 0.25 * (i % 2 === 0 ? 1 : -1)) * warpAmt;
        ctx.save();
        if (typeof ctx.translate === 'function') ctx.translate(cx, cy);
        if (typeof ctx.rotate === 'function') ctx.rotate(rot);
        if (typeof ctx.scale === 'function') ctx.scale(sx, sy);
        if (typeof ctx.translate === 'function') ctx.translate(-cx, -cy);
      }

      const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, rad);
      if (bands > 0) {
        const inv = 1 / bands;
        const edgeTight = isGraphic ? 0.012 : isPop ? 0.025 : 0.045;
        let stopCount = 0;
        for (let bIdx = 0; bIdx < bands; bIdx++) {
          const inner = bIdx * inv;
          const outer = Math.min(1, (bIdx + 1) * inv - edgeTight);
          const col = bIdx === 0
            ? cachedFadeIn[cfg.colorIdx]
            : bIdx === bands - 1
              ? cachedFadeOut[cfg.colorIdx]
              : cachedFadeMid[cfg.colorIdx];
          grad.addColorStop(inner, col);
          stopCount++;
          if (outer > inner) {
            grad.addColorStop(outer, col);
            stopCount++;
          }
        }
        grad.addColorStop(1.0, cachedFadeOut[cfg.colorIdx]);
        lastStops = stopCount + 1;
      } else {
        grad.addColorStop(0.0, cachedFadeIn[cfg.colorIdx]);
        grad.addColorStop(midStop, cachedFadeMid[cfg.colorIdx]);
        grad.addColorStop(1.0, cachedFadeOut[cfg.colorIdx]);
        lastStops = 3;
      }

      ctx.globalAlpha = Math.min(1, cfg.alpha * alphaBoost);
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, MESH_SIZE, MESH_SIZE);

      if (useWarp) {
        ctx.restore();
      }
    }

    // Restored globalAlpha after radial blob compositing (no redundant internal vignette)
    ctx.globalAlpha = 1;

    lastRenderState.phase = phase;
    lastRenderState.baseColor = cachedSolid[0];
    lastRenderState.radiusScale = radiusScale;
    lastRenderState.warpActive = useWarp;
    lastRenderState.posterizeBands = bands;
    lastRenderState.stopCount = lastStops;
    lastRenderState.contrast = cVal;
    lastRenderState.blur = blurVal;
  };

  const advanceCrossfade = (dtMs) => {
    if (fadeElapsedMs >= CROSSFADE_DURATION_MS) return true;
    fadeElapsedMs += Math.max(0, dtMs);
    if (fadeElapsedMs >= CROSSFADE_DURATION_MS) {
      fadeElapsedMs = CROSSFADE_DURATION_MS;
      for (let i = 0; i < 15; i++) currentRgb[i] = targetRgb[i];
      return true;
    }
    const u = fadeElapsedMs / CROSSFADE_DURATION_MS;
    // Smoothstep easing for velvety track-change transitions
    const t = u * u * (3 - 2 * u);
    for (let i = 0; i < 15; i++) {
      currentRgb[i] = startRgb[i] + (targetRgb[i] - startRgb[i]) * t;
    }
    return false;
  };

  return {
    /**
     * Smoothly transitions toward a new 5-color mesh palette in place (1.2s).
     * @param {{ base: [number, number, number], blobs: [number, number, number][] }} palette
     * @param {{ immediate?: boolean }} [opts]
     */
    setPalette(palette, opts) {
      if (disposed || !palette) return;
      for (let i = 0; i < 15; i++) startRgb[i] = currentRgb[i];
      writePaletteInto(targetRgb, palette);
      if (opts && opts.immediate) {
        for (let i = 0; i < 15; i++) currentRgb[i] = targetRgb[i];
        fadeElapsedMs = CROSSFADE_DURATION_MS;
      } else {
        fadeElapsedMs = 0;
      }
      accumMs = FRAME_INTERVAL_MS;
      needsStaticDraw = true;
    },

    /**
     * Marks the mesh dirty so the next `step()` redraws immediately even while
     * paused or under `reducedMotion`, then parks again.
     */
    markDirty() {
      if (disposed) return;
      needsStaticDraw = true;
      accumMs = FRAME_INTERVAL_MS;
    },

    /**
     * Resets palette back to the dark neutral fallback.
     */
    reset() {
      this.setPalette({ base: DEFAULT_BASE, blobs: DEFAULT_BLOBS });
    },

    /**
     * Advances simulation & redraws at most every FRAME_INTERVAL_MS (41ms ≈ 24fps).
     * Returns `{ drew, settled }` so callers can idle-park cleanly.
     *
     * @param {number} deltaMs
     * @param {{
     *   isPlaying?: boolean,
     *   reducedMotion?: boolean,
     *   hidden?: boolean,
     *   enabled?: boolean,
     *   beatEnergy?: number,
     *   bgSpeed?: number,
     *   beatWarp?: number,
     *   blur?: number,
     *   contrast?: number,
     *   posterize?: number,
     *   posterizeStyle?: string,
     * }} [opts]
     * @returns {{ drew: boolean, settled: boolean }}
     */
    step(deltaMs, opts) {
      if (disposed) return { drew: false, settled: true };
      const o = opts || {};
      const enabled = o.enabled !== false;
      const hidden = Boolean(o.hidden);
      if (!enabled || hidden) {
        return { drew: false, settled: true };
      }

      const reduced = Boolean(o.reducedMotion);
      if (reduced) {
        if (!needsStaticDraw) {
          return { drew: false, settled: true };
        }
        // Snap crossfade to target palette and render exactly 1 static frame, then park
        for (let i = 0; i < 15; i++) currentRgb[i] = targetRgb[i];
        fadeElapsedMs = CROSSFADE_DURATION_MS;
        needsStaticDraw = false;
        accumMs = 0;
        renderFrame(0, 0, o.blur, o.contrast, o.posterize, o.posterizeStyle);
        return { drew: true, settled: true };
      }

      const isPlaying = Boolean(o.isPlaying);
      const dt = Math.max(0, Math.min(250, deltaMs || 0));
      const wasFading = fadeElapsedMs < CROSSFADE_DURATION_MS;

      if (!isPlaying && !wasFading && !needsStaticDraw) {
        return { drew: false, settled: true };
      }

      accumMs += dt;
      if (accumMs < FRAME_INTERVAL_MS && !needsStaticDraw) {
        const stillActive = isPlaying || wasFading;
        return { drew: false, settled: !stillActive };
      }

      const stepMs = accumMs > 0 ? Math.min(250, accumMs) : FRAME_INTERVAL_MS;
      accumMs = 0;
      needsStaticDraw = false;

      const speedMult = o.bgSpeed === undefined ? 1 : clamp(o.bgSpeed, 0, 2);
      const beatBoost = isPlaying ? clamp(o.beatEnergy || 0, 0, 1) : 0;
      const warpAmt = isPlaying ? clamp(o.beatWarp || 0, 0, 1) : 0;
      const effectiveSpeed = speedMult + beatBoost * 2.4 + warpAmt * 0.85;
      if (isPlaying && effectiveSpeed > 0) {
        phase += (stepMs * 0.001) * effectiveSpeed;
      }
      const fadeDone = advanceCrossfade(stepMs);
      renderFrame(
        beatBoost,
        warpAmt,
        o.blur,
        o.contrast,
        o.posterize,
        o.posterizeStyle,
      );

      const settled = !isPlaying && fadeDone;
      return { drew: true, settled };
    },

    /**
     * Clears the canvas backing store.
     */
    clear() {
      if (!ctx || disposed) return;
      ctx.globalAlpha = 1;
      ctx.fillStyle = `rgb(${DEFAULT_BASE[0]},${DEFAULT_BASE[1]},${DEFAULT_BASE[2]})`;
      ctx.fillRect(0, 0, MESH_SIZE, MESH_SIZE);
    },

    /**
     * Releases resources when permanently tearing down.
     */
    dispose() {
      disposed = true;
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
    },

    /** Exposed for tests / diagnostics. */
    getPhase() {
      return phase;
    },
    getFadeProgress() {
      return Math.min(1, fadeElapsedMs / CROSSFADE_DURATION_MS);
    },
    getLastRenderState() {
      return lastRenderState;
    },
  };
}

export const BackdropMesh = {
  MESH_SIZE,
  FRAME_INTERVAL_MS,
  CROSSFADE_DURATION_MS,
  extractMeshPalette,
  createBackdropMeshRenderer,
};
