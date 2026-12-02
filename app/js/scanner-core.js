(function (root, factory) {
  let sharedConfig = root?.YGScannerConfig || null;
  if (!sharedConfig && typeof module !== 'undefined' && module.exports) {
    try { sharedConfig = require('./scanner-config.js'); } catch { /* The browser loads the config before this file. */ }
  }
  const api = factory(sharedConfig);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.YOURGYM_SCANNER_CORE = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null), function (sharedConfig) {
  const MAX_PHOTOS = 1;
  const MAX_FILE_SIZE = 8 * 1024 * 1024;
  const RECOGNITION_CONFIG = sharedConfig?.RECOGNITION_CONFIG;
  if (!RECOGNITION_CONFIG) throw new Error('YourGym scanner recognition configuration is required.');
  const MATCH_THRESHOLD = RECOGNITION_CONFIG.minimumCombinedScore;
  const AMBIGUITY_GAP = RECOGNITION_CONFIG.ambiguousScoreGap;

  function validatePhotoMeta(file, currentCount = 0) {
    if (!file) return { valid:false, reason:'missing-file' };
    if (currentCount >= MAX_PHOTOS) return { valid:false, reason:'photo-limit' };
    if (typeof file.type !== 'string' || !file.type.startsWith('image/')) return { valid:false, reason:'invalid-image-type' };
    if (!Number.isFinite(file.size) || file.size < 0) return { valid:false, reason:'invalid-size' };
    if (file.size > MAX_FILE_SIZE) return { valid:false, reason:'file-too-large' };
    return { valid:true, reason:'' };
  }

  function resolveAppliedThresholds(config = RECOGNITION_CONFIG, calibration = null) {
    const baselineScore = Number(config?.minimumCombinedScore);
    const baselineGap = Number(config?.ambiguousScoreGap);
    const defaults = {
      minimumCombinedScore:Number.isFinite(baselineScore) ? baselineScore : MATCH_THRESHOLD,
      ambiguousScoreGap:Number.isFinite(baselineGap) ? baselineGap : AMBIGUITY_GAP,
      source:'default'
    };
    if (!calibration || Number(calibration.version) !== Number(config?.calibrationVersion)) return defaults;
    const score = Number(calibration.minimumCombinedScore);
    const gap = Number(calibration.ambiguousScoreGap);
    const sampleCount = Number(calibration.sampleCount);
    const acceptedCount = Number(calibration.acceptedCount);
    const measuredPrecision = Number(calibration.measuredPrecision);
    const targetPrecision = Number(calibration.targetPrecision);
    if (!Number.isFinite(score) || score < 0 || score > 1 || !Number.isFinite(gap) || gap < 0 || gap > 1
      || sampleCount < 30 || acceptedCount < 20 || !Number.isFinite(measuredPrecision)
      || !Number.isFinite(targetPrecision) || measuredPrecision + 1e-12 < targetPrecision) return defaults;
    return { minimumCombinedScore:score, ambiguousScoreGap:gap, source:'calibrated' };
  }

  function evaluateMatches(results, threshold = MATCH_THRESHOLD, gap = AMBIGUITY_GAP, confusion = [], config = RECOGNITION_CONFIG, libraryStatus = {}) {
    const sorted = (Array.isArray(results) ? results : [])
      .filter(row => row && row.item && Number.isFinite(row.score) && row.score >= 0 && row.score <= 1)
      .slice().sort((a, b) => b.score - a.score);
    const qualified = sorted.filter(row => row.score >= threshold);
    const best = qualified[0] || null;
    const next = sorted[1] || null;
    let calibratedGap = gap;
    let confusionCount = 0;
    const minimumConfusions = Math.max(1, Number(config.minimumConfusionCount) || RECOGNITION_CONFIG.minimumConfusionCount);
    const maximumCalibratedGap = Math.max(gap, Number(config.maximumCalibratedGap) || RECOGNITION_CONFIG.maximumCalibratedGap);
    if (best && next && Array.isArray(confusion)) {
      confusionCount = confusion.reduce((sum, row) => {
        const direct = row?.actualId === best.item.id && row?.guessedId === next.item.id;
        const reverse = row?.actualId === next.item.id && row?.guessedId === best.item.id;
        return sum + (direct || reverse ? Math.max(0, Number(row.count) || 0) : 0);
      }, 0);
      if (confusionCount >= minimumConfusions) {
        calibratedGap = Math.min(maximumCalibratedGap, gap + Math.min(0.075, (confusionCount - minimumConfusions + 1) * 0.0125));
      }
    }
    const ambiguous = !!(best && next && (best.score - next.score) < calibratedGap);
    const incompleteLibrary = libraryStatus?.incompleteLibrary === true;
    const confident = !!(best && !ambiguous && !incompleteLibrary);
    const reviewCandidates = sorted.slice(0, 3);
    return {
      best, next, closest:sorted[0] || null, qualifiedCount:qualified.length,
      reviewCandidates, topCandidates:sorted.slice(0, 3), confident, ambiguous, incompleteLibrary,
      missingEquipmentCount:Math.max(0, Number(libraryStatus?.missingEquipmentCount) || 0),
      threshold, gap, calibratedGap, confusionCount, calibrationAdjusted:calibratedGap > gap
    };
  }



  function evaluateWithCalibration(results, config = RECOGNITION_CONFIG, calibration = null, confusion = [], libraryStatus = {}) {
    const thresholds = resolveAppliedThresholds(config, calibration);
    const decision = evaluateMatches(results, thresholds.minimumCombinedScore, thresholds.ambiguousScoreGap, confusion, config, libraryStatus);
    return { ...decision, thresholds };
  }

  function evaluateScanCoverage(enabledEquipmentIds, coveredEquipmentCount, minimumRatio = 0.9) {
    const ids = [...new Set((Array.isArray(enabledEquipmentIds) ? enabledEquipmentIds : []).map(String).filter(Boolean))];
    const ratioValue = Number(minimumRatio);
    const ratio = Math.max(0.5, Math.min(1, Number.isFinite(ratioValue) && ratioValue > 0 ? ratioValue : 0.9));
    const covered = Math.max(0, Math.min(ids.length, Math.floor(Number(coveredEquipmentCount) || 0)));
    const required = ids.length ? Math.max(1, Math.ceil(ids.length * ratio)) : 0;
    const missing = Math.max(0, ids.length - covered);
    const coverageReady = !required || covered >= required;
    return {
      enabledEquipmentCount:ids.length, coveredEquipmentCount:covered,
      missingEquipmentCount:missing, requiredEquipmentCount:required,
      minimumRatio:ratio, coverageReady, warning:!coverageReady
    };
  }

  function resolvePartialCoverageChoice(coverage, accepted = false) {
    const belowMinimum = coverage?.warning === true || coverage?.coverageReady === false;
    const missingReferences = Number(coverage?.missingEquipmentCount) > 0 || coverage?.suggestionsOnly === true || coverage?.incompleteLibrary === true;
    const incomplete = belowMinimum || missingReferences;
    // Below the 90% gate, require an explicit choice before proceeding. At or
    // above the gate, any remaining missing machine references automatically
    // keep the result suggestions-only; meeting the numeric gate is not proof
    // that every selected machine can be confidently identified.
    const suggestionsOnly = (!belowMinimum && missingReferences) || (belowMinimum && accepted === true);
    return {
      incompleteLibrary:incomplete,
      cancelled:belowMinimum && accepted !== true,
      suggestionsOnly,
      confidentIdentificationAllowed:!incomplete
    };
  }

  function resolveManualFallback(error, catalogue) {
    const rows = Array.isArray(catalogue) ? catalogue.filter(item => item && typeof item.id === 'string' && typeof item.name === 'string') : [];
    const reason = String(error?.message || error || 'The visual scanner is unavailable.').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 420);
    return {
      manualAvailable:rows.length > 0,
      optionCount:rows.length,
      reason,
      message:rows.length
        ? `Automatic equipment identification failed: ${reason} You can still search the equipment list and choose the machine manually.`
        : `Automatic equipment identification failed: ${reason} The equipment catalogue is also unavailable; reconnect the Google Sheet and reload YourGym.`
    };
  }

  function findDuplicatePhotoUrlGroups(records) {
    const owners = new Map();
    for (const record of Array.isArray(records) ? records : []) {
      const equipmentId = String(record?.equipmentId || '').trim();
      const url = String(record?.url || '').trim();
      if (!equipmentId || !/^https:\/\//i.test(url)) continue;
      if (!owners.has(url)) owners.set(url, new Set());
      owners.get(url).add(equipmentId);
    }
    return [...owners.entries()]
      .filter(([, equipmentIds]) => equipmentIds.size > 1)
      .map(([url, equipmentIds]) => ({ url, equipmentIds:[...equipmentIds].sort() }));
  }

  function analyzeEquipmentPhotoHealth(records) {
    const machines = [];
    const urlOwners = new Map();
    for (const record of Array.isArray(records) ? records : []) {
      const id = String(record?.id || record?.equipmentId || '').trim();
      if (!id) continue;
      const urls = [...new Set((Array.isArray(record.urls) ? record.urls : [])
        .filter(value => typeof value === 'string' && /^https:\/\//i.test(value.trim()))
        .map(value => value.trim()))];
      const machine = { id, name:String(record?.name || id), distinctPhotoCount:urls.length };
      machines.push(machine);
      for (const url of urls) {
        if (!urlOwners.has(url)) urlOwners.set(url, new Set());
        urlOwners.get(url).add(id);
      }
    }
    const byId = new Map(machines.map(machine => [machine.id, machine]));
    const duplicates = [...urlOwners.entries()]
      .filter(([, ids]) => ids.size > 1)
      .map(([url, ids]) => ({
        url,
        machines:[...ids].sort().map(id => byId.get(id)).filter(Boolean),
        equipmentIds:[...ids].sort()
      }))
      .sort((a, b) => a.url.localeCompare(b.url));
    const insufficient = machines.filter(machine => machine.distinctPhotoCount < 3)
      .sort((a, b) => a.distinctPhotoCount - b.distinctPhotoCount || a.name.localeCompare(b.name));
    return { machineCount:machines.length, machines, insufficient, duplicates, distinctUrlCount:urlOwners.size };
  }

  function getImageContentBounds(stageRect, imageRect, naturalWidth, naturalHeight) {
    if (!stageRect || !imageRect || !(naturalWidth > 0) || !(naturalHeight > 0)) return null;
    const scale = Math.min(imageRect.width / naturalWidth, imageRect.height / naturalHeight);
    if (!Number.isFinite(scale) || scale <= 0) return null;
    const width = naturalWidth * scale;
    const height = naturalHeight * scale;
    return {
      left: imageRect.left - stageRect.left + (imageRect.width - width) / 2,
      top: imageRect.top - stageRect.top + (imageRect.height - height) / 2,
      width,
      height
    };
  }

  function normalizedPointerPoint(clientX, clientY, stageRect, imageBounds, clamp = false) {
    if (!stageRect || !imageBounds || !(imageBounds.width > 0) || !(imageBounds.height > 0)) return null;
    const localX = clientX - stageRect.left;
    const localY = clientY - stageRect.top;
    let x = (localX - imageBounds.left) / imageBounds.width;
    let y = (localY - imageBounds.top) / imageBounds.height;
    if (!clamp && (x < 0 || x > 1 || y < 0 || y > 1)) return null;
    x = Math.max(0, Math.min(1, x));
    y = Math.max(0, Math.min(1, y));
    return { x, y };
  }

  function polygonArea(points) {
    if (!Array.isArray(points) || points.length < 3) return 0;
    let twiceArea = 0;
    for (let index = 0; index < points.length; index++) {
      const current = points[index];
      const next = points[(index + 1) % points.length];
      if (!current || !next || !Number.isFinite(current.x) || !Number.isFinite(current.y) || !Number.isFinite(next.x) || !Number.isFinite(next.y)) return 0;
      twiceArea += current.x * next.y - next.x * current.y;
    }
    return Math.abs(twiceArea) / 2;
  }

  function cropGeometry(points, naturalWidth, naturalHeight) {
    if (!Array.isArray(points) || points.length < 3 || !(naturalWidth > 0) || !(naturalHeight > 0)) {
      throw new Error('invalid-crop-selection');
    }
    const area = polygonArea(points);
    if (area < 0.002) throw new Error('selection-too-small');
    const pixels = points.map(point => {
      if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) throw new Error('invalid-crop-selection');
      return {
        x: Math.max(0, Math.min(naturalWidth, point.x * naturalWidth)),
        y: Math.max(0, Math.min(naturalHeight, point.y * naturalHeight))
      };
    });
    const padding = Math.max(8, Math.round(Math.max(naturalWidth, naturalHeight) * 0.025));
    const x = Math.max(0, Math.floor(Math.min(...pixels.map(point => point.x)) - padding));
    const y = Math.max(0, Math.floor(Math.min(...pixels.map(point => point.y)) - padding));
    const right = Math.min(naturalWidth, Math.ceil(Math.max(...pixels.map(point => point.x)) + padding));
    const bottom = Math.min(naturalHeight, Math.ceil(Math.max(...pixels.map(point => point.y)) + padding));
    const width = Math.max(1, right - x);
    const height = Math.max(1, bottom - y);
    const scale = Math.min(1, 1200 / Math.max(width, height));
    return {
      x, y, width, height, scale,
      canvasWidth: Math.max(1, Math.round(width * scale)),
      canvasHeight: Math.max(1, Math.round(height * scale)),
      polygon: pixels.map(point => ({ x: point.x - x, y: point.y - y }))
    };
  }

  return Object.freeze({ MAX_PHOTOS, MAX_FILE_SIZE, MATCH_THRESHOLD, AMBIGUITY_GAP, RECOGNITION_CONFIG, validatePhotoMeta, resolveAppliedThresholds, evaluateMatches, evaluateWithCalibration, evaluateScanCoverage, resolvePartialCoverageChoice, resolveManualFallback, findDuplicatePhotoUrlGroups, analyzeEquipmentPhotoHealth, getImageContentBounds, normalizedPointerPoint, polygonArea, cropGeometry });
});
