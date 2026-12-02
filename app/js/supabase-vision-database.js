/* YourGym shared equipment-photo database.
 * Shared catalogue and approved references are read-only Supabase records.
 * Personal correction photos remain private in Supabase Storage.
 * The public Google Sheet (read-only, via the desktop app) is the primary machine list; Supabase fills in details and is the fallback.
 * No admin credential ships in the app.
 */
(() => {
  'use strict';
  const PRIVATE_BUCKET = 'yourgym-private-photos';
  const SHARED_CACHE_MS = 120000;
  const BUCKET_MIME_TYPES = Object.freeze(['image/jpeg', 'image/png', 'image/webp', 'application/json']);
  const MAX_FILE_BYTES = 8 * 1024 * 1024;
  const cloud = window.YGCloudAuth;
  const configured = Boolean(cloud?.configured && typeof cloud.requestApi === 'function' && typeof cloud.getPublicStorageUrl === 'function');
  let sharedCache = null;
  let sharedCacheAt = 0;
  let sharedFetchPromise = null;

  function request(path, options = {}) {
    const client = window.YGCloudAuth;
    if (!client?.configured || typeof client.requestApi !== 'function') throw new Error('YourGym’s Supabase connection is unavailable.');
    const endpoint = String(path || '');
    if (!endpoint.startsWith('/storage/v1/')) throw new Error('YourGym private-photo storage only permits Storage requests.');
    const permitted = [
      `/storage/v1/bucket/${PRIVATE_BUCKET}`,
      `/storage/v1/object/list/${PRIVATE_BUCKET}`,
      `/storage/v1/object/sign/${PRIVATE_BUCKET}/`,
      `/storage/v1/object/authenticated/${PRIVATE_BUCKET}/`,
      `/storage/v1/object/${PRIVATE_BUCKET}/`
    ];
    if (!permitted.some(prefix => endpoint.startsWith(prefix))) throw new Error('YourGym blocked an unexpected Storage bucket or endpoint.');
    return client.requestApi(endpoint, options);
  }
  async function readSharedTable(path) {
    const endpoint = String(path || '');
    const allowed = [
      /^\/rest\/v1\/equipment_catalog\?select=id,name,body_area,equipment_type,description,instructions,primary_muscles,secondary_muscles,associated_exercises,image_url,image_fallback_url,updated_at$/,
      /^\/rest\/v1\/equipment_references\?select=id,equipment_id,image_url,title,creator,license,license_url,source_url,sha256,updated_at&approved=eq\.true&image_url=not\.is\.null&order=equipment_id\.asc$/
    ];
    if (!allowed.some(pattern => pattern.test(endpoint))) throw new Error('YourGym blocked an unapproved shared-catalogue request.');
    return cloud.requestApi(endpoint, { method:'GET', useSession:false, cache:'default', headers:{ Accept:'application/json' } });
  }
  async function loadSupabaseData() {
    if (!configured) throw new Error('YourGym shared equipment library is not configured.');
    const [catalogue, references] = await Promise.all([
      readSharedTable('/rest/v1/equipment_catalog?select=id,name,body_area,equipment_type,description,instructions,primary_muscles,secondary_muscles,associated_exercises,image_url,image_fallback_url,updated_at'),
      readSharedTable('/rest/v1/equipment_references?select=id,equipment_id,image_url,title,creator,license,license_url,source_url,sha256,updated_at&approved=eq.true&image_url=not.is.null&order=equipment_id.asc')
    ]);
    if (!Array.isArray(catalogue) || !Array.isArray(references)) throw new Error('YourGym received an invalid shared catalogue response.');
    return { catalogue, references };
  }
  function localCatalogueAsRows() {
    const items = Array.isArray(window.YOURGYM_DATA?.equipment) ? window.YOURGYM_DATA.equipment : [];
    return items.filter(item => item?.id).map(item => ({
      id:String(item.id), name:String(item.name || item.id), body_area:String(item.bodyArea || 'Full Body'), equipment_type:String(item.equipmentType || item.category || 'Machines'),
      description:String(item.description || ''), instructions:String(item.howToUse || ''),
      primary_muscles:item.primaryMuscles || [], secondary_muscles:item.secondaryMuscles || [], associated_exercises:item.associatedExercises || [],
      image_url:item.image || '', image_fallback_url:item.imageFallback || ''
    }));
  }
  // The Google Sheet decides which machines exist and supplies their reference photos and
  // alternate names. Descriptions/muscles come from the Supabase catalogue (or the bundled
  // data) when the same machine is found there. Approved Supabase photos are added as
  // extra references. If the sheet cannot be read, the previous Supabase behaviour is used.
  function sheetPhotoAttribution(notes, pictureNumber, fallbackName) {
    const text = String(notes || '');
    const segments = text.split(/\s*\|\s*/).map(part => part.trim()).filter(Boolean);
    const pattern = new RegExp(`^Picture\\s*${pictureNumber}\\s*:\\s*(.*?)(?:\\s+Source:\\s*(https?:\\/\\/\\S+))?$`, 'i');
    let segment = segments.find(part => new RegExp(`^Picture\\s*${pictureNumber}\\s*:`, 'i').test(part)) || '';
    if (!segment && pictureNumber === 1) segment = segments.find(part => /\bSource:\s*https?:\/\//i.test(part)) || text;
    const match = segment.match(pattern);
    const title = String(segment.replace(/^Picture\s*\d+\s*:\s*/i, '').split(/\s+Source:/i)[0] || `${fallbackName} reference ${pictureNumber}`).trim();
    const source = match?.[2] || segment.match(/\bSource:\s*(https?:\/\/[^\s|)]+)/i)?.[1] || '';
    const rightsWarning = /not been independently cleared|confirm permission|reuse terms have not been independently cleared|check the product owner.?s terms/i.test(text);
    return {
      title:title.slice(0, 220), sourceUrl:source.replace(/[).,;]+$/, ''),
      license:rightsWarning ? 'Unverified — source notes require reuse-rights review' : 'Not specified — verify permission before redistribution'
    };
  }

  function uniqueLookupMatch(rows) {
    const distinct = new Map((Array.isArray(rows) ? rows : []).filter(Boolean).map(row => [String(row.id || ''), row]));
    return distinct.size === 1 ? [...distinct.values()][0] : null;
  }

  function mergeSheetWithCatalogue(sheet, supabase) {
    const sheetDb = window.YGSheetDatabase;
    const norm = sheetDb.normalizeName;
    const known = [...(supabase?.catalogue || []), ...localCatalogueAsRows()];
    const byId = new Map(known.filter(row => row?.id).map(row => [String(row.id), row]));
    const byName = new Map();
    const addLookup = (name, row) => {
      const key = norm(name);
      if (!key) return;
      if (!byName.has(key)) byName.set(key, []);
      byName.get(key).push(row);
    };
    for (const row of known) {
      addLookup(row.name, row);
      const aliases = Array.isArray(row.aliases) ? row.aliases : typeof row.aliases === 'string' ? row.aliases.split(/[;,|]+/) : [];
      aliases.forEach(alias => addLookup(alias, row));
    }
    const usedIds = new Set();
    const catalogue = [];
    const references = [];
    const seenUrl = new Set();
    for (const entry of sheet.rows) {
      // Resolve stable IDs first. Alias/name matching is allowed only when the
      // normalized key maps to exactly one existing catalogue row. Ambiguous
      // names remain separate sheet records rather than being silently merged.
      const explicitId = String(entry.explicitId || '');
      let match = explicitId ? byId.get(explicitId) || null : null;
      if (!match) {
        const aliasMatches = (Array.isArray(entry.aliases) ? entry.aliases : [])
          .flatMap(alias => byName.get(norm(alias)) || []);
        match = uniqueLookupMatch(aliasMatches);
      }
      if (!match) match = uniqueLookupMatch(byName.get(norm(entry.name)) || []);
      let id = String(match?.id || explicitId || sheetDb.slugify(entry.name));
      if (!validEquipmentId(id)) id = `sheet-${sheetDb.hashString(entry.name)}`;
      if (usedIds.has(id)) id = `${id}-${sheetDb.hashString(entry.name)}`;
      usedIds.add(id);
      catalogue.push({
        ...(match || {}), id, name:entry.name,
        body_area:entry.bodyArea || match?.body_area || 'Full Body',
        equipment_type:entry.equipmentType || match?.equipment_type || 'Machines',
        description:match?.description || entry.visualDescription || entry.keyVisualCues || '', instructions:match?.instructions || '',
        aliases:entry.aliases, siglip_text_prompt:String(entry.siglipTextPrompt || ''), sheet_notes:String(entry.notes || ''),
        distinguishing_notes:String(entry.distinguishingNotes || ''), visual_description:String(entry.visualDescription || ''),
        key_visual_cues:String(entry.keyVisualCues || ''), common_confusions:String(entry.commonConfusions || ''),
        required_reference_views:String(entry.requiredReferenceViews || ''), sheet_backed:true,
        image_url:match?.image_url || entry.urls[0] || '', image_fallback_url:match?.image_fallback_url || entry.urls[1] || entry.urls[0] || ''
      });
      const photoRefs = Array.isArray(entry.photoRefs) && entry.photoRefs.length
        ? entry.photoRefs
        : entry.urls.map((url, index) => ({ number:index + 1, url }));
      photoRefs.forEach(photo => {
        const url = String(photo?.url || '');
        const pictureNumber = Math.max(1, Number(photo?.number) || 1);
        if (!url || seenUrl.has(`${id}|${url}`)) return;
        seenUrl.add(`${id}|${url}`);
        const attribution = sheetPhotoAttribution(entry.notes, pictureNumber, entry.name);
        references.push({
          id:`sheet:${id}:${pictureNumber}:${sheetDb.hashString(url)}`, equipment_id:id, image_url:url,
          title:attribution.title || `${entry.name} (Google Sheet photo ${pictureNumber})`, creator:'',
          license:attribution.license, license_url:'', source_url:attribution.sourceUrl || '', sha256:'',
          updated_at:sheetDb.hashString(url), sheet:true, attributionVerified:false
        });
      });
    }
    // Approved Supabase photos for the same machines add extra visual examples.
    const catalogueIds = new Set(catalogue.map(row => String(row.id)));
    const idByName = new Map();
    for (const row of catalogue) {
      const key = norm(row.name);
      if (!key) continue;
      if (!idByName.has(key)) idByName.set(key, []);
      idByName.get(key).push(row);
    }
    for (const ref of supabase?.references || []) {
      const source = (supabase.catalogue || []).find(row => String(row.id) === String(ref.equipment_id));
      const nameMatch = source ? uniqueLookupMatch(idByName.get(norm(source.name)) || []) : null;
      const targetId = source && catalogueIds.has(String(source.id)) ? String(source.id) : String(nameMatch?.id || '');
      if (!targetId || seenUrl.has(`${targetId}|${ref.image_url}`)) continue;
      seenUrl.add(`${targetId}|${ref.image_url}`);
      references.push({ ...ref, equipment_id:targetId });
    }
    return { catalogue, references, source:sheet.source, tab:sheet.tab };
  }
  async function loadSharedData(force = false) {
    if (!force && sharedCache && Date.now() - sharedCacheAt < SHARED_CACHE_MS) return sharedCache;
    if (sharedFetchPromise) return sharedFetchPromise;
    sharedFetchPromise = (async () => {
      let supabase = null;
      let supabaseError = null;
      let sheet = null;
      let sheetError = '';
      const sheetTask = window.YGSheetDatabase?.load
        ? window.YGSheetDatabase.load().catch(error => {
            sheetError = String(error?.message || error || 'Unknown Google Sheets error');
            console.warn('YourGym could not read the Google Sheet equipment database.', error);
            return null;
          })
        : Promise.resolve(null);
      const supabaseTask = loadSupabaseData().catch(error => { supabaseError = error; return null; });
      [sheet, supabase] = await Promise.all([sheetTask, supabaseTask]);
      if (sheet?.rows?.length) {
        sharedCache = {
          ...mergeSheetWithCatalogue(sheet, supabase),
          sheetBacked:true,
          sheetSource:String(sheet.source || 'google-sheet'),
          sheetError:'',
          referencePhotoCount:Number(sheet.referencePhotoCount) || sheet.rows.reduce((sum, row) => sum + (Array.isArray(row.urls) ? row.urls.length : 0), 0)
        };
      } else if (supabase) {
        sharedCache = {
          ...supabase,
          source:'supabase-read-only-shared-catalogue',
          sheetBacked:false,
          sheetSource:'',
          sheetError:sheetError || 'The live Google Sheet could not be loaded or parsed.',
          supabaseFallback:true
        };
      } else {
        const detail = sheetError || String(supabaseError?.message || 'YourGym shared equipment library is unavailable.');
        throw new Error(detail);
      }
      sharedCacheAt = Date.now();
      return sharedCache;
    })().finally(() => { sharedFetchPromise = null; });
    return sharedFetchPromise;
  }
  function encodePath(path) { return String(path || '').split('/').filter(Boolean).map(encodeURIComponent).join('/'); }
  function validEquipmentId(value) { return /^[a-z0-9][a-z0-9_-]{1,90}$/i.test(String(value || '')); }
  function referenceImageProxyUrl(referenceId) {
    const config = window.YG_SUPABASE_CONFIG || {};
    const base = String(config.url || cloud?.config?.url || '').replace(/\/+$/, '');
    const id = String(referenceId || '');
    if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(base) || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) return '';
    return `${base}/functions/v1/yourgym-equipment-reference-image?id=${encodeURIComponent(id)}`;
  }
  function secureImageUrl(value) {
    try { const url = new URL(String(value || '').trim()); return url.protocol === 'https:' && !url.username && !url.password ? url.href : ''; }
    catch { return ''; }
  }
  function validStoragePath(value, equipmentId = '') {
    const path = String(value || '').replace(/^\/+/, '');
    if (!path || path.includes('..') || path.includes('\\') || path.startsWith('/')) return false;
    return !equipmentId || path.startsWith(`${equipmentId}/`);
  }
  function projectRefFromConfig() {
    try { return new URL(String(window.YGCloudAuth?.config?.url || '')).hostname.split('.')[0] || 'unknown'; }
    catch { return 'unknown'; }
  }
  function errorDetails(error) {
    return {
      message:String(error?.message || error || 'Unknown request error'),
      status:Number(error?.status) || 0,
      code:String(error?.code || ''),
      details:String(error?.details || ''),
      hint:String(error?.hint || ''),
      networkError:Number(error?.status) === 0
    };
  }
  function isMissingObjectOrBucket(error) {
    return Number(error?.status) === 404 ||
      ['NoSuchBucket', 'NotFound', 'NoSuchKey'].includes(String(error?.code || '')) ||
      /bucket not found|no such bucket|object.*not found|does not exist/i.test(String(error?.message || ''));
  }
  function isBucketConfiguration(bucket, expectedPublic) {
    if (!bucket || bucket.id !== PRIVATE_BUCKET) return false;
    if (Boolean(bucket.public) !== Boolean(expectedPublic)) return false;
    const allowed = Array.isArray(bucket.allowed_mime_types) ? bucket.allowed_mime_types : [];
    if (BUCKET_MIME_TYPES.some(type => !allowed.includes(type))) return false;
    const sizeLimit = Number(bucket.file_size_limit || 0);
    return sizeLimit === MAX_FILE_BYTES;
  }
  async function getPrivateBucket(accessToken) {
    return request(`/storage/v1/bucket/${PRIVATE_BUCKET}`, { method:'GET', authenticated:true, accessToken });
  }
  async function ensurePrivateBucket(accessToken) {
    const token = String(accessToken || '');
    if (!token) throw Object.assign(new Error('Sign in is required to use your private photo uploads.'), { status:401, code:'missing_session' });
    let bucket;
    try { bucket = await getPrivateBucket(token); }
    catch (error) {
      if (isMissingObjectOrBucket(error)) {
        throw new Error(`The private photo bucket "${PRIVATE_BUCKET}" has not been provisioned yet. Run the YourGym database setup and bucket provisioning steps once. YourGym no longer creates storage buckets from member accounts.`);
      }
      throw error;
    }
    if (!isBucketConfiguration(bucket, false)) {
      throw new Error(`The private bucket "${PRIVATE_BUCKET}" is not configured as private with the required 8 MB image/JSON limits. Check its settings in Supabase Storage.`);
    }
    return bucket;
  }
  async function mapWithConcurrency(items, concurrency, mapper) {
    const source = Array.isArray(items) ? items : [];
    const output = new Array(source.length);
    let cursor = 0;
    const workerCount = Math.max(1, Math.min(Number(concurrency) || 1, source.length || 1));
    await Promise.all(Array.from({ length:workerCount }, async () => {
      while (cursor < source.length) {
        const index = cursor++;
        try { output[index] = await mapper(source[index], index); }
        catch (error) { output[index] = { __error:error }; }
      }
    }));
    return output;
  }
  async function signedObjectUrl(path) {
    const data = await request(`/storage/v1/object/sign/${PRIVATE_BUCKET}/${encodePath(path)}`, {
      method:'POST', authenticated:true, body:{ expiresIn:3600 }
    });
    const signed = String(data?.signedURL || data?.signedUrl || '');
    if (!signed) throw new Error('Supabase did not return a signed private photo URL.');
    return window.YGCloudAuth.resolveSupabaseUrl(signed);
  }
  async function listStorageObjects(prefix, accessToken, limit = 1000) {
    const all = [];
    const pageSize = Math.max(1, Math.min(1000, Number(limit) || 1000));
    for (let offset = 0; offset < 10000; offset += pageSize) {
      const rows = await request(`/storage/v1/object/list/${PRIVATE_BUCKET}`, {
        method:'POST', authenticated:true, accessToken,
        body:{ prefix:String(prefix || ''), limit:pageSize, offset, sortBy:{ column:'name', order:'asc' } }
      });
      const page = Array.isArray(rows) ? rows : [];
      all.push(...page);
      if (page.length < pageSize) break;
    }
    return all;
  }
  function isImageObjectName(value) { return /\.(?:jpe?g|png|webp)$/i.test(String(value || '')); }
  function joinStoragePath(prefix, name) {
    const left = String(prefix || '').replace(/^\/+|\/+$/g, '');
    const right = String(name || '').replace(/^\/+/, '');
    if (!left) return right;
    if (right === left || right.startsWith(`${left}/`)) return right;
    return `${left}/${right}`;
  }
  function equipmentFolderFromName(name, userId) {
    let value = String(name || '').replace(/^\/+|\/+$/g, '');
    const prefix = `${userId}/`;
    if (value.startsWith(prefix)) value = value.slice(prefix.length);
    const folder = value.split('/')[0] || '';
    return validEquipmentId(folder) ? folder : '';
  }
  async function listPrivateStoragePhotos(accessToken, userId) {
    const token = String(accessToken || '');
    const owner = String(userId || '');
    if (!token || !owner) return [];
    const rootRows = await listStorageObjects(`${owner}/`, token);
    const folderNames = new Set();
    const directFiles = [];
    for (const row of rootRows) {
      const rawName = String(row?.name || '');
      if (!rawName) continue;
      const normalized = joinStoragePath(owner, rawName);
      if (isImageObjectName(rawName)) {
        const parts = normalized.split('/');
        if (parts.length >= 3 && parts[0] === owner && parts[1]) directFiles.push({ equipmentId:parts[1], path:normalized, row });
      } else {
        const folder = equipmentFolderFromName(rawName, owner);
        if (folder) folderNames.add(folder);
      }
    }
    const nested = await mapWithConcurrency([...folderNames], 8, async equipmentId => {
      const prefix = `${owner}/${equipmentId}/`;
      const rows = await listStorageObjects(prefix, token);
      return rows.filter(row => isImageObjectName(row?.name)).map(row => ({ equipmentId, path:joinStoragePath(prefix, row.name), row }));
    });
    const unique = new Map();
    for (const photo of [...directFiles, ...nested.filter(Array.isArray).flat()]) {
      if (validEquipmentId(photo.equipmentId) && photo.path.startsWith(`${owner}/${photo.equipmentId}/`)) unique.set(photo.path, photo);
    }
    return [...unique.values()];
  }
  async function readPhotoAttribution(photoPath, accessToken) {
    const sidecar = `${photoPath}.metadata.json`;
    try {
      const value = await request(`/storage/v1/object/authenticated/${PRIVATE_BUCKET}/${encodePath(sidecar)}`, { method:'GET', authenticated:true, accessToken });
      return value && typeof value === 'object' ? value : {};
    } catch (error) {
      if (isMissingObjectOrBucket(error)) return {};
      console.warn('YourGym could not read private photo attribution metadata.', error);
      return {};
    }
  }
  async function privateReference(entry, accessToken) {
    const [src, attribution] = await Promise.all([signedObjectUrl(entry.path), readPhotoAttribution(entry.path, accessToken)]);
    const file = entry.path.split('/').pop() || '';
    const hashFromName = file.match(/^commons-([a-f0-9]{64})\./i)?.[1] || '';
    return {
      id:`private:${entry.path}`, equipmentId:String(entry.equipmentId), src,
      origin:'private-user-storage', updatedAt:entry.row?.updated_at || entry.row?.created_at || attribution.created_at || '',
      attribution:{
        title:attribution.title || '', creator:attribution.creator || '', license:attribution.license || '',
        licenseUrl:attribution.license_url || '', sourceUrl:attribution.source_url || '', sha256:attribution.sha256 || hashFromName
      }
    };
  }
  async function getReferenceLibrary(options = {}) {
    const sharedData = await loadSharedData(options?.forceRefresh === true);
    const catalogueById = new Map(sharedData.catalogue.map(row => [String(row.id), row]));
    const shared = sharedData.references.map(row => {
      const equipmentId = String(row.equipment_id || '');
      const src = referenceImageProxyUrl(row.id) || secureImageUrl(row.image_url);
      if (!validEquipmentId(equipmentId) || !catalogueById.has(equipmentId) || !src) return null;
      return {
        id:`shared:${row.id || `${equipmentId}:${src}`}`, equipmentId,
        equipmentName:String(catalogueById.get(equipmentId)?.name || equipmentId), src,
        origin:'supabase-shared-approved-reference', updatedAt:String(row.updated_at || ''),
        attribution:{ title:String(row.title || ''), creator:String(row.creator || ''), license:String(row.license || 'Unverified; verify before redistribution'), licenseUrl:String(row.license_url || ''), sourceUrl:String(row.source_url || ''), sha256:String(row.sha256 || '') }
      };
    }).filter(Boolean);
    let privateRows = [];
    let privateError = '';
    let session = null;
    if (configured) { try { session = await window.YGCloudAuth?.getSession?.(); } catch (error) { privateError = String(error?.message || error); } }
    const token = String(session?.access_token || '');
    const userId = String(session?.user?.id || '');
    if (configured && token && userId) {
      try {
        await ensurePrivateBucket(token);
        const storedPhotos = await listPrivateStoragePhotos(token, userId);
        const mapped = await mapWithConcurrency(storedPhotos, 8, entry => privateReference(entry, token));
        privateRows = mapped.filter(row => !row?.__error && row?.src);
      } catch (error) {
        privateError = String(error?.message || error);
        console.warn('YourGym could not load this account’s optional private photo references.', error);
      }
    }
    const deduped = new Map();
    for (const row of [...shared, ...privateRows]) {
      const key = `${row.equipmentId}:${row.id}`;
      if (!deduped.has(key)) deduped.set(key, row);
    }
    const references = [...deduped.values()];
    const sharedEquipmentIds = new Set(shared.map(row => row.equipmentId));
    return {
      references, sharedReferences:shared, privateReferences:privateRows,
      referenceCount:references.length, sharedCount:shared.length, privateCount:privateRows.length,
      coveredEquipmentCount:new Set(references.map(row => row.equipmentId)).size,
      sharedCoveredEquipmentCount:sharedEquipmentIds.size,
      equipmentRows:sharedData.catalogue, equipmentCount:sharedData.catalogue.length,
      privateError, storageBacked:false, postgrestBacked:true, sheetBacked:Boolean(sharedCache?.source && /google-sheet/.test(sharedCache.source)),
      databaseKind:'supabase-read-only-shared-reference-library'
    };
  }
  async function uploadPrivateObject(path, body, accessToken, contentType) {
    const form = new FormData();
    form.append('cacheControl', '31536000');
    if (contentType && body instanceof Blob && body.type !== contentType) body = new Blob([body], { type:contentType });
    form.append('', body, String(path || '').split('/').pop() || 'yourgym-upload.bin');
    await request(`/storage/v1/object/${PRIVATE_BUCKET}/${encodePath(path)}`, {
      method:'POST', authenticated:true, accessToken, body:form, headers:{ 'x-upsert':'false' }
    });
  }
  function dataUrlToBlob(dataUrl) {
    const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/i.exec(String(dataUrl || ''));
    if (!match) throw new Error('Choose a valid JPG, PNG, or WebP reference photo.');
    const binary = atob(match[2]);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    return new Blob([bytes], { type:match[1].toLowerCase() });
  }
  async function sha256(blob) {
    const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
    return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  }
  async function writePhotoAttribution(photoPath, metadata, accessToken) {
    const sidecarPath = `${photoPath}.metadata.json`;
    const payload = {
      schema_version:1, equipment_id:String(metadata?.equipment_id || ''), sha256:String(metadata?.sha256 || ''),
      title:String(metadata?.title || ''), creator:String(metadata?.creator || ''), license:String(metadata?.license || ''),
      license_url:String(metadata?.license_url || ''), source_url:String(metadata?.source_url || ''),
      source:String(metadata?.source || 'user-upload'), created_at:String(metadata?.created_at || new Date().toISOString())
    };
    await uploadPrivateObject(sidecarPath, new Blob([JSON.stringify(payload)], { type:'application/json' }), accessToken, 'application/json');
    return payload;
  }
  async function savePrivateReference(equipmentId, dataUrl) {
    if (!validEquipmentId(equipmentId)) throw new Error('Choose a valid equipment item first.');
    const auth = window.YGCloudAuth;
    const session = await auth?.getSession?.();
    const token = String(session?.access_token || '');
    const userId = String(session?.user?.id || '');
    if (!auth?.configured || !token || !userId) throw new Error('Sign in with your existing YourGym account to save a private cloud reference.');
    await ensurePrivateBucket(token);
    const blob = dataUrlToBlob(dataUrl);
    if (blob.size > MAX_FILE_BYTES) throw new Error('The reference photo is larger than the 8 MB private cloud limit.');
    const hash = await sha256(blob);
    const extension = blob.type === 'image/png' ? 'png' : blob.type === 'image/webp' ? 'webp' : 'jpg';
    const path = `${userId}/${equipmentId}/member-${crypto.randomUUID()}.${extension}`;
    await uploadPrivateObject(path, blob, token, blob.type);
    try {
      await writePhotoAttribution(path, {
        equipment_id:equipmentId, sha256:hash, title:'Member-provided equipment photo',
        creator:'YourGym member', license:'Private user-contributed photo', source:'user-upload'
      }, token);
      return { saved:true, id:`private:${path}`, private:true, storageBacked:true };
    } catch (error) {
      try { await request(`/storage/v1/object/${PRIVATE_BUCKET}/${encodePath(path)}`, { method:'DELETE', authenticated:true, accessToken:token }); } catch {}
      throw error;
    }
  }
  function catalogItemFromRemote(row, references = []) {
    const bodyArea = String(row.body_area || 'Full Body');
    const equipmentType = String(row.equipment_type || 'Machines');
    const refs = references.filter(photo => photo.equipmentId === String(row.id));
    const image = secureImageUrl(row.image_url) || refs[0]?.src || '';
    const fallback = secureImageUrl(row.image_fallback_url) || refs[1]?.src || image;
    return {
      id:String(row.id), name:String(row.name || row.id), bodyArea, equipmentType, category:equipmentType,
      icon:String(row.id) === 'dumbbells' ? '◉' : '▤', image, imageFallback:fallback,
      imageKind:row.sheet_backed ? 'google-sheet-reference' : 'supabase-shared-reference',
      description:String(row.description || row.visual_description || row.key_visual_cues || `${row.name || row.id} in the shared YourGym equipment catalogue.`),
      howToUse:String(row.instructions || 'Check the equipment setup and adjustments before use. Use a controlled range of motion and ask a qualified instructor if the setup is unfamiliar.'),
      primaryMuscles:Array.isArray(row.primary_muscles) ? row.primary_muscles : [],
      secondaryMuscles:Array.isArray(row.secondary_muscles) ? row.secondary_muscles : [],
      associatedExercises:Array.isArray(row.associated_exercises) ? row.associated_exercises : [],
      aliases:Array.isArray(row.aliases) ? row.aliases : [],
      siglipTextPrompt:String(row.siglip_text_prompt || ''),
      distinguishingNotes:String(row.distinguishing_notes || ''),
      visualDescription:String(row.visual_description || ''),
      keyVisualCues:String(row.key_visual_cues || ''),
      commonConfusions:String(row.common_confusions || ''),
      requiredReferenceViews:String(row.required_reference_views || ''),
      sheetNotes:String(row.sheet_notes || ''),
      referenceImages:refs.map(photo => ({ src:photo.src, source:photo.attribution?.sourceUrl || '', credit:photo.attribution?.creator || '', license:photo.attribution?.license || 'Unverified; verify before redistribution' }))
    };
  }
  async function syncCatalog(localCatalog = [], options = {}) {
    const local = Array.isArray(localCatalog) ? localCatalog : [];
    const bundle = await loadSharedData(options?.forceRefresh === true);
    const localById = new Map(local.map(item => [String(item?.id || ''), item]));
    const references = bundle.references.map(row => {
      const src = secureImageUrl(row.image_url);
      return src ? { equipmentId:String(row.equipment_id || ''), src, attribution:{ sourceUrl:String(row.source_url || ''), creator:String(row.creator || ''), license:String(row.license || 'Unverified; verify before redistribution') } } : null;
    }).filter(Boolean);
    const remoteById = new Map(bundle.catalogue.map(row => [String(row.id), row]));
    const equipment = bundle.catalogue.map(row => {
      const remote = catalogItemFromRemote(row, references);
      const existing = localById.get(remote.id);
      return existing ? {
        ...existing, ...remote, aliases:remote.aliases,
        description:String(row.description || existing.description || remote.description),
        howToUse:String(row.instructions || existing.howToUse || remote.howToUse)
      } : remote;
    });
    // Preserve any bundled-only item temporarily if the online catalogue is incomplete.
    const remoteIds = new Set(remoteById.keys());
    for (const item of local) if (item?.id && !remoteIds.has(String(item.id))) equipment.push(item);
    return {
      equipment, source:bundle.sheetBacked ? String(bundle.sheetSource || 'google-sheet') : String(bundle.source || 'supabase-fallback'), synced:true,
      remoteCount:bundle.catalogue.length, addedCount:Math.max(0, bundle.catalogue.length - local.length),
      sharedPhotoCount:bundle.references.length, referencePhotoCount:Number(bundle.referencePhotoCount) || bundle.references.length,
      postgrestBacked:Boolean(bundle.postgrestBacked || configured), sheetBacked:bundle.sheetBacked === true,
      sheetLive:bundle.sheetSource === 'google-sheet', sheetSource:String(bundle.sheetSource || ''),
      sheetTab:String(bundle.tab || ''), sheetError:String(bundle.sheetError || '')
    };
  }
  async function buildCommonsPhotoLibrary(items = []) {
    const library = await getReferenceLibrary({ forceRefresh:true });
    const equipment = (Array.isArray(items) ? items : []).filter(item => item?.id);
    const counts = new Map();
    for (const row of library.sharedReferences) counts.set(row.equipmentId, (counts.get(row.equipmentId) || 0) + 1);
    const missing = equipment.filter(item => (counts.get(item.id) || 0) < 3).map(item => ({ id:item.id, name:item.name, saved:counts.get(item.id) || 0, target:3 }));
    return {
      sharedLibrary:true, targetPerEquipment:3, equipmentCount:equipment.length,
      coveredEquipmentCount:new Set(library.sharedReferences.map(row => row.equipmentId)).size,
      fullCoverageCount:equipment.filter(item => (counts.get(item.id) || 0) >= 3).length,
      missing, errors:[], storageBacked:false, postgrestBacked:true, sheetBacked:Boolean(sharedCache?.source && /google-sheet/.test(sharedCache.source)),
      referenceCount:library.referenceCount, sharedCount:library.sharedCount, privateCount:library.privateCount
    };
  }
  async function databaseStats() {
    const library = await getReferenceLibrary();
    return { ...library, storage:'Supabase read-only shared catalogue + approved references + private member corrections + local SigLIP 2 cache', databaseKind:'supabase-read-only-shared-reference-library', sharedDatabase:true, privatePhotoLibrary:true, privateBucket:PRIVATE_BUCKET, privatePhotoGoal:3, postgrestBacked:true, sheetBacked:Boolean(sharedCache?.source && /google-sheet/.test(sharedCache.source)) };
  }
  window.YGSupabaseVision = Object.freeze({
    configured, privateBucket:PRIVATE_BUCKET,
    syncCatalog, getReferenceLibrary, savePrivateReference, buildCommonsPhotoLibrary,
    databaseStats, refreshSharedLibrary:() => loadSharedData(true)
  });
})();
