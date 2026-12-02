/* One authoritative recognition configuration shared by the matcher and decision layer. */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.YGScannerConfig = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null), function () {
  'use strict';
  const RECOGNITION_CONFIG = Object.freeze({
    minimumCombinedScore: 0.72,
    ambiguousScoreGap: 0.025,
    minimumConfusionCount: 2,
    maximumCalibratedGap: 0.10,
    localCorrectionPhotoWeight: 1.12,
    localPrototypeWeight: 0.08,
    localPrototypeMinimumPhotos: 3,
    maxLocalCorrectionPhotosPerMachine: 10,
    maxQueryVariants: 3,
    indexConcurrency: 3,
    // A partial set may be used for manual review, but it may never produce a confident result.
    minimumReadyEquipment: 12,
    calibrationVersion: 4
  });
  return Object.freeze({ version: 4, RECOGNITION_CONFIG });
});
