/* SigLIP 2 local image-embedding matcher.
 * This fixed-resolution SigLIP 2 ONNX export declares model_type='siglip', so
 * Transformers.js exposes it through SiglipVisionModel + AutoProcessor. The
 * checkpoint itself is the SigLIP 2 base model. Runtime/model files are
 * downloaded on first use and cached; scan photos are processed on-device.
 */
(() => {
  'use strict';
  const MODEL_ID = 'onnx-community/siglip2-base-patch16-224-ONNX';
  const MODEL_VERSION = 'siglip2-base-patch16-224-q4';
  const RECOGNITION_CONFIG = window.YGScannerConfig?.RECOGNITION_CONFIG;
  if (!RECOGNITION_CONFIG) throw new Error('YourGym scanner recognition configuration did not load.');
  const CLIP_MODEL_ID = 'Xenova/clip-vit-base-patch32';
  const RUNTIME_URLS = Object.freeze([
    'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2',
    'https://esm.sh/@huggingface/transformers@4.3.2'
  ]);
  const CACHE_DB = 'YourGymSigLIP2EmbeddingCache';
  const CACHE_VERSION = 5;
  const REFERENCE_FETCH_TIMEOUT_MS = 9000;
  const DESKTOP_REFERENCE_FETCH_TIMEOUT_MS = 12000;
  const embeddingCache = new Map();
  const queryEmbeddingCache = new Map();
  const clipResultCache = new Map();
  const referenceIndex = new Map();
  const indexedReferenceKeys = new Set();
  let localPhotoStore = null;
  const indexProgressListeners = new Set();
  let referenceRowsCache = null;
  let referenceRowsCacheAt = 0;
  let referenceRowsOwner = correctionOwnerId();
  let backgroundIndexPromise = null;
  let primaryReadyPromise = null;
  let ambiguityIndexVersion = '';
  let indexState = { phase:'idle', progress:0, completed:0, total:0, indexedCount:0, failedCount:0, coveredEquipmentCount:0, readyForScanning:false, backgroundInProgress:false };
  let runtimePromise = null;
  let modelPromise = null;
  let processorPromise = null;
  let clipClassifierPromise = null;
  let localPrototypeLearner = null;
  let runtime = null;
  let runtimeImageProcessor = null;
  let model = null;
  let processor = null;
  let activeDevice = '';
  let indexPromise = null;
  let inferenceTail = Promise.resolve();

  const safeProgress = (callback, payload) => { try { callback?.(payload); } catch {} };
  const clamp = value => Math.max(0, Math.min(1, Number(value) || 0));
  function correctionOwnerId() {
    try {
      const user = window.YG?.get?.('yg_user', null) || JSON.parse(window.localStorage?.getItem('yg_user') || 'null');
      return String(user?.id || user?.email || 'anonymous').trim().toLowerCase().slice(0, 120) || 'anonymous';
    } catch { return 'anonymous'; }
  }
  function openCache() {
    return new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) { reject(new Error('This app environment does not support the SigLIP 2 embedding cache.')); return; }
      const request = indexedDB.open(CACHE_DB, CACHE_VERSION);
      request.onupgradeneeded = event => {
        const db = request.result;
        if (!db.objectStoreNames.contains('embeddings')) db.createObjectStore('embeddings', { keyPath:'id' });
        if (!db.objectStoreNames.contains('userPhotos')) db.createObjectStore('userPhotos', { keyPath:'id' });
        if (!db.objectStoreNames.contains('learnedPrototypes')) db.createObjectStore('learnedPrototypes', { keyPath:'id' });
        if (!db.objectStoreNames.contains('correctionEmbeddings')) db.createObjectStore('correctionEmbeddings', { keyPath:'id' });
        if (Number(event?.oldVersion) < 5) {
          // Migrate only small metadata and vectors. Photo Blobs stay in userPhotos.
          const source = request.transaction.objectStore('userPhotos');
          const target = request.transaction.objectStore('correctionEmbeddings');
          const cursorRequest = source.openCursor();
          cursorRequest.onsuccess = () => {
            const cursor = cursorRequest.result;
            if (!cursor) return;
            const metadata = window.YGScannerPhotoStore?.toEmbeddingMetadata?.(cursor.value);
            if (metadata) target.put(metadata);
            cursor.continue();
          };
        }
      };
      request.onsuccess = () => { request.result.onversionchange = () => request.result.close(); resolve(request.result); };
      request.onerror = () => reject(request.error || new Error('Could not open the SigLIP 2 cache.'));
    });
  }
  async function cacheRead(id) {
    const db = await openCache();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('embeddings', 'readonly');
      const request = tx.objectStore('embeddings').get(id);
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error || new Error('Could not read the SigLIP 2 embedding cache.'));
    });
  }
  async function cacheWrite(row) {
    const db = await openCache();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('embeddings', 'readwrite');
      tx.objectStore('embeddings').put(row);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Could not store the SigLIP 2 embedding.'));
      tx.onabort = () => reject(tx.error || new Error('SigLIP 2 cache write was aborted.'));
    });
  }
  async function photoStoreRequest(mode, action, value) {
    const db = await openCache();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('userPhotos', mode);
      const store = tx.objectStore('userPhotos');
      const request = action === 'getAll' ? store.getAll() : action === 'get' ? store.get(value) : action === 'delete' ? store.delete(value) : action === 'clear' ? store.clear() : store.put(value);
      if (action === 'get' || action === 'getAll') {
        request.onsuccess = () => resolve(request.result || (action === 'getAll' ? [] : null));
        request.onerror = () => reject(request.error || new Error('Could not read local correction photos.'));
      } else {
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error || new Error('Could not update local correction photos.'));
        tx.onabort = () => reject(tx.error || new Error('Local correction photo update was aborted.'));
      }
    });
  }
  async function correctionEmbeddingRequest(action, value) {
    const db = await openCache();
    return new Promise((resolve, reject) => {
      const mode = action === 'put' || action === 'delete' || action === 'clear' ? 'readwrite' : 'readonly';
      const tx = db.transaction('correctionEmbeddings', mode);
      const store = tx.objectStore('correctionEmbeddings');
      const request = action === 'getAll' ? store.getAll()
        : action === 'get' ? store.get(value)
          : action === 'delete' ? store.delete(value)
            : action === 'clear' ? store.clear() : store.put(value);
      if (action === 'get' || action === 'getAll') {
        request.onsuccess = () => resolve(request.result || (action === 'getAll' ? [] : null));
        request.onerror = () => reject(request.error || new Error('Could not read correction-photo embedding metadata.'));
      } else {
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error || new Error('Could not update correction-photo embedding metadata.'));
        tx.onabort = () => reject(tx.error || new Error('Correction-photo metadata update was aborted.'));
      }
    });
  }
  async function writePhotoAndEmbedding(row) {
    const db = await openCache();
    const metadata = window.YGScannerPhotoStore?.toEmbeddingMetadata?.(row);
    return new Promise((resolve, reject) => {
      const tx = db.transaction(['userPhotos', 'correctionEmbeddings'], 'readwrite');
      tx.objectStore('userPhotos').put(row);
      if (metadata) tx.objectStore('correctionEmbeddings').put(metadata);
      else tx.objectStore('correctionEmbeddings').delete(row.id);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error || new Error('Could not save local correction photo and embedding.'));
      tx.onabort = () => reject(tx.error || new Error('Local correction photo save was aborted.'));
    });
  }
  async function deletePhotoAndEmbedding(id) {
    const db = await openCache();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(['userPhotos', 'correctionEmbeddings'], 'readwrite');
      tx.objectStore('userPhotos').delete(id);
      tx.objectStore('correctionEmbeddings').delete(id);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error || new Error('Could not delete local correction photo metadata.'));
      tx.onabort = () => reject(tx.error || new Error('Local correction photo deletion was aborted.'));
    });
  }

  async function prototypeStoreRequest(action, value) {
    const db = await openCache();
    return new Promise((resolve, reject) => {
      const mode = action === 'put' || action === 'delete' || action === 'clear' ? 'readwrite' : 'readonly';
      const tx = db.transaction('learnedPrototypes', mode);
      const store = tx.objectStore('learnedPrototypes');
      const request = action === 'getAll' ? store.getAll()
        : action === 'get' ? store.get(value)
          : action === 'delete' ? store.delete(value)
            : action === 'clear' ? store.clear() : store.put(value);
      if (action === 'get' || action === 'getAll') {
        request.onsuccess = () => resolve(request.result || (action === 'getAll' ? [] : null));
        request.onerror = () => reject(request.error || new Error('Could not read local learning prototypes.'));
      } else {
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error || new Error('Could not update local learning prototypes.'));
        tx.onabort = () => reject(tx.error || new Error('Local prototype cache update was aborted.'));
      }
    });
  }
  function shortHash(value) {
    const input = String(value || '');
    let hash = 2166136261;
    for (let index = 0; index < input.length; index++) { hash ^= input.charCodeAt(index); hash = Math.imul(hash, 16777619); }
    return (hash >>> 0).toString(36);
  }
  function invalidateLocalPrototypeMemory() {
    localPrototypeLearner?.clearMemory?.();
  }
  async function clearPrototypeCacheForOwner(ownerId = correctionOwnerId()) {
    try {
      if (!localPrototypeLearner && typeof window.YGScannerLearning?.createPrototypeCache === 'function') {
        localPrototypeLearner = window.YGScannerLearning.createPrototypeCache({
          get:id => prototypeStoreRequest('get', id),
          put:row => prototypeStoreRequest('put', row),
          getAll:() => prototypeStoreRequest('getAll'),
          delete:id => prototypeStoreRequest('delete', id)
        });
      }
      const success = localPrototypeLearner ? await localPrototypeLearner.reset(ownerId) : true;
      invalidateLocalPrototypeMemory();
      return success;
    } catch (error) {
      console.warn('YourGym could not clear old derived prototype cache rows.', error);
      invalidateLocalPrototypeMemory();
      return false;
    }
  }
  async function getLocalLearningPrototypeIndex() {
    const learning = window.YGScannerLearning;
    if (typeof learning?.createPrototypeCache !== 'function') return new Map();
    if (!localPrototypeLearner) {
      localPrototypeLearner = learning.createPrototypeCache({
        get:id => prototypeStoreRequest('get', id),
        put:row => prototypeStoreRequest('put', row),
        getAll:() => prototypeStoreRequest('getAll'),
        delete:id => prototypeStoreRequest('delete', id)
      });
    }
    const owner = correctionOwnerId();
    const rows = await correctionEmbeddingRequest('getAll');
    return localPrototypeLearner.getIndex(rows.filter(row => row?.ownerId === owner || (!row?.ownerId && owner === 'anonymous')), owner, RECOGNITION_CONFIG.localPrototypeMinimumPhotos || 3);
  }
  function getCorrectionPhotoStore() {
    if (localPhotoStore) return localPhotoStore;
    const factory = window.YGScannerPhotoStore?.createLocalPhotoStore;
    if (typeof factory !== 'function') throw new Error('Local correction-photo store did not load.');
    localPhotoStore = factory({
      BlobClass:Blob,
      maxPerMachine:RECOGNITION_CONFIG.maxLocalCorrectionPhotosPerMachine,
      getOwnerId:correctionOwnerId,
      getAll:async () => {
        const owner = correctionOwnerId();
        const rows = await photoStoreRequest('readonly', 'getAll');
        return rows.filter(row => row?.ownerId === owner || (!row?.ownerId && owner === 'anonymous'));
      },
      put:row => writePhotoAndEmbedding({ ...row, ownerId:correctionOwnerId() }),
      delete:async id => {
        const row = await photoStoreRequest('readonly', 'get', id);
        if (!row || (row.ownerId !== correctionOwnerId() && !(row.ownerId == null && correctionOwnerId() === 'anonymous'))) return false;
        await deletePhotoAndEmbedding(id);
        return true;
      },
      clear:async () => {
        const rows = await photoStoreRequest('readonly', 'getAll');
        const owner = correctionOwnerId();
        for (const row of rows) if (row?.ownerId === owner || (!row?.ownerId && owner === 'anonymous')) await deletePhotoAndEmbedding(row.id);
        return true;
      },
      readBlob:async source => {
        const response = await fetch(source);
        if (!response.ok) throw new Error('Your scan photo could not be read for local learning.');
        return response.blob();
      },
      embedBlob:async blob => {
        const objectUrl = URL.createObjectURL(blob);
        try { return await serialEmbed(objectUrl); }
        finally { URL.revokeObjectURL(objectUrl); }
      },
      createObjectURL:blob => URL.createObjectURL(blob),
      revokeObjectURL:url => URL.revokeObjectURL(url),
      randomId:() => (typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`)
    });
    return localPhotoStore;
  }
  async function getLocalCorrectionPhotos(options = {}) {
    try { return await getCorrectionPhotoStore().list(options); }
    catch (error) {
      console.warn('YourGym could not read private local correction photos.', error);
      return [];
    }
  }
  async function saveLocalCorrectionPhoto(equipmentId, source, metadata = {}) {
    const row = await getCorrectionPhotoStore().save(equipmentId, source, metadata);
    const equipmentIdValue = String(row.equipmentId);
    if (!referenceIndex.has(equipmentIdValue)) referenceIndex.set(equipmentIdValue, []);
    referenceIndex.get(equipmentIdValue).push({
      id:String(row.id), equipmentId:equipmentIdValue, embedding:row.embedding,
      src:String(row.src || ''), origin:'user-confirmed-local', ownerId:String(row.ownerId || correctionOwnerId()), updatedAt:String(row.updatedAt || row.createdAt || '')
    });
    ambiguityIndexVersion = '';
    if (Array.isArray(referenceRowsCache)) referenceRowsCache = [...referenceRowsCache.filter(item => item.id !== row.id), row];
    await clearPrototypeCacheForOwner(correctionOwnerId());
    indexState = { ...indexState, indexedCount:indexedReferenceCount(), coveredEquipmentCount:indexedEquipmentCount() };
    return { saved:true, id:row.id, equipmentId:equipmentIdValue, createdAt:row.createdAt, count:row.count, limit:row.limit };
  }
  async function deleteLocalCorrectionPhoto(id) {
    const key = String(id || '');
    const removed = await getCorrectionPhotoStore().remove(key);
    if (!removed) return false;
    for (const [equipmentId, rows] of referenceIndex) {
      const kept = rows.filter(row => row.id !== key);
      for (const removedRow of rows.filter(row => row.id === key)) indexedReferenceKeys.delete(referenceKey(removedRow));
      if (kept.length) referenceIndex.set(equipmentId, kept);
      else referenceIndex.delete(equipmentId);
    }
    ambiguityIndexVersion = '';
    if (Array.isArray(referenceRowsCache)) referenceRowsCache = referenceRowsCache.filter(row => row.id !== key);
    await clearPrototypeCacheForOwner(correctionOwnerId());
    indexState = { ...indexState, indexedCount:indexedReferenceCount(), coveredEquipmentCount:indexedEquipmentCount() };
    return true;
  }
  async function clearLocalCorrectionPhotos() {
    await getCorrectionPhotoStore().clear();
    for (const [equipmentId, rows] of referenceIndex) {
      const kept = rows.filter(row => row.origin !== 'user-confirmed-local');
      for (const removedRow of rows.filter(row => row.origin === 'user-confirmed-local')) indexedReferenceKeys.delete(referenceKey(removedRow));
      if (kept.length) referenceIndex.set(equipmentId, kept);
      else referenceIndex.delete(equipmentId);
    }
    ambiguityIndexVersion = '';
    if (Array.isArray(referenceRowsCache)) referenceRowsCache = referenceRowsCache.filter(row => row.origin !== 'user-confirmed-local');
    await clearPrototypeCacheForOwner(correctionOwnerId());
    indexState = { ...indexState, indexedCount:indexedReferenceCount(), coveredEquipmentCount:indexedEquipmentCount() };
    return true;
  }
  function scannerDiagnostic(event, details = {}) {
    try {
      const task = window.yourgymDesktop?.logScannerDiagnostic?.({ event, details });
      if (task?.catch) task.catch(() => {});
    } catch {}
  }
  function withPromiseTimeout(promise, timeoutMs, message) {
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    });
    return Promise.race([Promise.resolve(promise), timeout]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }
  async function fetchWithTimeout(url, options = {}, timeoutMs = REFERENCE_FETCH_TIMEOUT_MS) {
    if (typeof AbortController !== 'function') {
      return withPromiseTimeout(fetch(url, options), timeoutMs, `Reference image request timed out after ${Math.round(timeoutMs / 1000)} seconds.`);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal:controller.signal });
    } catch (error) {
      if (controller.signal.aborted || error?.name === 'AbortError') {
        throw new Error(`Reference image request timed out after ${Math.round(timeoutMs / 1000)} seconds.`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  function notifyIndexProgress(payload) {
    indexState = { ...indexState, ...payload };
    for (const listener of indexProgressListeners) safeProgress(listener, indexState);
  }
  function addIndexProgressListener(listener) {
    if (typeof listener !== 'function') return false;
    indexProgressListeners.add(listener);
    safeProgress(listener, indexState);
    return true;
  }
  function removeIndexProgressListener(listener) { return indexProgressListeners.delete(listener); }
  function referenceKey(reference) {
    const value = `${reference.id}|${reference.updatedAt || ''}|${reference.src || ''}|${MODEL_VERSION}`;
    let hash = 2166136261;
    for (let index = 0; index < value.length; index++) { hash ^= value.charCodeAt(index); hash = Math.imul(hash, 16777619); }
    return `${reference.id}|${(hash >>> 0).toString(36)}`;
  }

  async function loadRuntime() {
    if (runtime) return runtime;
    if (runtimePromise) return runtimePromise;
    runtimePromise = (async () => {
      const failures = [];
      for (const url of RUNTIME_URLS) {
        try {
          const candidate = await withPromiseTimeout(import(url), 45000, `SigLIP 2 runtime download timed out after 45 seconds (${new URL(url).hostname}).`);
          if (typeof candidate?.SiglipVisionModel?.from_pretrained !== 'function' ||
              typeof candidate?.RawImage?.read !== 'function') {
            throw new Error('This Transformers.js build does not include the SigLIP-compatible vision encoder required by the SigLIP 2 checkpoint.');
          }
          const ImageProcessor = candidate.AutoProcessor;
          if (typeof ImageProcessor?.from_pretrained !== 'function') throw new Error('The image processor for the SigLIP 2 checkpoint is unavailable.');
          runtime = candidate;
          runtimeImageProcessor = ImageProcessor;
          return runtime;
        } catch (error) {
          failures.push(`${new URL(url).hostname}: ${String(error?.message || error).slice(0, 220)}`);
        }
      }
      throw new Error(`SigLIP 2 runtime could not be loaded. Connect to the internet and retry. ${failures.join(' | ')}`);
    })().catch(error => { runtimePromise = null; throw error; });
    return runtimePromise;
  }
  function modelDownloadProgress(component, info, progressCallback) {
    const loaded = Number(info?.loaded) || Number(info?.downloaded) || 0;
    const total = Number(info?.total) || Number(info?.size) || 0;
    const ratio = total > 0 ? Math.max(0, Math.min(1, loaded / total)) : Math.max(0, Math.min(1, Number(info?.progress) || 0));
    const percent = Math.round(ratio * 100);
    const mb = value => `${(value / (1024 * 1024)).toFixed(1)} MB`;
    safeProgress(progressCallback, {
      phase:'model', progress:Math.max(5, Math.min(85, 5 + percent * 0.8)),
      message:total > 0
        ? `Downloading SigLIP 2 ${component}: ${percent}% (${mb(loaded)} / ${mb(total)})…`
        : `Preparing SigLIP 2 ${component}…`
    });
  }
  async function loadModel(progressCallback) {
    if (model && processor) return { model, processor, device:activeDevice };
    if (modelPromise) return modelPromise;
    modelPromise = (async () => {
      safeProgress(progressCallback, { phase:'model', progress:5, message:'Loading SigLIP 2 image-recognition model…' });
      const lib = await loadRuntime();
      if (!processorPromise) {
        processorPromise = withPromiseTimeout(runtimeImageProcessor.from_pretrained(MODEL_ID, { progress_callback:info => modelDownloadProgress('image processor', info, progressCallback) }), 180000, 'SigLIP 2 image processor download took longer than 3 minutes. Check your connection and retry.').catch(error => { processorPromise = null; throw error; });
      }
      const processorResult = await processorPromise;
      const preferredDevice = navigator.gpu ? 'webgpu' : 'wasm';
      const attempts = preferredDevice === 'webgpu' ? ['webgpu', 'wasm'] : ['wasm'];
      let lastError = null;
      for (const device of attempts) {
        try {
          safeProgress(progressCallback, { phase:'model', progress:device === 'webgpu' ? 20 : 55, message:device === 'webgpu' ? 'Starting SigLIP 2 on WebGPU…' : 'Starting SigLIP 2 on CPU/WASM…' });
          const loaded = await withPromiseTimeout(lib.SiglipVisionModel.from_pretrained(MODEL_ID, { dtype:'q4', device, progress_callback:info => modelDownloadProgress('vision model', info, progressCallback) }), 240000, 'SigLIP 2 model setup took longer than 4 minutes. Check your connection and available memory, then retry.');
          model = loaded;
          processor = processorResult;
          activeDevice = device;
          safeProgress(progressCallback, { phase:'model', progress:100, message:'SigLIP 2 is ready on this device.' });
          return { model, processor, device:activeDevice };
        } catch (error) {
          lastError = error;
          console.warn(`YourGym could not start SigLIP 2 with ${device}; trying the next supported runtime.`, error);
        }
      }
      throw new Error(`SigLIP 2 could not load its local model files. Check your internet connection, available memory, and WebGPU support. ${String(lastError?.message || lastError || '').slice(0, 300)}`);
    })().catch(error => { modelPromise = null; throw error; });
    return modelPromise;
  }
  async function loadClipClassifier(progressCallback) {
    if (clipClassifierPromise) return clipClassifierPromise;
    clipClassifierPromise = (async () => {
      const lib = await loadRuntime();
      if (typeof lib.pipeline !== 'function') throw new Error('The CLIP pipeline API is not available in this Transformers.js runtime.');
      const preferredDevice = navigator.gpu ? 'webgpu' : 'wasm';
      const devices = preferredDevice === 'webgpu' ? ['webgpu', 'wasm'] : ['wasm'];
      let lastError = null;
      for (const device of devices) {
        try {
          safeProgress(progressCallback, { phase:'secondary-model', progress:device === 'webgpu' ? 20 : 55, message:'Loading the second visual checker…' });
          const classifier = await lib.pipeline('zero-shot-image-classification', CLIP_MODEL_ID, { device, dtype:'q8' });
          safeProgress(progressCallback, { phase:'secondary-model', progress:100, message:'Both visual checkers are ready.' });
          return classifier;
        } catch (error) {
          lastError = error;
          console.warn(`YourGym could not start CLIP on ${device}; trying the next supported device.`, error);
        }
      }
      throw lastError || new Error('The second visual checker could not be loaded.');
    })().catch(error => { clipClassifierPromise = null; throw error; });
    return clipClassifierPromise;
  }
  function tensorVector(tensor) {
    if (!tensor?.data || !tensor?.dims?.length) throw new Error('SigLIP 2 did not return an image embedding.');
    const data = tensor.data;
    const dims = tensor.dims;
    const width = Number(dims[dims.length - 1]);
    const vector = new Float32Array(width);
    if (dims.length === 2) {
      for (let index = 0; index < width; index++) vector[index] = Number(data[index]);
    } else if (dims.length >= 3) {
      const tokens = Math.max(1, Math.floor(data.length / width));
      for (let token = 0; token < tokens; token++) {
        for (let index = 0; index < width; index++) vector[index] += Number(data[token * width + index]) / tokens;
      }
    } else {
      for (let index = 0; index < Math.min(width, data.length); index++) vector[index] = Number(data[index]);
    }
    let norm = 0;
    for (const value of vector) norm += value * value;
    norm = Math.sqrt(norm) || 1;
    for (let index = 0; index < vector.length; index++) vector[index] /= norm;
    return Array.from(vector);
  }
  async function embedImage(source, progressCallback) {
    if (typeof source !== 'string' || !/^(?:data:image\/|blob:|https:\/\/)/i.test(source)) throw new Error('SigLIP 2 requires a valid local photo or HTTPS reference image URL.');
    const ready = await loadModel(progressCallback);
    const image = await withPromiseTimeout(runtime.RawImage.read(source), 20000, 'SigLIP 2 could not decode a reference photo within 20 seconds.');
    if (!image) throw new Error('SigLIP 2 could not read the selected image.');
    const inputs = await withPromiseTimeout(ready.processor(image), 30000, 'SigLIP 2 image preparation took longer than 30 seconds.');
    const output = await withPromiseTimeout(ready.model(inputs), 60000, 'SigLIP 2 image matching took longer than 60 seconds. The reference was skipped to prevent the scanner from hanging.');
    const embeddingTensor = output.pooler_output || output.image_embeds || output.last_hidden_state;
    return tensorVector(embeddingTensor);
  }
  function cosine(first, second) {
    if (!Array.isArray(first) || !Array.isArray(second) || first.length !== second.length) return -1;
    let dot = 0;
    for (let index = 0; index < first.length; index++) dot += first[index] * second[index];
    return dot;
  }
  async function serialEmbed(source, progressCallback) {
    const previous = inferenceTail;
    let release;
    inferenceTail = new Promise(resolve => { release = resolve; });
    await previous;
    try { return await embedImage(source, progressCallback); }
    finally { release(); }
  }
  async function getQueryEmbedding(source, progressCallback) {
    const key = `${MODEL_VERSION}|${shortHash(source)}`;
    if (queryEmbeddingCache.has(key)) return { embedding:await queryEmbeddingCache.get(key), cacheHit:true };
    const task = serialEmbed(source, progressCallback);
    queryEmbeddingCache.set(key, task);
    while (queryEmbeddingCache.size > 96) queryEmbeddingCache.delete(queryEmbeddingCache.keys().next().value);
    task.catch(() => queryEmbeddingCache.delete(key));
    return { embedding:await task, cacheHit:false };
  }
  async function fetchAndEmbedReference(url, progressCallback, reference = {}) {
    const parsedUrl = new URL(url);
    const host = parsedUrl.hostname;
    const isYourGymImageProxy = parsedUrl.pathname.includes('/functions/v1/yourgym-equipment-reference-image');
    const publicKey = String(window.YG_SUPABASE_CONFIG?.publishableKey || '');
    const headers = isYourGymImageProxy && publicKey ? { apikey:publicKey } : {};
    let blob = null;
    const desktop = window.yourgymDesktop;
    const useDesktopFetch = !isYourGymImageProxy && desktop && typeof desktop.fetchReferenceImage === 'function';
    scannerDiagnostic('REFERENCE_IMAGE_FETCH_STARTED', {
      host, equipmentId:String(reference.equipmentId || ''), referenceId:String(reference.id || ''),
      method:useDesktopFetch ? 'desktop-ipc' : 'renderer-fetch'
    });
    if (useDesktopFetch) {
      // Electron's main process can fetch public HTTPS images without renderer CORS.
      // Do not retry the same failed URL through the renderer: that can double a
      // stalled request and leave the indexing bar apparently frozen.
      let result;
      try {
        result = await withPromiseTimeout(
          desktop.fetchReferenceImage(url), DESKTOP_REFERENCE_FETCH_TIMEOUT_MS,
          `Desktop reference-image download timed out after ${Math.round(DESKTOP_REFERENCE_FETCH_TIMEOUT_MS / 1000)} seconds (${host}).`
        );
      } catch (error) {
        const timeout = /timed out/i.test(String(error?.message || error));
        scannerDiagnostic(timeout ? 'REFERENCE_IMAGE_FETCH_TIMEOUT' : 'REFERENCE_IMAGE_DESKTOP_FETCH_FAILED', {
          host, equipmentId:String(reference.equipmentId || ''), referenceId:String(reference.id || ''),
          timeoutMs:DESKTOP_REFERENCE_FETCH_TIMEOUT_MS, error:String(error?.message || error).slice(0, 240)
        });
        throw error;
      }
      if (!result?.ok || !result.data) {
        const error = new Error(String(result?.error || `The image host ${host} did not return a usable reference photo.`).slice(0, 240));
        scannerDiagnostic('REFERENCE_IMAGE_DESKTOP_FETCH_REJECTED', { host, equipmentId:String(reference.equipmentId || ''), referenceId:String(reference.id || ''), error:error.message });
        throw error;
      }
      const binary = atob(result.data);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
      blob = new Blob([bytes], { type:result.mime || 'image/jpeg' });
    } else {
      let response;
      try {
        response = await fetchWithTimeout(url, { method:'GET', mode:'cors', credentials:'omit', cache:'force-cache', headers }, REFERENCE_FETCH_TIMEOUT_MS);
      } catch (error) {
        const timeout = /timed out/i.test(String(error?.message || error));
        scannerDiagnostic(timeout ? 'REFERENCE_IMAGE_FETCH_TIMEOUT' : 'REFERENCE_IMAGE_FETCH_FAILED', {
          host, equipmentId:String(reference.equipmentId || ''), referenceId:String(reference.id || ''),
          timeoutMs:REFERENCE_FETCH_TIMEOUT_MS, error:String(error?.message || error).slice(0, 240)
        });
        throw error;
      }
      if (!response.ok) {
        const error = new Error(`Reference image returned HTTP ${response.status} (${host}).`);
        scannerDiagnostic('REFERENCE_IMAGE_HTTP_ERROR', { host, equipmentId:String(reference.equipmentId || ''), status:response.status });
        throw error;
      }
      blob = await response.blob();
    }
    if (!/^image\/(?:jpeg|png|webp|avif)$/i.test(blob.type || '')) {
      const error = new Error(`Reference URL returned an unsupported image type (${blob.type || 'unknown'}).`);
      scannerDiagnostic('REFERENCE_IMAGE_INVALID', { host, equipmentId:String(reference.equipmentId || ''), mime:String(blob.type || '') });
      throw error;
    }
    scannerDiagnostic('REFERENCE_IMAGE_FETCH_COMPLETED', { host, equipmentId:String(reference.equipmentId || ''), referenceId:String(reference.id || ''), mime:blob.type || '', bytes:Number(blob.size) || 0 });
    const objectUrl = URL.createObjectURL(blob);
    try { return await serialEmbed(objectUrl, progressCallback); }
    finally { URL.revokeObjectURL(objectUrl); }
  }
  async function getReferenceEmbedding(reference, progressCallback) {
    const revision = referenceKey(reference);
    if (embeddingCache.has(revision)) return embeddingCache.get(revision);
    const task = (async () => {
      try {
        const cached = await withPromiseTimeout(cacheRead(revision), 12000, 'SigLIP 2 embedding cache read timed out after 12 seconds.');
        if (cached?.embedding && Array.isArray(cached.embedding)) return cached.embedding;
      } catch (error) { console.warn('YourGym could not read an embedding cache entry.', error); }
      const embedding = /^https:\/\//i.test(reference.src)
        ? await fetchAndEmbedReference(reference.src, progressCallback, reference)
        : await serialEmbed(reference.src, progressCallback);
      try { await cacheWrite({ id:revision, referenceId:reference.id, equipmentId:reference.equipmentId, modelVersion:MODEL_VERSION, embedding, createdAt:Date.now() }); }
      catch (error) { console.warn('YourGym could not cache a SigLIP 2 reference embedding.', error); }
      return embedding;
    })();
    embeddingCache.set(revision, task);
    task.catch(() => embeddingCache.delete(revision));
    return task;
  }
  async function getReferenceRows(force = false) {
    const owner = correctionOwnerId();
    if (owner !== referenceRowsOwner) {
      referenceRowsOwner = owner;
      referenceRowsCache = null;
      referenceRowsCacheAt = 0;
      for (const [equipmentId, rows] of referenceIndex) {
        const kept = rows.filter(row => row.origin !== 'user-confirmed-local' || row.ownerId === owner);
        for (const row of rows) if (row.origin === 'user-confirmed-local' && row.ownerId !== owner) indexedReferenceKeys.delete(referenceKey(row));
        if (kept.length) referenceIndex.set(equipmentId, kept); else referenceIndex.delete(equipmentId);
      }
      indexState = { ...indexState, indexedCount:indexedReferenceCount(), coveredEquipmentCount:indexedEquipmentCount(), fingerprint:'' };
    }
    if (!force && referenceRowsCache && Date.now() - referenceRowsCacheAt < 120000) return referenceRowsCache;
    const database = window.YGSupabaseVision;
    if (!database || typeof database.getReferenceLibrary !== 'function') throw new Error('YourGym shared reference-photo database is unavailable.');
    const library = await database.getReferenceLibrary({ forceRefresh:force });
    const shared = Array.isArray(library?.references) ? library.references : [];
    const local = await getLocalCorrectionPhotos({ includePreview:true });
    const byId = new Map();
    for (const row of [...shared, ...local]) byId.set(String(row.id), row);
    referenceRowsCache = [...byId.values()];
    referenceRowsCacheAt = Date.now();
    const fingerprint = referenceRowsCache.map(row => referenceKey(row)).sort().join('|');
    if (indexState.fingerprint && indexState.fingerprint !== fingerprint) {
      referenceIndex.clear();
      indexedReferenceKeys.clear();
      ambiguityIndexVersion = '';
      primaryReadyPromise = null;
      indexState = { phase:'idle', progress:0, completed:0, total:0, indexedCount:0, failedCount:0, coveredEquipmentCount:0, readyForScanning:false, backgroundInProgress:false, fingerprint };
    } else indexState.fingerprint = fingerprint;
    return referenceRowsCache;
  }
  function addIndexedReference(reference, embedding) {
    const equipmentId = String(reference.equipmentId || '');
    if (!equipmentId) return;
    const key = referenceKey(reference);
    if (indexedReferenceKeys.has(key)) return;
    indexedReferenceKeys.add(key);
    if (!referenceIndex.has(equipmentId)) referenceIndex.set(equipmentId, []);
    referenceIndex.get(equipmentId).push({
      id:String(reference.id), equipmentId, embedding,
      src:String(reference.src || ''), origin:String(reference.origin || 'supabase-shared-approved-reference'),
      ownerId:String(reference.ownerId || ''), updatedAt:String(reference.updatedAt || '')
    });
  }
  function indexedReferenceCount() {
    return [...referenceIndex.values()].reduce((sum, rows) => sum + rows.length, 0);
  }
  function usableRowsForEquipment(equipmentId) {
    const owner = correctionOwnerId();
    return (referenceIndex.get(String(equipmentId)) || []).filter(row => row.origin !== 'user-confirmed-local' || row.ownerId === owner);
  }
  function indexedEquipmentCount(equipmentIds = null) {
    const ids = Array.isArray(equipmentIds) ? equipmentIds.map(String) : [...referenceIndex.keys()];
    return ids.filter(id => usableRowsForEquipment(id).length > 0).length;
  }
  function buildRecoveryReferenceQueue(references, primaryKeys, selectedEquipmentIds, countIndexed = indexedEquipmentCount) {
    const selected = new Set((Array.isArray(selectedEquipmentIds) ? selectedEquipmentIds : []).map(String));
    const uncovered = new Set([...selected].filter(id => countIndexed([id]) === 0));
    const used = primaryKeys instanceof Set ? primaryKeys : new Set();
    return (Array.isArray(references) ? references : []).filter(row => {
      const equipmentId = String(row?.equipmentId || '');
      return uncovered.has(equipmentId) && !used.has(referenceKey(row));
    });
  }
  function createIndexJob(rows, phase, options = {}) {
    let cursor = 0;
    let indexed = 0;
    let failed = 0;
    let finished = 0;
    let readyResolved = false;
    let resolveReady;
    const baseCompleted = Math.max(0, Number(options.baseCompleted) || 0);
    const baseFailed = Math.max(0, Number(options.baseFailed) || 0);
    const readyAfter = Math.max(0, Number(options.readyAfter) || 0);
    const readyEquipmentIds = Array.isArray(options.readyEquipmentIds) ? options.readyEquipmentIds.map(String) : [];
    const ready = new Promise(resolve => { resolveReady = resolve; });
    const readyCount = () => readyEquipmentIds.length ? indexedEquipmentCount(readyEquipmentIds) : indexedEquipmentCount();
    const maybeResolveReady = () => {
      if (!readyResolved && (readyCount() >= readyAfter || finished >= rows.length)) {
        readyResolved = true;
        resolveReady({ indexed, failed, coveredEquipmentCount:indexedEquipmentCount(), readyEquipmentCount:readyCount(), complete:finished >= rows.length });
      }
    };
    maybeResolveReady();
    const worker = async () => {
      while (cursor < rows.length) {
        const index = cursor++;
        const reference = rows[index];
        const equipmentName = String(reference.equipmentName || reference.name || reference.equipmentId || 'equipment');
        const jobTotal = phase === 'index-secondary' ? rows.length : (Number(indexState.total) || rows.length);
        const jobCompleted = phase === 'index-secondary' ? finished : baseCompleted + finished;
        notifyIndexProgress({
          phase, completed:jobCompleted, total:jobTotal,
          indexedCount:indexedReferenceCount(), failedCount:baseFailed + failed,
          coveredEquipmentCount:indexedEquipmentCount(), progress:jobTotal ? Math.round((jobCompleted / jobTotal) * 100) : 0,
          readyForScanning:indexedEquipmentCount() > 0, backgroundInProgress:true,
          message:phase === 'index-primary'
            ? `Checking first reference photo ${index + 1}/${rows.length}: ${equipmentName}…`
            : phase === 'index-recovery'
              ? `Trying an alternate Google Sheet photo for ${equipmentName}…`
              : `Checking extra reference photo ${index + 1}/${rows.length}: ${equipmentName}…`
        });
        scannerDiagnostic('SIGLIP_REFERENCE_EMBED_STARTED', { phase, sequence:baseCompleted + index + 1, phaseCount:rows.length, equipmentId:String(reference.equipmentId || ''), referenceId:String(reference.id || ''), host:(() => { try { return new URL(reference.src).hostname; } catch { return ''; } })() });
        if (options.skipCoveredEquipment === true && indexedEquipmentCount([String(reference.equipmentId || '')]) > 0) {
          finished++;
          notifyIndexProgress({
            phase, completed:baseCompleted + finished, total:indexState.total || rows.length,
            indexedCount:indexedReferenceCount(), failedCount:baseFailed + failed,
            coveredEquipmentCount:indexedEquipmentCount(),
            progress:indexState.total ? Math.round((baseCompleted + finished) / indexState.total * 100) : 100,
            readyForScanning:indexedEquipmentCount() > 0, backgroundInProgress:true,
            message:`Skipping an alternate photo for ${equipmentName}; a usable reference is already indexed.`
          });
          maybeResolveReady();
          continue;
        }
        let failureMessage = '';
        try {
          const embedding = Array.isArray(reference.embedding) ? reference.embedding : await getReferenceEmbedding(reference, payload => notifyIndexProgress({ ...payload, phase }));
          addIndexedReference(reference, embedding);
          indexed++;
          scannerDiagnostic('SIGLIP_REFERENCE_EMBED_COMPLETED', { phase, equipmentId:String(reference.equipmentId || ''), referenceId:String(reference.id || ''), indexedCount:indexedReferenceCount(), cacheOrComputed:'available' });
        } catch (error) {
          failed++;
          failureMessage = String(error?.message || error).slice(0, 220);
          scannerDiagnostic('SIGLIP_REFERENCE_EMBED_FAILED', { phase, equipmentId:String(reference.equipmentId || ''), referenceId:String(reference.id || ''), error:failureMessage });
          console.warn(`A SigLIP 2 reference image could not be indexed (${reference.id}).`, error);
        }
        finished++;
        const completed = baseCompleted + finished;
        const failedCount = baseFailed + failed;
        notifyIndexProgress({
          phase, completed, total:indexState.total || rows.length,
          indexedCount:indexedReferenceCount(), failedCount,
          coveredEquipmentCount:indexedEquipmentCount(),
          progress:indexState.total ? Math.round(completed / indexState.total * 100) : 100,
          readyForScanning:indexedEquipmentCount() > 0,
          backgroundInProgress:true,
          message:failureMessage
            ? `Could not use the reference photo for ${equipmentName}: ${failureMessage}`
            : phase === 'index-primary'
              ? `First reference photos checked: ${referenceIndex.size} machine categories ready.`
              : phase === 'index-recovery'
                ? `Alternate reference checked for ${equipmentName}: ${indexedEquipmentCount(readyEquipmentIds)} of ${readyEquipmentIds.length} machines are ready.`
                : 'Adding extra reference-photo examples in the background…'
        });
        maybeResolveReady();
      }
    };
    const done = Promise.all(Array.from({ length:Math.min(RECOGNITION_CONFIG.indexConcurrency, Math.max(1, rows.length)) }, worker)).then(() => {
      maybeResolveReady();
      return { indexed, failed, completed:finished };
    });
    return { ready, done };
  }
  async function initializeIndex(progressCallback, preferredEquipmentIds = []) {
    if (typeof progressCallback === 'function') {
      indexProgressListeners.add(progressCallback);
      safeProgress(progressCallback, indexState);
    }
    if (indexPromise) return indexPromise;
    const requestedIds = [...new Set((Array.isArray(preferredEquipmentIds) ? preferredEquipmentIds : []).map(String).filter(Boolean))];
    if (backgroundIndexPromise) {
      const requiredReady = requestedIds.length ? Math.max(1, Math.ceil(requestedIds.length * 0.9)) : 1;
      const readyCount = requestedIds.length ? indexedEquipmentCount(requestedIds) : indexedEquipmentCount();
      if (readyCount >= requiredReady) return { ...indexState, coveredEquipmentCount:readyCount, backgroundInProgress:true, primaryReady:true };
      if (primaryReadyPromise) {
        try { await primaryReadyPromise; } catch {}
        const refreshedReadyCount = requestedIds.length ? indexedEquipmentCount(requestedIds) : indexedEquipmentCount();
        return { ...indexState, coveredEquipmentCount:refreshedReadyCount, backgroundInProgress:!!backgroundIndexPromise, primaryReady:refreshedReadyCount >= requiredReady };
      }
      return { ...indexState, coveredEquipmentCount:readyCount, backgroundInProgress:true, primaryReady:false };
    }
    if (indexState.readyForScanning && !backgroundIndexPromise && ['partial','incomplete'].includes(indexState.phase)) {
      // Resume failed URLs on the next attempt. Successful embeddings remain cached.
      indexState = { ...indexState, readyForScanning:false };
    }
    if (indexState.readyForScanning && !backgroundIndexPromise) {
      try { await getReferenceRows(false); }
      catch (error) { console.warn('YourGym could not refresh the reference list; continuing with the already indexed offline set.', error); }
      if (indexState.readyForScanning) return { ...indexState, backgroundInProgress:!!backgroundIndexPromise };
    }
    indexPromise = (async () => {
      notifyIndexProgress({ phase:'database', progress:0, message:'Loading the shared equipment library…', readyForScanning:false });
      const references = await getReferenceRows();
      const byEquipment = new Map();
      for (const row of references) {
        const equipmentId = String(row.equipmentId || '');
        if (!equipmentId) continue;
        if (!byEquipment.has(equipmentId)) byEquipment.set(equipmentId, []);
        byEquipment.get(equipmentId).push(row);
      }
      const requested = requestedIds.length ? new Set(requestedIds) : null;
      const preferred = new Map(requestedIds.map((id, index) => [id, index]));
      const primary = [];
      const primaryKeys = new Set();
      for (const [equipmentId, rows] of byEquipment) {
        if (requested && !requested.has(equipmentId)) continue;
        const chosen = rows.find(row => row.origin === 'user-confirmed-local') || rows.find(row => row.origin !== 'private-user-storage') || rows[0];
        if (chosen) { primary.push(chosen); primaryKeys.add(referenceKey(chosen)); }
      }
      primary.sort((a, b) => (preferred.get(String(a.equipmentId)) ?? Number.MAX_SAFE_INTEGER) - (preferred.get(String(b.equipmentId)) ?? Number.MAX_SAFE_INTEGER));
      const selectedIdsForGate = requestedIds.length ? requestedIds : primary.map(row => String(row.equipmentId));
      const requiredPrimaryCount = selectedIdsForGate.length ? Math.max(1, Math.ceil(selectedIdsForGate.length * 0.9)) : 0;
      indexState = {
        ...indexState, phase:'index-primary', progress:0, completed:0, total:primary.length,
        indexedCount:indexedReferenceCount(), failedCount:0, readyForScanning:false,
        backgroundInProgress:primary.length > 0,
        referenceCount:references.length, equipmentCount:byEquipment.size, primaryReferenceCount:primary.length,
        selectedEquipmentCount:selectedIdsForGate.length, requiredPrimaryCount
      };
      notifyIndexProgress({ ...indexState, message:`Checking one reference photo for each selected machine. ${requiredPrimaryCount} usable matches are needed before scanning.` });

      const primaryJob = createIndexJob(primary, 'index-primary', {
        readyAfter:Math.min(requiredPrimaryCount, primary.length),
        readyEquipmentIds:selectedIdsForGate,
        baseCompleted:0, baseFailed:0
      });
      primaryReadyPromise = primaryJob.ready;
      const firstUsable = await primaryReadyPromise;
      let recoveryJob = null;
      let recoveryUsable = { indexed:0, failed:0, complete:true };
      let coveredEquipmentCount = selectedIdsForGate.length ? indexedEquipmentCount(selectedIdsForGate) : indexedEquipmentCount();
      if (coveredEquipmentCount < requiredPrimaryCount) {
        const recoveryRows = buildRecoveryReferenceQueue(references, primaryKeys, selectedIdsForGate);
        scannerDiagnostic('SIGLIP_RECOVERY_INDEX_STARTED', {
          selectedEquipmentCount:selectedIdsForGate.length,
          coveredEquipmentCount,
          requiredEquipmentCount:requiredPrimaryCount,
          uncoveredEquipmentCount:Math.max(0, selectedIdsForGate.length - coveredEquipmentCount),
          alternatePhotoCount:recoveryRows.length,
          failedPrimaryReferenceCount:Number(firstUsable.failed) || 0
        });
        if (recoveryRows.length) {
          indexState = {
            ...indexState, phase:'index-recovery', completed:0, total:recoveryRows.length,
            indexedCount:indexedReferenceCount(), failedCount:Number(firstUsable.failed) || 0,
            coveredEquipmentCount, readyForScanning:false, backgroundInProgress:true,
            recoveryReferenceCount:recoveryRows.length
          };
          notifyIndexProgress({ ...indexState, message:`${coveredEquipmentCount} of ${selectedIdsForGate.length} machines have a reference. Trying alternate Sheet photos for the ${selectedIdsForGate.length - coveredEquipmentCount} missing categories before scanning…` });
          recoveryJob = createIndexJob(recoveryRows, 'index-recovery', {
            readyAfter:requiredPrimaryCount,
            readyEquipmentIds:selectedIdsForGate,
            baseCompleted:0,
            baseFailed:Number(firstUsable.failed) || 0,
            skipCoveredEquipment:true
          });
          primaryReadyPromise = recoveryJob.ready;
          recoveryUsable = await recoveryJob.ready;
          coveredEquipmentCount = selectedIdsForGate.length ? indexedEquipmentCount(selectedIdsForGate) : indexedEquipmentCount();
          scannerDiagnostic('SIGLIP_RECOVERY_INDEX_FINISHED', {
            selectedEquipmentCount:selectedIdsForGate.length,
            coveredEquipmentCount,
            requiredEquipmentCount:requiredPrimaryCount,
            recoveredEquipmentCount:Math.max(0, coveredEquipmentCount - (Number(firstUsable.coveredEquipmentCount) || 0)),
            indexedAlternateCount:Number(recoveryUsable.indexed) || 0,
            failedAlternateCount:Number(recoveryUsable.failed) || 0,
            allAlternatesChecked:recoveryUsable.complete === true,
            backgroundInProgress:!recoveryUsable.complete
          });
        }
      }
      const indexedCountAtReady = indexedReferenceCount();
      indexState = {
        ...indexState, phase:'index-primary-background', completed:primary.length,
        indexedCount:indexedCountAtReady,
        failedCount:(Number(firstUsable.failed) || 0) + (Number(recoveryUsable.failed) || 0),
        coveredEquipmentCount, readyForScanning:coveredEquipmentCount >= requiredPrimaryCount,
        backgroundInProgress:true
      };
      notifyIndexProgress({ ...indexState, message:coveredEquipmentCount >= requiredPrimaryCount
        ? `Scanner ready with ${coveredEquipmentCount} of ${selectedIdsForGate.length} machine categories. Additional photos are indexing in the background.`
        : `Alternate photos were checked. ${coveredEquipmentCount} of ${selectedIdsForGate.length} machine categories have usable references; ${requiredPrimaryCount} are required to start a full-library scan.` });

      backgroundIndexPromise = (async () => {
        const first = await primaryJob.done;
        const recovery = recoveryJob ? await recoveryJob.done : { failed:0 };
        const totalPrimaryFailures = (Number(first.failed) || 0) + (Number(recovery.failed) || 0);
        // Only send references that were not already indexed into the background
        // queue. Recovery photos that were skipped because another alternate
        // succeeded remain eligible for secondary indexing if still useful.
        const remaining = references.filter(row => !indexedReferenceKeys.has(referenceKey(row)));
        indexState = {
          ...indexState, phase:remaining.length ? 'index-secondary' : 'complete',
          completed:0, total:remaining.length || references.length, indexedCount:indexedReferenceCount(),
          failedCount:totalPrimaryFailures, coveredEquipmentCount:indexedEquipmentCount(),
          readyForScanning:indexedEquipmentCount() > 0, backgroundInProgress:remaining.length > 0,
          progress:remaining.length ? 0 : 100
        };
        notifyIndexProgress({ ...indexState, message:remaining.length ? 'Primary and recovery photos are checked. Additional reference photos are indexing in the background…' : 'All available equipment photos are indexed for offline scans.' });
        let secondary = { failed:0 };
        if (remaining.length) {
          indexState = { ...indexState, total:remaining.length, completed:0, progress:0 };
          notifyIndexProgress({ ...indexState, message:`Your scan can start. Indexing ${remaining.length} additional reference photos in the background…` });
          const secondaryJob = createIndexJob(remaining, 'index-secondary', { baseCompleted:0, baseFailed:totalPrimaryFailures });
          secondary = await secondaryJob.done;
        }
        const totalFailures = totalPrimaryFailures + (Number(secondary.failed) || 0);
        indexState = {
          ...indexState, completed:references.length, total:references.length, indexedCount:indexedReferenceCount(),
          failedCount:totalFailures,
          coveredEquipmentCount:indexedEquipmentCount(), progress:100,
          readyForScanning:indexedEquipmentCount() > 0, backgroundInProgress:false, phase:totalFailures > 0 ? 'partial' : 'complete'
        };
        notifyIndexProgress({ ...indexState, message:indexState.phase === 'partial' ? 'Some reference photos could not be indexed. The usable matches are cached; missing machine categories will require manual review.' : 'All available reference photos are indexed for offline scans.' });
        return { ...indexState };
      })().catch(error => {
        indexState = { ...indexState, backgroundInProgress:false, phase:'partial', error:String(error?.message || error) };
        notifyIndexProgress({ ...indexState, message:'Some reference photos could not be indexed. Your cached matches are still available.' });
        console.warn('YourGym background reference indexing stopped; it will resume next time the scanner opens.', error);
        return { ...indexState };
      }).finally(() => { backgroundIndexPromise = null; });
      return { ...indexState };
    })().finally(() => { indexPromise = null; });
    return indexPromise;
  }
  async function refreshReferenceLibrary() {
    // A desktop scan has just refreshed the live Google Sheet catalogue. Force
    // the shared photo library to refresh too, then let getReferenceRows compare
    // its fingerprint and invalidate stale embeddings when photo URLs changed.
    const rows = await getReferenceRows(true);
    const equipmentIds = new Set(rows.map(row => String(row.equipmentId || '')).filter(Boolean));
    const result = {
      referenceCount:rows.length,
      equipmentCount:equipmentIds.size,
      fingerprint:String(indexState.fingerprint || ''),
      indexInvalidated:!indexState.readyForScanning,
      phase:String(indexState.phase || 'idle')
    };
    safeProgress(null, result);
    return result;
  }

  async function waitForIndexCompletion(progressCallback, preferredEquipmentIds = [], testAdapters = null) {
    // Live scans call this only after the member chooses to wait. Test adapters
    // make the same production wait loop testable without a remote photo index.
    const adapters = testAdapters && typeof testAdapters === 'object' ? testAdapters : {};
    const initialize = adapters.initializeIndex || initializeIndex;
    const getBackgroundJob = adapters.getBackgroundPromise || (() => backgroundIndexPromise);
    const getState = adapters.getIndexState || (() => indexState);
    await initialize(progressCallback, preferredEquipmentIds);
    while (getBackgroundJob()) {
      const activeJob = getBackgroundJob();
      try { await activeJob; } catch { /* Index failures are represented in the final coverage snapshot. */ }
      if (activeJob === getBackgroundJob()) {
        // Avoid an infinite loop if an adapter returns a settled promise without
        // clearing its job reference. Production clears this reference in finally.
        await Promise.resolve();
        if (activeJob === getBackgroundJob()) break;
      }
    }
    return { ...(getState() || {}), backgroundInProgress:!!getBackgroundJob() };
  }
  async function waitForPrimaryIndexCompletion(progressCallback, preferredEquipmentIds = [], testAdapters = null) {
    // Wait only until one reference per selected category has been checked for
    // at least 90% of the selected categories. The extra Sheet images continue
    // indexing in the background and are cached for later scans.
    const adapters = testAdapters && typeof testAdapters === 'object' ? testAdapters : {};
    const initialize = adapters.initializeIndex || initializeIndex;
    const getState = adapters.getIndexState || (() => indexState);
    const getBackgroundJob = adapters.getBackgroundPromise || (() => backgroundIndexPromise);
    const countIndexed = adapters.indexedEquipmentCount || indexedEquipmentCount;
    const ids = [...new Set((Array.isArray(preferredEquipmentIds) ? preferredEquipmentIds : []).map(String).filter(Boolean))];
    await initialize(progressCallback, ids);
    const covered = ids.length ? countIndexed(ids) : Number(getState()?.coveredEquipmentCount) || countIndexed();
    const required = ids.length ? Math.max(1, Math.ceil(ids.length * 0.9)) : 0;
    const state = getState() || {};
    return { ...state, coveredEquipmentCount:covered, requiredPrimaryCount:required, primaryReady:!required || covered >= required, backgroundInProgress:!!getBackgroundJob() };
  }
  async function waitForScanCoverage(progressCallback, preferredEquipmentIds = [], minimumRatio = 0.9, testAdapters = null) {
    // Optional adapters let the production wait/gate logic be exercised without loading
    // ONNX models or IndexedDB in Node tests. Normal application calls use the real funcs.
    const adapters = testAdapters && typeof testAdapters === 'object' ? testAdapters : {};
    const initialize = adapters.initializeIndex || initializeIndex;
    const countIndexed = adapters.indexedEquipmentCount || indexedEquipmentCount;
    const getState = adapters.getIndexState || (() => indexState);
    const getBackgroundJob = adapters.getBackgroundPromise || (() => backgroundIndexPromise);
    const ids = [...new Set((Array.isArray(preferredEquipmentIds) ? preferredEquipmentIds : []).map(String).filter(Boolean))];
    await initialize(progressCallback, ids);
    const snapshot = () => {
      const state = getState() || {};
      const covered = countIndexed(ids.length ? ids : null);
      const gate = window.YOURGYM_SCANNER_CORE?.evaluateScanCoverage?.(ids, covered, minimumRatio) || (() => {
        const ratioValue = Number(minimumRatio);
        const ratio = Math.max(0.5, Math.min(1, Number.isFinite(ratioValue) && ratioValue > 0 ? ratioValue : 0.9));
        const requiredEquipmentCount = ids.length ? Math.max(1, Math.ceil(ids.length * ratio)) : 0;
        return { enabledEquipmentCount:ids.length, coveredEquipmentCount:covered, requiredEquipmentCount, missingEquipmentCount:Math.max(0, ids.length - covered), coverageReady:!requiredEquipmentCount || covered >= requiredEquipmentCount, warning:!!requiredEquipmentCount && covered < requiredEquipmentCount };
      })();
      return { ...state, ...gate };
    };
    let current = snapshot();
    const progressMessage = value => {
      const total = Number(value.enabledEquipmentCount) || ids.length;
      const ready = Number(value.coveredEquipmentCount) || 0;
      const required = Number(value.requiredEquipmentCount) || (total ? Math.max(1, Math.ceil(total * 0.9)) : 0);
      const remaining = Math.max(0, total - ready);
      if (!total) return 'Preparing machine photo references.';
      if (value.coverageReady && remaining) return `${ready} of ${total} selected machines are indexed (the ${required}-machine minimum is met). ${remaining} machines are still missing references, so this scan will show suggestions only.`;
      return `Preparing machine photos: ${ready} of ${total} selected machines ready; ${required} are required to start. ${remaining} remain to be indexed.`;
    };
    // Return the current coverage snapshot immediately when the background index
    // is still running. The scan page then offers a real choice: continue now with
    // suggestions only, or wait for the index job and request a fresh snapshot.
    // A rejected background job is already caught by initializeIndex; the current
    // reference subset remains usable for manual suggestions.
    if (!current.coverageReady && getBackgroundJob()) {
      current.backgroundInProgress = true;
      safeProgress(progressCallback, { ...current, message:progressMessage(current) });
    }
    current = { ...snapshot(), backgroundInProgress:!!getBackgroundJob() };
    const warning = !current.coverageReady;
    const suggestionsOnly = Number(current.missingEquipmentCount) > 0;
    const message = warning
      ? `Only ${current.coveredEquipmentCount} of ${ids.length} selected machines have usable references. ${current.requiredEquipmentCount} are required to meet the 90% minimum. You can wait for indexing or continue with suggestions only; no confident identification will be shown.`
      : suggestionsOnly
        ? `${current.coveredEquipmentCount} of ${ids.length} selected machines are ready. The ${current.requiredEquipmentCount}-machine minimum is met, but ${current.missingEquipmentCount} selected ${current.missingEquipmentCount === 1 ? 'machine is' : 'machines are'} still missing references. This scan will show suggestions only, not a confident identification.`
        : `${current.coveredEquipmentCount} of ${ids.length} selected machines are ready. All selected machines have references.`;
    const result = { ...current, warning, suggestionsOnly, incompleteLibrary:suggestionsOnly, message };
    safeProgress(progressCallback, result);
    return result;
  }

  // ---- Recognition quality helpers --------------------------------------------------
  // Alternate names for a machine, from the Google Sheet (aliases) plus automatic variants
  // such as "V-squat / leverage squat machine" -> both names, "Glute-ham developer (GHD)" -> GHD.
  function nameVariants(item) {
    const names = new Set();
    const base = String(item.name || '').trim();
    if (base) names.add(base);
    const noParen = base.replace(/\s*\(.*?\)\s*/g, ' ').trim();
    if (noParen) names.add(noParen);
    for (const match of base.matchAll(/\(([^)]+)\)/g)) names.add(match[1].trim());
    if (base.includes('/')) base.split('/').map(part => part.trim()).filter(Boolean).forEach(part => names.add(part));
    for (const alias of Array.isArray(item.aliases) ? item.aliases : []) if (String(alias || '').trim()) names.add(String(alias).trim());
    return [...names].filter(name => name.length > 1).slice(0, 4);
  }
  function equipmentTypeWord(item) {
    const type = String(item.equipmentType || item.category || '').toLowerCase();
    if (/cable/.test(type)) return 'cable machine';
    if (/dumbbell/.test(type)) return 'dumbbell';
    if (/barbell|free/.test(type)) return 'barbell equipment';
    if (/machine/.test(type)) return 'exercise machine';
    return 'gym equipment';
  }
  // The same photo is sometimes listed under two different machines. Those shared photos
  // cannot tell the machines apart, so they are ignored for an item that has other photos.
  function markAmbiguousReferences(byId) {
    const flat = [];
    for (const [equipmentId, rows] of byId) for (const row of rows) flat.push({ equipmentId, row });
    const duplicateGroups = window.YOURGYM_SCANNER_CORE?.findDuplicatePhotoUrlGroups?.(flat.map(entry => ({ equipmentId:entry.equipmentId, url:entry.row.src }))) || [];
    const duplicateUrls = new Set(duplicateGroups.map(group => group.url));
    for (const entry of flat) if (duplicateUrls.has(String(entry.row.src || '').trim())) entry.row.ambiguous = true;
    for (let a = 0; a < flat.length; a++) {
      for (let b = a + 1; b < flat.length; b++) {
        if (flat[a].equipmentId === flat[b].equipmentId) continue;
        if (cosine(flat[a].row.embedding, flat[b].row.embedding) >= 0.985) { flat[a].row.ambiguous = true; flat[b].row.ambiguous = true; }
      }
    }
  }
  function ensureAmbiguousReferences() {
    const version = `${indexState.fingerprint || 'local-index'}|${indexedReferenceCount()}`;
    if (version === ambiguityIndexVersion) return;
    const grouped = new Map();
    for (const [equipmentId, rows] of referenceIndex) {
      for (const row of rows) delete row.ambiguous;
      if (rows.length) grouped.set(equipmentId, rows);
    }
    markAmbiguousReferences(grouped);
    ambiguityIndexVersion = version;
  }
  function aggregateSimilarity(similarities) {
    // Blend of the single closest photo and the average of the closest three: one great match
    // counts, but a machine with several agreeing photos is more trustworthy.
    const ordered = similarities.slice().sort((a, b) => b - a);
    const top = ordered.slice(0, Math.min(3, ordered.length));
    const mean = top.reduce((sum, value) => sum + value, 0) / top.length;
    return ordered[0] * 0.5 + mean * 0.5;
  }
  async function classifyEquipment(imageSource, items, progressCallback, options = {}, adapters = {}) {
    const now = () => typeof performance !== 'undefined' ? performance.now() : Date.now();
    // Optional dependency adapters let the production classifier be exercised
    // with deterministic model/IndexedDB fixtures. Normal application calls use
    // the built-in implementations and pass no fifth argument.
    const initialize = adapters.initializeIndex || initializeIndex;
    const load = adapters.loadModel || loadModel;
    const queryEmbedding = adapters.getQueryEmbedding || getQueryEmbedding;
    const readPrototypeIndex = adapters.getLocalLearningPrototypeIndex || getLocalLearningPrototypeIndex;
    const getUsableRows = adapters.usableRowsForEquipment || usableRowsForEquipment;
    const getAllRows = adapters.getAllReferenceRows || (() => [...referenceIndex.entries()].flatMap(([equipmentId, rows]) => rows.map(row => ({ equipmentId, row }))));
    const ensureAmbiguity = adapters.ensureAmbiguousReferences || ensureAmbiguousReferences;
    const similarity = adapters.cosine || cosine;
    const getState = adapters.getIndexState || (() => indexState);
    const indexPreparationStartedAt = now();
    const maxQueryVariants = Math.max(1, Math.min(3, Number(RECOGNITION_CONFIG.maxQueryVariants) || 3));
    const sources = [...new Set((Array.isArray(imageSource) ? imageSource : [imageSource]).filter(value => typeof value === 'string' && /^(?:data:image\/|blob:|https:\/\/)/i.test(value)))].slice(0, maxQueryVariants);
    const catalog = (Array.isArray(items) ? items : []).filter(item => item && typeof item.id === 'string');
    if (!catalog.length) throw new Error('The equipment catalogue is not available.');
    if (!sources.length) throw new Error('The selected photo could not be prepared for recognition.');
    safeProgress(progressCallback, { phase:'model', progress:0, message:'Loading the first visual checker…' });
    await initialize(progressCallback, options.preferredEquipmentIds || options.allowedEquipmentIds || []);
    const indexPreparationMs = Math.max(0, Math.round(now() - indexPreparationStartedAt));
    const siglipModelPreparationStartedAt = now();
    await load(progressCallback);
    const siglipModelPreparationMs = Math.max(0, Math.round(now() - siglipModelPreparationStartedAt));
    // Only query embedding + ranking work after the cached model/index are ready
    // contributes to scan time. Startup costs remain separate diagnostic fields.
    const startedAt = now();
    const queryEmbeddings = [];
    const queryEmbeddingTimes = [];
    let queryEmbeddingCacheHits = 0;
    for (const source of sources) {
      const queryStarted = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const cached = await queryEmbedding(source, progressCallback);
      queryEmbeddings.push(cached.embedding);
      if (cached.cacheHit) queryEmbeddingCacheHits++;
      queryEmbeddingTimes.push(cached.cacheHit ? 0 : Math.max(0, Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - queryStarted)));
    }

    ensureAmbiguity();
    const allRows = getAllRows();
    const baseResults = [];
    let prototypeIndex = new Map();
    if (options.useLocalLearning !== false) {
      try { prototypeIndex = await readPrototypeIndex(); }
      catch (error) { console.warn('YourGym local reference learning is unavailable; continuing with the original photo matcher.', error); }
    }
    const ambiguityFiltering = options.ambiguityFiltering !== false;
    const aggregation = ['max', 'mean', 'balanced'].includes(options.aggregation) ? options.aggregation : 'balanced';
    for (const item of catalog) {
      const allItemRows = getUsableRows(item.id);
      const rows = ambiguityFiltering ? allItemRows.filter(row => !row.ambiguous) : allItemRows;
      const similarities = rows.map(row => ({
        row,
        score:Math.max(...queryEmbeddings.map(query => similarity(query, row.embedding))),
        weight:row.origin === 'user-confirmed-local' ? RECOGNITION_CONFIG.localCorrectionPhotoWeight : 1
      })).filter(entry => Number.isFinite(entry.score)).sort((a, b) => b.score - a.score);
      if (!similarities.length) continue;
      const top = similarities.slice(0, Math.min(3, similarities.length));
      const weightTotal = top.reduce((sum, entry) => sum + entry.weight, 0) || 1;
      const weightedMean = top.reduce((sum, entry) => sum + entry.score * entry.weight, 0) / weightTotal;
      let aggregateCosine = aggregation === 'max'
        ? Math.max(...similarities.map(entry => entry.score))
        : aggregation === 'mean'
          ? similarities.reduce((sum, entry) => sum + entry.score, 0) / similarities.length
          : top[0].score * 0.5 + weightedMean * 0.5;
      const localPrototype = prototypeIndex.get(String(item.id));
      if (localPrototype?.active) {
        try {
          aggregateCosine = window.YGScannerLearning.blendPrototypeScore(
            aggregateCosine, queryEmbeddings, localPrototype,
            RECOGNITION_CONFIG.localPrototypeWeight
          );
        } catch (error) {
          console.warn(`YourGym local prototype for ${item.id} failed; using the original matcher score.`, error);
        }
      }
      const score = clamp((aggregateCosine + 1) / 2);
      const bestReference = similarities[0].row;
      baseResults.push({
        item, score, siglipScore:score, cosineSimilarity:aggregateCosine,
        bestPhotoCosine:similarities[0].score, referenceCount:rows.length,
        localCorrectionPhotoCount:Number(localPrototype?.confirmedPhotoCount) || 0,
        localPrototypeActive:localPrototype?.active === true,
        referencePhoto:bestReference.src || '', referenceOrigin:bestReference.origin || 'shared-reference',
        source:'approved-shared-reference-library', engine:'SigLIP 2'
      });
    }
    baseResults.sort((a, b) => b.score - a.score);

    // Independent CLIP text-image comparison remains optional: when unavailable,
    // SigLIP 2 still completes the offline reference-photo ranking.
    let clipAvailable = false;
    let clipWinnerId = '';
    let clipTopScore = 0;
    let clipSecondScore = 0;
    const promptToId = new Map();
    const prompts = [];
    for (const item of catalog) {
      const variants = nameVariants(item);
      const promptText = String(item.siglip_text_prompt || item.siglipTextPrompt || '')
        .replace(/^This is (?:a|an) photo of\s+/i, '').replace(/[.!?]+$/g, '').trim();
      const descriptions = [
        `${item.name}, ${item.bodyArea || 'general'} gym fitness equipment`,
        ...variants.slice(0, 3).map(name => `${name}, a ${equipmentTypeWord(item)} for ${String(item.bodyArea || 'full body').toLowerCase()} training`),
        ...(promptText ? [promptText] : [])
      ];
      for (const prompt of descriptions) {
        if (promptToId.has(prompt)) continue;
        promptToId.set(prompt, item.id);
        prompts.push(prompt);
      }
    }
    let clipInferenceMs = 0;
    let clipModelPreparationMs = 0;
    if (options.useClip !== false) try {
      const clipLoadStartedAt = now();
      const classifier = await loadClipClassifier(progressCallback);
      clipModelPreparationMs = Math.max(0, Math.round(now() - clipLoadStartedAt));
      // Use the unmodified first query for text-image classification. Mirrored
      // and sharpened variants are reserved for SigLIP photo-to-photo matching.
      const clipCacheKey = `${MODEL_VERSION}|${shortHash(sources[0])}|${shortHash(prompts.join('\n'))}`;
      let clipTask = clipResultCache.get(clipCacheKey);
      const clipStarted = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (!clipTask) {
        clipTask = classifier(sources[0], prompts, { hypothesis_template:'A clear photo of {} in a gym.' });
        clipResultCache.set(clipCacheKey, clipTask);
        while (clipResultCache.size > 24) clipResultCache.delete(clipResultCache.keys().next().value);
        clipTask.catch(() => clipResultCache.delete(clipCacheKey));
      }
      const clipRows = await clipTask;
      clipInferenceMs = Math.max(0, Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - clipStarted));
      const scores = new Map();
      for (const row of Array.isArray(clipRows) ? clipRows : []) {
        const id = promptToId.get(String(row?.label || ''));
        const score = Number(row?.score);
        if (id && Number.isFinite(score)) scores.set(id, Math.max(scores.get(id) || 0, clamp(score)));
      }
      const ordered = [...scores.entries()].sort((a, b) => b[1] - a[1]);
      if (ordered.length) {
        clipAvailable = true;
        clipWinnerId = ordered[0][0];
        clipTopScore = ordered[0][1];
        clipSecondScore = ordered[1]?.[1] || 0;
        const photoMargin = (baseResults[0]?.siglipScore || 0) - (baseResults[1]?.siglipScore || 0);
        const requestedClipWeight = options.clipWeight;
        const clipWeight = typeof requestedClipWeight === 'number' && Number.isFinite(requestedClipWeight)
          ? Math.max(0, Math.min(0.5, requestedClipWeight))
          : (photoMargin < 0.01 ? 0.22 : photoMargin < 0.02 ? 0.15 : 0.1);
        for (const row of baseResults) {
          const rawClipScore = scores.get(row.item.id) || 0;
          const clipScore = clipTopScore > 0 ? clamp(rawClipScore / clipTopScore) : 0;
          row.clipScore = rawClipScore;
          row.score = clamp(row.siglipScore * (1 - clipWeight) + clipScore * clipWeight + (row.item.id === clipWinnerId && clipWinnerId === baseResults[0]?.item.id ? 0.025 : 0));
          row.engine = 'SigLIP 2 + CLIP';
        }
      }
    } catch (error) {
      if (options.requireClip === true) throw new Error(`CLIP was required for this benchmark configuration but could not run: ${String(error?.message || error).slice(0, 220)}`);
      console.warn('YourGym’s independent CLIP cross-check is unavailable; retaining the SigLIP 2 reference result.', error);
    }
    if (options.requireClip === true && !clipAvailable) throw new Error('CLIP did not return usable class scores. This configuration was not run as a SigLIP-only substitute.');
    baseResults.sort((a, b) => b.score - a.score);
    const overallBest = baseResults[0] || null;
    const allowed = Array.isArray(options.allowedEquipmentIds) ? new Set(options.allowedEquipmentIds.map(String)) : null;
    const selectedIds = allowed || new Set(catalog.map(item => String(item.id)));
    const missingEquipmentIds = [...selectedIds].filter(id => !getUsableRows(id).length);
    const incompleteLibrary = missingEquipmentIds.length > 0;
    const excludedCandidate = allowed ? baseResults.find(row => !allowed.has(String(row.item.id))) || null : null;
    const ranked = allowed ? baseResults.filter(row => allowed.has(String(row.item.id))) : baseResults;
    const elapsedMs = Math.max(0, Math.round(now() - startedAt - clipModelPreparationMs));
    safeProgress(progressCallback, { phase:'complete', progress:100, message:clipAvailable ? 'Two visual checks completed.' : 'Photo-reference comparison completed.' });
    ranked.usableReferenceCount = allRows.length;
    ranked.failedReferenceCount = Number(getState()?.failedCount) || 0;
    ranked.models = clipAvailable ? ['SigLIP 2', 'CLIP'] : ['SigLIP 2'];
    ranked.clipWinnerId = clipWinnerId;
    ranked.clipTopScore = clipTopScore;
    ranked.clipSecondScore = clipSecondScore;
    ranked.enhancedQueryCount = Math.max(0, sources.length - 1);
    ranked.queryVariantCount = sources.length;
    ranked.queryEmbeddingTimesMs = queryEmbeddingTimes;
    ranked.queryEmbeddingMs = queryEmbeddingTimes.reduce((sum, value) => sum + value, 0);
    ranked.queryEmbeddingCacheHits = queryEmbeddingCacheHits;
    ranked.clipInferenceMs = clipInferenceMs;
    ranked.aggregation = aggregation;
    ranked.ambiguityFiltering = ambiguityFiltering;
    ranked.localPrototypeMachinesActive = [...prototypeIndex.values()].filter(row => row?.active).length;
    ranked.ttaPreparationMs = Math.max(0, Number(options.ttaPreparationMs) || 0);
    ranked.ttaEmbeddingMs = queryEmbeddingTimes.slice(1).reduce((sum, value) => sum + value, 0);
    ranked.ttaExtraMs = ranked.ttaPreparationMs + ranked.ttaEmbeddingMs;
    ranked.classificationMs = elapsedMs;
    ranked.indexPreparationMs = indexPreparationMs;
    ranked.modelPreparationMs = siglipModelPreparationMs + clipModelPreparationMs;
    ranked.excludedCandidate = excludedCandidate && excludedCandidate.score >= RECOGNITION_CONFIG.minimumCombinedScore ? excludedCandidate : null;
    ranked.overallBest = overallBest;
    ranked.indexStatus = { ...(getState() || {}), backgroundInProgress:!!backgroundIndexPromise };
    ranked.incompleteLibrary = incompleteLibrary;
    ranked.missingEquipmentIds = missingEquipmentIds;
    ranked.missingEquipmentCount = missingEquipmentIds.length;
    ranked.enabledEquipmentCount = selectedIds.size;
    ranked.coveredEquipmentCount = Math.max(0, selectedIds.size - missingEquipmentIds.length);
    return ranked;
  }

  async function databaseStats() {
    const database = window.YGSupabaseVision;
    if (!database?.databaseStats) throw new Error('YourGym shared reference-photo database is unavailable.');
    return database.databaseStats();
  }
  window.YGSiglip2Vision = Object.freeze({
    modelId:MODEL_ID,
    secondaryModelId:CLIP_MODEL_ID,
    modelVersion:MODEL_VERSION,
    recognitionConfig:RECOGNITION_CONFIG,
    isOnDevice:true,
    inferenceProvider:'local browser ONNX Runtime',
    classifyEquipment,
    initializeIndex,
    addIndexProgressListener,
    removeIndexProgressListener,
    waitForIndexCompletion,
    waitForPrimaryIndexCompletion,
    waitForScanCoverage,
    refreshReferenceLibrary,
    buildRecoveryReferenceQueue,
    databaseStats,
    getIndexStatus:() => ({ ...indexState, backgroundInProgress:!!backgroundIndexPromise }),
    getCoverage:equipmentIds => { const ids = Array.isArray(equipmentIds) ? equipmentIds.map(String) : []; const missingEquipmentIds = ids.filter(id => !usableRowsForEquipment(id).length); return { enabledEquipmentCount:ids.length, coveredEquipmentCount:ids.length - missingEquipmentIds.length, missingEquipmentCount:missingEquipmentIds.length, missingEquipmentIds, complete:missingEquipmentIds.length === 0 }; },
    getLocalCorrectionPhotos,
    getLocalLearningStatus:async () => {
      const owner = correctionOwnerId();
      const rows = (await correctionEmbeddingRequest('getAll')).filter(row => row?.ownerId === owner || (!row?.ownerId && owner === 'anonymous'));
      const prototypes = await getLocalLearningPrototypeIndex();
      const counts = new Map();
      for (const row of rows) {
        const rowOwner = String(row.ownerId || (owner === 'anonymous' ? 'anonymous' : '')).toLowerCase();
        if (rowOwner !== owner) continue;
        counts.set(row.equipmentId, (counts.get(row.equipmentId) || 0) + 1);
      }
      return [...counts.entries()].map(([equipmentId, confirmedPhotoCount]) => ({
        equipmentId, confirmedPhotoCount, minimumPhotos:RECOGNITION_CONFIG.localPrototypeMinimumPhotos || 3,
        active:prototypes.get(equipmentId)?.active === true
      })).sort((a, b) => a.equipmentId.localeCompare(b.equipmentId));
    },
    resetLocalLearning:async () => clearPrototypeCacheForOwner(correctionOwnerId()),
    clearAllLocalData:async () => {
      try { await prototypeStoreRequest('clear'); } catch {}
      const db = await openCache();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(['embeddings', 'userPhotos', 'learnedPrototypes', 'correctionEmbeddings'], 'readwrite');
        tx.objectStore('embeddings').clear();
        tx.objectStore('userPhotos').clear();
        tx.objectStore('learnedPrototypes').clear();
        tx.objectStore('correctionEmbeddings').clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('YourGym local scanner data could not be cleared.'));
        tx.onabort = () => reject(tx.error || new Error('YourGym local scanner data deletion was aborted.'));
      });
      embeddingCache.clear(); queryEmbeddingCache.clear(); clipResultCache.clear();
      invalidateLocalPrototypeMemory(); referenceIndex.clear(); indexedReferenceKeys.clear();
      referenceRowsCache = null; referenceRowsCacheAt = 0; localPhotoStore = null;
      indexState = { phase:'idle', progress:0, completed:0, total:0, indexedCount:0, failedCount:0, coveredEquipmentCount:0, readyForScanning:false, backgroundInProgress:false };
      return true;
    },
    saveLocalCorrectionPhoto,
    deleteLocalCorrectionPhoto,
    clearLocalCorrectionPhotos,
    ready:loadModel,
    readySecondary:loadClipClassifier,
    clearMemoryCache:() => { embeddingCache.clear(); queryEmbeddingCache.clear(); clipResultCache.clear(); invalidateLocalPrototypeMemory(); }
  });
})();
