/* Local Qwen vision adapter for YourGym Desktop. All inference stays on 127.0.0.1 via Electron IPC. */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.YGOllamaVision = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null), function () {
  'use strict';
  const MODEL_TAG = 'qwen3.5:9b';
  const MAX_DATABASE_CANDIDATES = 5;
  const MIN_REFERENCE_COVERAGE = 0.66;
  const MAX_CANDIDATES = 100;
  const MAX_IMAGE_BASE64_CHARS = 3_000_000;

  function diagnostic(event, details = {}) {
    try { const task = typeof window !== 'undefined' ? window.yourgymDesktop?.logScannerDiagnostic?.({ event, details }) : null; if (task?.catch) task.catch(() => {}); } catch {}
  }
  function cleanText(value, max = 120) {
    return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  }
  function normalizeName(value) {
    return cleanText(value, 160).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  }
  function buildCandidatePayload(catalog, allowedEquipmentIds, rankedRows = []) {
    const allowed = new Set((Array.isArray(allowedEquipmentIds) ? allowedEquipmentIds : []).map(String));
    const ranking = new Map((Array.isArray(rankedRows) ? rankedRows : []).map((row, index) => [
      String(row?.item?.id || row?.id || ''),
      { rank:Number(row?.databaseRank) || index + 1, score:confidenceValue(row?.score ?? row?.siglipScore) }
    ]));
    const source = Array.isArray(catalog) ? catalog : [];
    const rows = source.filter(item => item && typeof item.id === 'string' && typeof item.name === 'string' && (!allowed.size || allowed.has(item.id)));
    if (ranking.size) rows.sort((a, b) => (ranking.get(a.id)?.rank || 9999) - (ranking.get(b.id)?.rank || 9999));
    return rows.slice(0, MAX_CANDIDATES).map(item => {
      const database = ranking.get(String(item.id));
      return {
        id:cleanText(item.id, 96),
        name:cleanText(item.name, 100),
        area:cleanText(item.bodyArea || item.body_area || 'General', 40),
        type:cleanText(item.equipmentType || item.equipment_type || item.category || 'Gym equipment', 50),
        aliases:(Array.isArray(item.aliases) ? item.aliases : String(item.aliases || '').split(/[;,|]+/))
          .map(alias => cleanText(alias, 45)).filter(Boolean).slice(0, 3),
        visualCue:cleanText([
          item.visualDescription, item.keyVisualCues, item.distinguishingNotes,
          item.siglip_text_prompt, item.siglipTextPrompt, item.description,
          item.sheetNotes, item.commonConfusions
        ].filter(Boolean).join(' | '), 220),
        referencePhotoCount:Array.isArray(item.referenceImages) ? item.referenceImages.filter(photo => /^https:\/\//i.test(String(photo?.src || ''))).length : 0,
        databaseRank:database?.rank || 0,
        databaseScore:database?.score || 0
      };
    });
  }
  function buildDatabaseShortlist(retrievalRows, catalog, allowedEquipmentIds, maximum = MAX_DATABASE_CANDIDATES) {
    const items = Array.isArray(catalog) ? catalog : [];
    const byId = new Map(items.filter(item => item && typeof item.id === 'string').map(item => [String(item.id), item]));
    const allowed = new Set((Array.isArray(allowedEquipmentIds) ? allowedEquipmentIds : []).map(String));
    const seen = new Set();
    const rows = [];
    for (const row of Array.isArray(retrievalRows) ? retrievalRows : []) {
      const id = String(row?.item?.id || row?.id || '');
      if (!id || seen.has(id) || (allowed.size && !allowed.has(id)) || !byId.has(id)) continue;
      seen.add(id);
      rows.push({
        item:byId.get(id),
        score:confidenceValue(row?.score ?? row?.siglipScore),
        databaseRank:rows.length + 1,
        referencePhoto:String(row?.referencePhoto || '').trim(),
        referencePhotos:Array.isArray(row?.referencePhotos) ? row.referencePhotos.slice(0, 4).map(value => String(value || '').trim()).filter(value => /^https:\/\//i.test(value)) : [],
        indexedReferenceCount:Math.max(0, Number(row?.referenceCount) || 0)
      });
      if (rows.length >= Math.max(1, Math.min(MAX_DATABASE_CANDIDATES, Number(maximum) || MAX_DATABASE_CANDIDATES))) break;
    }
    return rows;
  }
  async function mapWithConcurrency(values, concurrency, mapper, onCompleted = null) {
    const source = Array.isArray(values) ? values : [];
    const output = new Array(source.length);
    let cursor = 0;
    const workers = Math.max(1, Math.min(Math.max(1, Number(concurrency) || 1), source.length || 1));
    await Promise.all(Array.from({ length:workers }, async () => {
      while (cursor < source.length) {
        const index = cursor++;
        try { output[index] = await mapper(source[index], index); }
        catch (error) { output[index] = { error:String(error?.message || error) }; }
        finally { try { onCompleted?.(source[index], index, output[index]); } catch {} }
      }
    }));
    return output;
  }
  function imageSourceToBase64(sourceUrl, maxDimension = 768, quality = 0.78) {
    return new Promise((resolve, reject) => {
      if (typeof sourceUrl !== 'string' || !/^(?:blob:|data:image\/|https:\/\/)/i.test(sourceUrl)) {
        reject(new Error('YourGym could not prepare the selected photo for Qwen.'));
        return;
      }
      const image = new Image();
      image.onload = () => {
        try {
          const longest = Math.max(image.naturalWidth || image.width, image.naturalHeight || image.height);
          if (!longest) throw new Error('The selected photo has no usable image dimensions.');
          const scale = Math.min(1, Math.max(320, Number(maxDimension) || 768) / longest);
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round((image.naturalWidth || image.width) * scale));
          canvas.height = Math.max(1, Math.round((image.naturalHeight || image.height) * scale));
          const context = canvas.getContext('2d');
          if (!context) throw new Error('YourGym could not prepare the image canvas.');
          context.imageSmoothingEnabled = true;
          context.imageSmoothingQuality = 'high';
          context.drawImage(image, 0, 0, canvas.width, canvas.height);
          let dataUrl = canvas.toDataURL('image/jpeg', Math.max(0.45, Math.min(0.9, Number(quality) || 0.78)));
          if (dataUrl.length > MAX_IMAGE_BASE64_CHARS + 64) dataUrl = canvas.toDataURL('image/jpeg', 0.55);
          const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
          if (!base64 || base64.length > MAX_IMAGE_BASE64_CHARS) throw new Error('The photo is too large to send to the local model. Try a smaller or lower-resolution image.');
          resolve(base64);
        } catch (error) { reject(error); }
      };
      image.onerror = () => reject(new Error('YourGym could not read the selected photo. Try another image.'));
      image.src = sourceUrl;
    });
  }
  function parseModelJson(content) {
    let text = String(content || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    try { return JSON.parse(text); } catch {}
    const first = text.indexOf('{');
    const last = text.lastIndexOf('}');
    if (first >= 0 && last > first) {
      try { return JSON.parse(text.slice(first, last + 1)); } catch {}
    }
    throw new Error('Qwen returned a response that was not valid JSON. Try scanning again.');
  }
  function confidenceValue(value) {
    let number = Number(value);
    if (!Number.isFinite(number)) return 0;
    if (number > 1 && number <= 100) number /= 100;
    return Math.max(0, Math.min(1, number));
  }
  function normalizeReply(content, catalog) {
    const parsed = typeof content === 'string' ? parseModelJson(content) : content;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Qwen did not return an equipment identification result.');
    const items = Array.isArray(catalog) ? catalog : [];
    const byId = new Map(items.map(item => [String(item.id), item]));
    const byName = new Map();
    for (const item of items) {
      const aliases = Array.isArray(item.aliases) ? item.aliases : String(item.aliases || '').split(/[;,|]+/);
      for (const key of [item.name, ...aliases]) {
        const normalized = normalizeName(key);
        if (normalized && !byName.has(normalized)) byName.set(normalized, item);
      }
    }
    const resolveItem = value => {
      const id = cleanText(value, 100);
      if (byId.has(id)) return byId.get(id);
      return byName.get(normalizeName(value)) || null;
    };
    const uncertain = parsed.uncertain === true || parsed.needs_review === true || parsed.confident === false;
    const rows = new Map();
    const add = (rawId, rawConfidence, reason = '') => {
      const item = resolveItem(rawId);
      if (!item) return;
      const score = confidenceValue(rawConfidence);
      const current = rows.get(item.id);
      if (!current || score > current.score) rows.set(item.id, {
        item, score, qwenConfidence:score, qwenReason:cleanText(reason, 260)
      });
    };
    const bestId = parsed.equipment_id ?? parsed.best_match_id ?? parsed.item_id ?? parsed.equipment_name ?? '';
    add(bestId, parsed.confidence ?? parsed.score, parsed.evidence ?? parsed.reason ?? '');
    const alternatives = Array.isArray(parsed.alternatives) ? parsed.alternatives : Array.isArray(parsed.candidates) ? parsed.candidates : [];
    for (const row of alternatives.slice(0, 8)) {
      if (!row || typeof row !== 'object') continue;
      add(row.equipment_id ?? row.id ?? row.name ?? row.equipment_name, row.confidence ?? row.score, row.reason ?? row.evidence ?? '');
    }
    const results = [...rows.values()].sort((a, b) => b.score - a.score).slice(0, 3);
    if (!results.length) throw new Error('Qwen could not match the photo to a valid YourGym category. Try a clearer photo with the entire machine visible.');
    return {
      results,
      uncertain,
      evidence:cleanText(parsed.evidence ?? parsed.reason ?? results[0].qwenReason, 320),
      rawMatch:cleanText(bestId, 100)
    };
  }
  function normalizePairwiseReply(content, candidate) {
    const parsed = typeof content === 'string' ? parseModelJson(content) : content;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Qwen did not return a structured reference-photo comparison.');
    }
    const candidateId = String(candidate?.id || '');
    const candidateName = String(candidate?.name || '');
    if (!candidateId || !candidateName) throw new Error('The database candidate is missing its ID or name.');

    const idFields = ['candidate_id', 'matched_equipment_id', 'equipment_id', 'best_match_id', 'item_id', 'equipment_name', 'machine_name'];
    let returnedId = '';
    let returnedIdField = '';
    for (const field of idFields) {
      if (parsed[field] !== undefined && parsed[field] !== null && String(parsed[field]).trim()) {
        returnedId = cleanText(parsed[field], 120);
        returnedIdField = field;
        break;
      }
    }
    const candidateKeys = new Set([
      normalizeName(candidateId),
      normalizeName(candidateName),
      ...(Array.isArray(candidate.aliases) ? candidate.aliases : String(candidate.aliases || '').split(/[;,|]+/)).map(normalizeName)
    ].filter(Boolean));
    const returnedKey = normalizeName(returnedId);
    const returnedIdMatches = Boolean(returnedKey && candidateKeys.has(returnedKey));
    const unknownKeys = new Set(['unknown', 'none', 'no match', 'not sure', 'different machine', 'not same', 'not a match']);
    const explicitlyUnknown = Boolean(returnedId) && unknownKeys.has(returnedKey);

    const decisionFields = ['same_machine_type', 'sameMachineType', 'is_match', 'isMatch', 'matches_candidate', 'matchesCandidate', 'same_machine', 'sameMachine', 'match', 'verdict', 'decision'];
    let rawDecision;
    let decisionField = '';
    for (const field of decisionFields) {
      if (parsed[field] !== undefined && parsed[field] !== null) {
        rawDecision = parsed[field];
        decisionField = field;
        break;
      }
    }
    const parseBoolean = value => {
      if (typeof value === 'boolean') return value;
      if (typeof value === 'number') return value === 1 ? true : value === 0 ? false : null;
      if (typeof value !== 'string') return null;
      const token = normalizeName(value);
      if (['true', 'yes', 'y', 'match', 'matches', 'same', 'same machine', 'same machine type', 'correct'].includes(token)) return true;
      if (['false', 'no', 'n', 'no match', 'different', 'different machine', 'not same', 'not a match', 'unknown', 'reject'].includes(token)) return false;
      return null;
    };
    let matched = parseBoolean(rawDecision);
    if (matched === null) {
      if (returnedIdMatches) matched = true;
      else if (returnedId || explicitlyUnknown) matched = false;
    }
    if (matched === null) {
      throw new Error(`Qwen comparison omitted a recognized yes/no decision (fields: ${Object.keys(parsed).slice(0, 12).join(', ') || 'none'}).`);
    }
    // A positive decision must refer to this exact shortlisted category. A model
    // cannot approve a different equipment ID during a one-candidate comparison.
    if (matched && returnedId && !returnedIdMatches) matched = false;
    if (matched && !returnedId) {
      throw new Error('Qwen marked the comparison as a match but did not return the required candidate ID.');
    }

    const confidenceRaw = parsed.confidence ?? parsed.match_confidence ?? parsed.score ?? parsed.similarity;
    const confidenceProvided = confidenceRaw !== undefined && confidenceRaw !== null && Number.isFinite(Number(confidenceRaw));
    const score = confidenceProvided ? confidenceValue(confidenceRaw) : (matched ? 0.58 : 0);
    const uncertain = parsed.uncertain === true || parsed.needs_review === true || parsed.confident === false || !confidenceProvided || (matched && score < 0.58);
    return {
      matched,
      score,
      uncertain,
      qwenReason:cleanText(parsed.evidence ?? parsed.reason ?? parsed.explanation ?? '', 260),
      decisionField:decisionField || (returnedIdMatches ? returnedIdField : 'candidate_id'),
      returnedId,
      returnedIdMatches,
      responseKeys:Object.keys(parsed).slice(0, 16)
    };
  }

  function normalizeCandidateSetReply(content, candidates) {
    const parsed = typeof content === 'string' ? parseModelJson(content) : content;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Qwen did not return a structured shortlist decision.');
    const items = Array.isArray(candidates) ? candidates : [];
    const byId = new Map(items.map(row => [String(row?.id || ''), row]));
    const byName = new Map(items.map(row => [normalizeName(row?.name), row]));
    const rawBest = parsed.best_match_id ?? parsed.best_candidate_id ?? parsed.candidate_id ?? parsed.equipment_id ?? parsed.item_id ?? parsed.equipment_name ?? 'unknown';
    const rawBestText = cleanText(rawBest, 120);
    const unknown = new Set(['unknown','none','no match','not sure','not enough information','uncertain']);
    const best = byId.get(rawBestText) || byName.get(normalizeName(rawBestText)) || null;
    const explicitlyUnknown = unknown.has(normalizeName(rawBestText));
    if (!best && !explicitlyUnknown) throw new Error(`Qwen selected an ID outside Gemma's shortlist: ${rawBestText || 'empty'}.`);
    const confidence = confidenceValue(parsed.confidence ?? parsed.score ?? parsed.match_confidence);
    const uncertain = parsed.uncertain === true || parsed.needs_review === true || parsed.confident === false || !best || confidence < 0.62;
    const alternatives = [];
    const seen = new Set(best ? [String(best.id)] : []);
    const rawAlternatives = Array.isArray(parsed.alternatives) ? parsed.alternatives : Array.isArray(parsed.candidates) ? parsed.candidates : [];
    for (const row of rawAlternatives.slice(0, 4)) {
      const rawId = row?.equipment_id ?? row?.id ?? row?.candidate_id ?? row?.name ?? '';
      const item = byId.get(String(rawId)) || byName.get(normalizeName(rawId));
      if (!item || seen.has(String(item.id))) continue;
      seen.add(String(item.id));
      alternatives.push({ item, score:confidenceValue(row?.confidence ?? row?.score), qwenReason:'' });
    }
    return {
      bestItem:best,
      bestId:best ? String(best.id) : '',
      confidence,
      uncertain,
      explicitlyUnknown,
      evidence:cleanText(parsed.evidence ?? parsed.reason ?? '', 260),
      alternatives,
      responseKeys:Object.keys(parsed).slice(0, 16)
    };
  }

  function fuseDatabaseAndQwenResults(databaseRows, qwenResult) {
    const database = Array.isArray(databaseRows) ? databaseRows : [];
    const qwen = Array.isArray(qwenResult?.results) ? qwenResult.results : [];
    const qwenRanks = new Map(qwen.map((row, index) => [String(row?.item?.id || ''), { row, rank:index + 1 }]));
    const fused = database.map(row => {
      const id = String(row?.item?.id || '');
      const q = qwenRanks.get(id);
      const dbRank = Math.max(1, Number(row?.databaseRank) || database.length || 1);
      const qwenRank = q?.rank || 0;
      // Rank fusion is deliberate: neither SigLIP's raw similarity nor Qwen's
      // self-reported confidence is a calibrated probability. Agreement earns
      // the strongest score; a disagreement remains a review case.
      const databaseRankScore = 1 / dbRank;
      const qwenRankScore = qwenRank ? 1 / qwenRank : 0;
      const combinedScore = Math.max(0, Math.min(1, 0.55 * databaseRankScore + 0.45 * qwenRankScore));
      return {
        item:row.item,
        score:combinedScore,
        qwenConfidence:q ? confidenceValue(q.row.score) : 0,
        qwenRank,
        qwenReason:cleanText(q?.row?.qwenReason || '', 260),
        databaseRank:dbRank,
        databaseScore:confidenceValue(row?.score),
        referenceCount:Math.max(0, Number(row?.indexedReferenceCount) || 0),
        referencePhoto:String(row?.referencePhoto || '')
      };
    }).sort((a, b) => b.score - a.score || a.databaseRank - b.databaseRank);
    return fused.slice(0, 3);
  }
  async function identifyEquipment({ imageSource, catalog, allowedEquipmentIds, retrievalRows, databaseRetrievalMs = 0, onProgress = null } = {}) {
    const desktop = typeof window !== 'undefined' ? window.yourgymDesktop : null;
    if (!desktop?.isElectron || typeof desktop.ollamaIdentify !== 'function') {
      throw new Error('The Qwen final-check stage requires the YourGym Windows desktop app with Ollama running locally.');
    }
    const databaseShortlist = buildDatabaseShortlist(retrievalRows, catalog, allowedEquipmentIds, MAX_DATABASE_CANDIDATES);
    if (!databaseShortlist.length) throw new Error('EmbeddingGemma 2 did not return any usable Google Sheet photo matches.');
    const shortlistIds = databaseShortlist.map(row => String(row.item.id));
    const candidates = buildCandidatePayload(catalog, shortlistIds, databaseShortlist);
    const image = await imageSourceToBase64(imageSource, 640, 0.78);
    diagnostic('QWEN_SHORTLIST_READY', {
      model:MODEL_TAG,
      gemmaCandidateCount:databaseShortlist.length,
      gemmaTopMatch:databaseShortlist[0]?.item?.name || '',
      topCandidates:databaseShortlist.slice(0, 6).map(row => ({ id:row.item.id, name:row.item.name, databaseRank:row.databaseRank, gemmaSimilarity:row.score }))
    });

    if (typeof desktop.fetchReferenceImage !== 'function') {
      const fallback = databaseShortlist.slice(0, 3).map((row,index)=>({ item:row.item, score:row.score, databaseRank:row.databaseRank, qwenReason:'' }));
      return { results:fallback, uncertain:true, evidence:'Gemma ranked the Sheet photos, but this desktop build could not load reference photos for Qwen verification.', rawMatch:'', engine:'EmbeddingGemma 2 photo search · Qwen verification unavailable', classificationMs:Math.max(0,Number(databaseRetrievalMs)||0), candidateCount:Array.isArray(catalog)?catalog.length:0, databaseCandidateCount:databaseShortlist.length, qwenVerified:false, qwenOverrideGemma:false };
    }

    const downloadOneReference = async row => {
      const refs = Array.isArray(row.item?.referenceImages) ? row.item.referenceImages : [];
      const urls = [...new Set([row.referencePhoto, ...(Array.isArray(row.referencePhotos)?row.referencePhotos:[]), ...refs.map(photo=>photo?.src||photo?.url||'')]
        .map(value=>String(value||'').trim()).filter(value=>/^https:\/\//i.test(value)))].slice(0, 4);
      for (const url of urls) {
        try {
          const downloaded = await desktop.fetchReferenceImage(url);
          if (!downloaded?.ok || !downloaded.data || !downloaded.mime) {
            diagnostic('QWEN_CANDIDATE_REFERENCE_FETCH_FAILED', { equipmentId:String(row.item.id), databaseRank:row.databaseRank, error:downloaded?.error||'No image data returned.' });
            continue;
          }
          const compact = await imageSourceToBase64(`data:${downloaded.mime};base64,${downloaded.data}`, 360, 0.55);
          let host=''; try { host=new URL(url).hostname; } catch {}
          return { equipmentId:String(row.item.id), image:compact, databaseRank:row.databaseRank, databaseScore:row.score, host, url };
        } catch(error) {
          diagnostic('QWEN_CANDIDATE_REFERENCE_DOWNLOAD_FAILED', { equipmentId:String(row.item.id), databaseRank:row.databaseRank, error:String(error?.message||error) });
        }
      }
      return null;
    };
    let referenceDone = 0;
    onProgress?.({ phase:'qwen-reference-download', completed:0, total:databaseShortlist.length, progress:0, message:'Loading Gemma’s strongest Google Sheet reference photos for Qwen…' });
    const downloadedRows = await mapWithConcurrency(databaseShortlist, 4, downloadOneReference, () => {
      referenceDone++;
      onProgress?.({ phase:'qwen-reference-download', completed:referenceDone, total:databaseShortlist.length, progress:Math.round(referenceDone/databaseShortlist.length*100), message:`Preparing reference photos for the final AI check ${referenceDone}/${databaseShortlist.length}…` });
    });
    const referenceImages = downloadedRows.filter(Boolean);
    const referenceById = new Map(referenceImages.map(row=>[row.equipmentId,row]));
    const candidateById = new Map(candidates.map(row=>[String(row.id),row]));
    const usableCandidates = databaseShortlist.filter(row=>referenceById.has(String(row.item.id))).map(row=>candidateById.get(String(row.item.id))).filter(Boolean);
    const minimumReferences = Math.min(3, databaseShortlist.length);
    diagnostic('QWEN_CANDIDATE_REFERENCE_SET', { gemmaCandidateCount:databaseShortlist.length, usableReferenceCount:referenceImages.length, imageHosts:referenceImages.map(row=>row.host), candidateIds:usableCandidates.map(row=>row.id) });
    if (referenceImages.length < minimumReferences) {
      const fallback = databaseShortlist.slice(0,3).map(row=>({ item:row.item, score:row.score, databaseRank:row.databaseRank, qwenReason:'' }));
      diagnostic('QWEN_SHORTLIST_CHECK_SKIPPED', { reason:'not-enough-reference-images', usableReferenceCount:referenceImages.length, minimumReferences });
      return { results:fallback, uncertain:true, evidence:'Gemma found likely matches, but too few actual Sheet photos were available for Qwen to independently check them.', rawMatch:'', engine:'EmbeddingGemma 2 photo search · manual review (not enough verification photos)', classificationMs:Math.max(0,Number(databaseRetrievalMs)||0), candidateCount:Array.isArray(catalog)?catalog.length:0, databaseCandidateCount:databaseShortlist.length, referencePhotoCount:databaseShortlist.reduce((sum,row)=>sum+row.indexedReferenceCount,0), qwenVerified:false, qwenOverrideGemma:false };
    }
    const refsForQwen = referenceImages.map(row=>({ equipmentId:row.equipmentId, image:row.image, databaseRank:row.databaseRank, databaseScore:row.databaseScore }));
    const gemmaTopId = String(databaseShortlist[0]?.item?.id||'');
    const startedAt = Date.now();
    onProgress?.({ phase:'qwen-final-visual-check', completed:0, total:1, progress:0, message:`Qwen3.5 9B is checking ${usableCandidates.length} Gemma candidates in one visual comparison…` });
    diagnostic('QWEN_CANDIDATE_VERIFY_STARTED', { model:MODEL_TAG, gemmaTopId, candidateCount:usableCandidates.length, imageCount:refsForQwen.length+1, gemmaSimilarity:databaseShortlist[0]?.score||0 });
    let response = null;
    try { response = await desktop.ollamaIdentify({ image, candidates:usableCandidates, referenceImages:refsForQwen }); }
    catch(error) { response={ok:false,error:String(error?.message||error)}; }
    const qwenDurationMs = Math.max(0,Date.now()-startedAt);
    const retrievalById = new Map(databaseShortlist.map(row=>[String(row.item.id),row]));
    const gemmaResults = databaseShortlist.map(row=>({ item:row.item, score:clamp01(row.score), databaseRank:row.databaseRank, databaseScore:row.score, referenceCount:row.indexedReferenceCount, qwenReason:'' }));
    if (!response?.ok) {
      diagnostic('QWEN_CANDIDATE_VERIFY_FAILED', { model:MODEL_TAG, error:response?.error||'No model response.', durationMs:qwenDurationMs, fallback:'gemma-ranked-suggestions' });
      onProgress?.({ phase:'complete', completed:1, total:1, progress:100, message:'Gemma finished searching. Qwen could not finish its check, so YourGym is showing the ranked suggestions for review.' });
      return {
        results:gemmaResults.slice(0,3), uncertain:true,
        evidence:`Gemma ranked the full photo library. Qwen's final check did not finish: ${cleanText(response?.error||'No response.',180)}`,
        rawMatch:'', engine:'Ollama EmbeddingGemma 2 image search + Qwen3.5 9B fallback to suggestions',
        classificationMs:Math.max(0,Number(databaseRetrievalMs)||0)+qwenDurationMs,
        candidateCount:Array.isArray(catalog)?catalog.length:0, databaseCandidateCount:databaseShortlist.length,
        referencePhotoCount:databaseShortlist.reduce((sum,row)=>sum+row.indexedReferenceCount,0),
        comparedReferenceCount:referenceImages.length, qwenVerified:false, qwenOverrideGemma:false,
        databaseTopMatch:databaseShortlist[0]?.item?.name||'', systemsAgree:false
      };
    }
    let decision;
    try { decision = normalizeCandidateSetReply(response.content, usableCandidates); }
    catch(error) {
      diagnostic('QWEN_CANDIDATE_VERIFY_PARSE_FAILED', { error:String(error?.message||error), durationMs:qwenDurationMs, fallback:'gemma-ranked-suggestions' });
      return {
        results:gemmaResults.slice(0,3), uncertain:true,
        evidence:'Gemma ranked the photo library, but Qwen returned an answer that could not be safely matched to the candidate IDs.',
        rawMatch:'', engine:'Ollama EmbeddingGemma 2 image search + Qwen3.5 9B manual-review fallback',
        classificationMs:Math.max(0,Number(databaseRetrievalMs)||0)+qwenDurationMs,
        candidateCount:Array.isArray(catalog)?catalog.length:0, databaseCandidateCount:databaseShortlist.length,
        referencePhotoCount:databaseShortlist.reduce((sum,row)=>sum+row.indexedReferenceCount,0), comparedReferenceCount:referenceImages.length,
        qwenVerified:false, qwenOverrideGemma:false, databaseTopMatch:databaseShortlist[0]?.item?.name||'', systemsAgree:false
      };
    }
    const qwenBestId = decision.bestId;
    const qwenBestConfidence = decision.confidence;
    const qwenAccepted = Boolean(decision.bestItem && !decision.uncertain && qwenBestConfidence >= 0.68);
    const qwenOverrideGemma = Boolean(qwenAccepted && qwenBestId !== gemmaTopId);
    const qwenRankedIds = [];
    if (qwenAccepted && qwenBestId) qwenRankedIds.push(qwenBestId);
    for (const alternative of decision.alternatives) if (!qwenRankedIds.includes(String(alternative.item.id))) qwenRankedIds.push(String(alternative.item.id));
    for (const row of databaseShortlist) if (!qwenRankedIds.includes(String(row.item.id))) qwenRankedIds.push(String(row.item.id));
    const results = qwenRankedIds.slice(0,3).map((id,index)=>{
      const source = retrievalById.get(id);
      const alt = decision.alternatives.find(row=>String(row.item.id)===id);
      let score = source ? clamp01(source.score) : 0;
      if (qwenAccepted && id === qwenBestId) score = Math.max(0.72, qwenBestConfidence);
      else if (alt) score = Math.max(0,Math.min(0.89,alt.score));
      else if (qwenAccepted) score = Math.max(0,score*0.82);
      return { item:source?.item||alt?.item, score, databaseRank:source?.databaseRank||0, databaseScore:source?.score||0, qwenRank:index+1, qwenConfidence:id===qwenBestId?qwenBestConfidence:(alt?.score||0), qwenReason:id===qwenBestId?decision.evidence:'', referenceCount:source?.indexedReferenceCount||0 };
    }).filter(row=>row.item);
    const gemmaAndQwenAgree = Boolean(qwenBestId && qwenBestId === gemmaTopId);
    const uncertain = !qwenAccepted || decision.uncertain || !results.length;
    if (qwenOverrideGemma) diagnostic('QWEN_OVERRIDES_GEMMA', { gemmaTopId, qwenSelectedId:qwenBestId, qwenConfidence:qwenBestConfidence, evidenceCharacters:decision.evidence.length });
    else if (qwenAccepted) diagnostic('QWEN_CONFIRMS_GEMMA', { gemmaTopId, qwenSelectedId:qwenBestId, qwenConfidence:qwenBestConfidence });
    else diagnostic('QWEN_CANNOT_CONFIRM_SHORTLIST', { gemmaTopId, qwenSelectedId:qwenBestId||'unknown', qwenConfidence:qwenBestConfidence, explicitlyUnknown:decision.explicitlyUnknown });
    diagnostic('QWEN_CANDIDATE_VERIFY_PARSED', { gemmaTopId, qwenBestId:qwenBestId||'unknown', qwenConfidence:qwenBestConfidence, qwenAccepted, qwenOverrideGemma, uncertain, responseKeys:decision.responseKeys, alternativeIds:decision.alternatives.map(row=>row.item.id), durationMs:qwenDurationMs });
    diagnostic('QWEN_CANDIDATE_VERIFY_SUCCESS', { gemmaTopId, qwenBestId:qwenBestId||'unknown', qwenAccepted, qwenOverrideGemma, durationMs:qwenDurationMs });
    onProgress?.({ phase:'complete', completed:1, total:1, progress:100, message:qwenOverrideGemma?`Qwen corrected Gemma's top choice to ${decision.bestItem.name}.`:qwenAccepted?`Gemma and Qwen selected ${decision.bestItem.name}.`:'Gemma suggestions are ready for manual review.' });
    return {
      results, uncertain,
      evidence:decision.evidence || (qwenAccepted?'Qwen checked the actual Google Sheet reference photos.':'The top suggestions are from Gemma; Qwen did not confirm a single machine.'),
      rawMatch:qwenBestId||'',
      engine:'Ollama EmbeddingGemma 2 full-sheet image search + Qwen3.5 9B visual verification',
      classificationMs:Math.max(0,Number(databaseRetrievalMs)||0)+qwenDurationMs,
      candidateCount:Array.isArray(catalog)?catalog.length:0,
      databaseCandidateCount:databaseShortlist.length,
      referencePhotoCount:databaseShortlist.reduce((sum,row)=>sum+row.indexedReferenceCount,0),
      comparedReferenceCount:referenceImages.length,
      qwenVerified:qwenAccepted,
      qwenOverrideGemma,
      gemmaTopMatch:databaseShortlist[0]?.item?.name||'',
      qwenTopMatch:decision.bestItem?.name||'Unknown',
      databaseTopMatch:databaseShortlist[0]?.item?.name||'',
      systemsAgree:gemmaAndQwenAgree,
      qwenConfidence:qwenBestConfidence,
      qwenDurationMs
    };
  }
  function clamp01(value) { return Math.max(0, Math.min(1, Number(value) || 0)); }

  return Object.freeze({ MODEL_TAG, MAX_CANDIDATES, MAX_DATABASE_CANDIDATES, MIN_REFERENCE_COVERAGE, buildCandidatePayload, buildDatabaseShortlist, fuseDatabaseAndQwenResults, parseModelJson, confidenceValue, normalizeReply, normalizePairwiseReply, normalizeCandidateSetReply, imageSourceToBase64, identifyEquipment, clamp01 });
});
