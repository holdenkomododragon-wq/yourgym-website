/* YourGym Google Sheet equipment database (read-only).
 * The sheet is the machine list the scanner identifies against: one row per machine,
 * with its reference photo links and (optionally) alternate names.
 * The desktop app reads it through the Electron main process (no browser CORS limits);
 * the last good copy is kept locally so the scanner still works offline.
 */
(() => {
  'use strict';
  const SHEET_ID = '1blSg9pFE3s36ErC1nyvsikoP2shrX9CKt6_fphBLpoY';
  const SIGLIP_DATA_GID = '2009682359';
  // The current SigLIP Data tab is the sole source of truth for scanner labels,
  // visual cues, and machine-photo references. Try Google's direct CSV export
  // first (the most reliable endpoint for a shared viewer link), then its GViz
  // CSV endpoint by gid and tab name. Do not silently use the older, incomplete
  // Equipment Photos tab as if it were the current database.
  const TAB_ATTEMPTS = Object.freeze([
    { gid:SIGLIP_DATA_GID, mode:'export', label:'SigLIP Data CSV export' },
    { gid:SIGLIP_DATA_GID, mode:'gviz', label:'SigLIP Data GViz export' },
    { tab:'SigLIP Data', mode:'gviz', label:'SigLIP Data tab name' }
  ]);
  const CACHE_KEY = 'yourgym-sheet-database-v6-siglip-gid-2009682359';
  const MIN_ROWS = 10;
  const MAX_URLS_PER_ITEM = 8;

  function parseCsv(text) {
    const rows = [];
    let row = [], cell = '', quoted = false;
    const input = String(text || '').replace(/^\uFEFF/, '');
    for (let i = 0; i < input.length; i++) {
      const ch = input[i];
      if (quoted) {
        if (ch === '"') { if (input[i + 1] === '"') { cell += '"'; i++; } else quoted = false; }
        else cell += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === ',') { row.push(cell); cell = ''; }
      else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && input[i + 1] === '\n') i++;
        row.push(cell); cell = '';
        if (row.some(value => value.trim() !== '')) rows.push(row);
        row = [];
      } else cell += ch;
    }
    row.push(cell);
    if (row.some(value => value.trim() !== '')) rows.push(row);
    return rows;
  }

  function slugify(value) {
    return String(value || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
  }
  function normalizeName(value) {
    return String(value || '').toLowerCase().replace(/\(.*?\)/g, ' ').replace(/[^a-z0-9]+/g, ' ').replace(/\b(machine|station|the)\b/g, ' ').replace(/\s+/g, ' ').trim();
  }
  function titleCase(value) {
    const text = String(value || '').trim().toLowerCase();
    return text.replace(/\b[a-z]/g, letter => letter.toUpperCase());
  }
  function hashString(value) {
    let hash = 2166136261;
    const text = String(value || '');
    for (let i = 0; i < text.length; i++) { hash ^= text.charCodeAt(i); hash = Math.imul(hash, 16777619); }
    return (hash >>> 0).toString(36);
  }
  function extractUrls(value) {
    const found = String(value || '').match(/https:\/\/[^\s"'()<>,]+/gi) || [];
    return found.map(url => url.replace(/[.;]+$/, ''));
  }
  // Google's in-cell picture links only work while signed in to Google, so they rank last.
  function urlRank(url) { return /googleusercontent\.com\/docsubipk\//i.test(url) ? 1 : 0; }

  function detectColumns(header) {
    const labels = header.map(label => String(label || '').trim());
    const find = pattern => labels.findIndex(label => pattern.test(label));
    const name = (() => {
      const exact = find(/^\s*(equipment|machine|name|equipment name|equipment\s*&\s*tag)\s*$/i);
      return exact >= 0 ? exact : Math.max(0, find(/equipment|machine|name/i));
    })();
    const aliasColumns = labels.map((label, index) => ({ label, index }))
      .filter(col => col.index !== name && /alias|alternat|also known|synonym|keyword|search term|other name|nickname|brand|model/i.test(col.label))
      .map(col => col.index);
    const pictureColumns = [];
    for (let number = 1; number <= MAX_URLS_PER_ITEM; number++) {
      const index = labels.findIndex(label => new RegExp(`^(?:picture|photo|image)\\s*${number}(?:\\s*(?:url|link|reference))?$`, 'i').test(label));
      if (index >= 0) pictureColumns.push({ number, index });
    }
    // A legacy single-reference layout is supported, but no generic URL or Notes
    // columns are ever scanned for image links.
    if (!pictureColumns.length) {
      const single = find(/^(?:picture|photo|image)(?:\\s*(?:url|link|reference))?$/i);
      if (single >= 0) pictureColumns.push({ number:1, index:single });
    }
    const photoSourceColumns = labels.map((label, index) => ({ label, index }))
      .filter(col => /^(?:photo|picture|image)\s*(?:source|credit|attribution)(?:\s*\d+)?$/i.test(col.label))
      .map(col => ({ label:col.label, index:col.index }));
    return {
      name,
      bodyArea:find(/body\s*(area|part)|muscle group|^area$/i),
      equipmentType:find(/equipment\s*type|^type$|category/i),
      equipmentTag:find(/^equipment\s*tag$/i),
      notes:find(/^(?:notes|source notes|source|attribution|image source|sources)$/i),
      distinguishingNotes:find(/^(?:distinguishing notes|visual distinguishing notes|how to tell apart|visual features)$/i),
      visualDescription:find(/^visual description$/i),
      keyVisualCues:find(/^(?:key visual cues|visual cues)$/i),
      commonConfusions:find(/^(?:common confusions|often confused with)$/i),
      requiredReferenceViews:find(/^(?:required reference views|reference views)$/i),
      verified:find(/^(?:verified|verification|approved status|photo verified)$/i),
      photoSourceColumns,
      siglipPrompt:find(/^(?:siglip\s*text\s*prompt|clip\s*prompt|text\s*prompt)$/i),
      id:find(/^\s*(id|equipment id|slug)\s*$/i),
      pictureColumns:pictureColumns.slice(0, MAX_URLS_PER_ITEM),
      aliasColumns
    };
  }

  function parseSheetRows(csvText) {
    const table = parseCsv(csvText);
    if (table.length < 2) return [];
    const headerIndex = table.findIndex(row => row.some(cell => /equipment|machine|name/i.test(cell)));
    if (headerIndex < 0) return [];
    const header = table[headerIndex];
    const columns = detectColumns(header);
    const output = [];
    const seen = new Set();
    for (const row of table.slice(headerIndex + 1)) {
      const rawName = String(row[columns.name] || '').trim();
      if (!rawName) continue;
      const lines = rawName.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      const name = lines[0];
      if (!name || /^(equipment\s*&\s*tag|equipment|name)$/i.test(name)) continue;
      let bodyArea = columns.bodyArea >= 0 ? String(row[columns.bodyArea] || '').trim() : '';
      let equipmentType = columns.equipmentType >= 0 ? String(row[columns.equipmentType] || '').trim() : '';
      const tagValue = columns.equipmentTag >= 0 ? String(row[columns.equipmentTag] || '').trim() : '';
      const tag = [lines.slice(1).join(' '), tagValue].filter(Boolean).join(' ');
      if (tag && tag.includes('·')) {
        const [area, type] = tag.split('·').map(part => part.trim());
        if (!bodyArea && area) bodyArea = titleCase(area);
        if (!equipmentType && type) equipmentType = titleCase(type);
      }
      const photoRefs = [];
      for (const pictureColumn of columns.pictureColumns) {
        const index = typeof pictureColumn === 'number' ? pictureColumn : pictureColumn.index;
        const number = typeof pictureColumn === 'number' ? photoRefs.length + 1 : pictureColumn.number;
        if (index < 0 || index === columns.name) continue;
        for (const url of extractUrls(row[index] || '')) photoRefs.push({ number, url });
      }
      const seenPhotoUrls = new Set();
      const uniquePhotoRefs = photoRefs.filter(entry => {
        if (seenPhotoUrls.has(entry.url)) return false;
        seenPhotoUrls.add(entry.url);
        return true;
      }).slice(0, MAX_URLS_PER_ITEM);
      const unique = uniquePhotoRefs.map(entry => entry.url);
      const aliases = [];
      for (const index of columns.aliasColumns) {
        String(row[index] || '').split(/[;|\n,]+/).map(part => part.trim()).filter(part => part && !/^https?:/i.test(part)).forEach(part => aliases.push(part));
      }
      const explicitId = columns.id >= 0 ? slugify(row[columns.id]) : '';
      const photoSources = columns.photoSourceColumns.map(column => ({ label:column.label, source:String(row[column.index] || '').trim() })).filter(entry => entry.source);
      const verified = columns.verified >= 0 ? String(row[columns.verified] || '').trim() : '';
      const key = normalizeName(name);
      if (seen.has(key)) continue;
      seen.add(key);
      output.push({
        name, bodyArea, equipmentType, aliases:[...new Set(aliases)], urls:unique, explicitId,
        notes:columns.notes >= 0 ? String(row[columns.notes] || '').trim() : '',
        distinguishingNotes:columns.distinguishingNotes >= 0 ? String(row[columns.distinguishingNotes] || '').trim() : '',
        visualDescription:columns.visualDescription >= 0 ? String(row[columns.visualDescription] || '').trim() : '',
        keyVisualCues:columns.keyVisualCues >= 0 ? String(row[columns.keyVisualCues] || '').trim() : '',
        commonConfusions:columns.commonConfusions >= 0 ? String(row[columns.commonConfusions] || '').trim() : '',
        requiredReferenceViews:columns.requiredReferenceViews >= 0 ? String(row[columns.requiredReferenceViews] || '').trim() : '',
        verified,
        isVerified:/^(?:yes|true|verified|approved)$/i.test(verified),
        photoSources,
        siglipTextPrompt:columns.siglipPrompt >= 0 ? String(row[columns.siglipPrompt] || '').trim() : '',
        photoRefs:uniquePhotoRefs,
        pictureColumnCount:columns.pictureColumns.length
      });
    }
    return output;
  }

  function bridge() { return typeof window !== 'undefined' ? window.yourgymDesktop : null; }
  function diagnostic(event, details = {}) {
    try { const task = bridge()?.logScannerDiagnostic?.({ event, details }); if (task?.catch) task.catch(() => {}); } catch {}
  }

  async function fetchCsv(attempt) {
    const desktop = bridge();
    diagnostic('SHEET_ATTEMPT', { label:attempt.label || attempt.tab || attempt.gid, mode:attempt.mode, tab:attempt.tab || '', gid:attempt.gid || '' });
    if (desktop && typeof desktop.fetchSheetCsv === 'function') {
      const result = await desktop.fetchSheetCsv(attempt);
      if (!result?.ok) {
        diagnostic('SHEET_ATTEMPT_FAILED', { label:attempt.label || attempt.tab || attempt.gid, error:result?.error || 'Google Sheet request failed.' });
        throw new Error(result?.error || 'Google Sheet request failed.');
      }
      const csv = String(result.csv || '');
      diagnostic('SHEET_CSV_RECEIVED', { label:attempt.label || attempt.tab || attempt.gid, characters:csv.length });
      return csv;
    }
    let url;
    if (attempt.mode === 'export' && attempt.gid) {
      url = new URL(`https://docs.google.com/spreadsheets/d/${SHEET_ID}/export`);
      url.searchParams.set('format', 'csv');
      url.searchParams.set('gid', attempt.gid);
    } else {
      url = new URL(`https://docs.google.com/spreadsheets/d/${SHEET_ID}/gviz/tq`);
      url.searchParams.set('tqx', 'out:csv');
      if (attempt.tab) url.searchParams.set('sheet', attempt.tab); else url.searchParams.set('gid', attempt.gid);
    }
    const response = await fetch(url.href, { credentials:'omit', cache:'no-store' });
    if (!response.ok) { diagnostic('SHEET_ATTEMPT_FAILED', { label:attempt.label || attempt.tab || attempt.gid, status:response.status }); throw new Error(`Google Sheets returned HTTP ${response.status}.`); }
    const text = await response.text();
    if (/^\s*<(?:!doctype|html)/i.test(text)) { diagnostic('SHEET_SIGN_IN_PAGE', { label:attempt.label || attempt.tab || attempt.gid, characters:text.length }); throw new Error('Google Sheets returned a sign-in page. Set the sheet to Anyone with the link — Viewer, or connect an authorized Google Sheets account.'); }
    diagnostic('SHEET_CSV_RECEIVED', { label:attempt.label || attempt.tab || attempt.gid, characters:text.length });
    return text;
  }

  function readCache() {
    try { const value = JSON.parse(window.localStorage.getItem(CACHE_KEY) || 'null'); return Array.isArray(value?.rows) && value.rows.length >= MIN_ROWS ? value : null; }
    catch { return null; }
  }
  function writeCache(rows) {
    try { window.localStorage.setItem(CACHE_KEY, JSON.stringify({ savedAt:Date.now(), rows })); } catch {}
  }

  async function load() {
    const errors = [];
    let best = null;
    diagnostic('SHEET_LOAD_STARTED', { sheetId:SHEET_ID, tab:'SigLIP Data', gid:SIGLIP_DATA_GID, attempts:TAB_ATTEMPTS.length });
    for (const attempt of TAB_ATTEMPTS) {
      try {
        const csvText = await fetchCsv(attempt);
        const rows = parseSheetRows(csvText);
        const withPhotos = rows.filter(row => row.urls.length).length;
        // The machine names and visual descriptions are useful even when some
        // picture cells are blank. Do not make ten photo-bearing rows a
        // prerequisite for loading the actual catalogue.
        const referencePhotoCount = rows.reduce((sum, row) => sum + (Array.isArray(row.urls) ? row.urls.length : 0), 0);
        diagnostic('SHEET_PARSE_RESULT', { label:attempt.label, rows:rows.length, photoBearingEquipment:withPhotos, referencePhotoCount, minimumRows:MIN_ROWS });
        if (rows.length >= MIN_ROWS && (!best || rows.length > best.rows.length || (rows.length === best.rows.length && withPhotos > best.withPhotos))) {
          best = { rows, withPhotos, referencePhotoCount, attempt };
        } else {
          errors.push(`${attempt.label}: Google Sheets responded, but only ${rows.length} equipment rows could be parsed (at least ${MIN_ROWS} are required).`);
        }
        if (best && attempt.gid === SIGLIP_DATA_GID && rows.length >= MIN_ROWS && attempt.mode === 'export') break;
      } catch (error) {
        const message = String(error?.message || error);
        diagnostic('SHEET_ATTEMPT_EXCEPTION', { label:attempt.label || attempt.tab || `gid ${attempt.gid}`, error:message });
        errors.push(`${attempt.label || attempt.tab || `gid ${attempt.gid}`}: ${message}`);
      }
    }
    if (best) {
      const savedAt = Date.now();
      writeCache(best.rows);
      diagnostic('SHEET_LOAD_SUCCESS', { source:'google-sheet', tab:best.attempt.label || best.attempt.tab || `gid ${best.attempt.gid}`, rowCount:best.rows.length, photoBearingEquipmentCount:best.withPhotos, referencePhotoCount:best.referencePhotoCount, failedAttempts:errors.length });
      return {
        rows:best.rows, source:'google-sheet', tab:best.attempt.label || best.attempt.tab || `gid ${best.attempt.gid}`,
        gid:best.attempt.gid || '', rowCount:best.rows.length, photoBearingEquipmentCount:best.withPhotos, referencePhotoCount:best.referencePhotoCount,
        savedAt, errors
      };
    }
    const cached = readCache();
    if (cached) {
      diagnostic('SHEET_CACHE_USED', { rowCount:cached.rows.length, referencePhotoCount:cached.rows.reduce((sum, row) => sum + row.urls.length, 0), savedAt:new Date(cached.savedAt).toISOString(), liveErrors:errors });
      return {
      rows:cached.rows, source:'google-sheet-offline-copy', tab:'cached', rowCount:cached.rows.length,
      photoBearingEquipmentCount:cached.rows.filter(row => row.urls.length).length, referencePhotoCount:cached.rows.reduce((sum, row) => sum + row.urls.length, 0), errors, savedAt:cached.savedAt
      };
    }
    diagnostic('SHEET_LOAD_FAILED', { errors });
    throw new Error(`The Google Sheet could not be read or parsed. ${errors.join(' | ')}`.trim());
  }

  window.YGSheetDatabase = Object.freeze({ sheetId:SHEET_ID, siglipDataGid:SIGLIP_DATA_GID, load, parseCsv, parseSheetRows, normalizeName, slugify, hashString });
})();
