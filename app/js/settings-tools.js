(() => {
  'use strict';
  if (document.body.dataset.page !== 'settings') return;
  const data = window.YOURGYM_DATA || { equipment:[], bodyAreas:[] };
  const get = window.YG?.get || ((key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } });
  const set = window.YG?.set || ((key, value) => localStorage.setItem(key, JSON.stringify(value)));
  const escapeHTML = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[char]));
  const elements = {
    gymList:document.querySelector('[data-gym-equipment-list]'), gymSearch:document.querySelector('[data-gym-equipment-search]'),
    gymSelectAll:document.querySelector('[data-gym-equipment-all]'), gymClear:document.querySelector('[data-gym-equipment-clear]'), gymSave:document.querySelector('[data-gym-equipment-save]'), gymStatus:document.querySelector('[data-gym-equipment-status]'),
    checkFiles:document.querySelector('[data-scanner-check-files-input]'), checkRows:document.querySelector('[data-scanner-check-rows]'), checkSearch:document.querySelector('[data-scanner-check-search]'), checkRun:document.querySelector('[data-scanner-check-run]'), checkStatus:document.querySelector('[data-scanner-check-status]'), checkResults:document.querySelector('[data-scanner-check-results]'), checkSummary:document.querySelector('[data-scanner-check-summary]'), checkConfusion:document.querySelector('[data-scanner-check-confusion]'), checkExport:document.querySelector('[data-scanner-check-export]'), checkTtaViews:[...document.querySelectorAll('[data-scanner-tta-view]')], checkCalibrate:document.querySelector('[data-scanner-check-calibrate]'), calibrationResult:document.querySelector('[data-scanner-check-calibration]'), calibrationReset:document.querySelector('[data-reset-threshold-calibration]'),
    benchmarkRun:document.querySelector('[data-scanner-benchmark-run]'), benchmarkStatus:document.querySelector('[data-scanner-benchmark-status]'), benchmarkResults:document.querySelector('[data-scanner-benchmark-results]'),
    corrections:document.querySelector('[data-local-correction-list]'), correctionStatus:document.querySelector('[data-local-correction-status]'), resetLearning:document.querySelector('[data-reset-scanner-learning]')
  };
  let catalogue = Array.isArray(data.equipment) ? [...data.equipment] : [];
  let gymEditor = null;
  let checkFiles = [];
  const draftStore = window.YGDraftStore || null;
  const CHECK_DRAFT_KEY = 'settings/scanner-check';
  const SETTINGS_VIEW_DRAFT_KEY = 'settings/view';
  const settingsViewDraft = draftStore?.getJSON(SETTINGS_VIEW_DRAFT_KEY, {}) || {};
  const pageAbortController = new AbortController();
  let lastReport = window.YGScannerLearning?.getReport?.() || null;
  let currentCalibrationAnalysis = null;
  let modelBusy = false;
  let pageDestroyed = false;
  let pageActive = true;
  let settingsGeneration = 0;
  let lastBenchmarkReport = null;

  function cleanupDestroyedSettingsPage() {
    if (!pageDestroyed || modelBusy) return;
    checkFiles.forEach(entry => { try { URL.revokeObjectURL(entry.url); } catch {} });
    checkFiles = [];
  }

  const status = (node, message, error = false) => { if (!node) return; node.textContent = message; node.classList.toggle('is-error', error); };
  async function loadCatalogue() {
    try {
      const synced = await window.YGSupabaseVision?.syncCatalog?.(data.equipment || []);
      if (Array.isArray(synced?.equipment) && synced.equipment.length) catalogue = synced.equipment;
    } catch (error) { console.warn('YourGym settings could not refresh the shared machine catalogue; using the saved list.', error); }
    renderGymEditor();
    renderCheckRows();
    renderCorrectionPhotos();
  }
  function renderGymEditor() {
    if (!elements.gymList) return;
    gymEditor = window.YGGymEquipment?.createEditor(elements.gymList, catalogue);
    if (!gymEditor) return;
    if (elements.gymSearch && typeof settingsViewDraft.gymSearch === 'string') {
      elements.gymSearch.value = settingsViewDraft.gymSearch.slice(0, 120);
      gymEditor.applySearch(elements.gymSearch.value);
    }
    const count = gymEditor.checkedCount();
    status(elements.gymStatus, `${count} of ${gymEditor.total} machines selected. The scanner will rank the selected equipment first.`);
  }
  function refreshGymCount() {
    if (!gymEditor) return;
    status(elements.gymStatus, `${gymEditor.checkedCount()} of ${gymEditor.total} machines selected.`);
  }

  function renderCheckRows(filter = '') {
    if (!elements.checkRows) return;
    const term = String(filter || '').trim().toLowerCase();
    const items = catalogue.filter(item => !term || `${item.name} ${item.bodyArea} ${item.equipmentType}`.toLowerCase().includes(term));
    elements.checkRows.innerHTML = checkFiles.map((entry, index) => {
      const selectedItem = catalogue.find(item => item.id === entry.expectedId);
      const visibleItems = selectedItem && !items.some(item => item.id === selectedItem.id) ? [selectedItem, ...items] : items;
      const options = visibleItems.map(item => `<option value="${escapeHTML(item.id)}" ${entry.expectedId === item.id ? 'selected' : ''}>${escapeHTML(item.name)} · ${escapeHTML(item.bodyArea || 'Full Body')}</option>`).join('');
      return `<div class="scanner-check-file-row" data-check-file-row="${index}"><img src="${entry.url}" alt="Selected test photo ${index + 1}"><div class="scanner-check-file-copy"><strong>${escapeHTML(entry.file.name || `Photo ${index + 1}`)}</strong><small>${Math.round(entry.file.size / 1024)} KB · choose the correct machine</small><select class="field-control" data-check-expected="${index}" aria-label="Expected equipment for ${escapeHTML(entry.file.name || `photo ${index + 1}`)}"><option value="">Choose the correct machine</option>${options}</select></div><button class="button button-outline button-small" type="button" data-remove-check-file="${index}" aria-label="Remove ${escapeHTML(entry.file.name || `photo ${index + 1}`)}">Remove</button></div>`;
    }).join('') || '<div class="empty-state">Choose several photos from your gym to run a local scanner check.</div>';
    if (elements.checkRun) elements.checkRun.disabled = modelBusy || !checkFiles.length || checkFiles.some(entry => !entry.expectedId);
    if (elements.benchmarkRun) elements.benchmarkRun.disabled = modelBusy || !checkFiles.length || checkFiles.some(entry => !entry.expectedId);
  }

  function persistCheckDraft(state = 'ready', error = '') {
    if (!draftStore) return;
    const metadata = checkFiles.map(entry => ({ id:entry.id, fileName:entry.file.name || 'scanner-check-photo', fileType:entry.file.type || 'image/jpeg', fileSize:entry.file.size, lastModified:Number(entry.file.lastModified) || 0, expectedId:entry.expectedId }));
    const saved = draftStore.setJSON(CHECK_DRAFT_KEY, { state, files:metadata, search:elements.checkSearch?.value || '', error, updatedAt:new Date().toISOString() });
    if (!saved?.persisted) status(elements.checkStatus, 'The Scanner Check photo list could not be saved between launches. You can still run it while this app stays open.', true);
  }
  async function restoreCheckDraft() {
    if (!draftStore) return;
    const draft = draftStore.getJSON(CHECK_DRAFT_KEY, null);
    if (!draft || !Array.isArray(draft.files) || !draft.files.length) return;
    const restored = [];
    for (const meta of draft.files.slice(0, 30)) {
      const row = await draftStore.getBlob(`scanner-check/photo/${meta.id}`);
      if (!row?.blob) continue;
      const blob = row.blob;
      const file = typeof File === 'function' ? new File([blob], meta.fileName || 'scanner-check-photo', { type:meta.fileType || blob.type || 'image/jpeg', lastModified:meta.lastModified || Date.now() }) : Object.assign(blob, { name:meta.fileName || 'scanner-check-photo', lastModified:meta.lastModified || Date.now() });
      restored.push({ id:meta.id, file, url:URL.createObjectURL(file), expectedId:String(meta.expectedId || '') });
    }
    checkFiles = restored;
    if (elements.checkSearch && typeof draft.search === 'string') elements.checkSearch.value = draft.search;
    renderCheckRows(elements.checkSearch?.value || '');
    if (draft.state === 'running') {
      persistCheckDraft('interrupted', 'The previous Scanner Check stopped when YourGym closed.');
      status(elements.checkStatus, 'The previous Scanner Check was interrupted when YourGym closed. Your photos and labels were restored; press Run again to restart it.');
    } else if (restored.length) {
      status(elements.checkStatus, `${restored.length} Scanner Check photo${restored.length === 1 ? '' : 's'} restored from this computer.`);
    }
  }
  function addCheckFiles(fileList) {
    const incoming = [...(fileList || [])].filter(file => file && /^image\//i.test(file.type) && file.size > 0 && file.size <= 8 * 1024 * 1024);
    for (const file of incoming) {
      if (checkFiles.length >= 30) break;
      const id = typeof globalThis.crypto?.randomUUID === 'function' ? globalThis.crypto.randomUUID() : `check-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      const entry = { id, file, url:URL.createObjectURL(file), expectedId:'' };
      checkFiles.push(entry);
      void draftStore?.saveBlob(`scanner-check/photo/${id}`, file, { fileName:file.name || 'scanner-check-photo' });
    }
    persistCheckDraft();
    renderCheckRows(elements.checkSearch?.value || '');
    status(elements.checkStatus, `${checkFiles.length} test photo${checkFiles.length === 1 ? '' : 's'} selected. Choose the correct machine for each one.`);
  }

  function renderCheckReport(report) {
    if (!report || !Array.isArray(report.records) || !elements.checkSummary) return;
    const summary = report.summary || window.YGScannerLearning.calculateConfusionMatrix(report.records);
    elements.checkSummary.innerHTML = `<div class="scanner-check-metric"><strong>${(summary.top1Accuracy * 100).toFixed(1)}%</strong><small>Top-1 accuracy · ${summary.top1Count}/${summary.total}</small></div><div class="scanner-check-metric"><strong>${(summary.top3Accuracy * 100).toFixed(1)}%</strong><small>Top-3 accuracy · ${summary.top3Count}/${summary.total}</small></div><div class="scanner-check-metric"><strong>${summary.total}</strong><small>Photos tested</small></div>`;
    if (elements.checkResults) {
      elements.checkResults.innerHTML = `<div class="table-scroll"><table class="scanner-check-table"><thead><tr><th>Photo</th><th>Correct machine</th><th>Top guess</th><th>Top 3</th><th>Views</th><th>Prep</th><th>Time</th></tr></thead><tbody>${report.records.map(row => `<tr><td>${escapeHTML(row.fileName)}</td><td>${escapeHTML(row.expectedName)}</td><td>${escapeHTML(row.topNames?.[0] || 'No match')}</td><td>${escapeHTML((row.topNames || []).join(' · ') || 'No match')}</td><td>${escapeHTML((row.viewNames || []).join(' + ') || 'Original')}</td><td>${Number(row.ttaPreparationMs) || 0} ms</td><td>${Number(row.durationMs) || 0} ms</td></tr>`).join('')}</tbody></table></div>`;
    }
    if (elements.checkConfusion) {
      elements.checkConfusion.innerHTML = summary.confusion.length
        ? `<h3>Machines the scanner mixes up</h3><div class="table-scroll"><table class="scanner-check-table"><thead><tr><th>Correct machine</th><th>Guessed as</th><th>Times</th></tr></thead><tbody>${summary.confusion.map(row => {
          const actual = catalogue.find(item => item.id === row.actualId)?.name || row.actualId;
          const guessed = catalogue.find(item => item.id === row.guessedId)?.name || row.guessedId;
          return `<tr><td>${escapeHTML(actual)}</td><td>${escapeHTML(guessed)}</td><td>${row.count}</td></tr>`;
        }).join('')}</tbody></table></div>`
        : '<p class="field-hint">No top-1 mistakes were recorded in this check.</p>';
    }
    if (elements.checkExport) elements.checkExport.disabled = !report.records.length;
    if (elements.checkCalibrate) elements.checkCalibrate.disabled = !report.records.length;
    if (elements.calibrationResult) elements.calibrationResult.innerHTML = '';
    currentCalibrationAnalysis = null;
  }

  function runCalibrationAnalysis() {
    if (!lastReport?.records?.length || !window.YGScannerLearning?.analyzeCalibration) {
      status(elements.checkStatus, 'Run Scanner check with labeled photos before calibrating.', true);
      return;
    }
    currentCalibrationAnalysis = window.YGScannerLearning.analyzeCalibration(lastReport.records, 0.95);
    const result = currentCalibrationAnalysis;
    const distributionLabel = data => data.count
      ? `${data.count} photos · median ${data.median.toFixed(1)}/100 · range ${data.min.toFixed(1)}–${data.max.toFixed(1)}`
      : 'No samples';
    if (!elements.calibrationResult) return;
    const applyButton = result.canMeetTarget
      ? '<button class="button button-dark" type="button" data-apply-threshold-calibration>Apply these settings</button>'
      : '';
    const suggestion = result.canMeetTarget
      ? `<p><strong>Suggested minimum score:</strong> ${(result.suggestion.minimumCombinedScore * 100).toFixed(1)}/100 · <strong>minimum gap:</strong> ${(result.suggestion.ambiguousScoreGap * 100).toFixed(1)}/100</p><p><strong>Measured precision on accepted examples:</strong> ${(result.suggestion.precision * 100).toFixed(1)}% (${result.suggestion.correctCount}/${result.suggestion.acceptedCount}) · ${result.suggestion.acceptedCount} of ${result.sampleCount} labeled photos retained.</p>${applyButton}`
      : '<p>No tested threshold and score gap reached 95% precision on these labeled photos. Add more correctly labeled photos and run the check again.</p>';
    elements.calibrationResult.innerHTML = `<h3>Calibration results · 95% target</h3><p><strong>Correct top-1 scores:</strong> ${distributionLabel(result.correctScoreDistribution)}</p><p><strong>Wrong top-1 scores:</strong> ${distributionLabel(result.incorrectScoreDistribution)}</p>${suggestion}<p class="field-hint">${escapeHTML(result.note)} Applying calibration changes only when YourGym may show a confident result; it does not change the models.</p>`;
    status(elements.checkStatus, result.canMeetTarget ? 'Calibration suggestion calculated from your labeled photos. Review it before applying.' : 'This set of labeled photos does not support the 95% precision target.', !result.canMeetTarget);
  }

  function applyThresholdCalibration() {
    if (!currentCalibrationAnalysis?.canMeetTarget) return;
    const success = window.YGScannerLearning?.saveThresholdCalibration?.(currentCalibrationAnalysis);
    status(elements.checkStatus, success ? 'Calibration applied on this account and computer. You can reset it here.' : 'Calibration could not be saved locally.', !success);
  }

  async function runScannerCheck() {
    if (modelBusy || !checkFiles.length || checkFiles.some(entry => !entry.expectedId)) return;
    const matcher = window.YGSiglip2Vision;
    if (!matcher?.classifyEquipment) { status(elements.checkStatus, 'The local recognition models are not available on this page. Reload Settings and try again.', true); return; }
    modelBusy = true;
    const generation = settingsGeneration;
    persistCheckDraft('running');
    if (elements.checkRun) elements.checkRun.disabled = true;
    const records = [];
    const selected = window.YGGymEquipment?.getSelectedIds(catalogue) || catalogue.map(item => item.id);
    if (!selected.length) {
      modelBusy = false;
      renderCheckRows(elements.checkSearch?.value || '');
      status(elements.checkStatus, 'Select at least one machine in “My gym’s equipment” before running the Scanner check.', true);
      return;
    }
    try {
      if (typeof matcher.waitForIndexCompletion === 'function') {
        await matcher.waitForIndexCompletion(payload => {
          if (payload?.message) status(elements.checkStatus, `Preparing the full photo library for an accuracy check: ${payload.message}`);
        }, selected);
      } else {
        await matcher.initializeIndex?.(payload => {
          if (payload?.message) status(elements.checkStatus, `Preparing the photo library: ${payload.message}`);
        }, selected);
      }
      for (let index = 0; index < checkFiles.length; index++) {
        if (!pageActive || generation !== settingsGeneration || pageDestroyed) throw new Error('Scanner Check stopped because you left Settings. Your selected photos and labels are saved; press Run again when you return.');
        const entry = checkFiles[index];
        const expected = catalogue.find(item => item.id === entry.expectedId);
        status(elements.checkStatus, `Checking photo ${index + 1} of ${checkFiles.length} with the real local classifier…`);
        const prepare = window.YGScannerPhotoTools?.prepareVariants;
        const extraViews = get('yg_scanner_tta_views', []);
        const views = Array.isArray(extraViews) && extraViews.length ? [...extraViews, 'sharpen', 'mirror'] : undefined;
        const variants = typeof prepare === 'function' ? await prepare(entry.url, { maxVariants:3, configuredMaxVariants:3, ...(views ? { views } : {}) }) : [entry.url];
        const started = performance.now();
        const results = await matcher.classifyEquipment(variants, catalogue, payload => {
          if (payload?.message) status(elements.checkStatus, `Photo ${index + 1}/${checkFiles.length}: ${payload.message}`);
        }, { allowedEquipmentIds:selected, ttaPreparationMs:Number(variants?.preparationMs) || 0 });
        const durationMs = Math.max(0, Math.round(performance.now() - started));
        records.push({
          fileName:entry.file.name || `photo-${index + 1}`,
          expectedId:expected.id,
          expectedName:expected.name,
          topIds:results.slice(0, 3).map(row => row.item.id),
          topNames:results.slice(0, 3).map(row => row.item.name),
          topScores:results.slice(0, 3).map(row => Math.round(row.score * 100)),
          durationMs,
          queryVariantCount:Number(results.queryVariantCount) || variants.length,
          viewNames:Array.isArray(variants?.variantNames) ? variants.variantNames : ['original'],
          ttaExtraMs:Number(results.ttaExtraMs) || 0,
          ttaPreparationMs:Number(results.ttaPreparationMs) || 0,
          ttaEmbeddingMs:Number(results.ttaEmbeddingMs) || 0,
          models:Array.isArray(results.models) ? results.models : ['SigLIP 2']
        });
      }
      const report = { createdAt:new Date().toISOString(), records };
      if (!window.YGScannerLearning?.saveReport(report)) throw new Error('The local accuracy report could not be saved. Check local storage space.');
      lastReport = window.YGScannerLearning.getReport();
      renderCheckReport(lastReport);
      persistCheckDraft('completed');
      status(elements.checkStatus, `Scanner check complete. Results are saved on this computer and will gently tune future “not sure” decisions.`);
    } catch (error) {
      console.error('YourGym Scanner check failed:', error);
      persistCheckDraft('interrupted', error?.message || 'The Scanner check could not finish.');
      status(elements.checkStatus, error?.message || 'The Scanner check could not finish.', true);
    } finally {
      modelBusy = false;
      if (pageDestroyed) cleanupDestroyedSettingsPage();
      else renderCheckRows(elements.checkSearch?.value || '');
    }
  }

  function renderBenchmarkReport(report) {
    if (!elements.benchmarkResults || !report) return;
    const percent = value => Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : '—';
    const number = value => Number.isFinite(value) ? `${value.toFixed(1)} ms` : '—';
    const rows = (report.results || []).map(result => {
      const statusText = result.status === 'complete' ? 'Complete' : result.status === 'partial' ? 'Partial' : result.status === 'cancelled' ? 'Stopped' : 'Could not run';
      const details = result.errors?.length ? `<small class="field-hint">${escapeHTML(result.errors[0].message)}${result.errors.length > 1 ? ` · ${result.errors.length} photo errors` : ''}</small>` : '';
      return `<tr><th scope="row">${escapeHTML(result.name)}<small>${statusText}</small>${details}</th><td>${result.photosTested}/${result.photosAttempted}</td><td>${result.top1Count}/${result.photosTested} · ${percent(result.top1Accuracy)}</td><td>${result.top3Count}/${result.photosTested} · ${percent(result.top3Accuracy)}</td><td>${result.confidentCorrectCount}/${result.confidentCount} · ${percent(result.confidentPrecision)}</td><td>${percent(result.coverage)}<small>${percent(result.abstentionRate)} abstained</small></td><td>${number(result.averageScanTimeMs)}</td><td>${number(result.medianScanTimeMs)}</td><td>${number(result.additionalProcessingMs)}</td></tr>`;
    }).join('');
    const completed = (report.results || []).filter(row => row.status === 'complete').length;
    const errors = (report.results || []).filter(row => row.status !== 'complete').length;
    elements.benchmarkResults.innerHTML = `<p><strong>Same labeled sample:</strong> ${report.sampleSize} photos · ${completed} configurations completed · ${errors} partial, stopped, or unavailable. Model similarity scores are rankings, not probabilities. No accuracy claim should be inferred from a small sample.</p><div class="table-scroll"><table class="scanner-check-table"><thead><tr><th>Configuration</th><th>Photos</th><th>Top-1</th><th>Top-3</th><th>Confident precision</th><th>Coverage</th><th>Average</th><th>Median</th><th>Additional time</th></tr></thead><tbody>${rows}</tbody></table></div><p class="field-hint">Additional time is measured against the first SigLIP 2-only configuration for the same successfully tested photos. Model/index preparation is completed before timing; all configurations reuse warm query/reference embeddings where available. First-use download and model-load time are excluded. Local prototype learning is held off so the requested comparisons are isolated.</p>`;
  }

  async function runBenchmarkComparison() {
    const benchmark = window.YGScannerBenchmark;
    const matcher = window.YGSiglip2Vision;
    if (modelBusy || !checkFiles.length || checkFiles.some(entry => !entry.expectedId)) return;
    if (!benchmark?.runComparison || !matcher?.classifyEquipment) {
      status(elements.benchmarkStatus, 'Benchmark tools or the local recognition model are unavailable. Reload Settings and try again.', true);
      return;
    }
    const selected = window.YGGymEquipment?.getSelectedIds(catalogue) || catalogue.map(item => item.id);
    if (!selected.length) { status(elements.benchmarkStatus, 'Select at least one machine in “My gym’s equipment” before comparing configurations.', true); return; }
    modelBusy = true;
    const generation = settingsGeneration;
    if (elements.benchmarkRun) elements.benchmarkRun.disabled = true;
    if (elements.checkRun) elements.checkRun.disabled = true;
    if (elements.benchmarkResults) elements.benchmarkResults.innerHTML = '';
    const variantCache = new Map();
    const labeledPhotos = checkFiles.map(entry => ({ id:entry.id, url:entry.url, expectedId:entry.expectedId, name:entry.file.name || entry.id }));
    try {
      status(elements.benchmarkStatus, 'Preparing the shared reference index once before comparing configurations…');
      if (typeof matcher.waitForIndexCompletion === 'function') {
        await matcher.waitForIndexCompletion(payload => {
          if (payload?.message && pageActive && generation === settingsGeneration) status(elements.benchmarkStatus, `Preparing reference photos: ${payload.message}`);
        }, selected);
      } else await matcher.initializeIndex?.(undefined, selected);
      // Warm all query embeddings and the optional CLIP result once before timed
      // comparisons so the first configuration does not carry one-time setup cost.
      status(elements.benchmarkStatus, 'Warming cached query embeddings and model results before timed comparisons…');
      for (const photo of labeledPhotos) {
        if (!pageActive || generation !== settingsGeneration || pageDestroyed) throw new Error('Benchmark stopped because Settings is no longer active.');
        const cacheKey = `${photo.id}|mirror`;
        let variants = variantCache.get(cacheKey);
        if (!variants) {
          const prepare = window.YGScannerPhotoTools?.prepareVariants;
          variants = typeof prepare === 'function'
            ? await prepare(photo.url, { maxVariants:3, configuredMaxVariants:3, views:['sharpen', 'mirror'] })
            : [photo.url];
          variantCache.set(cacheKey, variants);
        }
        try {
          await matcher.classifyEquipment(variants, catalogue, payload => {
            if (payload?.message && pageActive && generation === settingsGeneration) status(elements.benchmarkStatus, `Preparing ${photo.name}: ${payload.message}`);
          }, { allowedEquipmentIds:selected, useClip:true, useLocalLearning:false, aggregation:'balanced', ambiguityFiltering:true });
        } catch (error) {
          // A missing CLIP model is reported by every required-CLIP row below;
          // the SigLIP-only comparison can still proceed without substitution.
          console.warn('YourGym benchmark warm-up could not prepare every optional model/cache:', error);
        }
      }
      const report = await benchmark.runComparison(labeledPhotos, async (photo, config) => {
        if (!pageActive || generation !== settingsGeneration || pageDestroyed) throw new Error('Benchmark stopped because Settings is no longer active.');
        const mirroredKey = `${photo.id}|mirror`;
        let mirroredVariants = variantCache.get(mirroredKey);
        if (!mirroredVariants) {
          const prepare = window.YGScannerPhotoTools?.prepareVariants;
          mirroredVariants = typeof prepare === 'function'
            ? await prepare(photo.url, { maxVariants:3, configuredMaxVariants:3, views:['sharpen', 'mirror'] })
            : [photo.url];
          variantCache.set(mirroredKey, mirroredVariants);
        }
        const variants = benchmark.selectQueryVariants(mirroredVariants, config);
        const results = await matcher.classifyEquipment(variants, catalogue, payload => {
          if (payload?.message && pageActive && generation === settingsGeneration) status(elements.benchmarkStatus, `${config.name} · ${photo.name}: ${payload.message}`);
        }, benchmark.createClassifierOptions(config, {
          allowedEquipmentIds:selected,
          ttaPreparationMs:Number(variants?.preparationMs) || 0
        }));
        const settings = matcher.recognitionConfig || window.YGScannerConfig?.RECOGNITION_CONFIG || {};
        const scannerCore = window.YOURGYM_SCANNER_CORE;
        const thresholds = scannerCore?.resolveAppliedThresholds?.(
          settings,
          window.YGScannerLearning?.getThresholdCalibration?.() || null
        ) || {
          minimumCombinedScore:Number(settings.minimumCombinedScore) || 0.72,
          ambiguousScoreGap:Number(settings.ambiguousScoreGap) || 0.025
        };
        const decision = scannerCore?.evaluateMatches?.(
          results,
          thresholds.minimumCombinedScore,
          thresholds.ambiguousScoreGap,
          window.YGScannerLearning?.getCalibration?.() || [],
          settings,
          results
        );
        results.confident = decision?.confident === true;
        // Use the classifier's measured scan phase. It deliberately excludes
        // model download/load and reference-index preparation. Include the
        // separately measured query-view preparation cost for this row.
        const scanMs = Number(results.classificationMs);
        const viewPreparationMs = Math.max(0, Number(results.ttaPreparationMs) || 0);
        results.benchmarkDurationMs = Number.isFinite(scanMs)
          ? Math.max(0, scanMs + viewPreparationMs)
          : 0;
        return results;
      }, benchmark.CONFIGURATIONS, () => pageActive && generation === settingsGeneration && !pageDestroyed);
      lastBenchmarkReport = report;
      renderBenchmarkReport(report);
      if (report.results.some(row => row.status === 'cancelled')) status(elements.benchmarkStatus, 'Benchmark stopped when Settings became inactive. Completed rows are retained above; run it again to finish.', true);
      else if (report.results.some(row => row.status !== 'complete')) status(elements.benchmarkStatus, 'Benchmark comparison finished with unavailable or partial configurations. They are labeled in the table; no substitute model was used.', true);
      else status(elements.benchmarkStatus, `Benchmark comparison complete. All ${report.results.length} configurations tested the same ${report.sampleSize} labeled photos.`);
    } catch (error) {
      console.error('YourGym benchmark comparison failed:', error);
      status(elements.benchmarkStatus, error?.message || 'Benchmark comparison could not finish.', true);
    } finally {
      variantCache.clear();
      modelBusy = false;
      if (pageDestroyed) cleanupDestroyedSettingsPage();
      else renderCheckRows(elements.checkSearch?.value || '');
    }
  }

  function exportReportCsv() {
    if (!lastReport?.records?.length) return;
    const quote = value => `"${String(value ?? '').replace(/"/g, '""')}"`;
    const rows = [['Photo','Expected equipment','Top 1','Top 2','Top 3','Top 1 score','Top 2 score','Top 3 score','Duration ms','Photo views','Total alternate-view overhead ms','Alternate-view prep ms','Alternate-view embedding ms','Models']];
    for (const record of lastReport.records) rows.push([
      record.fileName, record.expectedName, record.topNames?.[0] || '', record.topNames?.[1] || '', record.topNames?.[2] || '',
      record.topScores?.[0] ?? '', record.topScores?.[1] ?? '', record.topScores?.[2] ?? '', record.durationMs, record.queryVariantCount || 1, record.ttaExtraMs || 0, record.ttaPreparationMs || 0, record.ttaEmbeddingMs || 0, (record.models || []).join(' + ')
    ]);
    const summary = lastReport.summary || window.YGScannerLearning.calculateConfusionMatrix(lastReport.records);
    rows.push([]);
    rows.push(['Top-1 accuracy', `${(summary.top1Accuracy * 100).toFixed(1)}%`]);
    rows.push(['Top-3 accuracy', `${(summary.top3Accuracy * 100).toFixed(1)}%`]);
    rows.push([]);
    rows.push(['Correct machine','Guessed machine','Confusion count']);
    for (const row of summary.confusion) rows.push([row.actualId, row.guessedId, row.count]);
    const blob = new Blob([rows.map(row => row.map(quote).join(',')).join('\r\n')], { type:'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `yourgym-scanner-check-${new Date().toISOString().slice(0, 10)}.csv`;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function renderCorrectionPhotos() {
    if (!elements.corrections) return;
    const matcher = window.YGSiglip2Vision;
    if (!matcher?.getLocalCorrectionPhotos) { elements.corrections.innerHTML = '<p class="field-hint">Local correction-photo storage is not available.</p>'; return; }
    try {
      const rows = await matcher.getLocalCorrectionPhotos();
      if (!rows.length) {
        elements.corrections.innerHTML = '<p class="empty-state">No private correction photos saved on this computer yet. Use “Wrong machine?” after a scan to add one.</p>';
        status(elements.correctionStatus, 'Private correction photos stay on this computer. Up to 10 are stored per machine.');
        return;
      }
      const counts = new Map();
      for (const row of rows) counts.set(row.equipmentId, (counts.get(row.equipmentId) || 0) + 1);
      const learningStatus = await matcher.getLocalLearningStatus?.() || [];
      const statusByEquipment = new Map(learningStatus.map(row => [row.equipmentId, row]));
      elements.corrections.innerHTML = rows.map(row => {
        const machine = catalogue.find(item => item.id === row.equipmentId)?.name || row.equipmentId;
        const date = row.createdAt ? new Date(row.createdAt).toLocaleString([], { dateStyle:'medium', timeStyle:'short' }) : 'Saved locally';
        const count = counts.get(row.equipmentId) || 0;
        const state = statusByEquipment.get(row.equipmentId);
        const prototypeText = state?.active ? ' · local prototype active' : ` · ${count}/3 confirmed photos needed`;
        return `<div class="settings-item local-correction-row"><span><strong>${escapeHTML(machine)}</strong><small>${escapeHTML(date)} · ${(row.size / 1024).toFixed(0)} KB · private to this computer · ${count} for this machine${prototypeText}</small></span><button class="button button-outline button-small" type="button" data-delete-correction="${escapeHTML(row.id)}">Delete</button></div>`;
      }).join('');
      status(elements.correctionStatus, `${rows.length} private correction photo${rows.length === 1 ? '' : 's'} saved on this computer. Maximum 10 per machine.`);
    } catch (error) { status(elements.correctionStatus, error?.message || 'Could not load local correction photos.', true); }
  }

  const bindPageEvent = (target, type, listener, options = {}) => target?.addEventListener(type, listener, { ...options, signal:pageAbortController.signal });
  bindPageEvent(elements.gymSearch, 'input', event => {
    gymEditor?.applySearch(event.target.value);
    draftStore?.setJSON(SETTINGS_VIEW_DRAFT_KEY, { gymSearch:String(event.target.value || '').slice(0, 120) });
  });
  bindPageEvent(elements.gymList, 'change', refreshGymCount);
  bindPageEvent(elements.gymSelectAll, 'click', () => { gymEditor?.setAll(true); refreshGymCount(); });
  bindPageEvent(elements.gymClear, 'click', () => { gymEditor?.setAll(false); refreshGymCount(); });
  bindPageEvent(elements.gymSave, 'click', () => {
    if (!gymEditor?.save()) { status(elements.gymStatus, 'Your gym list could not be saved in local storage. Check the available space.', true); return; }
    status(elements.gymStatus, `Saved. The scanner will now rank ${gymEditor.checkedCount()} selected machines first.`);
  });
  bindPageEvent(elements.checkFiles, 'change', event => { addCheckFiles(event.target.files); event.target.value = ''; });
  bindPageEvent(elements.checkSearch, 'input', event => { renderCheckRows(event.target.value); persistCheckDraft(); });
  bindPageEvent(elements.checkRows, 'change', event => {
    const select = event.target.closest('[data-check-expected]');
    if (select) { const row = checkFiles[Number(select.dataset.checkExpected)]; if (row) row.expectedId = select.value; renderCheckRows(elements.checkSearch?.value || ''); }
  });
  bindPageEvent(elements.checkRows, 'click', event => {
    const button = event.target.closest('[data-remove-check-file]');
    if (!button) return;
    const index = Number(button.dataset.removeCheckFile);
    const removed = checkFiles.splice(index, 1)[0];
    if (removed) { URL.revokeObjectURL(removed.url); void draftStore?.removeBlob(`scanner-check/photo/${removed.id}`); }
    persistCheckDraft();
    renderCheckRows(elements.checkSearch?.value || '');
  });
  bindPageEvent(elements.checkRun, 'click', runScannerCheck);
  bindPageEvent(elements.benchmarkRun, 'click', runBenchmarkComparison);
  bindPageEvent(elements.checkExport, 'click', exportReportCsv);
  bindPageEvent(elements.checkCalibrate, 'click', runCalibrationAnalysis);
  bindPageEvent(elements.calibrationResult, 'click', event => { if (event.target.closest('[data-apply-threshold-calibration]')) applyThresholdCalibration(); });
  bindPageEvent(elements.calibrationReset, 'click', () => { const success = window.YGScannerLearning?.resetThresholdCalibration?.(); status(elements.checkStatus, success ? 'Applied calibration reset. Your default scanner settings are active.' : 'Applied calibration could not be reset.', !success); });
  bindPageEvent(elements.corrections, 'click', async event => {
    const button = event.target.closest('[data-delete-correction]');
    if (!button || !window.confirm('Delete this private correction photo from this computer?')) return;
    try { await window.YGSiglip2Vision.deleteLocalCorrectionPhoto(button.dataset.deleteCorrection); await renderCorrectionPhotos(); status(elements.correctionStatus, 'Correction photo deleted from this computer.'); }
    catch (error) { status(elements.correctionStatus, error?.message || 'Could not delete the correction photo.', true); }
  });
  bindPageEvent(elements.resetLearning, 'click', async () => {
    if (!window.confirm('Reset Scanner check results, confusion calibration, and derived machine prototypes? Your original private correction photos will not be deleted.')) return;
    let success = window.YGScannerLearning?.resetLearning?.();
    try { await window.YGSiglip2Vision?.resetLocalLearning?.(); } catch { success = false; }
    lastReport = null;
    if (elements.checkSummary) elements.checkSummary.innerHTML = '';
    if (elements.checkResults) elements.checkResults.innerHTML = '';
    if (elements.checkConfusion) elements.checkConfusion.innerHTML = '';
    if (elements.checkExport) elements.checkExport.disabled = true;
    if (elements.checkCalibrate) elements.checkCalibrate.disabled = true;
    if (elements.calibrationResult) elements.calibrationResult.innerHTML = '';
    currentCalibrationAnalysis = null;
    await renderCorrectionPhotos();
    status(elements.checkStatus, success ? 'Scanner check calibration and derived machine prototypes were reset. Original correction photos are unchanged.' : 'Scanner learning could not be reset completely.', !success);
  });
  window.addEventListener('pagehide', () => checkFiles.forEach(entry => URL.revokeObjectURL(entry.url)), { signal:pageAbortController.signal });
  window.YGPageControllers = window.YGPageControllers || Object.create(null);
  window.YGPageControllers.settings = {
    init() { renderCheckRows(elements.checkSearch?.value || ''); },
    deactivate() { pageActive = false; settingsGeneration++; persistCheckDraft(modelBusy ? 'running' : 'ready'); },
    activate() { pageActive = true; settingsGeneration++; renderCheckRows(elements.checkSearch?.value || ''); void renderCorrectionPhotos(); },
    destroy() {
      pageDestroyed = true;
      persistCheckDraft(modelBusy ? 'running' : 'ready');
      pageAbortController.abort();
      cleanupDestroyedSettingsPage();
    }
  };
  window.YGPages?.register?.('settings', window.YGPageControllers.settings);

  const savedTtaViews = get('yg_scanner_tta_views', []);
  elements.checkTtaViews.forEach(input => { input.checked = Array.isArray(savedTtaViews) && savedTtaViews.includes(input.dataset.scannerTtaView); });
  elements.checkTtaViews.forEach(input => input.addEventListener('change', () => {
    const next = elements.checkTtaViews.filter(option => option.checked).map(option => option.dataset.scannerTtaView);
    try { set('yg_scanner_tta_views', next); status(elements.checkStatus, next.length ? `Optional scan views saved: ${next.join(', ')}. The scanner still uses at most 3 views.` : 'Optional extra scan views are off. The default original, sharpened and mirrored views remain available.'); }
    catch { input.checked = !input.checked; status(elements.checkStatus, 'Could not save the scan view preference locally.', true); }
  }, { signal:pageAbortController.signal }));
  renderCheckRows();
  if (lastReport) renderCheckReport(lastReport);
  void Promise.all([loadCatalogue(), restoreCheckDraft()]);
})();
