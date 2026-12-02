/* Shared, non-destructive image variants used by both the scanner and Scanner check. */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.YGScannerPhotoTools = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null), function () {
  'use strict';

  function loadImageSource(url) {
    return new Promise((resolve, reject) => {
      const source = new Image();
      source.onload = () => resolve(source);
      source.onerror = () => reject(new Error('image-load-failed'));
      source.src = url;
    });
  }
  async function sharpenForRecognition(sourceUrl) {
    const source = await loadImageSource(sourceUrl);
    const maxSide = 1600;
    const scale = Math.min(1, maxSide / Math.max(source.naturalWidth, source.naturalHeight));
    const width = Math.max(1, Math.round(source.naturalWidth * scale));
    const height = Math.max(1, Math.round(source.naturalHeight * scale));
    const base = document.createElement('canvas');
    base.width = width; base.height = height;
    const baseContext = base.getContext('2d', { willReadFrequently:true });
    if (!baseContext) throw new Error('photo-enhancement-canvas-unavailable');
    baseContext.imageSmoothingEnabled = true;
    baseContext.imageSmoothingQuality = 'high';
    baseContext.drawImage(source, 0, 0, width, height);
    const original = baseContext.getImageData(0, 0, width, height);

    // Mild unsharp masking improves existing edges only. It never replaces the original.
    const blur = document.createElement('canvas');
    blur.width = width; blur.height = height;
    const blurContext = blur.getContext('2d', { willReadFrequently:true });
    if (!blurContext) throw new Error('photo-enhancement-blur-unavailable');
    blurContext.filter = 'blur(0.9px)';
    blurContext.drawImage(base, 0, 0);
    const softened = blurContext.getImageData(0, 0, width, height);
    const out = document.createElement('canvas');
    out.width = width; out.height = height;
    const outContext = out.getContext('2d');
    if (!outContext) throw new Error('photo-enhancement-output-unavailable');
    const result = outContext.createImageData(width, height);
    const src = original.data, low = softened.data, dst = result.data;
    for (let i = 0; i < src.length; i += 4) {
      for (let channel = 0; channel < 3; channel++) {
        const sharpened = src[i + channel] + (src[i + channel] - low[i + channel]) * 0.85;
        dst[i + channel] = Math.max(0, Math.min(255, (sharpened - 128) * 1.035 + 128));
      }
      dst[i + 3] = src[i + 3];
    }
    outContext.putImageData(result, 0, 0);
    return out.toDataURL('image/jpeg', 0.94);
  }
  async function mirrorForRecognition(sourceUrl) {
    const source = await loadImageSource(sourceUrl);
    const maxSide = 1600;
    const scale = Math.min(1, maxSide / Math.max(source.naturalWidth, source.naturalHeight));
    const width = Math.max(1, Math.round(source.naturalWidth * scale));
    const height = Math.max(1, Math.round(source.naturalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('photo-mirror-canvas-unavailable');
    context.translate(width, 0);
    context.scale(-1, 1);
    context.drawImage(source, 0, 0, width, height);
    return canvas.toDataURL('image/jpeg', 0.92);
  }
  async function centerCropForRecognition(sourceUrl) {
    const source = await loadImageSource(sourceUrl);
    const cropWidth = Math.max(1, Math.round(source.naturalWidth * 0.82));
    const cropHeight = Math.max(1, Math.round(source.naturalHeight * 0.82));
    const sourceX = Math.round((source.naturalWidth - cropWidth) / 2);
    const sourceY = Math.round((source.naturalHeight - cropHeight) / 2);
    const scale = Math.min(1, 1600 / Math.max(cropWidth, cropHeight));
    const width = Math.max(1, Math.round(cropWidth * scale));
    const height = Math.max(1, Math.round(cropHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('photo-center-crop-canvas-unavailable');
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.drawImage(source, sourceX, sourceY, cropWidth, cropHeight, 0, 0, width, height);
    return canvas.toDataURL('image/jpeg', 0.92);
  }
  async function autoContrastForRecognition(sourceUrl) {
    const source = await loadImageSource(sourceUrl);
    const scale = Math.min(1, 1600 / Math.max(source.naturalWidth, source.naturalHeight));
    const width = Math.max(1, Math.round(source.naturalWidth * scale));
    const height = Math.max(1, Math.round(source.naturalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = height;
    const context = canvas.getContext('2d', { willReadFrequently:true });
    if (!context) throw new Error('photo-auto-contrast-canvas-unavailable');
    context.drawImage(source, 0, 0, width, height);
    const image = context.getImageData(0, 0, width, height);
    const low = [255, 255, 255], high = [0, 0, 0];
    for (let index = 0; index < image.data.length; index += 4) {
      for (let channel = 0; channel < 3; channel++) {
        const value = image.data[index + channel];
        low[channel] = Math.min(low[channel], value);
        high[channel] = Math.max(high[channel], value);
      }
    }
    for (let index = 0; index < image.data.length; index += 4) {
      for (let channel = 0; channel < 3; channel++) {
        const range = high[channel] - low[channel];
        if (range >= 12) image.data[index + channel] = Math.max(0, Math.min(255, Math.round((image.data[index + channel] - low[channel]) * 255 / range)));
      }
    }
    context.putImageData(image, 0, 0);
    return canvas.toDataURL('image/jpeg', 0.92);
  }
  async function prepareVariants(original, options = {}) {
    if (typeof original !== 'string' || !/^(?:data:image\/|blob:|https:\/\/)/i.test(original)) return [];
    const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const configuredCap = Number(options.maxVariants) || 3;
    const maxVariants = Math.max(1, Math.min(3, configuredCap, Number(options.configuredMaxVariants) || 3));
    const variants = [original];
    const names = ['original'];
    const requested = Array.isArray(options.views) ? options.views : ['sharpen', 'mirror'];
    const builders = {
      sharpen:sharpenForRecognition,
      mirror:mirrorForRecognition,
      'center-crop':centerCropForRecognition,
      'auto-contrast':autoContrastForRecognition
    };
    for (const view of [...new Set(requested)]) {
      if (variants.length >= maxVariants) break;
      const build = builders[view];
      if (!build) continue;
      try {
        const variant = await build(variants[0]);
        if (variant && !variants.includes(variant)) { variants.push(variant); names.push(view); }
      } catch (error) { console.warn(`YourGym could not prepare the ${view} test view; the original photo remains available.`, error); }
    }
    const preparationMs = Math.max(0, Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt));
    const result = variants.slice(0, maxVariants);
    Object.defineProperty(result, 'preparationMs', { value:preparationMs, enumerable:false, configurable:false });
    Object.defineProperty(result, 'variantNames', { value:names.slice(0, maxVariants), enumerable:false, configurable:false });
    return result;
  }

  return Object.freeze({ loadImageSource, sharpenForRecognition, mirrorForRecognition, centerCropForRecognition, autoContrastForRecognition, prepareVariants });
});
