/* Apples-to-apples Scanner Check benchmark orchestration and metrics. */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.YGScannerBenchmark = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null), function () {
  'use strict';
  const CONFIGURATIONS = Object.freeze([
    { id:'siglip-only', name:'SigLIP 2 only', useClip:false, aggregation:'balanced', mirrorViews:true, ambiguityFiltering:true },
    { id:'siglip-clip-adaptive', name:'SigLIP 2 + CLIP (adaptive blend)', useClip:true, clipWeight:null, requireClip:true, aggregation:'balanced', mirrorViews:true, ambiguityFiltering:true },
    { id:'siglip-clip-010', name:'SigLIP 2 + CLIP (10% blend)', useClip:true, clipWeight:0.10, requireClip:true, aggregation:'balanced', mirrorViews:true, ambiguityFiltering:true },
    { id:'siglip-clip-015', name:'SigLIP 2 + CLIP (15% blend)', useClip:true, clipWeight:0.15, requireClip:true, aggregation:'balanced', mirrorViews:true, ambiguityFiltering:true },
    { id:'siglip-clip-022', name:'SigLIP 2 + CLIP (22% blend)', useClip:true, clipWeight:0.22, requireClip:true, aggregation:'balanced', mirrorViews:true, ambiguityFiltering:true },
    { id:'max-aggregation', name:'Maximum photo-similarity aggregation', useClip:false, aggregation:'max', mirrorViews:true, ambiguityFiltering:true },
    { id:'mean-aggregation', name:'Mean photo-similarity aggregation', useClip:false, aggregation:'mean', mirrorViews:true, ambiguityFiltering:true },
    { id:'mirror-on', name:'Mirrored photo views enabled', useClip:false, aggregation:'balanced', mirrorViews:true, ambiguityFiltering:true },
    { id:'mirror-off', name:'Mirrored photo views disabled', useClip:false, aggregation:'balanced', mirrorViews:false, ambiguityFiltering:true },
    { id:'ambiguity-on', name:'Ambiguity filtering enabled', useClip:false, aggregation:'balanced', mirrorViews:true, ambiguityFiltering:true },
    { id:'ambiguity-off', name:'Ambiguity filtering disabled', useClip:false, aggregation:'balanced', mirrorViews:true, ambiguityFiltering:false }
  ].map(row => Object.freeze({ ...row })));

  function selectQueryVariants(variants, configuration) {
    const rows = Array.isArray(variants) ? variants : [];
    if (configuration?.mirrorViews !== false) return rows;
    const names = Array.isArray(variants?.variantNames) ? variants.variantNames : ['original', 'sharpen', 'mirror'];
    const retained = rows.filter((_, index) => names[index] !== 'mirror');
    Object.defineProperty(retained, 'variantNames', { value:names.filter(name => name !== 'mirror'), enumerable:false });
    // The common variants were prepared once. Disabling mirror views must not
    // charge the same shared preparation cost to only one benchmark configuration.
    Object.defineProperty(retained, 'preparationMs', { value:0, enumerable:false });
    return retained;
  }
  function createClassifierOptions(configuration, options = {}) {
    const config = configuration || {};
    const result = {
      allowedEquipmentIds:Array.isArray(options.allowedEquipmentIds) ? options.allowedEquipmentIds.map(String) : [],
      useClip:config.useClip !== false,
      requireClip:config.requireClip === true,
      aggregation:['max', 'mean', 'balanced'].includes(config.aggregation) ? config.aggregation : 'balanced',
      ambiguityFiltering:config.ambiguityFiltering !== false,
      useLocalLearning:false,
      ttaPreparationMs:Math.max(0, Number(options.ttaPreparationMs) || 0)
    };
    if (typeof config.clipWeight === 'number' && Number.isFinite(config.clipWeight)) result.clipWeight = config.clipWeight;
    return result;
  }

  function median(values) {
    const sorted = values.filter(Number.isFinite).slice().sort((a, b) => a - b);
    if (!sorted.length) return null;
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  }
  function summarize(records, attemptedCount = records.length) {
    const rows = Array.isArray(records) ? records : [];
    const attempted = Math.max(0, Math.floor(Number(attemptedCount) || 0));
    const durations = rows.map(row => Number(row.durationMs)).filter(Number.isFinite).map(value => Math.max(0, value));
    const top1Count = rows.filter(row => String(row.topIds?.[0] || '') === String(row.expectedId || '')).length;
    const top3Count = rows.filter(row => (Array.isArray(row.topIds) ? row.topIds.slice(0, 3) : []).map(String).includes(String(row.expectedId || ''))).length;
    const confident = rows.filter(row => row.confident === true);
    const confidentCorrectCount = confident.filter(row => String(row.topIds?.[0] || '') === String(row.expectedId || '')).length;
    const photosTested = rows.length;
    const coverage = attempted ? confident.length / attempted : 0;
    return {
      photosAttempted:attempted,
      photosTested,
      photosFailed:Math.max(0, attempted - photosTested),
      top1Count,
      top1Accuracy:photosTested ? top1Count / photosTested : null,
      top3Count,
      top3Accuracy:photosTested ? top3Count / photosTested : null,
      confidentCount:confident.length,
      confidentCorrectCount,
      confidentPrecision:confident.length ? confidentCorrectCount / confident.length : null,
      coverage,
      abstentionRate:attempted ? 1 - coverage : 0,
      averageScanTimeMs:durations.length ? durations.reduce((sum, value) => sum + value, 0) / durations.length : null,
      medianScanTimeMs:median(durations)
    };
  }
  function normalizeResult(photo, result, durationMs) {
    const topRows = Array.isArray(result?.topCandidates) ? result.topCandidates : (Array.isArray(result) ? result : []);
    const topIds = topRows.slice(0, 3).map(row => String(row?.item?.id || row?.id || '')).filter(Boolean);
    return {
      photoId:String(photo?.id || photo?.photoId || photo?.name || ''),
      expectedId:String(photo?.expectedId || ''),
      topIds,
      confident:result?.confident === true,
      durationMs:Math.max(0, Number(durationMs) || 0),
      models:Array.isArray(result?.models) ? result.models.slice() : []
    };
  }
  async function runComparison(photos, classifier, configurations = CONFIGURATIONS, shouldContinue = () => true) {
    if (!Array.isArray(photos) || !photos.length) throw new Error('Add labeled photos before running a benchmark comparison.');
    if (typeof classifier !== 'function') throw new TypeError('A benchmark classifier callback is required.');
    const inputs = photos.slice();
    const baselineByPhoto = new Map();
    const results = [];
    for (const config of configurations) {
      const records = [];
      const errors = [];
      for (const photo of inputs) {
        if (typeof shouldContinue === 'function' && !shouldContinue()) break;
        const started = Date.now();
        try {
          const classified = await classifier(photo, config);
          const durationMs = Math.max(0, Date.now() - started);
          const normalized = normalizeResult(photo, classified, Number(classified?.benchmarkDurationMs ?? durationMs));
          records.push(normalized);
          if (config.id === configurations[0]?.id) baselineByPhoto.set(normalized.photoId, normalized.durationMs);
        } catch (error) {
          errors.push({ photoId:String(photo?.id || photo?.photoId || photo?.name || ''), message:String(error?.message || error || 'Configuration failed') });
        }
      }
      const metrics = summarize(records, inputs.length);
      const matchedBaseline = records.map(row => ({ current:row.durationMs, baseline:baselineByPhoto.get(row.photoId) })).filter(row => Number.isFinite(row.baseline));
      const additionalProcessingMs = config.id === configurations[0]?.id ? 0 : matchedBaseline.length
        ? matchedBaseline.reduce((sum, row) => sum + row.current - row.baseline, 0) / matchedBaseline.length
        : null;
      const cancelled = typeof shouldContinue === 'function' && !shouldContinue();
      const status = cancelled ? 'cancelled' : !records.length ? 'failed' : errors.length ? 'partial' : 'complete';
      results.push({
        id:config.id, name:config.name, status, configuration:{ ...config },
        ...metrics,
        averageScanTimeMs:metrics.averageScanTimeMs === null ? null : Math.round(metrics.averageScanTimeMs * 10) / 10,
        medianScanTimeMs:metrics.medianScanTimeMs === null ? null : Math.round(metrics.medianScanTimeMs * 10) / 10,
        additionalProcessingMs:additionalProcessingMs === null ? null : Math.round(additionalProcessingMs * 10) / 10,
        errors
      });
      if (cancelled) break;
    }
    return {
      createdAt:new Date().toISOString(),
      photoIds:inputs.map(photo => String(photo?.id || photo?.photoId || photo?.name || '')),
      sampleSize:inputs.length,
      sameInputSet:true,
      results
    };
  }
  return Object.freeze({ CONFIGURATIONS, summarize, runComparison, median, selectQueryVariants, createClassifierOptions });
});
