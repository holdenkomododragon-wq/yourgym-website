/* Local scanner-check metrics and transparent calibration helpers. */
(function (root, factory) {
  let scannerConfig = root?.YGScannerConfig || null;
  if (!scannerConfig && typeof module !== 'undefined' && module.exports) {
    try { scannerConfig = require('./scanner-config.js'); } catch { /* Browser build loads config first. */ }
  }
  const api = factory(root, scannerConfig);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.YGScannerLearning = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null), function (root, scannerConfig) {
  'use strict';
  const REPORT_KEY = 'yg_scanner_check_results_v1';
  const CALIBRATION_KEY = 'yg_scanner_check_calibration_v1';
  const THRESHOLD_CALIBRATION_KEY = 'yg_scanner_threshold_calibration_v1';
  const CALIBRATION_VERSION = Math.max(1, Number(scannerConfig?.RECOGNITION_CONFIG?.calibrationVersion) || 1);
  const MIN_CALIBRATION_SAMPLE_COUNT = 30;
  const MIN_CALIBRATION_ACCEPTED_COUNT = 20;
  function storageKey(base) {
    try {
      const user = globalThis.YG?.get?.('yg_user', null) || JSON.parse(globalThis.localStorage?.getItem('yg_user') || 'null');
      const identity = String(user?.id || user?.email || 'anonymous').trim().toLowerCase().slice(0, 120) || 'anonymous';
      return `${base}::account:${identity}`;
    } catch { return `${base}::account:anonymous`; }
  }

  function calculateConfusionMatrix(records) {
    const rows = (Array.isArray(records) ? records : []).filter(row => row && typeof row.expectedId === 'string' && row.expectedId && Array.isArray(row.topIds));
    const counts = new Map();
    let top1 = 0;
    let top3 = 0;
    for (const row of rows) {
      const first = String(row.topIds[0] || '');
      if (first === row.expectedId) top1++;
      if (row.topIds.slice(0, 3).map(String).includes(row.expectedId)) top3++;
      if (first && first !== row.expectedId) {
        const key = `${row.expectedId}\u0000${first}`;
        counts.set(key, (counts.get(key) || 0) + 1);
      }
    }
    const confusion = [...counts.entries()].map(([key, count]) => {
      const [actualId, guessedId] = key.split('\u0000');
      return { actualId, guessedId, count };
    }).sort((a, b) => b.count - a.count || a.actualId.localeCompare(b.actualId) || a.guessedId.localeCompare(b.guessedId));
    return {
      total:rows.length,
      top1Count:top1,
      top3Count:top3,
      top1Accuracy:rows.length ? top1 / rows.length : 0,
      top3Accuracy:rows.length ? top3 / rows.length : 0,
      confusion
    };
  }

  function pairConfusionCount(confusion, firstId, secondId) {
    if (!Array.isArray(confusion) || !firstId || !secondId || firstId === secondId) return 0;
    return confusion.reduce((sum, row) => {
      const direct = row.actualId === firstId && row.guessedId === secondId;
      const reverse = row.actualId === secondId && row.guessedId === firstId;
      return sum + (direct || reverse ? Math.max(0, Number(row.count) || 0) : 0);
    }, 0);
  }

  function calibrationGap(confusion, firstId, secondId, baseGap = 0.025, config = {}) {
    const count = pairConfusionCount(confusion, firstId, secondId);
    const minimum = Math.max(1, Number(config.minimumConfusions) || 2);
    const boostPerConfusion = Math.max(0, Number(config.boostPerConfusion) || 0.0125);
    const maximumBoost = Math.max(0, Number(config.maximumBoost) || 0.075);
    if (count < minimum) return { gap:baseGap, count, adjusted:false };
    const boost = Math.min(maximumBoost, (count - minimum + 1) * boostPerConfusion);
    return { gap:baseGap + boost, count, adjusted:boost > 0 };
  }

  // Reference-based local learning. This deliberately averages normalized
  // per-photo embeddings; it does not retrain or modify either pretrained model.
  function normalizeEmbedding(value) {
    if (!Array.isArray(value) && !ArrayBuffer.isView(value)) return null;
    const vector = Array.from(value, Number);
    if (!vector.length || vector.some(number => !Number.isFinite(number))) return null;
    const norm = Math.sqrt(vector.reduce((sum, number) => sum + number * number, 0));
    if (!Number.isFinite(norm) || norm <= 1e-12) return null;
    return vector.map(number => number / norm);
  }
  function cosineSimilarity(first, second) {
    const a = normalizeEmbedding(first), b = normalizeEmbedding(second);
    if (!a || !b || a.length !== b.length) return null;
    return Math.max(-1, Math.min(1, a.reduce((sum, value, index) => sum + value * b[index], 0)));
  }
  function buildMachinePrototypes(correctionRows, ownerId, minimumPhotos = 3) {
    const owner = String(ownerId || 'anonymous').trim().toLowerCase();
    const minimum = Math.max(3, Math.floor(Number(minimumPhotos) || 3));
    const groups = new Map();
    for (const row of Array.isArray(correctionRows) ? correctionRows : []) {
      const rowOwner = String(row?.ownerId || (owner === 'anonymous' ? 'anonymous' : '')).trim().toLowerCase();
      const equipmentId = String(row?.equipmentId || '').trim();
      if (rowOwner !== owner || !equipmentId) continue;
      if (!groups.has(equipmentId)) groups.set(equipmentId, []);
      groups.get(equipmentId).push(row);
    }
    const prototypes = new Map();
    for (const [equipmentId, rows] of groups) {
      const embeddings = rows.map(row => normalizeEmbedding(row?.embedding)).filter(Boolean);
      let prototype = null;
      if (embeddings.length >= minimum) {
        const dimensions = embeddings[0].length;
        if (embeddings.every(vector => vector.length === dimensions)) {
          const mean = Array.from({ length:dimensions }, (_, index) => embeddings.reduce((sum, vector) => sum + vector[index], 0) / embeddings.length);
          prototype = normalizeEmbedding(mean);
        }
      }
      prototypes.set(equipmentId, {
        ownerId:owner,
        equipmentId,
        confirmedPhotoCount:rows.length,
        embeddingCount:embeddings.length,
        active:!!prototype && embeddings.length >= minimum,
        prototype
      });
    }
    return prototypes;
  }
  function blendPrototypeScore(baseCosine, queryEmbeddings, prototypeRecord, configuredWeight = 0.08) {
    const base = Number(baseCosine);
    if (!Number.isFinite(base)) return null;
    if (!prototypeRecord?.active || !prototypeRecord.prototype) return base;
    const queryRows = (Array.isArray(queryEmbeddings) ? queryEmbeddings : []).map(vector => normalizeEmbedding(vector)).filter(Boolean);
    const similarities = queryRows.map(vector => cosineSimilarity(vector, prototypeRecord.prototype)).filter(Number.isFinite);
    if (!similarities.length) return base;
    const prototypeScore = Math.max(...similarities);
    const weight = Math.max(0, Math.min(0.15, Number.isFinite(Number(configuredWeight)) ? Number(configuredWeight) : 0.08));
    return base * (1 - weight) + prototypeScore * weight;
  }
  function createPrototypeCache(adapters = {}) {
    const memory = new Map();
    function fingerprint(rows, owner) {
      const source = (Array.isArray(rows) ? rows : []).map(row =>
        `${row.id}|${row.updatedAt || row.createdAt || ''}|${JSON.stringify(row.embedding || null)}`
      ).sort().join('\n');
      let hash = 2166136261;
      const value = `${owner}\n${source}`;
      for (let index = 0; index < value.length; index++) { hash ^= value.charCodeAt(index); hash = Math.imul(hash, 16777619); }
      return `${owner}:${(hash >>> 0).toString(36)}`;
    }
    async function getIndex(rows, ownerId, minimumPhotos = 3) {
      const owner = String(ownerId || 'anonymous').trim().toLowerCase();
      const owned = (Array.isArray(rows) ? rows : []).filter(row =>
        String(row?.ownerId || (owner === 'anonymous' ? 'anonymous' : '')).trim().toLowerCase() === owner
      );
      const key = fingerprint(owned, owner);
      if (memory.has(key)) return memory.get(key);
      const minimum = Math.max(3, Math.floor(Number(minimumPhotos) || 3));
      const groups = new Map();
      for (const row of owned) {
        const equipmentId = String(row?.equipmentId || '').trim();
        if (!equipmentId) continue;
        if (!groups.has(equipmentId)) groups.set(equipmentId, []);
        groups.get(equipmentId).push(row);
      }
      const result = new Map();
      for (const [equipmentId, sourceRows] of groups) {
        const embeddings = sourceRows.map(row => normalizeEmbedding(row?.embedding)).filter(Boolean);
        const dimensions = embeddings[0]?.length || 0;
        const compatible = dimensions > 0 && embeddings.every(vector => vector.length === dimensions);
        const base = {
          ownerId:owner, equipmentId, confirmedPhotoCount:sourceRows.length,
          embeddingCount:embeddings.length, active:false, prototype:null
        };
        if (embeddings.length < minimum || !compatible) {
          result.set(equipmentId, base);
          continue;
        }
        const cacheId = `${owner}|${equipmentId}|${key}`;
        let stored = null;
        try { stored = await adapters.get?.(cacheId); } catch { /* Build a derived vector when storage is unavailable. */ }
        const cachedVector = normalizeEmbedding(stored?.embedding);
        if (stored?.ownerId === owner && stored?.equipmentId === equipmentId && stored?.fingerprint === key && cachedVector?.length === dimensions) {
          result.set(equipmentId, { ...base, active:true, prototype:cachedVector, cached:true });
          continue;
        }
        // Calculate the mean only when no matching derived prototype exists.
        const mean = Array.from({ length:dimensions }, (_, index) => embeddings.reduce((sum, vector) => sum + vector[index], 0) / embeddings.length);
        const prototype = normalizeEmbedding(mean);
        const entry = { ...base, active:!!prototype, prototype };
        result.set(equipmentId, entry);
        if (prototype) try {
          await adapters.put?.({
            id:cacheId, ownerId:owner, equipmentId, fingerprint:key,
            embedding:prototype, confirmedPhotoCount:entry.confirmedPhotoCount,
            embeddingCount:entry.embeddingCount, updatedAt:Date.now()
          });
        } catch { /* Persistence is an optimization; in-memory learning remains available. */ }
      }
      memory.set(key, result);
      while (memory.size > 8) memory.delete(memory.keys().next().value);
      return result;
    }
    async function reset(ownerId) {
      const owner = String(ownerId || 'anonymous').trim().toLowerCase();
      for (const key of [...memory.keys()]) if (key.startsWith(`${owner}:`)) memory.delete(key);
      let success = true;
      try {
        const rows = await adapters.getAll?.() || [];
        for (const row of rows) if (row?.ownerId === owner) await adapters.delete?.(row.id);
      } catch { success = false; }
      return success;
    }
    async function clearAll() {
      memory.clear();
      try {
        const rows = await adapters.getAll?.() || [];
        for (const row of rows) await adapters.delete?.(row.id);
      } catch { /* Caller can still clear the containing IndexedDB store. */ }
      return true;
    }
    return Object.freeze({ getIndex, reset, clearAll, clearMemory:() => memory.clear() });
  }


  function scoreToPercent(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return null;
    return Math.max(0, Math.min(100, number > 1 ? number : number * 100));
  }
  function distribution(values) {
    const sorted = values.filter(Number.isFinite).slice().sort((a, b) => a - b);
    if (!sorted.length) return { count:0, min:null, p25:null, median:null, p75:null, max:null, mean:null };
    const percentile = part => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((sorted.length - 1) * part)))];
    return {
      count:sorted.length, min:sorted[0], p25:percentile(0.25), median:percentile(0.5),
      p75:percentile(0.75), max:sorted[sorted.length - 1],
      mean:sorted.reduce((sum, value) => sum + value, 0) / sorted.length
    };
  }
  function analyzeCalibration(records, targetPrecision = 0.95) {
    const target = Math.max(0.5, Math.min(1, Number(targetPrecision) || 0.95));
    const usable = (Array.isArray(records) ? records : []).map(row => {
      const top1 = scoreToPercent(row?.topScores?.[0] ?? row?.topScore);
      const top2 = scoreToPercent(row?.topScores?.[1] ?? row?.nextScore ?? 0);
      const expectedId = String(row?.expectedId || '');
      const guessedId = String(row?.topIds?.[0] || row?.top1Id || '');
      if (top1 === null || !expectedId || !guessedId) return null;
      return { top1, gap:Math.max(0, top1 - (top2 ?? 0)), correct:guessedId === expectedId };
    }).filter(Boolean);
    const correctScores = usable.filter(row => row.correct).map(row => row.top1);
    const incorrectScores = usable.filter(row => !row.correct).map(row => row.top1);
    const thresholds = [...new Set([0, ...usable.map(row => row.top1)])].sort((a, b) => a - b);
    const gaps = [...new Set([0, ...usable.map(row => row.gap)])].sort((a, b) => a - b);
    if (usable.length < MIN_CALIBRATION_SAMPLE_COUNT) {
      return {
        targetPrecision:target, sampleCount:usable.length,
        correctTop1:correctScores.length, incorrectTop1:incorrectScores.length,
        correctScoreDistribution:distribution(correctScores), incorrectScoreDistribution:distribution(incorrectScores),
        canMeetTarget:false, suggestion:null,
        note:`At least ${MIN_CALIBRATION_SAMPLE_COUNT} usable labeled photos are required before proposing a calibration threshold. The current sample is too small to support a useful estimate.`
      };
    }
    let best = null;
    for (const threshold of thresholds) for (const gap of gaps) {
      const accepted = usable.filter(row => row.top1 >= threshold && row.gap >= gap);
      if (accepted.length < MIN_CALIBRATION_ACCEPTED_COUNT) continue;
      const correct = accepted.filter(row => row.correct).length;
      const precision = correct / accepted.length;
      if (precision + 1e-12 < target) continue;
      const candidate = { minimumCombinedScore:threshold / 100, ambiguousScoreGap:gap / 100, acceptedCount:accepted.length, correctCount:correct, precision };
      if (!best || candidate.acceptedCount > best.acceptedCount || (candidate.acceptedCount === best.acceptedCount && candidate.precision > best.precision) || (candidate.acceptedCount === best.acceptedCount && candidate.precision === best.precision && candidate.minimumCombinedScore < best.minimumCombinedScore)) best = candidate;
    }
    return {
      targetPrecision:target,
      sampleCount:usable.length,
      correctTop1:correctScores.length,
      incorrectTop1:incorrectScores.length,
      correctScoreDistribution:distribution(correctScores),
      incorrectScoreDistribution:distribution(incorrectScores),
      canMeetTarget:!!best,
      suggestion:best,
      note:best ? 'This setting met the requested precision on the labeled photos only; it is not a guarantee for future scans.' : 'The labeled photos do not support a setting that meets this precision target. Add more varied, correctly labeled photos and test again.'
    };
  }
  function saveThresholdCalibration(analysis) {
    const value = analysis?.suggestion;
    if (!analysis?.canMeetTarget || Number(analysis.sampleCount) < MIN_CALIBRATION_SAMPLE_COUNT || Number(value?.acceptedCount) < MIN_CALIBRATION_ACCEPTED_COUNT || !value || !Number.isFinite(value.minimumCombinedScore) || !Number.isFinite(value.ambiguousScoreGap)) return false;
    if (value.minimumCombinedScore < 0 || value.minimumCombinedScore > 1 || value.ambiguousScoreGap < 0 || value.ambiguousScoreGap > 1) return false;
    return writeJson(storageKey(THRESHOLD_CALIBRATION_KEY), {
      version:CALIBRATION_VERSION,
      minimumCombinedScore:value.minimumCombinedScore,
      ambiguousScoreGap:value.ambiguousScoreGap,
      targetPrecision:analysis.targetPrecision,
      measuredPrecision:value.precision,
      acceptedCount:value.acceptedCount,
      sampleCount:analysis.sampleCount,
      appliedAt:new Date().toISOString()
    });
  }
  function getThresholdCalibration() {
    const value = readJson(storageKey(THRESHOLD_CALIBRATION_KEY), null);
    if (Number(value?.version) !== CALIBRATION_VERSION) return null;
    if (Number(value.sampleCount) < MIN_CALIBRATION_SAMPLE_COUNT || Number(value.acceptedCount) < MIN_CALIBRATION_ACCEPTED_COUNT) return null;
    const threshold = Number(value.minimumCombinedScore), gap = Number(value.ambiguousScoreGap);
    if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1 || !Number.isFinite(gap) || gap < 0 || gap > 1) return null;
    return value;
  }
  function resetThresholdCalibration() {
    try { globalThis.localStorage?.removeItem(storageKey(THRESHOLD_CALIBRATION_KEY)); return true; }
    catch { return false; }
  }

  function readJson(key, fallback = null) {
    try { return JSON.parse(globalThis.localStorage?.getItem(key) || 'null') ?? fallback; }
    catch { return fallback; }
  }
  function writeJson(key, value) {
    try { globalThis.localStorage?.setItem(key, JSON.stringify(value)); return true; }
    catch { return false; }
  }
  function saveReport(report) {
    const safe = report && typeof report === 'object' ? report : null;
    if (!safe || !Array.isArray(safe.records)) return false;
    const summary = calculateConfusionMatrix(safe.records);
    const stored = { ...safe, summary, calibrationVersion:CALIBRATION_VERSION, savedAt:new Date().toISOString() };
    const reportSaved = writeJson(storageKey(REPORT_KEY), stored);
    const calibrationSaved = writeJson(storageKey(CALIBRATION_KEY), { version:CALIBRATION_VERSION, confusion:summary.confusion, sampleCount:summary.total, savedAt:stored.savedAt });
    return reportSaved && calibrationSaved;
  }
  function getReport() {
    const value = readJson(storageKey(REPORT_KEY), null);
    if (!value || typeof value !== 'object') return null;
    return { ...value, calibrationCompatible:Number(value.calibrationVersion) === CALIBRATION_VERSION };
  }
  function getCalibration() {
    const value = readJson(storageKey(CALIBRATION_KEY), null);
    return Number(value?.version) === CALIBRATION_VERSION && Array.isArray(value?.confusion) ? value.confusion : [];
  }
  function resetLearning() {
    try {
      globalThis.localStorage?.removeItem(storageKey(REPORT_KEY));
      globalThis.localStorage?.removeItem(storageKey(CALIBRATION_KEY));
      globalThis.localStorage?.removeItem(storageKey(THRESHOLD_CALIBRATION_KEY));
      return true;
    } catch { return false; }
  }
  return Object.freeze({ calculateConfusionMatrix, pairConfusionCount, calibrationGap, normalizeEmbedding, cosineSimilarity, buildMachinePrototypes, blendPrototypeScore, createPrototypeCache, analyzeCalibration, saveThresholdCalibration, getThresholdCalibration, resetThresholdCalibration, saveReport, getReport, getCalibration, resetLearning, storageKey, REPORT_KEY, CALIBRATION_KEY, THRESHOLD_CALIBRATION_KEY, CALIBRATION_VERSION, MIN_CALIBRATION_SAMPLE_COUNT, MIN_CALIBRATION_ACCEPTED_COUNT });
});
