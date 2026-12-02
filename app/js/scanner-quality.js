/* Lightweight photo-quality heuristics. These advise; they never block a scan. */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.YGScannerQuality = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null), function () {
  'use strict';
  function analysePixels(imageData, width, height, options = {}) {
    const w = Math.floor(Number(width) || 0);
    const h = Math.floor(Number(height) || 0);
    const data = imageData?.data || imageData;
    if (w < 3 || h < 3 || !data || data.length < w * h * 4) return { valid:false, advice:'Choose a clear photo with the whole machine visible.' };
    let sum = 0, sumSquares = 0, edgeSum = 0, edgeSquares = 0, edgePixels = 0;
    const gray = new Float32Array(w * h);
    for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
      const value = 0.2126 * data[p] + 0.7152 * data[p + 1] + 0.0722 * data[p + 2];
      gray[i] = value;
      sum += value;
      sumSquares += value * value;
    }
    const pixels = gray.length;
    const meanLuma = sum / pixels;
    const variance = Math.max(0, sumSquares / pixels - meanLuma * meanLuma);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        const laplacian = gray[i - w] + gray[i - 1] + gray[i + 1] + gray[i + w] - 4 * gray[i];
        edgeSum += laplacian;
        edgeSquares += laplacian * laplacian;
        if (Math.abs(laplacian) > 18) edgePixels++;
      }
    }
    const sampleCount = Math.max(1, (w - 2) * (h - 2));
    const laplacianVariance = Math.max(0, edgeSquares / sampleCount - (edgeSum / sampleCount) ** 2);
    const edgeRatio = edgePixels / sampleCount;
    const shortSide = Math.min(Number(options.naturalWidth) || w, Number(options.naturalHeight) || h);
    const advice = [];
    if (meanLuma < 48) advice.push('Add a little more light so the machine is easier to see.');
    else if (meanLuma > 238) advice.push('Reduce glare or bright backlight if you can.');
    if (shortSide < 420) advice.push('Try a higher-resolution photo and keep the whole machine in frame.');
    else if (laplacianVariance < 34) advice.push('Hold the camera steady and tap to focus; the photo looks soft.');
    if (edgeRatio < 0.012 && shortSide >= 420 && meanLuma >= 48 && meanLuma <= 238) advice.push('Move a little closer so the machine fills more of the photo.');
    return { valid:true, meanLuma, variance, laplacianVariance, edgeRatio, advice, isDark:meanLuma < 48, isBright:meanLuma > 238, isSmall:shortSide < 420, isBlurry:laplacianVariance < 34, mayBeFar:edgeRatio < 0.012 };
  }
  return Object.freeze({ analysePixels });
});
