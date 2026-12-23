/**
 * Backdrop renderer & palette/VFX orchestration module.
 *
 * Manages the 3 backdrop modes (`cover_aurora`, `aurora_mesh`, `cover_art`),
 * offscreen 256x256 cover-art baking, 128x128 24fps fluid mesh lifecycle,
 * and complementary palette accent propagation to CSS vars and particles.
 *
 * Zero DOM globals are read at module evaluation time; all browser/app
 * dependencies are injected through `createBackdropRenderer(deps)`.
 */

export const COVER_BAKE_SIZE = 256;
export const COVER_BAKE_PAD = 32;
export const MESH_SAMPLE_SIZE = 32;
export const BACKDROP_MODES = ['cover_aurora', 'aurora_mesh', 'cover_art'];

/**
 * @param {object} [deps]
 */
export function createBackdropRenderer(deps = {}) {
  const getDoc = () => (typeof deps.doc === 'function' ? deps.doc() : (deps.doc || (typeof document !== 'undefined' ? document : null)));
  const getCustomization = () => (typeof deps.getCustomization === 'function' ? deps.getCustomization() : null);
  const getAirPipeline = () => (typeof deps.getAirPipeline === 'function' ? deps.getAirPipeline() : null);
  const getMeshModule = () => (typeof deps.getMeshModule === 'function' ? deps.getMeshModule() : deps.meshModule || null);
  const wakeRenderLoop = () => { if (typeof deps.wakeRenderLoop === 'function') deps.wakeRenderLoop(); };
  const raf = (cb) => (typeof deps.requestFrame === 'function' ? deps.requestFrame(cb) : requestAnimationFrame(cb));
  const caf = (id) => (typeof deps.cancelFrame === 'function' ? deps.cancelFrame(id) : cancelAnimationFrame(id));
  const defer = (cb, ms) => (typeof deps.setTimeoutFn === 'function' ? deps.setTimeoutFn(cb, ms) : setTimeout(cb, ms));
  const populateMeshStepOpts = typeof deps.populateMeshStepOpts === 'function' ? deps.populateMeshStepOpts : null;
  const populateBakeSettings = typeof deps.populateBakeSettings === 'function' ? deps.populateBakeSettings : null;

  let currentCoverLayer = null;
  let lastBakedCoverImage = null;
  let coverBakeScratch = null;
  let coverBakeScratchCtx = null;
  let coverBakeSmooth = null;
  let coverBakeSmoothCtx = null;
  let coverRebakeRaf = null;
  let backdropMeshCanvas = null;
  let backdropMeshRenderer = null;
  let meshSampleCanvas = null;
  let meshSampleCtx = null;

  // Reusable objects mutated in place to avoid per-frame allocations.
  const _meshStepOpts = {
    isPlaying: false,
    reducedMotion: false,
    hidden: false,
    enabled: true,
    beatEnergy: 0,
    bgSpeed: 1,
    beatWarp: 0,
    blur: 14,
    contrast: 1.28,
    posterize: 0,
    posterizeStyle: 'off',
  };

  const _bakeOpts = {
    effectiveBgBlurPx: 14,
    sliderBgDim: 74,
    sliderBgContrast: 128,
    sliderBgPosterize: 0,
    bgJitter: false,
  };

  function getBackdropMode() {
    const cust = getCustomization();
    if (cust && typeof cust.get === 'function') {
      const mode = cust.get('visuals.backdrop_mode');
      if (mode === 'cover_aurora' || mode === 'aurora_mesh' || mode === 'cover_art') {
        return mode;
      }
      if (cust.get('visuals.aurora_mesh_enabled') === false) return 'cover_art';
    }
    const doc = getDoc();
    if (doc && doc.documentElement && typeof doc.documentElement.getAttribute === 'function') {
      const attrMode = doc.documentElement.getAttribute('data-backdrop-mode');
      if (attrMode === 'cover_aurora' || attrMode === 'aurora_mesh' || attrMode === 'cover_art') {
        return attrMode;
      }
      if (doc.documentElement.getAttribute('data-aurora-mesh') === 'false') return 'cover_art';
    }
    return 'cover_aurora';
  }

  function isMeshActive() {
    return getBackdropMode() !== 'cover_art';
  }

  function isCoverBlurActive() {
    return getBackdropMode() !== 'aurora_mesh';
  }

  function isAuroraMeshEnabled() {
    return isMeshActive();
  }

  function cleanupCoverLayer(el) {
    if (!el) return;
    try {
      if (el.style) el.style.backgroundImage = 'none';
      if (el.tagName === 'CANVAS') {
        el.width = 0;
        el.height = 0;
      }
      if (typeof el.remove === 'function') el.remove();
    } catch (_e) {}
  }

  function bakeCoverArtCanvas(canvas, image) {
    if (!canvas || !image || typeof canvas.getContext !== 'function') return;
    if (populateBakeSettings) {
      populateBakeSettings(_bakeOpts);
    }
    if (canvas.width !== COVER_BAKE_SIZE) canvas.width = COVER_BAKE_SIZE;
    if (canvas.height !== COVER_BAKE_SIZE) canvas.height = COVER_BAKE_SIZE;
    const posterizeVal = Math.max(0, Math.min(100, parseInt(String(_bakeOpts.sliderBgPosterize), 10) || 0));
    const ctx = canvas.getContext('2d', { willReadFrequently: posterizeVal > 0 });
    if (!ctx) return;

    const doc = getDoc();
    const paddedSize = COVER_BAKE_SIZE + COVER_BAKE_PAD * 2;
    if (!coverBakeScratch && doc && typeof doc.createElement === 'function') {
      coverBakeScratch = doc.createElement('canvas');
      coverBakeScratch.width = paddedSize;
      coverBakeScratch.height = paddedSize;
      coverBakeScratchCtx = coverBakeScratch.getContext('2d');
    }
    if (coverBakeScratchCtx) {
      coverBakeScratchCtx.clearRect(0, 0, paddedSize, paddedSize);
      coverBakeScratchCtx.drawImage(image, 0, 0, paddedSize, paddedSize);
      coverBakeScratchCtx.drawImage(image, COVER_BAKE_PAD, COVER_BAKE_PAD, COVER_BAKE_SIZE, COVER_BAKE_SIZE);
    }

    let blurPx = _bakeOpts.effectiveBgBlurPx;
    const custBlurRaw = doc && doc.documentElement && doc.documentElement.style
      ? parseFloat(doc.documentElement.style.getPropertyValue('--cust-bg-blur'))
      : NaN;
    const cust = getCustomization();
    const custActivePreset = (cust && typeof cust.getCurrentPresetId === 'function')
      ? cust.getCurrentPresetId()
      : 'default';
    const hasExplicitCustBlur = Number.isFinite(custBlurRaw) && custBlurRaw >= 0 &&
      (custActivePreset !== 'default' || Math.abs(custBlurRaw - 20) > 0.01);
    if (hasExplicitCustBlur && posterizeVal === 0) {
      blurPx = custBlurRaw;
    }
    const blurRadius = Math.min(28, Math.max(0.5, blurPx * (COVER_BAKE_SIZE / 960)));
    const brightness = Math.max(0.2, Math.min(1.5, (_bakeOpts.sliderBgDim || 74) / 100));
    const contrast = Math.max(0.8, Math.min(2.0, (_bakeOpts.sliderBgContrast || 128) / 100));

    ctx.save();
    ctx.clearRect(0, 0, COVER_BAKE_SIZE, COVER_BAKE_SIZE);
    if ('filter' in ctx) {
      ctx.filter = `blur(${blurRadius.toFixed(2)}px) saturate(185%) brightness(${brightness.toFixed(2)}) contrast(${contrast.toFixed(2)})`;
    }
    if (coverBakeScratch) {
      ctx.drawImage(
        coverBakeScratch,
        COVER_BAKE_PAD, COVER_BAKE_PAD, COVER_BAKE_SIZE, COVER_BAKE_SIZE,
        0, 0, COVER_BAKE_SIZE, COVER_BAKE_SIZE
      );
    } else {
      ctx.drawImage(image, 0, 0, COVER_BAKE_SIZE, COVER_BAKE_SIZE);
    }
    if ('filter' in ctx) ctx.filter = 'none';
    ctx.restore();

    if (posterizeVal > 0) {
      const t = posterizeVal / 100;
      const steps = Math.max(3, Math.round(12 - t * 8));
      const invSpan = 1 / (steps - 1);
      const lut = new Uint8ClampedArray(256);
      for (let v = 0; v < 256; v++) {
        const quantized = Math.round((v / 255) * (steps - 1)) * invSpan * 255;
        lut[v] = Math.round(quantized * t + v * (1 - t));
      }
      try {
        const imgData = ctx.getImageData(0, 0, COVER_BAKE_SIZE, COVER_BAKE_SIZE);
        const d = imgData.data;
        for (let i = 0; i < d.length; i += 4) {
          d[i] = lut[d[i]];
          d[i + 1] = lut[d[i + 1]];
          d[i + 2] = lut[d[i + 2]];
        }
        ctx.putImageData(imgData, 0, 0);

        if (!_bakeOpts.bgJitter && doc && typeof doc.createElement === 'function') {
          if (!coverBakeSmooth) {
            coverBakeSmooth = doc.createElement('canvas');
            coverBakeSmooth.width = COVER_BAKE_SIZE;
            coverBakeSmooth.height = COVER_BAKE_SIZE;
            coverBakeSmoothCtx = coverBakeSmooth.getContext('2d');
          }
          if (coverBakeSmoothCtx) {
            coverBakeSmoothCtx.clearRect(0, 0, COVER_BAKE_SIZE, COVER_BAKE_SIZE);
            coverBakeSmoothCtx.drawImage(canvas, 0, 0);
            ctx.save();
            if ('filter' in ctx) {
              ctx.filter = `blur(${(0.55 + 0.25 * t).toFixed(2)}px)`;
            }
            ctx.clearRect(0, 0, COVER_BAKE_SIZE, COVER_BAKE_SIZE);
            ctx.drawImage(coverBakeSmooth, 0, 0);
            if ('filter' in ctx) ctx.filter = 'none';
            ctx.restore();
          }
        }
      } catch (_e) {
        // Cross-origin tainted image skips pixel posterization gracefully.
      }
    }
  }

  function fillMeshStepOpts() {
    if (populateMeshStepOpts) {
      populateMeshStepOpts(_meshStepOpts);
    }
    _meshStepOpts.enabled = isMeshActive();
    const doc = getDoc();
    _meshStepOpts.hidden = doc ? Boolean(doc.hidden) : false;
    return _meshStepOpts;
  }

  function notifyBackdropMeshDirty() {
    if (!backdropMeshRenderer || !isMeshActive()) return;
    if (typeof backdropMeshRenderer.markDirty === 'function') {
      backdropMeshRenderer.markDirty();
    }
    wakeRenderLoop();
  }

  function scheduleCoverRebake() {
    notifyBackdropMeshDirty();
    if (!currentCoverLayer || !lastBakedCoverImage || currentCoverLayer.tagName !== 'CANVAS') return;
    if (coverRebakeRaf !== null) return;
    coverRebakeRaf = raf(() => {
      coverRebakeRaf = null;
      if (currentCoverLayer && lastBakedCoverImage && currentCoverLayer.tagName === 'CANVAS') {
        bakeCoverArtCanvas(currentCoverLayer, lastBakedCoverImage);
      }
    });
  }

  function ensureBackdropMesh() {
    if (backdropMeshRenderer && backdropMeshCanvas && backdropMeshCanvas.isConnected) {
      return backdropMeshRenderer;
    }
    const mods = getMeshModule();
    if (!mods || typeof mods.createBackdropMeshRenderer !== 'function') return null;
    const doc = getDoc();
    if (!doc || typeof doc.querySelector !== 'function') return null;
    const backdrop = doc.querySelector('.ambient-backdrop');
    if (!backdrop) return null;

    if (!backdropMeshCanvas) {
      backdropMeshCanvas = doc.createElement('canvas');
      backdropMeshCanvas.className = 'backdrop-mesh-canvas';
      backdropMeshCanvas.width = mods.MESH_SIZE || 128;
      backdropMeshCanvas.height = mods.MESH_SIZE || 128;
      if (typeof backdropMeshCanvas.setAttribute === 'function') {
        backdropMeshCanvas.setAttribute('aria-hidden', 'true');
      }
    }
    if (backdropMeshCanvas.parentNode !== backdrop) {
      backdrop.insertBefore(backdropMeshCanvas, backdrop.firstChild);
    }
    if (!backdropMeshRenderer) {
      backdropMeshRenderer = mods.createBackdropMeshRenderer(backdropMeshCanvas);
    }
    return backdropMeshRenderer;
  }

  function extractPaletteFromImage(image) {
    const mods = getMeshModule();
    if (!image || !mods || typeof mods.extractMeshPalette !== 'function') return null;
    const doc = getDoc();
    if (!meshSampleCanvas && doc && typeof doc.createElement === 'function') {
      meshSampleCanvas = doc.createElement('canvas');
      meshSampleCanvas.width = MESH_SAMPLE_SIZE;
      meshSampleCanvas.height = MESH_SAMPLE_SIZE;
      meshSampleCtx = meshSampleCanvas.getContext('2d', { willReadFrequently: true });
    }
    if (!meshSampleCtx) return null;
    try {
      meshSampleCtx.clearRect(0, 0, MESH_SAMPLE_SIZE, MESH_SAMPLE_SIZE);
      meshSampleCtx.drawImage(image, 0, 0, MESH_SAMPLE_SIZE, MESH_SAMPLE_SIZE);
      const imgData = meshSampleCtx.getImageData(0, 0, MESH_SAMPLE_SIZE, MESH_SAMPLE_SIZE);
      return mods.extractMeshPalette(imgData.data, MESH_SAMPLE_SIZE, MESH_SAMPLE_SIZE);
    } catch (_e) {
      return null;
    }
  }

  function applyMeshAccentAndParticles(palette) {
    if (!palette) return;
    const doc = getDoc();
    const root = doc && doc.documentElement;
    if (!root || !root.style) return;
    const accent = palette.accent || (palette.blobs && palette.blobs[0]);
    if (accent && accent.length >= 3) {
      root.style.setProperty('--mesh-accent-rgb', `${accent[0]}, ${accent[1]}, ${accent[2]}`);
    }
    if (palette.blobs && palette.blobs.length >= 2) {
      const b0 = palette.blobs[0];
      const b1 = palette.blobs[2] || palette.blobs[1];
      root.style.setProperty('--mote-a', `rgb(${b0[0]}, ${b0[1]}, ${b0[2]})`);
      root.style.setProperty('--mote-b', `rgb(${b1[0]}, ${b1[1]}, ${b1[2]})`);
      const air = getAirPipeline();
      if (air && typeof air.updateColors === 'function') {
        air.updateColors();
      }
    }
  }

  function sampleAndApplyMeshPalette(image) {
    const renderer = ensureBackdropMesh();
    if (!renderer) return false;
    const palette = extractPaletteFromImage(image);
    if (palette) {
      renderer.setPalette(palette);
      applyMeshAccentAndParticles(palette);
    }
    if (backdropMeshCanvas) {
      backdropMeshCanvas.hidden = false;
    }
    const opts = fillMeshStepOpts();
    if (opts.reducedMotion || !opts.isPlaying) {
      renderer.step(41, opts);
    }
    wakeRenderLoop();
    return true;
  }

  function mountBakedCoverLayer(backdrop, image) {
    const doc = getDoc();
    if (!backdrop || !image || !doc || typeof doc.createElement !== 'function') return;
    const layer = doc.createElement('canvas');
    layer.className = 'cover-art-blur';
    layer.width = COVER_BAKE_SIZE;
    layer.height = COVER_BAKE_SIZE;
    bakeCoverArtCanvas(layer, image);
    backdrop.insertBefore(layer, backdrop.firstChild);

    raf(() => raf(() => {
      if (layer.classList && typeof layer.classList.add === 'function') {
        layer.classList.add('active');
      }
    }));

    const previous = currentCoverLayer;
    currentCoverLayer = layer;
    if (previous) {
      if (previous.classList && typeof previous.classList.remove === 'function') {
        previous.classList.remove('active');
      }
      defer(() => cleanupCoverLayer(previous), 1600);
    }
  }

  function hideBakedCoverLayers() {
    if (!currentCoverLayer) return;
    const prev = currentCoverLayer;
    currentCoverLayer = null;
    if (prev.classList && typeof prev.classList.remove === 'function') {
      prev.classList.remove('active');
    }
    defer(() => cleanupCoverLayer(prev), 1600);
  }

  function syncBackdropMode() {
    const mode = getBackdropMode();
    const doc = getDoc();
    if (doc && doc.documentElement && typeof doc.documentElement.setAttribute === 'function') {
      doc.documentElement.setAttribute('data-backdrop-mode', mode);
      doc.documentElement.setAttribute('data-aurora-mesh', mode !== 'cover_art' ? 'true' : 'false');
    }
    const backdrop = doc && typeof doc.querySelector === 'function'
      ? doc.querySelector('.ambient-backdrop')
      : null;
    const meshOn = mode !== 'cover_art';
    const coverOn = mode !== 'aurora_mesh';

    if (meshOn) {
      const renderer = ensureBackdropMesh();
      if (backdropMeshCanvas) backdropMeshCanvas.hidden = false;
      if (renderer && lastBakedCoverImage) {
        sampleAndApplyMeshPalette(lastBakedCoverImage);
      } else if (renderer) {
        wakeRenderLoop();
      }
    } else if (backdropMeshCanvas) {
      backdropMeshCanvas.hidden = true;
    }

    if (coverOn) {
      if (backdrop && lastBakedCoverImage && !currentCoverLayer) {
        mountBakedCoverLayer(backdrop, lastBakedCoverImage);
      }
    } else {
      hideBakedCoverLayers();
    }
  }

  function handleCoverImageLoaded(backdrop, img) {
    lastBakedCoverImage = img;
    const mode = getBackdropMode();
    if (mode === 'cover_aurora') {
      mountBakedCoverLayer(backdrop, img);
      sampleAndApplyMeshPalette(img);
      return;
    }
    if (mode === 'aurora_mesh') {
      sampleAndApplyMeshPalette(img);
      hideBakedCoverLayers();
      return;
    }
    if (backdropMeshCanvas) backdropMeshCanvas.hidden = true;
    mountBakedCoverLayer(backdrop, img);
  }

  function stepMesh(deltaMs) {
    if (!backdropMeshRenderer || !isMeshActive()) return true;
    const meshRes = backdropMeshRenderer.step(deltaMs, fillMeshStepOpts());
    return meshRes ? Boolean(meshRes.settled) : true;
  }

  function clearCoverState() {
    lastBakedCoverImage = null;
    if (coverRebakeRaf !== null) {
      caf(coverRebakeRaf);
      coverRebakeRaf = null;
    }
    if (currentCoverLayer) {
      const el = currentCoverLayer;
      currentCoverLayer = null;
      if (el.classList && typeof el.classList.remove === 'function') {
        el.classList.remove('active');
      }
      defer(() => cleanupCoverLayer(el), 1600);
    }
    if (backdropMeshRenderer && typeof backdropMeshRenderer.reset === 'function') {
      backdropMeshRenderer.reset();
      wakeRenderLoop();
    }
    if (backdropMeshCanvas) backdropMeshCanvas.hidden = true;
  }

  return {
    getBackdropMode,
    isMeshActive,
    isCoverBlurActive,
    isAuroraMeshEnabled,
    cleanupCoverLayer,
    bakeCoverArtCanvas,
    fillMeshStepOpts,
    notifyBackdropMeshDirty,
    scheduleCoverRebake,
    ensureBackdropMesh,
    extractPaletteFromImage,
    applyMeshAccentAndParticles,
    sampleAndApplyMeshPalette,
    mountBakedCoverLayer,
    hideBakedCoverLayers,
    syncBackdropMode,
    handleCoverImageLoaded,
    stepMesh,
    clearCoverState,
    getCurrentCoverLayer: () => currentCoverLayer,
    setCurrentCoverLayer: (layer) => { currentCoverLayer = layer; },
    getLastBakedCoverImage: () => lastBakedCoverImage,
    setLastBakedCoverImage: (img) => { lastBakedCoverImage = img; },
    getMeshRenderer: () => backdropMeshRenderer,
    getMeshCanvas: () => backdropMeshCanvas,
  };
}
