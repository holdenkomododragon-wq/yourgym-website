/*
 * Local Google Sheet image search powered by Ollama EmbeddingGemma 2.
 * Reference images and scan photos are encoded on-device and sent only to the
 * local Ollama service through the Electron preload bridge. Only embeddings
 * are cached in IndexedDB; raw reference images are not persisted by this file.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.YGGemmaImageSearch = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null), function () {
  'use strict';
  const MODEL_TAG = 'embeddinggemma-2:740m';
  const MODEL_VERSION = 'embeddinggemma2-image-768-v1';
  const DB_NAME = 'YourGymGemmaImageEmbeddingCache';
  const DB_VERSION = 1;
  const STORE_NAME = 'vectors';
  const MAX_SIDE = 240;
  const MAX_REFERENCES_PER_EQUIPMENT = 6;
  const MAX_EMBED_BATCH = 12;
  const MIN_CATEGORY_COVERAGE = 0.9;
  const FETCH_CONCURRENCY = 6;
  const MAX_REFERENCE_FAILURES_TO_LOG = 40;
  const listeners = new Set();
  const memoryCache = new Map();
  let indexPromise = null;
  let additionalIndexPromise = null;
  let modelCheckPromise = null;
  let latestStatus = { phase:'idle', progress:0, completed:0, total:0, indexedCount:0, failedCount:0, coveredEquipmentCount:0, readyForScanning:false };

  function cleanText(value, max = 180) {
    return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  }
  function diagnostic(event, details = {}) {
    try {
      const task = typeof window !== 'undefined' ? window.yourgymDesktop?.logScannerDiagnostic?.({ event, details }) : null;
      if (task?.catch) task.catch(() => {});
    } catch {}
  }
  function publish(progressCallback, payload) {
    latestStatus = { ...latestStatus, ...(payload || {}) };
    const snapshot = { ...latestStatus };
    try { progressCallback?.(snapshot); } catch {}
    for (const listener of listeners) { try { listener(snapshot); } catch {} }
  }
  function shortHash(value) {
    const text = String(value || '');
    let hash = 2166136261;
    for (let i = 0; i < text.length; i++) { hash ^= text.charCodeAt(i); hash = Math.imul(hash, 16777619); }
    return (hash >>> 0).toString(36);
  }
  function cacheKey(ref) {
    return `${MODEL_VERSION}|${String(ref.equipmentId)}|${shortHash(ref.url)}`;
  }
  function openDatabase() {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') { resolve(null); return; }
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME, { keyPath:'id' });
      };
      request.onsuccess = () => { request.result.onversionchange = () => request.result.close(); resolve(request.result); };
      request.onerror = () => reject(request.error || new Error('Could not open the local Gemma image cache.'));
    });
  }
  async function loadCachedVectors() {
    const db = await openDatabase();
    if (!db) return new Map(memoryCache);
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const request = tx.objectStore(STORE_NAME).getAll();
      request.onsuccess = () => {
        const rows = Array.isArray(request.result) ? request.result : [];
        const map = new Map();
        for (const row of rows) if (row?.id && Array.isArray(row.vector) && row.modelVersion === MODEL_VERSION) map.set(row.id, row);
        resolve(map);
      };
      request.onerror = () => reject(request.error || new Error('Could not read the local Gemma image cache.'));
    });
  }
  async function saveCachedVectors(rows) {
    const valid = (Array.isArray(rows) ? rows : []).filter(row => row?.id && Array.isArray(row.vector) && row.vector.length > 0);
    for (const row of valid) memoryCache.set(row.id, row);
    const db = await openDatabase();
    if (!db || !valid.length) return;
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      for (const row of valid) store.put(row);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Could not save Gemma image embeddings.'));
      tx.onabort = () => reject(tx.error || new Error('Gemma image embedding cache write was aborted.'));
    });
  }
  function getReferenceRows(catalog, allowedEquipmentIds) {
    const allowed = new Set((Array.isArray(allowedEquipmentIds) ? allowedEquipmentIds : []).map(String));
    const rows = [];
    for (const item of Array.isArray(catalog) ? catalog : []) {
      const equipmentId = String(item?.id || '').trim();
      if (!equipmentId || !item?.name || (allowed.size && !allowed.has(equipmentId))) continue;
      const sources = [];
      const refs = Array.isArray(item.referenceImages) ? item.referenceImages : [];
      for (const photo of refs) sources.push(photo?.src || photo?.url || '');
      sources.push(item.image || '', item.imageFallback || '', item.image_url || '', item.image_fallback_url || '');
      const unique = [...new Set(sources.map(value => String(value || '').trim()).filter(value => /^https:\/\//i.test(value)))].slice(0, MAX_REFERENCES_PER_EQUIPMENT);
      unique.forEach((url, index) => rows.push({ equipmentId, equipmentName:String(item.name), url, referenceNumber:index + 1 }));
    }
    return rows;
  }
  async function imageBlobToBase64(blob) {
    if (typeof createImageBitmap !== 'function') throw new Error('This YourGym runtime cannot prepare images for local Gemma search.');
    const bitmap = await createImageBitmap(blob);
    try {
      const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width || 1, bitmap.height || 1));
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(width, height) : Object.assign(document.createElement('canvas'), { width, height });
      const context = canvas.getContext('2d', { alpha:false });
      if (!context) throw new Error('Could not prepare a local Gemma image embedding.');
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, width, height);
      context.drawImage(bitmap, 0, 0, width, height);
      let outputBlob;
      if (typeof canvas.convertToBlob === 'function') outputBlob = await canvas.convertToBlob({ type:'image/jpeg', quality:0.82 });
      else outputBlob = await new Promise((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error('Could not convert an image for Gemma.')), 'image/jpeg', 0.82));
      const bytes = new Uint8Array(await outputBlob.arrayBuffer());
      let binary = '';
      const chunk = 0x8000;
      for (let offset = 0; offset < bytes.length; offset += chunk) binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + chunk, bytes.length)));
      return btoa(binary);
    } finally { bitmap.close?.(); }
  }
  async function sourceToBase64(source) {
    const text = String(source || '').trim();
    if (!text) throw new Error('An image source was empty.');
    let blob;
    if (/^https:\/\//i.test(text)) {
      const desktop = typeof window !== 'undefined' ? window.yourgymDesktop : null;
      if (typeof desktop?.fetchReferenceImage !== 'function') throw new Error('YourGym cannot download the Google Sheet reference photo in this desktop build.');
      const downloaded = await desktop.fetchReferenceImage(text);
      if (!downloaded?.ok || !downloaded.data || !downloaded.mime) throw new Error(downloaded?.error || 'The image host did not return a usable reference photo.');
      const binary = atob(downloaded.data);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      blob = new Blob([bytes], { type:downloaded.mime });
    } else {
      const response = await fetch(text);
      if (!response.ok) throw new Error(`Could not read the selected photo (HTTP ${response.status}).`);
      blob = await response.blob();
    }
    if (!String(blob.type || '').startsWith('image/')) throw new Error('The selected file is not a supported image.');
    return imageBlobToBase64(blob);
  }
  async function verifyModelInstalled() {
    if (modelCheckPromise) return modelCheckPromise;
    const desktop = typeof window !== 'undefined' ? window.yourgymDesktop : null;
    if (!desktop?.isElectron || typeof desktop.ollamaEmbed !== 'function') throw new Error('The Gemma image search requires the YourGym Windows desktop app and Ollama running locally.');
    modelCheckPromise = (async () => {
      const result = await desktop.ollamaEmbed({ model:MODEL_TAG, checkOnly:true });
      if (!result?.ok) throw new Error(result?.error || 'Could not check the local Gemma image model.');
      if (!result.installed) throw new Error(`EmbeddingGemma 2 is not installed. Open PowerShell and run: ollama pull ${MODEL_TAG}`);
      diagnostic('GEMMA_IMAGE_MODEL_READY', { model:MODEL_TAG, installed:true });
      return true;
    })().catch(error => { modelCheckPromise = null; throw error; });
    return modelCheckPromise;
  }
  async function mapWithConcurrency(values, concurrency, mapper, onDone) {
    const source = Array.isArray(values) ? values : [];
    const results = new Array(source.length);
    let cursor = 0;
    const workers = Math.max(1, Math.min(Number(concurrency) || 1, source.length || 1));
    await Promise.all(Array.from({ length:workers }, async () => {
      while (cursor < source.length) {
        const index = cursor++;
        try { results[index] = await mapper(source[index], index); }
        catch (error) { results[index] = { error:String(error?.message || error) }; }
        try { onDone?.(results[index], index); } catch {}
      }
    }));
    return results;
  }
  function cosineSimilarity(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || !a.length || a.length !== b.length) return -1;
    let dot = 0, normA = 0, normB = 0;
    for (let i = 0; i < a.length; i++) {
      const x = Number(a[i]), y = Number(b[i]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return -1;
      dot += x * y; normA += x * x; normB += y * y;
    }
    return normA > 0 && normB > 0 ? dot / Math.sqrt(normA * normB) : -1;
  }
  function rankReferenceVectors(queryVector, referenceRows, catalog, allowedIds) {
    const allowed = new Set((Array.isArray(allowedIds) ? allowedIds : []).map(String));
    const byId = new Map((Array.isArray(catalog) ? catalog : []).map(item => [String(item?.id || ''), item]));
    const grouped = new Map();
    for (const row of Array.isArray(referenceRows) ? referenceRows : []) {
      const id = String(row?.equipmentId || '');
      if (!id || (allowed.size && !allowed.has(id)) || !byId.has(id)) continue;
      const score = cosineSimilarity(queryVector, row.vector);
      if (!Number.isFinite(score) || score < -0.5) continue;
      if (!grouped.has(id)) grouped.set(id, []);
      grouped.get(id).push({ score, url:row.url });
    }
    const ranked = [];
    for (const [id, scores] of grouped) {
      scores.sort((a,b) => b.score - a.score);
      const best = scores[0];
      const second = scores[1];
      const score = second ? best.score * 0.72 + second.score * 0.28 : best.score;
      ranked.push({ item:byId.get(id), score, referenceCount:scores.length, indexedReferenceCount:scores.length, referencePhoto:best.url, referencePhotos:scores.slice(0,3).map(row => row.url) });
    }
    ranked.sort((a,b) => b.score - a.score);
    ranked.forEach((row,index) => { row.databaseRank = index + 1; });
    return ranked;
  }
  async function embedImages(images, context = {}) {
    const desktop = typeof window !== 'undefined' ? window.yourgymDesktop : null;
    if (typeof desktop?.ollamaEmbed !== 'function') throw new Error('YourGym cannot reach its local EmbeddingGemma 2 bridge. Restart the desktop app.');
    const result = await desktop.ollamaEmbed({ model:MODEL_TAG, images });
    if (!result?.ok || !Array.isArray(result.embeddings)) throw new Error(result?.error || 'EmbeddingGemma 2 did not return image vectors.');
    if (result.embeddings.length !== images.length) throw new Error('EmbeddingGemma 2 returned an incomplete image batch.');
    const dimension = result.embeddings[0]?.length || 0;
    if (dimension < 128 || result.embeddings.some(vector => !Array.isArray(vector) || vector.length !== dimension || vector.some(value => !Number.isFinite(Number(value))))) {
      throw new Error('EmbeddingGemma 2 returned invalid image vectors.');
    }
    diagnostic('GEMMA_EMBED_BATCH_SUCCESS', { count:images.length, dimension, batchNumber:context.batchNumber || 0, durationMs:Number(result.durationMs) || 0 });
    return result.embeddings.map(vector => vector.map(Number));
  }
  async function buildOrRefreshIndex(catalog, allowedIds, progressCallback, options = {}) {
    const start = Date.now();
    const allReferences = Array.isArray(options.allReferences) ? options.allReferences : getReferenceRows(catalog, allowedIds);
    const references = Array.isArray(options.references) ? options.references : allReferences;
    const phasePrefix = String(options.phasePrefix || 'gemma');
    const requireCoverage = options.requireCoverage !== false;
    if (!references.length) return { references:allReferences, indexedRows:[], status:{ phase:'ready', progress:100, completed:0, total:0, indexedCount:0, referenceCount:allReferences.length, failedCount:0, coveredEquipmentCount:0, selectedEquipmentCount:allowedIds.length, readyForScanning:!requireCoverage } };
    publish(progressCallback, { phase:`${phasePrefix}-model-check`, progress:1, completed:0, total:references.length, message:'Checking the local EmbeddingGemma 2 model…' });
    await verifyModelInstalled();
    const cache = await loadCachedVectors();
    const pending = references.filter(ref => !cache.has(cacheKey(ref)));
    diagnostic(phasePrefix === 'gemma' ? 'GEMMA_REFERENCE_INDEX_STARTED' : 'GEMMA_EXTRA_REFERENCE_INDEX_STARTED', {
      selectedEquipmentCount:new Set(references.map(row => row.equipmentId)).size,
      referencePhotoCount:references.length,
      allReferencePhotoCount:allReferences.length,
      cachedReferenceCount:references.length - pending.length,
      newReferenceCount:pending.length,
      model:MODEL_TAG
    });
    const downloads = [];
    let downloaded = 0;
    let preparedFailureCount = 0;
    publish(progressCallback, { phase:`${phasePrefix}-reference-download`, progress:5, completed:0, total:pending.length, indexedCount:references.length - pending.length, failedCount:0, backgroundInProgress:phasePrefix !== 'gemma', message:pending.length ? `Preparing ${pending.length} new Google Sheet photos for Gemma…` : 'Using the cached Google Sheet image index…' });
    const prepared = await mapWithConcurrency(pending, FETCH_CONCURRENCY, async ref => ({ ref, image:await sourceToBase64(ref.url) }), row => {
      downloaded++;
      preparedFailureCount += row?.error ? 1 : 0;
      publish(progressCallback, { phase:`${phasePrefix}-reference-download`, progress:Math.round(5 + (pending.length ? downloaded / pending.length : 1) * 28), completed:downloaded, total:pending.length, indexedCount:references.length - pending.length, failedCount:preparedFailureCount, backgroundInProgress:phasePrefix !== 'gemma', message:`Loading Google Sheet reference photos ${downloaded}/${pending.length}…` });
    });
    for (let i = 0; i < prepared.length; i++) {
      if (prepared[i]?.image) downloads.push({ ...prepared[i], key:cacheKey(prepared[i].ref) });
      else {
        const ref = pending[i];
        diagnostic('GEMMA_REFERENCE_DOWNLOAD_FAILED', { phase:phasePrefix, equipmentId:ref?.equipmentId || '', referenceNumber:ref?.referenceNumber || 0, host:(() => { try { return new URL(ref.url).hostname; } catch { return ''; } })(), error:prepared[i]?.error || 'Image download failed.' });
      }
    }
    const savedRows = [];
    let embedded = 0;
    for (let offset = 0; offset < downloads.length; offset += MAX_EMBED_BATCH) {
      const batch = downloads.slice(offset, offset + MAX_EMBED_BATCH);
      const vectors = await embedImages(batch.map(row => row.image), { batchNumber:Math.floor(offset / MAX_EMBED_BATCH) + 1 });
      const batchRows = [];
      for (let i = 0; i < batch.length; i++) {
        const { ref, key } = batch[i];
        batchRows.push({ id:key, equipmentId:ref.equipmentId, url:ref.url, vector:vectors[i], modelVersion:MODEL_VERSION });
      }
      await saveCachedVectors(batchRows);
      savedRows.push(...batchRows);
      embedded += batch.length;
      publish(progressCallback, { phase:`${phasePrefix}-reference-embed`, progress:Math.round(33 + embedded / Math.max(1, downloads.length) * 58), completed:embedded, total:downloads.length, indexedCount:references.length - pending.length + embedded, failedCount:preparedFailureCount, backgroundInProgress:phasePrefix !== 'gemma', message:`Gemma is indexing database photos ${embedded}/${downloads.length}…` });
    }
    await saveCachedVectors(savedRows);
    // Include all cached references, not only the subset indexed by this call.
    // This lets later scans rank the expanded image library without re-embedding it.
    const byKey = new Map();
    for (const ref of allReferences) {
      const row = cache.get(cacheKey(ref)) || memoryCache.get(cacheKey(ref));
      if (row) byKey.set(row.id, row);
    }
    for (const row of savedRows) byKey.set(row.id, row);
    let indexedRows = [...byKey.values()].filter(row => allowedIds.includes(row.equipmentId));
    let covered = new Set(indexedRows.map(row => row.equipmentId));
    const selectedCount = new Set(allowedIds).size;
    const minimum = Math.max(1, Math.ceil(selectedCount * MIN_CATEGORY_COVERAGE));
    let failedCount = preparedFailureCount;
    if (requireCoverage && covered.size < minimum) {
      const missingIds = new Set(allowedIds.filter(id => !covered.has(id)));
      const fallbackRows = allReferences.filter(ref => missingIds.has(ref.equipmentId) && ref.referenceNumber > 1);
      if (fallbackRows.length) {
        diagnostic('GEMMA_PRIMARY_REFERENCE_FALLBACK_STARTED', { missingEquipmentCount:missingIds.size, alternateReferenceCount:fallbackRows.length });
        const fallback = await buildOrRefreshIndex(catalog, allowedIds, progressCallback, {
          allReferences, references:fallbackRows, requireCoverage:false, phasePrefix:'gemma-fallback'
        });
        indexedRows = fallback.indexedRows;
        covered = new Set(indexedRows.map(row => row.equipmentId));
        failedCount += fallback.status.failedCount;
        diagnostic('GEMMA_PRIMARY_REFERENCE_FALLBACK_FINISHED', { missingEquipmentCount:missingIds.size, recoveredEquipmentCount:[...covered].filter(id => missingIds.has(id)).length, coveredEquipmentCount:covered.size, failedCount:fallback.status.failedCount });
      }
    }
    const elapsed = Math.max(0, Date.now() - start);
    const status = { phase:'ready', progress:100, completed:references.length, total:references.length, indexedCount:indexedRows.length, referenceCount:allReferences.length, failedCount, coveredEquipmentCount:covered.size, selectedEquipmentCount:selectedCount, minimumCoverage:minimum, readyForScanning:covered.size >= minimum, elapsedMs:elapsed, backgroundInProgress:phasePrefix !== 'gemma' };
    diagnostic(phasePrefix === 'gemma' ? 'GEMMA_REFERENCE_INDEX_FINISHED' : 'GEMMA_EXTRA_REFERENCE_INDEX_FINISHED', { ...status, model:MODEL_TAG, indexedThisPass:savedRows.length, cachedBeforePass:references.length - pending.length });
    if (requireCoverage && !status.readyForScanning) throw new Error(`Gemma indexed ${covered.size} of ${selectedCount} selected machine categories; at least ${minimum} need a working Sheet photo. ${failedCount} new reference photos could not be downloaded. Check the Sheet image URLs and try again.`);
    return { references:allReferences, indexedRows, status };
  }
  async function classifyEquipment(imageSource, catalog, progressCallback = null, options = {}) {
    const allowedIds = Array.isArray(options?.allowedEquipmentIds) && options.allowedEquipmentIds.length
      ? options.allowedEquipmentIds.map(String) : (Array.isArray(catalog) ? catalog.map(item => String(item.id)) : []);
    const started = Date.now();
    publish(progressCallback, { phase:'gemma-start', progress:0, completed:0, total:0, message:'Starting local Gemma visual search…' });
    const allReferences = getReferenceRows(catalog, allowedIds);
    const primaryReferences = allReferences.filter(ref => ref.referenceNumber === 1);
    const index = await buildOrRefreshIndex(catalog, allowedIds, progressCallback, { allReferences, references:primaryReferences, requireCoverage:true, phasePrefix:'gemma' });
    publish(progressCallback, { phase:'gemma-query-embed', progress:93, completed:0, total:1, indexedCount:index.indexedRows.length, failedCount:index.status.failedCount, coveredEquipmentCount:index.status.coveredEquipmentCount, message:'Gemma is examining your machine photo…' });
    const queryImage = await sourceToBase64(imageSource);
    const queryVectors = await embedImages([queryImage], { batchNumber:0 });
    if (!queryVectors[0]) throw new Error('EmbeddingGemma 2 could not create an embedding for the scan photo.');
    publish(progressCallback, { phase:'gemma-rank', progress:97, completed:0, total:1, message:'Searching every cached Google Sheet machine photo…' });
    const indexedRows = index.indexedRows.map(row => ({ equipmentId:row.equipmentId, url:row.url, vector:row.vector }));
    const ranked = rankReferenceVectors(queryVectors[0], indexedRows, catalog, allowedIds).slice(0,12);
    if (!ranked.length) throw new Error('Gemma created an image embedding, but no current Sheet photos were available to compare against.');
    ranked.indexedReferenceCount = index.indexedRows.length;
    ranked.totalReferenceCount = index.references.length;
    ranked.failedReferenceCount = index.status.failedCount;
    ranked.coveredEquipmentCount = index.status.coveredEquipmentCount;
    ranked.databaseRetrievalMs = Math.max(0, Date.now() - started);
    ranked.modelTag = MODEL_TAG;
    diagnostic('GEMMA_DATABASE_VISUAL_SEARCH_COMPLETE', { model:MODEL_TAG, totalCatalogCount:catalog.length, indexedReferenceCount:ranked.indexedReferenceCount, totalReferenceCount:ranked.totalReferenceCount, failedReferenceCount:ranked.failedReferenceCount, coveredEquipmentCount:ranked.coveredEquipmentCount, rankedCandidateCount:ranked.length, databaseRetrievalMs:ranked.databaseRetrievalMs, topMatches:ranked.slice(0,8).map((row,index)=>({ id:row.item.id, name:row.item.name, rank:index+1, score:Number(row.score)||0, matchedPhotoCount:row.referenceCount, referenceHost:(()=>{try{return new URL(row.referencePhoto).hostname;}catch{return '';}})() })) });
    publish(progressCallback, { phase:'gemma-ready', progress:100, completed:index.indexedRows.length, total:index.references.length, indexedCount:index.indexedRows.length, failedCount:index.status.failedCount, coveredEquipmentCount:index.status.coveredEquipmentCount, message:`Gemma ranked ${ranked.length} machine categories. Qwen is checking the strongest matches…` });
    return ranked;
  }
  async function indexAdditionalReferences(catalog, allowedEquipmentIds, progressCallback = null) {
    if (additionalIndexPromise) return additionalIndexPromise;
    const allowedIds = Array.isArray(allowedEquipmentIds) && allowedEquipmentIds.length
      ? allowedEquipmentIds.map(String) : (Array.isArray(catalog) ? catalog.map(item => String(item.id)) : []);
    const allReferences = getReferenceRows(catalog, allowedIds);
    const additional = allReferences.filter(ref => ref.referenceNumber > 1);
    if (!additional.length) return { indexedCount:0, failedCount:0, coveredEquipmentCount:allowedIds.length };
    additionalIndexPromise = buildOrRefreshIndex(catalog, allowedIds, progressCallback, {
      allReferences, references:additional, requireCoverage:false, phasePrefix:'gemma-extra'
    }).then(result => ({
      indexedCount:result.indexedRows.length,
      failedCount:result.status.failedCount,
      coveredEquipmentCount:result.status.coveredEquipmentCount,
      referenceCount:result.references.length
    })).finally(() => { additionalIndexPromise = null; });
    return additionalIndexPromise;
  }
  function addIndexProgressListener(callback) { if (typeof callback === 'function') listeners.add(callback); }
  function removeIndexProgressListener(callback) { listeners.delete(callback); }
  return Object.freeze({ MODEL_TAG, MODEL_VERSION, MAX_REFERENCES_PER_EQUIPMENT, MIN_CATEGORY_COVERAGE, cleanText, getReferenceRows, cosineSimilarity, rankReferenceVectors, classifyEquipment, indexAdditionalReferences, addIndexProgressListener, removeIndexProgressListener, getIndexStatus:() => ({ ...latestStatus }) });
});
