(() => {
  const input = document.querySelector('[data-scan-input]');
  if (!input) return;
  const data = window.YOURGYM_DATA;
  let syncedEquipment = null;
  let supabaseCatalogStatus = { synced:false, remoteCount:0 };
  const scannerCore = window.YOURGYM_SCANNER_CORE;
  if (!scannerCore) { console.error('YourGym scanner core did not load.'); return; }
  const get = window.YG?.get || ((key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } });
  const set = window.YG?.set || ((key, value) => localStorage.setItem(key, JSON.stringify(value)));
  const els = {
    cameraStart: document.querySelector('[data-camera-start]'), cameraStop: document.querySelector('[data-camera-stop]'),
    cameraCapture: document.querySelector('[data-camera-capture]'), cameraStatus: document.querySelector('[data-camera-status]'), video: document.querySelector('[data-camera-preview]'),
    image: document.querySelector('[data-image-preview]'), preview: document.querySelector('[data-preview-empty]'),
    scan: document.querySelector('[data-scan-button]'), photoThumbnails: document.querySelector('[data-photo-thumbnails]'),
    processingText: document.querySelector('[data-processing] span'), matchSuggestions: document.querySelector('[data-scan-suggestions]'),
    photoQuality:document.querySelector('[data-photo-quality]'), sheetStatus:document.querySelector('[data-sheet-status]'), openDiagnostics:document.querySelector('[data-open-scanner-diagnostics]'), indexStatus:document.querySelector('[data-scan-index-status]'), indexText:document.querySelector('[data-index-status-text]'), indexDetail:document.querySelector('[data-index-status-detail]'), indexProgress:document.querySelector('[data-index-progress]'),
    correctionSearch:document.querySelector('[data-correction-search]'),
    clearPhoto: document.querySelector('[data-clear-photo]'), message: document.querySelector('[data-scan-message]'),
    processing: document.querySelector('[data-processing]'), result: document.querySelector('[data-scan-result]'),
    unknown: document.querySelector('[data-unknown-panel]'), unknownForm: document.querySelector('[data-unknown-form]'),
    category: document.querySelector('[data-scan-category]'), correction: document.querySelector('[data-scan-correction]'), unknownMessage: document.querySelector('[data-unknown-message]'),
    submitUnknown: document.querySelector('[data-submit-unknown]'), history: document.querySelector('[data-scan-history]'),
    clearHistory: document.querySelector('[data-clear-history]'),
    reopenSelection: document.querySelector('[data-reopen-selection]'),
    selectionModal: document.querySelector('[data-selection-modal]'),
    selectionImage: document.querySelector('[data-selection-image]'),
    selectionStage: document.querySelector('[data-selection-stage]'),
    selectionCanvas: document.querySelector('[data-selection-canvas]'),
    selectionStatus: document.querySelector('[data-selection-status]'),
    selectionClear: document.querySelector('[data-selection-clear]'),
    selectionScan: document.querySelector('[data-selection-scan]'),
    selectionWhole: document.querySelector('[data-selection-whole]'),
    selectionCancel: document.querySelector('[data-selection-cancel]'),
  };
  const HISTORY_KEY = 'yg_scan_history';
  const SUBMISSIONS_KEY = 'yg_scan_submissions';
  const MAX_FILE_SIZE = scannerCore.MAX_FILE_SIZE;
  const MAX_HISTORY = 100;
  const MAX_SUBMISSIONS = 8;
  let photo = null;
  let photoFiles = [];
  let stream = null;
  let cameraOpening = false;
  let cameraRequestId = 0;
  let processing = false;
  let pendingUnknown = false;
  let outlineCanvas = els.selectionCanvas || null;
  let outlineContext = outlineCanvas?.getContext('2d') || null;
  let outlinePoints = [];
  let drawingOutline = false;
  let outlinePointerId = null;
  let lastScanSources = [];
  const draftStore = window.YGDraftStore || null;
  const pageAbortController = new AbortController();
  let activeAbortController = null;
  let warmIndexHandle = null;
  let warmIndexIsIdle = false;
  let selectionFrame = 0;
  let pageDestroyed = false;

  function cleanupDestroyedScanPage() {
    if (!pageDestroyed || processing) return;
    photoFiles.forEach(({ url }) => { try { URL.revokeObjectURL(url); } catch {} });
    photoFiles = [];
    photo = null;
    closeSelectionModal();
  }
  const SCAN_PHOTO_DRAFT_KEY = 'scanner/photo';
  const SCAN_STATE_DRAFT_KEY = 'scanner/state';
  let scanDraftSequence = 0;
  const escapeHTML = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[char]));
  const status = (element, text, error = false) => {
    if (element) {
      element.textContent = text;
      element.classList.toggle('is-error', error);
    }
    if (element === els.cameraStatus && error && els.message) {
      els.message.textContent = text;
      els.message.classList.add('is-error');
    }
  };
  function scannerDiagnostic(event, details = {}) {
    try {
      const task = window.yourgymDesktop?.logScannerDiagnostic?.({ event, details });
      if (task?.catch) task.catch(() => {});
    } catch {}
  }
  const allEquipment = () => {
    const official = Array.isArray(syncedEquipment) ? syncedEquipment : (Array.isArray(data?.equipment) ? data.equipment : []);
    const imported = get('yg_custom_equipment', []);
    return [...official, ...(Array.isArray(imported) ? imported.filter(item => item && typeof item.id === 'string' && typeof item.name === 'string') : [])];
  };
  function filterCorrectionChoices(query = '') {
    if (!els.correction) return;
    const selected = els.correction.value;
    const term = String(query || '').trim().toLowerCase();
    const items = allEquipment().filter(item => !term || `${item.name} ${item.bodyArea || ''} ${item.equipmentType || ''}`.toLowerCase().includes(term));
    els.correction.innerHTML = '<option value="">I do not know the exact item</option>' + items.map(item => `<option value="${escapeHTML(item.id)}">${escapeHTML(item.name)} · ${escapeHTML(item.bodyArea || 'Full Body')}</option>`).join('');
    if (items.some(item => item.id === selected)) els.correction.value = selected;
  }
  const scans = () => {
    const value = get(HISTORY_KEY, []);
    return Array.isArray(value) ? value.filter(scan => scan && scan.kind !== 'qr') : [];
  };
  function renderScanControls() {
    if (els.scan) els.scan.disabled = processing || pendingUnknown || !photoFiles.length;
    if (els.reopenSelection) els.reopenSelection.hidden = !photoFiles.length || !els.selectionModal?.hidden;
  }
  function setProcessingControls(locked) {
    if (input) input.disabled = locked;
    if (els.cameraStart) els.cameraStart.disabled = locked;
    if (els.cameraStop) els.cameraStop.disabled = locked || !stream;
    if (els.cameraCapture) els.cameraCapture.disabled = locked || !stream;
    if (els.clearPhoto) els.clearPhoto.disabled = locked;
    redrawOutline();
  }
  function populateChoices() {
    const items = allEquipment();
    filterCorrectionChoices(els.correctionSearch?.value || '');
    if (els.matchSuggestions) { els.matchSuggestions.innerHTML = ''; els.matchSuggestions.hidden = true; }
    if (!items.length) status(els.message, 'The equipment library is unavailable. Reload the page or browse the library.', true);
    if (els.category) {
      const areas = Array.isArray(data?.bodyAreas) ? data.bodyAreas : [];
      els.category.innerHTML = '<option value="">Choose a body area</option>' + areas.map(area => `<option value="${escapeHTML(area)}">${escapeHTML(area)}</option>`).join('');
    }
  }
  function updateIndexStatus(payload = {}) {
    if (!els.indexStatus) return;
    const total = Number(payload.total) || 0;
    const completed = Number(payload.completed) || 0;
    const progress = Math.max(0, Math.min(100, Number(payload.progress) || 0));
    const phase = String(payload.phase || '');
    const isGemma = phase.startsWith('gemma-');
    const background = payload.backgroundInProgress === true || phase === 'index-secondary' || phase.startsWith('gemma-extra-');
    if (phase === 'idle' || (!total && !payload.readyForScanning)) { els.indexStatus.hidden = true; return; }
    els.indexStatus.hidden = false;
    if (els.indexText) els.indexText.textContent = payload.message || (background ? 'Scanner ready. More reference photos are indexing in the background.' : 'Preparing scanner reference photos…');
    if (els.indexDetail) {
      if (phase.startsWith('qwen-')) {
        els.indexDetail.textContent = total ? `${completed}/${total} visual verification steps completed. Qwen can change Gemma’s first choice when the pictures support another machine.` : 'Comparing the scan photo with the strongest Google Sheet machine references.';
      } else if (isGemma) {
        const ready = Number(payload.coveredEquipmentCount) || 0;
        const cached = Number(payload.indexedCount) || 0;
        const failed = Number(payload.failedCount) || 0;
        els.indexDetail.textContent = total ? `${cached} reference photos embedded · ${ready} machine categories covered${failed ? ` · ${failed} photos unavailable` : ''}. Vectors are cached on this computer.` : 'Loading the local EmbeddingGemma 2 image model and cached Google Sheet photo vectors.';
      } else {
        const ready = Number(payload.coveredEquipmentCount) || 0;
        const machineCount = Number(payload.equipmentCount) || ready;
        els.indexDetail.textContent = total ? `${completed}/${total} reference photos checked · ${ready}/${machineCount} machines have a ready match. Cached photos stay available for offline scans.` : 'Reference photos and embeddings are saved on this computer for offline scans.';
      }
    }
    if (els.indexProgress) els.indexProgress.value = progress;
    if (els.processingText && (/^index-|^model$|^database$|^qwen-|^gemma-/.test(phase))) {
      if (phase === 'index-secondary') els.processingText.textContent = 'Building photo library';
      else if (phase.startsWith('gemma-model-check')) els.processingText.textContent = 'Checking Gemma model';
      else if (phase === 'gemma-reference-download' || phase === 'gemma-extra-reference-download') els.processingText.textContent = total ? `Loading photos ${completed}/${total}` : 'Using photo cache';
      else if (phase === 'gemma-reference-embed' || phase === 'gemma-extra-reference-embed') els.processingText.textContent = total ? `Embedding photos ${completed}/${total}` : 'Embedding photos';
      else if (phase === 'gemma-query-embed') els.processingText.textContent = 'Examining scan photo';
      else if (phase === 'gemma-rank') els.processingText.textContent = 'Searching equipment photos';
      else if (phase === 'gemma-ready') els.processingText.textContent = 'Checking top matches';
      else if (phase.startsWith('index-')) els.processingText.textContent = total ? `Checking photos ${completed}/${total}` : 'Preparing photos';
      else if (phase === 'model') els.processingText.textContent = 'Loading visual model';
      else if (phase === 'qwen-reference-download') els.processingText.textContent = 'Loading match photos';
      else if (phase === 'qwen-final-visual-check') els.processingText.textContent = 'Checking top matches';
      else if (phase === 'qwen-reference-check') els.processingText.textContent = `Checking ${completed}/${total}`;
      else els.processingText.textContent = 'Preparing database';
    }
    scannerDiagnostic(phase.startsWith('qwen-') ? 'QWEN_PROGRESS' : phase.startsWith('gemma-') ? 'GEMMA_PROGRESS' : 'SIGLIP_INDEX_PROGRESS', { phase, completed, total, progress, coveredEquipmentCount:Number(payload.coveredEquipmentCount) || 0, failedCount:Number(payload.failedCount) || 0, message:String(payload.message || '').slice(0, 180) });
    els.indexStatus.classList.toggle('is-indexing-background', background);
  }
  function updateSheetStatus(message, isError = false) {
    if (!els.sheetStatus) return;
    els.sheetStatus.textContent = String(message || '');
    els.sheetStatus.classList.toggle('is-error', isError);
  }
  async function syncEquipmentCatalogue({ forceRefresh = false } = {}) {
    scannerDiagnostic('CATALOG_SYNC_STARTED', { forceRefresh, desktop:window.yourgymDesktop?.isElectron === true });
    updateSheetStatus('Connecting to the YourGym Google Sheet…');
    const database = window.YGSupabaseVision;
    if (!database?.syncCatalog) {
      supabaseCatalogStatus = { synced:false, remoteCount:0, sheetBacked:false, sheetLive:false, sheetError:'The shared catalogue loader did not start.' };
      updateSheetStatus('Google Sheet not connected: the shared catalogue loader did not start. The built-in list is shown only for manual selection.', true);
      scannerDiagnostic('CATALOG_SYNC_NO_LOADER', { message:supabaseCatalogStatus.sheetError });
      populateChoices();
      return;
    }
    try {
      const result = await database.syncCatalog(data?.equipment || [], { forceRefresh });
      supabaseCatalogStatus = {
        synced:result?.synced === true,
        remoteCount:Number(result?.remoteCount) || 0,
        sheetBacked:result?.sheetBacked === true,
        sheetLive:result?.sheetLive === true,
        sheetError:String(result?.sheetError || ''),
        sheetTab:String(result?.sheetTab || ''),
        sheetSource:String(result?.sheetSource || ''),
        referencePhotoCount:Number(result?.referencePhotoCount) || 0
      };
      if (Array.isArray(result?.equipment) && result.equipment.length) syncedEquipment = result.equipment;
      populateChoices();
      const machineCount = Array.isArray(syncedEquipment) ? syncedEquipment.length : 0;
      const photoCount = Number(result?.referencePhotoCount || result?.sharedPhotoCount) || 0;
      scannerDiagnostic('CATALOG_SYNC_RESULT', { synced:result?.synced === true, sheetBacked:result?.sheetBacked === true, sheetLive:result?.sheetLive === true, tab:result?.sheetTab || '', source:result?.sheetSource || '', machineCount, referencePhotoCount:photoCount, sheetError:result?.sheetError || '' });
      if (result?.sheetLive === true) {
        updateSheetStatus(`Google Sheet connected · ${machineCount} machines · ${photoCount} reference photos loaded from ${result.sheetTab || 'SigLIP Data'}.`);
      } else if (result?.sheetBacked === true) {
        updateSheetStatus(`Using the saved Google Sheet copy · ${machineCount} machines · ${photoCount} reference photos. Reconnect to refresh it.`);
      } else {
        const reason = String(result?.sheetError || 'The Google Sheet did not return a usable catalogue.');
        updateSheetStatus(`Google Sheet not connected: ${reason} Using the backup equipment catalogue instead.`, true);
      }
      // The Windows desktop scanner uses local Qwen through Ollama; the browser/PWA
      // build keeps its existing SigLIP reference-photo indexing behavior.
      if (window.yourgymDesktop?.isElectron === true) return;
      const warmIndex = () => {
        const matcher = window.YGSiglip2Vision;
        if (typeof matcher?.initializeIndex !== 'function') return;
        const preferred = window.YGGymEquipment?.getSelectedIds(syncedEquipment || data?.equipment || []) || [];
        matcher.initializeIndex(updateIndexStatus, preferred).catch(error => console.warn('YourGym could not prewarm the shared reference index.', error));
        matcher.readySecondary?.(() => {}).catch(error => console.warn('YourGym could not prewarm the second visual checker.', error));
      };
      if (pageDestroyed) return;
      if (typeof window.requestIdleCallback === 'function') {
        warmIndexIsIdle = true;
        warmIndexHandle = window.requestIdleCallback(() => { warmIndexHandle = null; warmIndexIsIdle = false; if (!pageDestroyed) warmIndex(); }, { timeout:5000 });
      } else {
        warmIndexIsIdle = false;
        warmIndexHandle = window.setTimeout(() => { warmIndexHandle = null; if (!pageDestroyed) warmIndex(); }, 1200);
      }
    } catch (error) {
      console.warn('YourGym could not load its shared equipment catalogue.', error);
      const reason = String(error?.stack || error?.message || error || 'Unknown Google Sheets error');
      scannerDiagnostic('CATALOG_SYNC_EXCEPTION', { error:reason });
      supabaseCatalogStatus = { synced:false, remoteCount:0, sheetBacked:false, sheetLive:false, sheetError:reason };
      updateSheetStatus(`Google Sheet connection failed: ${reason} The built-in list is shown only for manual selection.`, true);
      populateChoices();
    }
  }
  function renderHistory() {
    if (!els.history) return;
    const rows = scans().filter(scan => scan && typeof scan === 'object').sort((a, b) => new Date(b.date) - new Date(a.date));
    if (!rows.length) {
      els.history.innerHTML = '<div class="empty-state scan-history-empty">No scans yet. Add a clear equipment photo and review the suggested match before saving.</div>';
      return;
    }
    els.history.innerHTML = rows.slice(0, MAX_HISTORY).map(scan => {
      const date = new Date(scan.date);
      const dateText = Number.isNaN(date.getTime()) ? 'Date unavailable' : date.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
      const link = scan.equipmentId ? `equipment-detail.html?id=${encodeURIComponent(scan.equipmentId)}` : '';
      const name = escapeHTML(scan.name || 'Unknown equipment');
      const title = link ? `<a href="${link}">${name} <span aria-hidden="true">↗</span></a>` : `<strong>${name}</strong>`;
      const label = Number.isFinite(scan.score) ? `${scan.score}/100 visual match`  : scan.equipmentId ? 'Confirmed' : 'Needs review';
      return `<article class="scan-history-row"><span class="scan-history-icon" aria-hidden="true">${scan.equipmentId ? '✓' : '⌖'}</span><span class="scan-history-copy">${title}<small>${escapeHTML(dateText)}${scan.category ? ` · ${escapeHTML(scan.category)}` : ''}</small></span><span class="tag">${label}</span></article>`;
    }).join('');
  }
  function imageDisplayBounds() {
    const image = els.selectionImage;
    const stage = els.selectionStage;
    if (!image || !stage || !els.selectionModal || els.selectionModal.hidden || !image.naturalWidth || !image.naturalHeight) return null;
    return scannerCore.getImageContentBounds(
      stage.getBoundingClientRect(),
      image.getBoundingClientRect(),
      image.naturalWidth,
      image.naturalHeight
    );
  }
  function redrawOutline() {
    if (!outlineCanvas || !outlineContext || !els.selectionStage) return;
    const width = els.selectionStage.clientWidth;
    const height = els.selectionStage.clientHeight;
    if (!width || !height) return;
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    if (outlineCanvas.width !== Math.round(width * ratio) || outlineCanvas.height !== Math.round(height * ratio)) {
      outlineCanvas.width = Math.max(1, Math.round(width * ratio));
      outlineCanvas.height = Math.max(1, Math.round(height * ratio));
    }
    outlineContext.setTransform(ratio, 0, 0, ratio, 0, 0);
    outlineContext.clearRect(0, 0, width, height);
    const bounds = imageDisplayBounds();
    if (bounds && outlinePoints.length) {
      outlineContext.beginPath();
      outlinePoints.forEach((point, index) => {
        const x = bounds.left + point.x * bounds.width;
        const y = bounds.top + point.y * bounds.height;
        if (!index) outlineContext.moveTo(x, y);
        else outlineContext.lineTo(x, y);
      });
      if (outlinePoints.length > 2) outlineContext.closePath();
      outlineContext.fillStyle = 'rgba(145, 183, 93, .20)';
      outlineContext.strokeStyle = '#a6d46a';
      outlineContext.lineWidth = Math.max(3, Math.min(5, width / 260));
      outlineContext.lineCap = 'round';
      outlineContext.lineJoin = 'round';
      if (outlinePoints.length > 2) outlineContext.fill();
      outlineContext.stroke();
    }
    if (els.selectionClear) els.selectionClear.disabled = outlinePoints.length < 3 || processing;
    if (els.selectionScan) els.selectionScan.disabled = outlinePoints.length < 3 || processing;
    if (els.selectionWhole) els.selectionWhole.disabled = !photoFiles.length || processing;
    if (els.selectionStage) els.selectionStage.classList.toggle('has-outline', outlinePoints.length >= 3);
  }
  function clearOutline() {
    outlinePoints = [];
    drawingOutline = false;
    outlinePointerId = null;
    lastScanSources = [];
    if (els.selectionStatus) els.selectionStatus.textContent = 'Outline cleared. Draw around the equipment, or use the entire photo.';
    redrawOutline();
    persistScanState(null);
  }
  function openSelectionModal() {
    const entry = photoFiles[0];
    if (!entry || !els.selectionModal || !els.selectionImage) return;
    els.selectionImage.src = entry.url;
    els.selectionModal.hidden = false;
    document.body.classList.add('scan-selection-open');
    if (els.selectionStatus) {
      els.selectionStatus.textContent = outlinePoints.length >= 3
        ? 'Your equipment outline is ready. Select Identify highlighted equipment.'
        : 'Draw a closed line around the equipment. Keep the outline inside the photo.';
    }
    if (selectionFrame) cancelAnimationFrame(selectionFrame);
    selectionFrame = requestAnimationFrame(() => {
      selectionFrame = 0;
      if (pageDestroyed || els.selectionModal?.hidden) return;
      redrawOutline();
      els.selectionCanvas?.focus({ preventScroll:true });
    });
    renderScanControls();
  }
  function closeSelectionModal() {
    if (!els.selectionModal) return;
    if (selectionFrame) { cancelAnimationFrame(selectionFrame); selectionFrame = 0; }
    els.selectionModal.hidden = true;
    document.body.classList.remove('scan-selection-open');
    drawingOutline = false;
    outlinePointerId = null;
    renderScanControls();
  }
  function beginScanFromSelection(useWholePhoto = false) {
    if (useWholePhoto) clearOutline();
    closeSelectionModal();
    beginScan();
  }
  function addOutlineControls() {
    if (!outlineCanvas || !els.selectionStage) return;
    outlineCanvas.style.touchAction = 'none';
    outlineCanvas.addEventListener('pointerdown', event => {
      if (!els.selectionModal || els.selectionModal.hidden || processing || !imageDisplayBounds()) return;
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      const host = els.selectionStage.getBoundingClientRect();
      const bounds = imageDisplayBounds();
      if (!host.width || !host.height || !bounds) return;
      const point = scannerCore.normalizedPointerPoint(event.clientX, event.clientY, host, bounds, false);
      if (!point) return;
      event.preventDefault();
      drawingOutline = true;
      outlinePointerId = event.pointerId;
      outlinePoints = [point];
      try { outlineCanvas.setPointerCapture(event.pointerId); } catch {}
      if (els.selectionStatus) els.selectionStatus.textContent = 'Keep tracing around the machine, then release to finish.';
      redrawOutline();
    }, { signal:pageAbortController.signal });
    outlineCanvas.addEventListener('pointermove', event => {
      if (!drawingOutline || (outlinePointerId !== null && event.pointerId !== outlinePointerId)) return;
      const host = els.selectionStage.getBoundingClientRect();
      const bounds = imageDisplayBounds();
      if (!host.width || !host.height || !bounds) return;
      event.preventDefault();
      const point = scannerCore.normalizedPointerPoint(event.clientX, event.clientY, host, bounds, true);
      if (!point) return;
      const previous = outlinePoints[outlinePoints.length - 1];
      if (!previous || Math.hypot(point.x - previous.x, point.y - previous.y) > 0.002) {
        outlinePoints.push(point);
        redrawOutline();
      }
    }, { signal:pageAbortController.signal });
    const finishOutline = event => {
      if (!drawingOutline || (event?.pointerId !== undefined && outlinePointerId !== null && event.pointerId !== outlinePointerId)) return;
      drawingOutline = false;
      const capturedPointer = outlinePointerId;
      outlinePointerId = null;
      try { if (capturedPointer !== null && outlineCanvas.hasPointerCapture?.(capturedPointer)) outlineCanvas.releasePointerCapture(capturedPointer); } catch {}
      const area = scannerCore.polygonArea(outlinePoints);
      if (outlinePoints.length < 4 || area < 0.002) {
        outlinePoints = [];
        if (els.selectionStatus) els.selectionStatus.textContent = 'That outline was too small. Draw a larger closed loop around the equipment.';
      } else if (els.selectionStatus) {
        els.selectionStatus.textContent = 'Equipment highlighted. YourGym will crop this area before comparing it with the photo library.';
      }
      redrawOutline();
      persistScanState(null);
    };
    outlineCanvas.addEventListener('pointerup', finishOutline, { signal:pageAbortController.signal });
    outlineCanvas.addEventListener('pointercancel', finishOutline, { signal:pageAbortController.signal });
    els.selectionClear?.addEventListener('click', clearOutline, { signal:pageAbortController.signal });
    els.selectionScan?.addEventListener('click', () => beginScanFromSelection(false), { signal:pageAbortController.signal });
    els.selectionWhole?.addEventListener('click', () => beginScanFromSelection(true), { signal:pageAbortController.signal });
    els.selectionCancel?.addEventListener('click', closeSelectionModal, { signal:pageAbortController.signal });
    els.reopenSelection?.addEventListener('click', openSelectionModal, { signal:pageAbortController.signal });
    redrawOutline();
  }
  function loadImageSource(url) {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('image-load-failed'));
      image.src = url;
    });
  }
  async function cropPhotoToOutline(url) {
    if (outlinePoints.length < 3) return url;
    const source = await loadImageSource(url);
    const geometry = scannerCore.cropGeometry(outlinePoints, source.naturalWidth, source.naturalHeight);
    const { x:minX, y:minY, width:cropWidth, height:cropHeight, scale, canvasWidth, canvasHeight, polygon:points } = geometry;
    const canvas = document.createElement('canvas');
    canvas.width = canvasWidth;
    canvas.height = canvasHeight;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('canvas-unavailable');
    context.fillStyle = '#eef0eb';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.save();
    context.scale(scale, scale);
    context.beginPath();
    points.forEach((point, index) => {
      if (!index) context.moveTo(point.x, point.y);
      else context.lineTo(point.x, point.y);
    });
    context.closePath();
    context.clip();
    context.drawImage(source, minX, minY, cropWidth, cropHeight, 0, 0, cropWidth, cropHeight);
    context.restore();
    return canvas.toDataURL('image/jpeg', 0.92);
  }
  async function checkPhotoQuality(sourceUrl) {
    if (!els.photoQuality || !window.YGScannerQuality?.analysePixels) return;
    try {
      const source = await loadImageSource(sourceUrl);
      const scale = 240 / Math.max(source.naturalWidth, source.naturalHeight);
      const width = Math.max(1, Math.round(source.naturalWidth * scale));
      const height = Math.max(1, Math.round(source.naturalHeight * scale));
      const canvas = document.createElement('canvas');
      canvas.width = width; canvas.height = height;
      const context = canvas.getContext('2d', { willReadFrequently:true });
      if (!context) return;
      context.drawImage(source, 0, 0, width, height);
      const result = window.YGScannerQuality.analysePixels(context.getImageData(0, 0, width, height), width, height, { naturalWidth:source.naturalWidth, naturalHeight:source.naturalHeight });
      const advice = Array.isArray(result.advice) ? result.advice : [];
      status(els.photoQuality, advice.length ? advice[0] : 'Photo looks clear enough. Keep the whole machine inside the frame.');
    } catch (error) {
      console.warn('YourGym could not analyse the photo quality; the scan can still continue.', error);
      status(els.photoQuality, 'Keep the full machine in the frame and hold the camera steady.');
    }
  }
  async function buildScanSources() {
    let original = photoFiles[0]?.url || '';
    if (original && outlinePoints.length >= 3) {
      try { original = await cropPhotoToOutline(original); }
      catch (error) {
        console.warn('YourGym could not crop the outlined equipment region; using the full photo instead.', error);
        status(els.message, 'The outline crop could not be prepared, so the scanner will use the full photo.', true);
      }
    }
    if (!original) return [];
    const tools = window.YGScannerPhotoTools;
    if (!tools?.prepareVariants) return [original];
    const extras = window.YG?.get?.('yg_scanner_tta_views', []) || [];
    const views = Array.isArray(extras) && extras.length ? [...extras, 'sharpen', 'mirror'] : undefined;
    return tools.prepareVariants(original, { maxVariants:3, configuredMaxVariants:3, ...(views ? { views } : {}) });
  }

  function serializeScanSnapshot(type, decision, comparison) {
    const candidates = (Array.isArray(comparison?.results) ? comparison.results : []).slice(0, 3).map(row => ({
      itemId:String(row?.item?.id || ''), score:Number(row?.score) || 0,
      siglipScore:Number(row?.siglipScore) || 0, clipScore:Number(row?.clipScore) || 0,
      referencePhoto:String(row?.referencePhoto || ''), referenceOrigin:String(row?.referenceOrigin || '')
    })).filter(row => row.itemId);
    return {
      type, candidates,
      decision:decision ? {
        confident:decision.confident === true, ambiguous:decision.ambiguous === true,
        incompleteLibrary:decision.incompleteLibrary === true,
        missingEquipmentCount:Number(decision.missingEquipmentCount) || 0,
        threshold:Number(decision.threshold) || MATCH_THRESHOLD, gap:Number(decision.gap) || AMBIGUITY_GAP,
        calibratedGap:Number(decision.calibratedGap) || AMBIGUITY_GAP, confusionCount:Number(decision.confusionCount) || 0,
        calibrationAdjusted:decision.calibrationAdjusted === true
      } : null,
      comparison:comparison ? {
        engine:String(comparison.engine || 'SigLIP 2'), classificationMs:Number(comparison.classificationMs) || 0,
        queryVariantCount:Number(comparison.queryVariantCount) || 1, ttaExtraMs:Number(comparison.ttaExtraMs) || 0,
        excludedCandidateId:String(comparison.excludedCandidate?.item?.id || '')
      } : null
    };
  }
  function persistScanState(snapshot = null) {
    if (!draftStore || !photoFiles.length) return;
    try {
      const result = draftStore.setJSON(SCAN_STATE_DRAFT_KEY, {
        version:1, outlinePoints:outlinePoints.map(point => ({ x:Number(point.x), y:Number(point.y) })),
        snapshot, savedAt:new Date().toISOString()
      });
      if (!result?.persisted) status(els.message, 'The scan remains available while YourGym is open, but its draft could not be saved for the next launch.', true);
    } catch (error) { console.warn('YourGym could not persist the scan draft.', error); }
  }
  async function saveScanPhotoDraft(file) {
    if (!draftStore || !file) return;
    const sequence = ++scanDraftSequence;
    try {
      const result = await draftStore.saveBlob(SCAN_PHOTO_DRAFT_KEY, file, {
        fileName:file.name || 'yourgym-scan-photo', fileType:file.type || 'image/jpeg',
        lastModified:Number(file.lastModified) || 0, fileSize:Number(file.size) || 0
      });
      if (sequence !== scanDraftSequence || !photoFiles.length || photoFiles[0].file !== file) return;
      if (!result?.persisted) status(els.message, 'Your photo is usable now, but YourGym could not save it for the next launch. Check local storage space.', true);
      persistScanState(null);
    } catch (error) { console.warn('YourGym could not save the selected scan photo locally.', error); }
  }
  async function restoreScanDraft() {
    if (!draftStore || photoFiles.length) return;
    try {
      const [storedPhoto, storedState] = await Promise.all([
        draftStore.getBlob(SCAN_PHOTO_DRAFT_KEY), Promise.resolve(draftStore.getJSON(SCAN_STATE_DRAFT_KEY, null))
      ]);
      if (!storedPhoto?.blob || !storedState) return;
      const blob = storedPhoto.blob;
      const metadata = storedPhoto.metadata || {};
      if (!blob.size || blob.size > MAX_FILE_SIZE || !/^image\//i.test(blob.type || metadata.fileType || '')) return;
      const file = typeof File === 'function'
        ? new File([blob], metadata.fileName || 'yourgym-scan-photo', { type:metadata.fileType || blob.type || 'image/jpeg', lastModified:metadata.lastModified || Date.now() })
        : Object.assign(blob, { name:metadata.fileName || 'yourgym-scan-photo', lastModified:metadata.lastModified || Date.now() });
      setPhoto(file, { restoredState:storedState });
    } catch (error) { console.warn('YourGym could not restore the previous scan photo.', error); }
  }
  function restoreScanResult(snapshot) {
    if (!snapshot || !Array.isArray(snapshot.candidates)) return;
    const rows = snapshot.candidates.map(candidate => {
      const item = allEquipment().find(entry => entry.id === candidate.itemId);
      return item ? { item, score:Number(candidate.score) || 0, siglipScore:Number(candidate.siglipScore) || 0,
        clipScore:Number(candidate.clipScore) || 0, referencePhoto:String(candidate.referencePhoto || ''), referenceOrigin:String(candidate.referenceOrigin || '') } : null;
    }).filter(Boolean);
    if (!rows.length) return;
    const savedDecision = snapshot.decision || {};
    const best = rows[0];
    const decision = {
      ...savedDecision, best:savedDecision.confident ? best : (best.score >= (Number(savedDecision.threshold) || MATCH_THRESHOLD) ? best : null),
      closest:best, next:rows[1] || null, topCandidates:rows, reviewCandidates:rows,
      threshold:Number(savedDecision.threshold) || MATCH_THRESHOLD, gap:Number(savedDecision.gap) || AMBIGUITY_GAP
    };
    const excludedItem = allEquipment().find(entry => entry.id === snapshot.comparison?.excludedCandidateId);
    const comparison = {
      results:rows, engine:snapshot.comparison?.engine || 'SigLIP 2',
      classificationMs:Number(snapshot.comparison?.classificationMs) || 0,
      queryVariantCount:Number(snapshot.comparison?.queryVariantCount) || 1,
      ttaExtraMs:Number(snapshot.comparison?.ttaExtraMs) || 0,
      excludedCandidate:excludedItem ? { item:excludedItem } : null
    };
    if (snapshot.type === 'known' && decision.confident && decision.best) {
      showKnownResult(decision.best.item, decision.best.score, comparison, decision);
    } else {
      pendingUnknown = true;
      els.result.hidden = true;
      els.unknown.hidden = false;
      renderSiglipSuggestions(decision, comparison.engine, comparison.excludedCandidate, comparison.classificationMs);
      if (decision.incompleteLibrary) status(els.message, `The saved scan used an incomplete library: ${decision.missingEquipmentCount || 0} selected machine categories were unavailable. Please review the suggestions manually.`, true);
      else status(els.message, 'Previous scan restored. Review the suggestions and confirm or correct the machine.');
    }
  }

  function setPhoto(file, options = {}) {
    if (!file) return;
    const validation = scannerCore.validatePhotoMeta(file, 0);
    if (!validation.valid) {
      const messages = { 'missing-file':'Choose an image file first.', 'photo-limit':'One photo is supported per scan. Replace the current photo to try another image.', 'invalid-image-type':'Choose a valid image file (JPG, PNG, WebP, or another browser-supported image).', 'invalid-size':'The image file size could not be read. Choose another photo.', 'file-too-large':'That image is larger than 8 MB. Choose a smaller photo.' };
      status(els.message, messages[validation.reason] || 'That photo cannot be used. Choose another image.', true);
      return;
    }
    photoFiles.forEach(entry => URL.revokeObjectURL(entry.url));
    photoFiles = [];
    photo = null;
    pendingUnknown = false;
    els.result.hidden = true;
    els.unknown.hidden = true;
    clearOutline();
    const nextURL = URL.createObjectURL(file);
    const photoEntry = { file, url:nextURL };
    photoFiles.push(photoEntry);
    if (!options.restoredState) void saveScanPhotoDraft(file);
    if (!photo) photo = file;
    const checkImage = new Image();
    checkImage.onload = () => {
      if (!photoFiles.includes(photoEntry)) { URL.revokeObjectURL(nextURL); return; }
      stopCamera(false);
      els.image.src = nextURL;
      els.image.hidden = false;
      els.video.hidden = true;
      els.preview.classList.add('has-preview');
      updatePhotoStrip();
      redrawOutline();
      status(els.message, options.restoredState ? 'Previous scan photo restored from this computer.' : 'Photo ready. Highlight the equipment in the full-screen view.');
      void checkPhotoQuality(nextURL);
      if (options.restoredState) {
        const points = Array.isArray(options.restoredState.outlinePoints) ? options.restoredState.outlinePoints : [];
        outlinePoints = points.filter(point => Number.isFinite(point?.x) && Number.isFinite(point?.y) && point.x >= 0 && point.x <= 1 && point.y >= 0 && point.y <= 1).slice(0, 200);
        redrawOutline();
        restoreScanResult(options.restoredState.snapshot);
        if (!options.restoredState.snapshot) openSelectionModal();
      } else {
        openSelectionModal();
        persistScanState(null);
      }
      renderScanControls();
    };
    checkImage.onerror = () => {
      URL.revokeObjectURL(nextURL);
      photoFiles = photoFiles.filter(entry => entry !== photoEntry);
      if (photo === file) photo = photoFiles[0]?.file || null;
      if (!options.restoredState) void draftStore?.removeBlob(SCAN_PHOTO_DRAFT_KEY);
      updatePhotoStrip();
      renderScanControls();
      status(els.message, 'The selected image could not be opened. Try another image file.', true);
    };
    checkImage.src = nextURL;
  }
  function updatePhotoStrip() {
    if (!els.photoThumbnails) return;
    els.photoThumbnails.innerHTML = photoFiles.map(({ file, url }, index) => `<span class="scan-photo-thumb"><img src="${url}" alt="Photo ${index + 1}: ${escapeHTML(file.name || 'camera capture')}"><small>${index + 1}</small></span>`).join('');
  }
  function clearPhoto(clearInput = true) {
    scanDraftSequence++;
    void draftStore?.removeBlob(SCAN_PHOTO_DRAFT_KEY);
    draftStore?.removeJSON(SCAN_STATE_DRAFT_KEY);
    closeSelectionModal();
    stopCamera(false);
    photoFiles.forEach(({ url }) => URL.revokeObjectURL(url));
    photoFiles = [];
    photo = null;
    lastBestScore = null;
    clearOutline();
    if (els.image) { els.image.removeAttribute('src'); els.image.hidden = true; }
    if (els.video) els.video.hidden = true;
    if (els.preview) els.preview.classList.remove('has-preview');
    if (els.photoThumbnails) els.photoThumbnails.innerHTML = '';
    if (clearInput) input.value = '';
    renderScanControls();
    redrawOutline();
  }
  async function startCamera() {
    if (cameraOpening || stream) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      status(els.cameraStatus, 'Camera is unavailable in this browser or page context. Upload a photo to continue.', true);
      return;
    }
    stopCamera(false);
    const requestId = ++cameraRequestId;
    cameraOpening = true;
    if (els.cameraStart) els.cameraStart.disabled = true;
    status(els.cameraStatus, 'Waiting for camera permission…');
    try {
      const acquiredStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
      if (requestId !== cameraRequestId) { acquiredStream.getTracks().forEach(track => track.stop()); return; }
      cameraOpening = false;
      stream = acquiredStream;
      els.video.srcObject = stream;
      els.video.hidden = false;
      els.image.hidden = true;
      els.preview.classList.add('has-preview');
      redrawOutline();
      await els.video.play();
      if (requestId !== cameraRequestId) return;
      if (els.cameraStart) els.cameraStart.disabled = true;
      els.cameraStop.disabled = false;
      els.cameraCapture.disabled = false;
      status(els.cameraStatus, 'Camera is ready. Capture a still image when the equipment is in view.');
    } catch (error) {
      if (requestId !== cameraRequestId) return;
      cameraOpening = false;
      stopCamera(false);
      const denied = error?.name === 'NotAllowedError' || error?.name === 'SecurityError';
      const unavailable = error?.name === 'NotFoundError' || error?.name === 'DevicesNotFoundError';
      status(els.cameraStatus, denied ? 'Camera permission was denied or blocked. Allow camera access in your browser, or upload a photo.' : unavailable ? 'No camera was found on this device. Upload a photo instead.' : 'Could not start the camera. Check browser permission/device access or upload a photo.', true);
    }
  }
  function stopCamera(updateStatus = true) {
    cameraRequestId++;
    cameraOpening = false;
    if (stream) stream.getTracks().forEach(track => track.stop());
    stream = null;
    if (els.cameraStart) els.cameraStart.disabled = false;
    if (els.video) { els.video.pause(); els.video.srcObject = null; els.video.hidden = true; }
    const latestPhoto = photoFiles[photoFiles.length - 1];
    if (els.image && latestPhoto) els.image.src = latestPhoto.url;
    if (els.image) els.image.hidden = !latestPhoto;
    if (els.preview) els.preview.classList.toggle('has-preview', !!latestPhoto);
    redrawOutline();
    if (els.cameraStop) els.cameraStop.disabled = true;
    if (els.cameraCapture) els.cameraCapture.disabled = true;
    if (updateStatus && els.cameraStatus) status(els.cameraStatus, 'Camera stopped. Upload a photo or start the camera again.');
  }
  function capturePhoto() {
    if (!stream || !els.video.videoWidth || !els.video.videoHeight) {
      status(els.cameraStatus, 'The camera is not ready yet. Wait for the preview or upload a photo.', true);
      return;
    }
    try {
      const canvas = document.createElement('canvas');
      canvas.width = els.video.videoWidth;
      canvas.height = els.video.videoHeight;
      canvas.getContext('2d').drawImage(els.video, 0, 0);
      canvas.toBlob(blob => {
        if (!blob) { status(els.message, 'Could not capture a camera photo. Please try again or upload an image.', true); return; }
        try {
          const fileName = `yourgym-capture-${Date.now()}.jpg`;
          const captured = typeof File === 'function' ? new File([blob], fileName, { type: blob.type || 'image/jpeg' }) : Object.assign(blob, { name: fileName });
          setPhoto(captured);
          status(els.cameraStatus, 'Photo captured. Highlight the equipment in the full-screen selection view.');
        } catch { status(els.message, 'Could not prepare the camera photo. Upload an image file instead.', true); }
      }, 'image/jpeg', 0.88);
    } catch {
      status(els.message, 'Camera capture failed. Upload an image file instead.', true);
    }
  }
  function saveHistory(record) {
    const next = [record, ...scans()].slice(0, MAX_HISTORY);
    set(HISTORY_KEY, next);
    renderHistory();
    renderScanControls();
  }

  function addConfirmedEquipment(item) {
    if (!item || typeof item.id !== 'string') throw new Error('The confirmed equipment record is invalid.');
    const current = get('yg_equipment', []);
    const inventory = Array.isArray(current) ? [...new Set(current.filter(id => typeof id === 'string'))] : [];
    if (!inventory.includes(item.id)) inventory.push(item.id);
    if (!Array.isArray(current) || current.length !== inventory.length || current.some((id, index) => id !== inventory[index])) {
      set('yg_equipment', inventory);
    }
  }
  const MATCH_THRESHOLD = scannerCore.MATCH_THRESHOLD;
  const AMBIGUITY_GAP = scannerCore.AMBIGUITY_GAP;
  let lastBestScore = null;
  async function findOllamaPhotoMatch(photoSources = photoFiles.map(entry => entry.url)) {
    const imageSource = Array.isArray(photoSources) ? photoSources[0] : photoSources;
    scannerDiagnostic('SCAN_PIPELINE_STARTED', { photoCount:Array.isArray(photoSources)?photoSources.length:(photoSources?1:0), selectedFileBytes:Number(photoFiles[0]?.file?.size)||0, selectedFileType:String(photoFiles[0]?.file?.type||''), primaryModel:'embeddinggemma-2:740m', verifierModel:'qwen3.5:9b' });
    if (!imageSource) throw new Error('YourGym could not prepare the machine photo. Please upload it again.');
    await syncEquipmentCatalogue({ forceRefresh:true });
    scannerDiagnostic('SCAN_CATALOG_CHECK', { sheetBacked:supabaseCatalogStatus?.sheetBacked===true, sheetLive:supabaseCatalogStatus?.sheetLive===true, sheetTab:supabaseCatalogStatus?.sheetTab||'', sheetSource:supabaseCatalogStatus?.sheetSource||'', machineCount:allEquipment().length, referencePhotoCount:Number(supabaseCatalogStatus?.referencePhotoCount)||0, sheetError:supabaseCatalogStatus?.sheetError||'' });
    if (supabaseCatalogStatus?.sheetBacked !== true) {
      const detail=String(supabaseCatalogStatus?.sheetError||'The latest Google Sheet equipment data was not loaded.');
      scannerDiagnostic('SCAN_STOPPED_SHEET_UNAVAILABLE',{error:detail});
      throw new Error(`YourGym could not connect to the Google Sheet (${detail}). Reconnect the Sheet and try scanning again.`);
    }
    const catalog=allEquipment();
    if(!catalog.length) throw new Error('The Google Sheet connected, but its equipment catalogue is empty. Check the SigLIP Data tab and reload YourGym.');
    const chosenIds=window.YGGymEquipment?.getSelectedIds(catalog)||[];
    const selectedIds=chosenIds.length?chosenIds:catalog.map(item=>item.id);
    const selectedSet=new Set(selectedIds);
    const selectedRows=catalog.filter(item=>selectedSet.has(item.id));
    const sheetReferencePhotos=selectedRows.reduce((sum,item)=>sum+(Array.isArray(item.referenceImages)?item.referenceImages.length:0),0);
    scannerDiagnostic('SCAN_CANDIDATES_READY',{totalCatalogCount:catalog.length,selectedCandidateCount:selectedIds.length,candidateReferencePhotoCount:sheetReferencePhotos,sampleMachineNames:selectedRows.slice(0,12).map(item=>item.name)});
    const gemma=window.YGGemmaImageSearch;
    if(!gemma||typeof gemma.classifyEquipment!=='function'){
      scannerDiagnostic('SCAN_STOPPED_GEMMA_ADAPTER_MISSING',{available:!!gemma,classifyType:typeof gemma?.classifyEquipment});
      throw new Error('YourGym could not load the local EmbeddingGemma 2 image-search module. Close and reopen the app.');
    }
    const vision=window.YGOllamaVision;
    if(!vision||typeof vision.identifyEquipment!=='function') throw new Error('YourGym could not load the Qwen final-verification module. Close and reopen the app.');
    if(els.indexStatus){els.indexStatus.hidden=false;if(els.indexText)els.indexText.textContent='Gemma is checking the Google Sheet photo library…';if(els.indexDetail)els.indexDetail.textContent='EmbeddingGemma 2 compares your photo with the real reference pictures. Qwen3.5 9B then checks Gemma’s strongest candidates.';if(els.indexProgress)els.indexProgress.value=2;}

    const startedAt=typeof performance!=='undefined'?performance.now():Date.now();
    const databaseStartedAt=typeof performance!=='undefined'?performance.now():Date.now();
    const databaseRanking=await gemma.classifyEquipment(imageSource,catalog,updateIndexStatus,{allowedEquipmentIds:selectedIds});
    const retrievalRows=Array.isArray(databaseRanking)?databaseRanking:[];
    const indexedReferenceCount=Number(databaseRanking?.indexedReferenceCount)||0;
    const totalReferenceCount=Number(databaseRanking?.totalReferenceCount)||sheetReferencePhotos;
    const coveredCount=Number(databaseRanking?.coveredEquipmentCount)||new Set(retrievalRows.map(row=>row.item?.id)).size;
    const databaseRetrievalMs=Math.max(0,Math.round((typeof performance!=='undefined'?performance.now():Date.now())-databaseStartedAt));
    if(!retrievalRows.length){scannerDiagnostic('GEMMA_DATABASE_SEARCH_EMPTY',{indexedReferenceCount,totalReferenceCount,coveredEquipmentCount:coveredCount});throw new Error('EmbeddingGemma 2 could not find a visual match in the current Google Sheet photo library. Try a clearer photo showing the whole machine.');}
    scannerDiagnostic('GEMMA_DATABASE_VISUAL_SEARCH_COMPLETE',{totalCatalogCount:catalog.length,rankedCandidateCount:retrievalRows.length,indexedReferenceCount,totalReferenceCount,databaseRetrievalMs,topMatches:retrievalRows.slice(0,8).map((row,index)=>({id:row?.item?.id,name:row?.item?.name,rank:index+1,cosineSimilarity:Number(row?.score)||0,matchedPhotoCount:Number(row?.referenceCount)||0,referenceHost:(()=>{try{return new URL(row?.referencePhoto||'').hostname;}catch{return '';}})()}))});
    if(els.indexText)els.indexText.textContent='Qwen3.5 9B is checking Gemma’s best machine matches…';
    if(els.indexDetail)els.indexDetail.textContent=`Gemma searched ${indexedReferenceCount} cached Google Sheet photos across ${coveredCount} machine categories. Qwen will independently compare up to five actual Sheet photos.`;
    if(els.indexProgress)els.indexProgress.value=82;
    const identified=await vision.identifyEquipment({imageSource,catalog,allowedEquipmentIds:selectedIds,retrievalRows:retrievalRows.slice(0,5),databaseRetrievalMs,onProgress:updateIndexStatus});
    // The first pass embeds one dependable photo per category so recognition can
    // begin quickly. Index the remaining Sheet views only after Qwen has finished.
    if(typeof gemma.indexAdditionalReferences==='function'){
      scannerDiagnostic('GEMMA_EXTRA_REFERENCE_INDEX_QUEUED',{selectedEquipmentCount:selectedIds.length});
      setTimeout(()=>{
        gemma.indexAdditionalReferences(catalog,selectedIds,payload=>updateIndexStatus({...payload,backgroundInProgress:true}))
          .then(result=>scannerDiagnostic('GEMMA_EXTRA_REFERENCE_INDEX_BACKGROUND_FINISHED',result||{}))
          .catch(error=>scannerDiagnostic('GEMMA_EXTRA_REFERENCE_INDEX_BACKGROUND_FAILED',{error:String(error?.message||error)}));
      },1200);
    }
    scannerDiagnostic('SCAN_QWEN_IDENTIFICATION_RESULT',{engine:identified?.engine||'',candidateCount:identified?.candidateCount||0,databaseCandidateCount:identified?.databaseCandidateCount||0,referencePhotoCount:identified?.referencePhotoCount||0,comparedReferenceCount:identified?.comparedReferenceCount||0,qwenVerified:identified?.qwenVerified===true,qwenOverrideGemma:identified?.qwenOverrideGemma===true,gemmaTopMatch:identified?.gemmaTopMatch||retrievalRows[0]?.item?.name||'',qwenTopMatch:identified?.qwenTopMatch||'',indexedReferenceCount,totalReferenceCount,databaseRetrievalMs,classificationMs:identified?.classificationMs||0,uncertain:identified?.uncertain===true,systemsAgree:identified?.systemsAgree===true,matches:(identified?.results||[]).slice(0,3).map(row=>({id:row?.item?.id,name:row?.item?.name,estimate:row?.score,reason:row?.qwenReason}))});
    const rows=(Array.isArray(identified.results)?identified.results:[]).filter(row=>row?.item&&selectedIds.includes(row.item.id));
    if(!rows.length)throw new Error('Gemma found no usable machine candidates. Check the Google Sheet reference pictures and try again.');
    const elapsed=Math.max(0,Math.round((typeof performance!=='undefined'?performance.now():Date.now())-startedAt));
    if(els.indexText)els.indexText.textContent='Local equipment analysis complete.';
    if(els.indexDetail)els.indexDetail.textContent=identified.qwenOverrideGemma?`Qwen independently selected ${identified.qwenTopMatch} instead of Gemma’s first choice (${identified.gemmaTopMatch}).`:identified.qwenVerified?`Gemma and Qwen completed their visual search and verification.`:`Gemma’s ranked suggestions are ready for manual review.`;
    if(els.indexProgress)els.indexProgress.value=100;
    return {results:rows,excludedCandidate:null,featuresByPhoto:[],usableReferenceCount:rows.length,indexedReferenceCount,engine:identified.engine||'EmbeddingGemma 2 + Qwen3.5 9B',classificationMs:identified.classificationMs||elapsed,queryVariantCount:1,ttaExtraMs:0,ttaPreparationMs:0,ttaEmbeddingMs:0,queryEmbeddingTimesMs:[],evidence:identified.evidence||'',uncertain:identified.uncertain===true,stats:{equipmentCount:selectedIds.length,candidateCount:identified.candidateCount||selectedIds.length},qwenOverrideGemma:identified.qwenOverrideGemma===true,gemmaTopMatch:identified.gemmaTopMatch||''};
  }
  async function findPhotoMatch(photoSources = photoFiles.map(entry => entry.url)) {
    if (window.yourgymDesktop?.isElectron === true) return findOllamaPhotoMatch(photoSources);
    return findSiglipPhotoMatch(photoSources);
  }


  async function findSiglipPhotoMatch(photoSources = photoFiles.map(entry => entry.url)) {
    const catalog = allEquipment();
    if (!catalog.length) throw new Error('empty-equipment-catalog');
    const matcher = window.YGSiglip2Vision;
    if (!matcher || typeof matcher.classifyEquipment !== 'function') throw new Error('siglip2-matcher-unavailable');
    if (els.processingText) els.processingText.textContent = 'Thinking';
    const selectedIds = window.YGGymEquipment?.getSelectedIds(catalog) || catalog.map(item => item.id);
    if (!selectedIds.length) throw new Error('No machines are selected in My gym’s equipment. Choose your machines in Settings first.');
    let stats;
    if (typeof matcher.waitForScanCoverage === 'function') {
      stats = await matcher.waitForScanCoverage(payload => {
        const total = selectedIds.length;
        const ready = Number(payload?.coveredEquipmentCount) || 0;
        const required = Number(payload?.requiredEquipmentCount) || Math.max(1, Math.ceil(total * 0.9));
        updateIndexStatus(payload || {});
        if (els.indexText && total) els.indexText.textContent = payload?.message || `Preparing ${ready} of ${total} selected machines. Scan starts at ${required} ready machines.`;
      }, selectedIds, 0.9);
    } else if (typeof matcher.waitForIndexCompletion === 'function') {
      stats = await matcher.waitForIndexCompletion(updateIndexStatus, selectedIds);
    } else {
      stats = await matcher.initializeIndex?.(updateIndexStatus, selectedIds);
    }
    let actualStats = stats || await matcher.databaseStats?.() || {};
    let acceptedPartial = false;
    if (stats?.warning === true) {
      const continueNow = window.confirm(`${stats.message}

Continue now with suggestions only? Select Cancel to wait for the remaining references to finish indexing.`);
      if (continueNow) {
        acceptedPartial = true;
      } else if (typeof matcher.waitForIndexCompletion === 'function') {
        // Cancel on the first prompt means wait, not abandon the scan. The user
        // receives a second choice only if indexing ends below the required gate.
        await matcher.waitForIndexCompletion(updateIndexStatus, selectedIds);
        stats = typeof matcher.waitForScanCoverage === 'function'
          ? await matcher.waitForScanCoverage(updateIndexStatus, selectedIds, 0.9)
          : await matcher.databaseStats?.() || stats;
        actualStats = stats || actualStats;
        if (stats?.warning === true) {
          acceptedPartial = window.confirm(`${stats.message}

Indexing has finished below the 90% minimum. Continue with suggestions only?`);
        }
      } else {
        return { cancelled:true, warning:stats.message, results:[], stats:actualStats };
      }
    }
    const coverageChoice = scannerCore.resolvePartialCoverageChoice?.(stats || {}, acceptedPartial) || {
      cancelled:stats?.warning === true && !acceptedPartial,
      suggestionsOnly:stats?.warning === true && acceptedPartial,
      confidentIdentificationAllowed:stats?.warning !== true
    };
    if (coverageChoice.cancelled) return { cancelled:true, warning:stats.message, results:[], stats:actualStats };
    const results = await matcher.classifyEquipment(photoSources, catalog, updateIndexStatus, { allowedEquipmentIds:selectedIds, ttaPreparationMs:Number(photoSources?.preparationMs) || 0 });
    if ((coverageChoice.suggestionsOnly || stats?.suggestionsOnly === true || stats?.incompleteLibrary === true) && results) {
      results.incompleteLibrary = true;
      results.enabledEquipmentCount = Number(stats.enabledEquipmentCount) || selectedIds.length;
      results.coveredEquipmentCount = Number(stats.coveredEquipmentCount) || 0;
      results.missingEquipmentCount = Math.max(Number(results.missingEquipmentCount) || 0, Number(stats.missingEquipmentCount) || (selectedIds.length - results.coveredEquipmentCount));
    }
    const currentStats = await matcher.databaseStats?.() || actualStats;
    return {
      results:Array.isArray(results) ? results : [], excludedCandidate:results?.excludedCandidate || null,
      featuresByPhoto:[], usableReferenceCount:Number(results?.usableReferenceCount) || Number(currentStats?.indexedCount) || 0,
      indexedReferenceCount:Number(currentStats?.indexedCount) || Number(stats?.indexedCount) || 0,
      engine:Array.isArray(results?.models) && results.models.length > 1 ? 'SigLIP 2 + CLIP' : 'SigLIP 2',
      classificationMs:Number(results?.classificationMs) || 0, queryVariantCount:Number(results?.queryVariantCount) || photoSources.length,
      ttaExtraMs:Number(results?.ttaExtraMs) || 0, ttaPreparationMs:Number(results?.ttaPreparationMs) || 0, ttaEmbeddingMs:Number(results?.ttaEmbeddingMs) || 0, queryEmbeddingTimesMs:results?.queryEmbeddingTimesMs || [], stats:currentStats
    };
  }


  function renderCandidateCards(rows, engine = 'SigLIP 2', topMatchId = '') {
    const candidates = (Array.isArray(rows) ? rows : []).slice(0, 3);
    if (!candidates.length) return '';
    return `<div class="scan-match-top-candidates"><strong>Top equipment matches · ${escapeHTML(engine)}</strong>${candidates.map((row, index) => {
      const photoUrl = /^(?:https:\/\/|blob:|data:image\/)/i.test(String(row.referencePhoto || '')) ? row.referencePhoto : '';
      const action = index === 0 && row.item.id === topMatchId ? `data-confirm-match="${escapeHTML(row.item.id)}"` : `data-correct-match="${escapeHTML(row.item.id)}"`;
      const score = Math.max(0, Math.min(100, Math.round(Number(row.score) * 100)));
      const image = photoUrl ? `<span class="scan-candidate-image is-loading"><img src="${escapeHTML(photoUrl)}" alt="Reference photo for ${escapeHTML(row.item.name)}" loading="lazy" decoding="async"></span>` : '<span class="scan-candidate-image is-empty"><span class="scan-candidate-no-photo">Your saved example</span></span>';
      const scoreLabel = String(engine).includes('Qwen3.5 9B') ? `${score}/100 combined database + AI rank` : `${score}/100 visual similarity${row.referenceOrigin === 'user-confirmed-local' ? ' · includes your correction photo' : ''}`;
      const reason = String(row.qwenReason || '').trim();
      return `<button class="scan-match-top-candidate" type="button" ${action}>${image}<strong>${escapeHTML(row.item.name)}</strong><small>${scoreLabel}</small>${reason && String(engine).includes('Qwen3.5 9B') ? `<small>${escapeHTML(reason)}</small>` : ''}<span class="confidence-track" aria-hidden="true"><span style="width:${score}%"></span></span><small>${index === 0 && row.item.id === topMatchId ? 'Confirm this machine' : 'Choose this machine'}</small></button>`;
    }).join('')}</div>`;
  }
  function wireCandidatePhotos(container) {
    container?.querySelectorAll?.('.scan-candidate-image img').forEach(img => {
      const frame = img.parentElement;
      img.addEventListener('load', () => frame?.classList.remove('is-loading'), { once:true, signal:pageAbortController.signal });
      img.addEventListener('error', () => {
        if (!frame) return;
        frame.classList.remove('is-loading');
        frame.classList.add('is-empty');
        frame.innerHTML = '<span class=\"scan-candidate-no-photo\">Machine-only photo unavailable</span>';
      }, { once:true, signal:pageAbortController.signal });
    });
  }

  function showKnownResult(item, score, comparison = {}, decision = null) {
    pendingUnknown = false;
    els.unknown.hidden = true;
    els.result.hidden = false;
    const confident = decision ? decision.confident : false;
    const isQwen = String(comparison.engine || '').includes('Qwen3.5 9B');
    const label = confident ? (isQwen ? 'STRONG DATABASE + AI MATCH · PLEASE CONFIRM' : 'BEST VISUAL MATCH · PLEASE CONFIRM') : 'MANUAL REVIEW REQUIRED';
    const excluded = comparison.excludedCandidate ? `<p class="scan-excluded-note">This also resembles ${escapeHTML(comparison.excludedCandidate.item.name)}, which is not in your gym list. You can add it in Settings.</p>` : '';
    const candidates = renderCandidateCards(comparison.results, comparison.engine || 'SigLIP 2', item.id);
    const timing = comparison.classificationMs ? `<p class="scan-match-meta">${comparison.classificationMs} ms total · ${comparison.queryVariantCount || 1} photo views checked · ${comparison.ttaExtraMs || 0} ms extra for sharpened/mirrored views · ${escapeHTML(comparison.engine || 'SigLIP 2')}</p>` : ''; 
    const scoreDescription = isQwen
      ? `Combined score from full-library photo ranking and Qwen3.5 9B re-ranking: ${Math.round(score * 100)}/100. This is not a measured probability.`
      : `Combined visual similarity: ${Math.round(score * 100)}/100. This is a model score, not a probability.`;
    const evidence = isQwen && comparison.evidence ? `<p class="scan-match-meta">Visible clues: ${escapeHTML(comparison.evidence)}</p>` : '';
    els.result.innerHTML = `<div class="scan-result-header"><span class="mini-icon ${confident ? 'mint' : 'orange'}" aria-hidden="true">⌖</span><div><span class="eyebrow">${label}</span><h2>${escapeHTML(item.name)}</h2></div></div><p>${escapeHTML(item.description || 'No canonical description is available for this equipment.')}</p><p class="scan-match-meta">${escapeHTML(item.bodyArea || 'Category unavailable')} · ${escapeHTML(item.equipmentType || 'Equipment')}</p><p class="scan-match-meta">${scoreDescription}</p>${evidence}${timing}${excluded}${candidates}<label class="scan-reference-consent"><input type="checkbox" data-save-reference> Also save a copy to your private Supabase reference library. Optional; it is not shared publicly.</label><div class="scan-match-actions"><span>Is this the right item?</span><button class="button button-dark" type="button" data-confirm-match="${escapeHTML(item.id)}">Yes, confirm</button><button class="button button-outline" type="button" data-open-correction>Wrong machine?</button></div><a class="button button-outline" href="equipment-detail.html?id=${encodeURIComponent(item.id)}">Open equipment details <span aria-hidden="true">↗</span></a>`;
    wireCandidatePhotos(els.result);
    status(els.message, '');
  }
  function renderSiglipSuggestions(decision, engine = 'SigLIP 2', excludedCandidate = null, classificationMs = 0) {
    if (!els.matchSuggestions) return;
    const options = Array.isArray(decision?.topCandidates) ? decision.topCandidates : Array.isArray(decision?.reviewCandidates) ? decision.reviewCandidates : [];
    const excluded = excludedCandidate ? `<p class="scan-excluded-note">Your closest overall match may be ${escapeHTML(excludedCandidate.item.name)}, which is not in your gym list.</p>` : '';
    if (!options.length) { els.matchSuggestions.innerHTML = ''; els.matchSuggestions.hidden = true; return; }
    const title = decision?.confident ? 'Top 3 equipment matches' : 'I’m not sure. Is it one of these?';
    const timing = classificationMs ? `<small class="field-hint">${classificationMs} ms · ${decision?.topCandidates?.length || options.length} candidates shown</small>` : '';
    els.matchSuggestions.innerHTML = `<strong>${title}</strong>${timing}${excluded}${renderCandidateCards(options, engine)}`;
    wireCandidatePhotos(els.matchSuggestions);
    els.matchSuggestions.hidden = false;
  }


  async function confirmMatch(itemId) {
    const item = allEquipment().find(record => record.id === itemId);
    if (!item || !photoFiles.length) return;
    try {
      const source = lastScanSources[0] || photoFiles[0].url;
      const saveAsReference = !!els.result.querySelector('[data-save-reference]')?.checked;
      const thumbnail = saveAsReference ? await makeReviewThumbnail(photoFiles[0].file, source) : null;
      addConfirmedEquipment(item);
      let referenceSaved = false;
      if (saveAsReference && thumbnail) {
        try {
          await window.YGSupabaseVision.savePrivateReference(item.id, thumbnail);
          referenceSaved = true;
        } catch (error) {
          console.warn('YourGym saved the equipment selection but could not upload this photo to the private Supabase reference library.', error);
        }
      }
      saveHistory({ id:`scan-${Date.now()}`, date:new Date().toISOString(), name:item.name, equipmentId:item.id, category:item.bodyArea || '', score:lastBestScore === null ? undefined : Math.round(lastBestScore * 100) });
      populateChoices();
      els.result.innerHTML = `<div class="scan-result-header"><span class="mini-icon mint" aria-hidden="true">✓</span><div><h2>${escapeHTML(item.name)}</h2></div></div><a class="button button-outline" href="equipment.html">Open My Equipment <span aria-hidden="true">↗</span></a>`;
      // Once the member confirms the identified equipment, clear the selected
      // photo automatically while keeping the result card and history record.
      status(els.message, '');
      clearPhoto();
    } catch (error) {
      console.error('YourGym could not save the confirmed equipment:', error);
      status(els.message, 'Your equipment could not be saved. Check local storage and try again.', true);
    }
  }

  function correctMatch(itemId = '', saveImmediately = false) {
    const item = itemId ? allEquipment().find(record => record.id === itemId) : null;
    if (itemId && !item) return;
    pendingUnknown = true;
    els.result.hidden = true;
    els.unknown.hidden = false;
    if (els.matchSuggestions) { els.matchSuggestions.innerHTML = ''; els.matchSuggestions.hidden = true; }
    if (els.correction) els.correction.value = item?.id || '';
    if (els.category) els.category.value = item?.bodyArea || '';
    status(els.message, '');
    els.correction?.focus();
    if (saveImmediately && item) void submitUnknown({ preventDefault(){} });
  }
  async function beginScan() {
    if (processing) return;
    scannerDiagnostic('SCAN_BUTTON_PRESSED', { desktop:window.yourgymDesktop?.isElectron === true, photoCount:photoFiles.length, catalogCount:allEquipment().length });
    if (pendingUnknown) { status(els.message, 'Save your equipment choice or clear the photo before starting another scan.', true); return; }
    if (photoFiles.length !== 1) { status(els.message, 'Add one photo to scan. A single image is all that is required.', true); return; }
    const equipment = allEquipment();
    if (!equipment.length) { status(els.message, 'The equipment catalog is not available. Reload the app or open the equipment library.', true); return; }
    stopCamera(false);
    processing = true;
    setProcessingControls(true);
    els.result.hidden = true;
    els.unknown.hidden = true;
    els.processing.hidden = false;
    els.scan.disabled = true;
    status(els.message, '');
    if (els.processingText) els.processingText.textContent = 'Thinking';
    try {
      lastScanSources = await buildScanSources();
      const comparison = await findPhotoMatch(lastScanSources);
      if (comparison.cancelled) {
        processing = false;
        setProcessingControls(false);
        els.processing.hidden = true;
        status(els.message, 'Scan cancelled. The photo library is still incomplete. You can finish indexing or choose to scan anyway next time.', true);
        return;
      }
      const results = comparison.results;
      const config = window.YGSiglip2Vision?.recognitionConfig || {};
      const confusion = window.YGScannerLearning?.getCalibration?.() || [];
      const appliedCalibration = window.YGScannerLearning?.getThresholdCalibration?.() || null;
      const libraryStatus = {
        incompleteLibrary:results.incompleteLibrary === true,
        missingEquipmentCount:Number(results.missingEquipmentCount) || 0,
        enabledEquipmentCount:Number(results.enabledEquipmentCount) || 0,
        coveredEquipmentCount:Number(results.coveredEquipmentCount) || 0
      };
      const isQwen = String(comparison.engine || '').includes('Qwen3.5 9B');
      const rawDecision = isQwen
        ? scannerCore.evaluateMatches(results, 0.82, 0.15, [], config, libraryStatus)
        : (scannerCore.evaluateWithCalibration
          ? scannerCore.evaluateWithCalibration(results, config, appliedCalibration, confusion, libraryStatus)
          : scannerCore.evaluateMatches(results, MATCH_THRESHOLD, AMBIGUITY_GAP, confusion, config, libraryStatus));
      // A model-requested review must never be auto-confirmed, even if it
      // produced a high self-reported confidence score.
      const decision = isQwen && comparison.uncertain ? { ...rawDecision, confident:false, ambiguous:true } : rawDecision;
      lastBestScore = decision.best?.score ?? null;
      processing = false;
      setProcessingControls(false);
      if (decision.confident) {
        showKnownResult(decision.best.item, decision.best.score, comparison, decision);
        persistScanState(serializeScanSnapshot('known', decision, comparison));
      } else {
        pendingUnknown = true;
        els.unknown.hidden = false;
        els.result.hidden = true;
        renderSiglipSuggestions(decision, comparison.engine, comparison.excludedCandidate, comparison.classificationMs);
        persistScanState(serializeScanSnapshot('unknown', decision, comparison));
        if (!comparison.usableReferenceCount) {
          status(els.message, 'The shared equipment library does not have enough usable reference photos for this scan yet.', true);
        } else if (!decision.best) {
          const closestScore = decision.closest ? Math.round(decision.closest.score * 100) : null;
          const scoreDetail = closestScore === null ? '' : (isQwen
            ? ` Qwen's highest model estimate was ${closestScore}/100, below the ${Math.round(decision.threshold * 100)}/100 automatic-match gate.`
            : ` The closest photo comparison scored ${closestScore}/100, below the ${Math.round(decision.threshold * 100)}/100 combined visual-score minimum.`);
          status(els.message, `No confident equipment match was found.${scoreDetail} YourGym will not guess. Choose the equipment manually only if you recognize it.`, true);
        } else if (decision.incompleteLibrary) {
          const missing = Number(decision.missingEquipmentCount) || 0;
          status(els.message, `The equipment library is incomplete: ${missing} selected machine ${missing === 1 ? 'category is' : 'categories are'} not ready. YourGym will not call this a confident match because the correct machine may be missing. Finish indexing or choose from the available suggestions manually.`, true);
        } else if (decision.ambiguous) {
          status(els.message, 'I’m not sure. The top candidates are close, so please choose the correct machine from the three suggestions.', true);
        } else {
          status(els.message, 'No confident equipment match was found. Please choose the equipment manually only if you recognize it.', true);
        }
        els.category?.focus();
      }
    } catch (error) {
      console.error('YourGym visual equipment matching failed:', error);
      processing = false;
      setProcessingControls(false);
      pendingUnknown = true;
      els.result.hidden = true;
      els.unknown.hidden = false;
      renderSiglipSuggestions(null);
      const fallback = scannerCore.resolveManualFallback?.(error, allEquipment());
      populateChoices();
      const reason = String(error?.message || error || 'Unknown scanner error');
      const manualHint = fallback?.manualAvailable
        ? 'You can still search the loaded equipment list and choose a machine manually.'
        : 'The equipment catalogue is unavailable. Reconnect the Google Sheet and reload YourGym.';
      const detail = `Automatic equipment identification failed: ${reason} ${manualHint}`;
      scannerDiagnostic('SCAN_FAILED', { error:error?.stack || reason, manualAvailable:fallback?.manualAvailable === true, sheetBacked:supabaseCatalogStatus?.sheetBacked === true, sheetLive:supabaseCatalogStatus?.sheetLive === true, sheetTab:supabaseCatalogStatus?.sheetTab || '', sheetError:supabaseCatalogStatus?.sheetError || '' });
      status(els.message, detail, true);
      els.category?.focus();
    } finally {
      els.processing.hidden = true;
      if (window.yourgymDesktop?.isElectron === true && els.indexStatus) els.indexStatus.hidden = true;
      if (pageDestroyed) cleanupDestroyedScanPage();
      else renderScanControls();
    }
  }

  function makeReviewThumbnail(file, sourceOverride = '') {
    return new Promise((resolve, reject) => {
      const source = new Image();
      const url = sourceOverride || URL.createObjectURL(file);
      const shouldRevoke = !sourceOverride;
      source.onload = () => {
        try {
          const canvas = document.createElement('canvas');
          const scale = Math.min(1, 360 / Math.max(source.width, source.height));
          canvas.width = Math.max(1, Math.round(source.width * scale));
          canvas.height = Math.max(1, Math.round(source.height * scale));
          canvas.getContext('2d').drawImage(source, 0, 0, canvas.width, canvas.height);
          resolve(canvas.toDataURL('image/jpeg', 0.45));
        } catch (error) { reject(error); }
        finally { if (shouldRevoke) URL.revokeObjectURL(url); }
      };
      source.onerror = () => { if (shouldRevoke) URL.revokeObjectURL(url); reject(new Error('image-read-failed')); };
      source.src = url;
    });
  }
  async function submitUnknown(event) {
    event.preventDefault();
    if (!pendingUnknown || !photoFiles.length) { status(els.unknownMessage, 'The scan or photo is missing. Add a photo and compare again.', true); return; }
    const category = els.category.value;
    if (!category || !data?.bodyAreas?.includes(category)) { status(els.unknownMessage, 'Choose a valid body-area category before submitting.', true); els.category.focus(); return; }
    const correctedItem = allEquipment().find(item => item.id === els.correction?.value);
    const saveAsReference = !!els.unknown.querySelector('[data-save-reference]')?.checked;
    els.submitUnknown.disabled = true;
    status(els.unknownMessage, correctedItem ? 'Saving your equipment choice…' : 'Saving your scan record…');
    try {
      const thumbnail = saveAsReference ? await makeReviewThumbnail(photoFiles[0].file, lastScanSources[0] || photoFiles[0].url) : null;
      const thumbnails = thumbnail ? [thumbnail] : [];
      const submittedAt = new Date().toISOString();
      const record = { id: `review-${Date.now()}`, date: submittedAt, fileName: photo.name || 'Camera capture', category, status: correctedItem ? 'Confirmed equipment' : 'Unidentified equipment photo', equipmentId: correctedItem?.id || '', image: thumbnail || '', photoSavedAsReference:saveAsReference };
      const submissions = get(SUBMISSIONS_KEY, []);
      set(SUBMISSIONS_KEY, [record, ...(Array.isArray(submissions) ? submissions : [])].slice(0, MAX_SUBMISSIONS));
      let privateReferenceSaved = false;
      let privateReferenceError = '';
      let localCorrectionSaved = false;
      let localCorrectionError = '';
      if (correctedItem) {
        addConfirmedEquipment(correctedItem);
        if (window.yourgymDesktop?.isElectron !== true) {
          try {
            const source = lastScanSources[0] || photoFiles[0].url;
            await window.YGSiglip2Vision.saveLocalCorrectionPhoto(correctedItem.id, source, { note:'Member corrected scanner result' });
            localCorrectionSaved = true;
          } catch (error) { localCorrectionError = String(error?.message || error); console.warn('YourGym could not save this local learning photo.', error); }
        }
        if (saveAsReference && thumbnails.length) {
          try {
            await window.YGSupabaseVision.savePrivateReference(correctedItem.id, thumbnails[0]);
            privateReferenceSaved = true;
          } catch (error) {
            privateReferenceError = String(error?.message || 'Sign in to YourGym and check your Supabase setup.');
            console.warn('YourGym saved the confirmed equipment but could not upload its private cloud reference.', error);
          }
        }
      }
      saveHistory({ id: `scan-${Date.now()}`, date: submittedAt, name: correctedItem?.name || `Unknown equipment · ${category}`, equipmentId:correctedItem?.id || '', category, reviewId: record.id });
      pendingUnknown = false;
      els.result.hidden = false;
      const localMessage = window.yourgymDesktop?.isElectron === true && correctedItem
        ? ' This correction is saved to scan history; the Qwen model does not retrain itself automatically.'
        : localCorrectionSaved ? ' The photo and its embedding were saved privately on this computer for future scans.' : correctedItem ? ` The local learning photo could not be saved: ${escapeHTML(localCorrectionError || 'local storage unavailable')}.` : '';
      const referenceMessage = localMessage + (privateReferenceSaved
        ? ' Your photo was also saved to your private Supabase reference library.'
        : saveAsReference && correctedItem
          ? ` The private reference photo was not uploaded: ${escapeHTML(privateReferenceError || 'Supabase upload unavailable')}.`
          : saveAsReference ? ' No equipment was selected, so the photo was not saved to Supabase.' : ' No Supabase copy was requested.');
      els.result.innerHTML = `<div class="scan-result-header"><span class="mini-icon ${correctedItem ? 'mint' : 'orange'}" aria-hidden="true">${correctedItem ? '✓' : '⌖'}</span><div><span class="eyebrow">${correctedItem ? 'CONFIRMED EQUIPMENT' : 'SCAN SAVED'}</span><h2>${correctedItem ? escapeHTML(correctedItem.name) : 'Scan record saved'}</h2></div></div><p>${correctedItem ? `Your choice, ${escapeHTML(correctedItem.name)}, has been saved to My Equipment and is available to the Workout Generator.` : `The scan record was saved under <strong>${escapeHTML(category)}</strong>, but no exact equipment was selected. You can try again with a clearer photo.`}${referenceMessage}</p><p class="scan-match-meta">1 photo · ${escapeHTML(record.status)}</p><a class="button button-outline" href="equipment.html">Browse equipment library <span aria-hidden="true">↗</span></a>`;
      els.unknown.hidden = true;
      status(els.unknownMessage, correctedItem ? 'Your equipment choice has been saved.' : 'Photo saved without an exact equipment match.');
      status(els.message, '');
      populateChoices();
      filterCorrectionChoices('');
      clearPhoto();
    } catch {
      status(els.unknownMessage, 'Could not save the scan record in local storage. Free some local storage space and try again.', true);
    } finally {
      els.submitUnknown.disabled = false;
      renderScanControls();
    }
  }
  els.openDiagnostics?.addEventListener('click', async () => {
    if (els.openDiagnostics) els.openDiagnostics.disabled = true;
    try {
      const result = await window.yourgymDesktop?.openScannerDiagnostics?.();
      if (!result?.ok) status(els.message, `Could not open scanner log: ${result?.error || 'Diagnostic log is unavailable.'}`, true);
      else status(els.message, 'Scanner diagnostic log opened. You can send that file so the scan failure can be identified.');
    } catch (error) { status(els.message, `Could not open scanner log: ${error?.message || error}`, true); }
    finally { if (els.openDiagnostics) els.openDiagnostics.disabled = false; }
  }, { signal:pageAbortController.signal });
  input.addEventListener('change', () => {
    const file = input.files?.[0];
    if (file) setPhoto(file);
    input.value = '';
  }, { signal:pageAbortController.signal });
  els.cameraStart?.addEventListener('click', startCamera, { signal:pageAbortController.signal });
  els.cameraStop?.addEventListener('click', () => stopCamera(), { signal:pageAbortController.signal });
  els.cameraCapture?.addEventListener('click', capturePhoto, { signal:pageAbortController.signal });
  const handleVisualCandidateClick = event => {
    const confirmButton = event.target.closest('[data-confirm-match]');
    const correctButton = event.target.closest('[data-correct-match]');
    const openCorrectionButton = event.target.closest('[data-open-correction]');
    if (confirmButton) confirmMatch(confirmButton.dataset.confirmMatch);
    else if (correctButton) correctMatch(correctButton.dataset.correctMatch, true);
    else if (openCorrectionButton) correctMatch('');
  };
  els.result?.addEventListener('click', handleVisualCandidateClick, { signal:pageAbortController.signal });
  els.matchSuggestions?.addEventListener('click', handleVisualCandidateClick, { signal:pageAbortController.signal });
  els.scan?.addEventListener('click', beginScan, { signal:pageAbortController.signal });
  els.clearPhoto?.addEventListener('click', () => {
    clearPhoto();
    els.result.hidden = true;
    els.unknown.hidden = true;
    pendingUnknown = false;
    status(els.message, 'Photo cleared. Add or capture an image to continue.');
  }, { signal:pageAbortController.signal });
  els.unknownForm?.addEventListener('submit', submitUnknown, { signal:pageAbortController.signal });
  els.correctionSearch?.addEventListener('input', () => filterCorrectionChoices(els.correctionSearch.value), { signal:pageAbortController.signal });
  els.correction?.addEventListener('change', () => {
    const item = allEquipment().find(record => record.id === els.correction.value);
    if (item && data?.bodyAreas?.includes(item.bodyArea)) els.category.value = item.bodyArea;
  }, { signal:pageAbortController.signal });
  els.clearHistory?.addEventListener('click', () => {
    if (!scans().length) { status(els.message, 'Scan history is already empty.'); return; }
    if (!window.confirm('Clear saved scan history from this browser?')) return;
    try { set(HISTORY_KEY, []); renderHistory(); renderScanControls(); status(els.message, 'Scan history cleared.'); }
    catch { status(els.message, 'Could not clear scan history in this browser.', true); }
  }, { signal:pageAbortController.signal });
  window.addEventListener('pagehide', () => {
    stopCamera(false);
    photoFiles.forEach(({ url }) => URL.revokeObjectURL(url));
  }, { signal:pageAbortController.signal });
  addOutlineControls();
  populateChoices();
  renderHistory();
  renderScanControls();
  window.YGPageControllers = window.YGPageControllers || Object.create(null);
  window.YGPageControllers.scan = {
    init() { renderScanControls(); redrawOutline(); },
    deactivate() {
      stopCamera(false);
      activeAbortController?.abort();
      activeAbortController = null;
      if (window.yourgymDesktop?.isElectron !== true) window.YGSiglip2Vision?.removeIndexProgressListener?.(updateIndexStatus);
    },
    activate() {
      activeAbortController?.abort();
      activeAbortController = new AbortController();
      const activeSignal = activeAbortController.signal;
      window.addEventListener('resize', redrawOutline, { signal:activeSignal });
      window.addEventListener('keydown', event => {
        if (event.key === 'Escape' && els.selectionModal && !els.selectionModal.hidden) closeSelectionModal();
      }, { signal:activeSignal });
      renderScanControls();
      redrawOutline();
      if (window.yourgymDesktop?.isElectron !== true) window.YGSiglip2Vision?.addIndexProgressListener?.(updateIndexStatus);
    },
    destroy() {
      pageDestroyed = true;
      stopCamera(false);
      activeAbortController?.abort();
      activeAbortController = null;
      if (selectionFrame) { cancelAnimationFrame(selectionFrame); selectionFrame = 0; }
      if (warmIndexHandle !== null) {
        try { if (warmIndexIsIdle && typeof window.cancelIdleCallback === 'function') window.cancelIdleCallback(warmIndexHandle); else window.clearTimeout(warmIndexHandle); } catch {}
        warmIndexHandle = null;
      }
      pageAbortController.abort();
      cleanupDestroyedScanPage();
    }
  };
  window.YGPages?.register?.('scan', window.YGPageControllers.scan);
  scannerDiagnostic('SCAN_PAGE_LOADED', { version:'1.8.25.27', electron:window.yourgymDesktop?.isElectron === true });
  void syncEquipmentCatalogue().finally(() => { void restoreScanDraft(); });
})();
