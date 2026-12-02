/* Small, account-scoped page drafts plus Blob persistence for photos. */
(function (root, factory) {
  const api = factory(root);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.YGDraftStore = api.createDraftStore(root);
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null), function () {
  'use strict';
  const DB_NAME = 'YourGymDraftStore';
  const DB_VERSION = 1;
  const BLOB_STORE = 'blobs';
  const memoryBlobs = new Map();

  function createDraftStore(env = globalThis) {
    let databasePromise = null;
    const safeLocalStorage = () => {
      try { return env?.localStorage || null; } catch { return null; }
    };
    const accountScope = () => {
      try {
        const user = env?.YG?.get?.('yg_user', null) || JSON.parse(safeLocalStorage()?.getItem('yg_user') || 'null');
        const identity = String(user?.id || user?.email || 'anonymous').trim().toLowerCase();
        return identity ? `account:${identity}` : 'account:anonymous';
      } catch { return 'account:anonymous'; }
    };
    const scopedKey = key => `${accountScope()}::${String(key || '').replace(/^:+|:+$/g, '').slice(0, 160)}`;
    const openDatabase = () => {
      if (databasePromise) return databasePromise;
      databasePromise = new Promise((resolve, reject) => {
        try {
          if (!env?.indexedDB?.open) throw new Error('IndexedDB is unavailable.');
          const request = env.indexedDB.open(DB_NAME, DB_VERSION);
          request.onupgradeneeded = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains(BLOB_STORE)) db.createObjectStore(BLOB_STORE, { keyPath:'key' });
          };
          request.onsuccess = () => {
            const db = request.result;
            db.onversionchange = () => { try { db.close(); } catch {} databasePromise = null; };
            resolve(db);
          };
          request.onerror = () => reject(request.error || new Error('IndexedDB could not open.'));
          request.onblocked = () => reject(new Error('IndexedDB is busy in another YourGym window.'));
        } catch (error) { reject(error); }
      }).catch(error => { databasePromise = null; throw error; });
      return databasePromise;
    };
    async function withBlobStore(mode, callback) {
      const db = await openDatabase();
      return new Promise((resolve, reject) => {
        let result;
        let transaction;
        try {
          transaction = db.transaction(BLOB_STORE, mode);
          const store = transaction.objectStore(BLOB_STORE);
          result = callback(store, resolve, reject);
          transaction.oncomplete = () => resolve(result);
          transaction.onerror = () => reject(transaction.error || new Error('The photo draft could not be saved.'));
          transaction.onabort = () => reject(transaction.error || new Error('The photo draft operation was cancelled.'));
        } catch (error) { reject(error); }
      });
    }
    function getJSON(key, fallback = null) {
      try {
        const storage = safeLocalStorage();
        const raw = storage?.getItem(scopedKey(key));
        return raw === null || raw === undefined ? fallback : (JSON.parse(raw) ?? fallback);
      } catch { return fallback; }
    }
    function setJSON(key, value) {
      try {
        const storage = safeLocalStorage();
        if (!storage) return { ok:false, persisted:false, error:'Local storage is unavailable.' };
        const serialized = JSON.stringify({ version:1, savedAt:new Date().toISOString(), value });
        storage.setItem(scopedKey(key), serialized);
        return { ok:true, persisted:true };
      } catch (error) { return { ok:false, persisted:false, error:String(error?.message || 'The draft could not be saved.') }; }
    }
    function readJSON(key, fallback = null) {
      const stored = getJSON(key, fallback);
      if (stored && typeof stored === 'object' && stored.version === 1 && Object.prototype.hasOwnProperty.call(stored, 'value')) return stored.value;
      return stored;
    }
    function removeJSON(key) {
      try { safeLocalStorage()?.removeItem(scopedKey(key)); return true; } catch { return false; }
    }
    async function saveBlob(key, blob, metadata = {}) {
      const id = scopedKey(key);
      if (!blob || typeof blob.size !== 'number' || blob.size <= 0) return { ok:false, persisted:false, error:'The photo file is empty or invalid.' };
      const row = { key:id, blob, metadata:{ ...metadata }, savedAt:new Date().toISOString() };
      try {
        await withBlobStore('readwrite', store => store.put(row));
        memoryBlobs.delete(id);
        return { ok:true, persisted:true };
      } catch (error) {
        memoryBlobs.set(id, row);
        return { ok:true, persisted:false, error:String(error?.message || 'IndexedDB could not save the photo; it remains available until this app closes.') };
      }
    }
    async function getBlob(key) {
      const id = scopedKey(key);
      if (memoryBlobs.has(id)) return memoryBlobs.get(id);
      try {
        const db = await openDatabase();
        return await new Promise((resolve, reject) => {
          const transaction = db.transaction(BLOB_STORE, 'readonly');
          const request = transaction.objectStore(BLOB_STORE).get(id);
          request.onsuccess = () => resolve(request.result || null);
          request.onerror = () => reject(request.error || new Error('The saved photo could not be read.'));
        });
      } catch { return null; }
    }
    async function removeBlob(key) {
      const id = scopedKey(key);
      memoryBlobs.delete(id);
      try { await withBlobStore('readwrite', store => store.delete(id)); return true; }
      catch { return false; }
    }
    async function clearAll() {
      memoryBlobs.clear();
      await withBlobStore('readwrite', store => store.clear());
      return true;
    }
    return Object.freeze({
      databaseName:DB_NAME,
      accountScope,
      scopedKey,
      getJSON:readJSON,
      setJSON,
      removeJSON,
      saveBlob,
      getBlob,
      removeBlob,
      clearAll,
      async status() { try { await openDatabase(); return { indexedDB:true, accountScope:accountScope() }; } catch (error) { return { indexedDB:false, accountScope:accountScope(), error:String(error?.message || error) }; } }
    });
  }
  return Object.freeze({ createDraftStore, DB_NAME, DB_VERSION, BLOB_STORE });
});
