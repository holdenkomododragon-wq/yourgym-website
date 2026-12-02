/* IndexedDB correction-photo store. Storage and model work are injected so the
 * same production logic can be tested without downloading local AI models. */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.YGScannerPhotoStore = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null), function () {
  'use strict';

  const EQUIPMENT_ID = /^[a-z0-9][a-z0-9_-]{1,90}$/i;
  const ACCEPTED_IMAGE = /^image\/(?:jpeg|png|webp)$/i;
  const ACCEPTED_SOURCE = /^(?:data:image\/|blob:)/i;
  const MAX_FILE_BYTES = 8 * 1024 * 1024;

  function toEmbeddingMetadata(row) {
    if (!row || typeof row.id !== 'string' || !row.id || typeof row.equipmentId !== 'string' || !row.equipmentId) return null;
    if (!Array.isArray(row.embedding) || !row.embedding.length || row.embedding.some(value => !Number.isFinite(Number(value)))) return null;
    return {
      id:row.id,
      ownerId:String(row.ownerId || 'anonymous').slice(0, 120),
      equipmentId:row.equipmentId,
      embedding:row.embedding.map(Number),
      createdAt:String(row.createdAt || ''),
      updatedAt:String(row.updatedAt || row.createdAt || '')
    };
  }

  function createLocalPhotoStore(adapters = {}) {
    const previewUrls = new Map();
    const maxPerMachine = Math.max(1, Math.min(10, Number(adapters.maxPerMachine) || 10));
    const maxFileBytes = Math.max(1, Math.min(MAX_FILE_BYTES, Number(adapters.maxFileBytes) || MAX_FILE_BYTES));

    function ownerId() {
      try { return String(adapters.getOwnerId?.() || 'anonymous').slice(0, 120); }
      catch { return 'anonymous'; }
    }
    async function getAll() {
      if (typeof adapters.getAll !== 'function') throw new Error('Local correction-photo storage is unavailable.');
      const rows = await adapters.getAll();
      if (!Array.isArray(rows)) return [];
      if (typeof adapters.getOwnerId !== 'function') return rows;
      const owner = ownerId();
      // Legacy owner-less rows are only visible in the anonymous local profile.
      return rows.filter(row => row?.ownerId === owner || (!row?.ownerId && owner === 'anonymous'));
    }
    function previewFor(row) {
      if (!(row?.blob instanceof (adapters.BlobClass || Blob))) return '';
      let preview = previewUrls.get(row.id);
      if (!preview) {
        if (typeof adapters.createObjectURL !== 'function') return '';
        preview = adapters.createObjectURL(row.blob);
        previewUrls.set(row.id, preview);
      }
      return preview;
    }
    function publicRow(row, options = {}) {
      const result = {
        id:row.id, equipmentId:row.equipmentId, ownerId:String(row.ownerId || ''), createdAt:row.createdAt || '',
        size:Number(row.size) || Number(row.blob?.size) || 0,
        embedding:Array.isArray(row.embedding) ? row.embedding : undefined,
        origin:'user-confirmed-local', updatedAt:row.createdAt || ''
      };
      if (options.includePreview) result.src = previewFor(row);
      if (options.includeBlob) result.blob = row.blob;
      return result;
    }
    async function list(options = {}) {
      const rows = await getAll();
      return rows.filter(row => row && typeof row.id === 'string' && typeof row.equipmentId === 'string').map(row => publicRow(row, options));
    }
    async function save(equipmentId, source, metadata = {}) {
      const itemId = String(equipmentId || '');
      if (!EQUIPMENT_ID.test(itemId)) throw new Error('Choose a valid equipment item before saving a correction photo.');
      if (typeof source !== 'string' || !ACCEPTED_SOURCE.test(source)) throw new Error('The scan photo is no longer available. Add it again and retry.');
      if (typeof adapters.readBlob !== 'function' || typeof adapters.embedBlob !== 'function' || typeof adapters.put !== 'function') {
        throw new Error('Local correction-photo storage is not fully configured.');
      }
      const existing = (await getAll()).filter(row => row?.equipmentId === itemId);
      if (existing.length >= maxPerMachine) throw new Error(`This machine already has ${maxPerMachine} private learning photos. Delete one in Settings before adding another.`);
      const blob = await adapters.readBlob(source);
      if (!(blob instanceof (adapters.BlobClass || Blob)) || !ACCEPTED_IMAGE.test(blob.type || '') || !blob.size || blob.size > maxFileBytes) {
        throw new Error('The correction photo must be a JPG, PNG, or WebP image under 8 MB.');
      }
      const embedding = await adapters.embedBlob(blob);
      if (!Array.isArray(embedding) || !embedding.length || embedding.some(value => !Number.isFinite(Number(value)))) {
        throw new Error('YourGym could not calculate a usable local embedding for this correction photo.');
      }
      const uniqueId = typeof adapters.randomId === 'function' ? adapters.randomId() : (typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);
      const id = `local:${itemId}:${uniqueId}`;
      const row = {
        id, equipmentId:itemId, ownerId:ownerId(), blob, embedding:embedding.map(Number), size:blob.size,
        createdAt:new Date().toISOString(), note:String(metadata.note || 'Member-confirmed correction').slice(0, 120)
      };
      await adapters.put(row);
      const src = previewFor(row);
      return { ...publicRow(row), src, count:existing.length + 1, limit:maxPerMachine, saved:true };
    }
    async function remove(id) {
      const key = String(id || '');
      if (!key.startsWith('local:') || typeof adapters.delete !== 'function') return false;
      // Verify the row is visible to the current account before asking the
      // adapter to delete it. This keeps the store safe even if an adapter's
      // delete implementation is broader than its list implementation.
      const visible = (await getAll()).some(row => row?.id === key);
      if (!visible) return false;
      const removed = await adapters.delete(key);
      if (removed === false) return false;
      const preview = previewUrls.get(key);
      if (preview && typeof adapters.revokeObjectURL === 'function') adapters.revokeObjectURL(preview);
      previewUrls.delete(key);
      return true;
    }
    async function clear() {
      if (typeof adapters.clear !== 'function') throw new Error('Local correction-photo storage is unavailable.');
      await adapters.clear();
      for (const preview of previewUrls.values()) if (typeof adapters.revokeObjectURL === 'function') adapters.revokeObjectURL(preview);
      previewUrls.clear();
      return true;
    }
    return Object.freeze({ list, save, remove, clear, maxPerMachine });
  }

  return Object.freeze({ createLocalPhotoStore, toEmbeddingMetadata, MAX_FILE_BYTES });
});
