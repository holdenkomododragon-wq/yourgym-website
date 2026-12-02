(() => {
  'use strict';
  const data = window.YOURGYM_DATA;
  const get = window.YG?.get;
  const set = window.YG?.set;
  if (!data || !get || !set) return;

  const CUSTOM_KEY = 'yg_custom_equipment';
  const NOTES_KEY = 'yg_equipment_notes';
  const EQUIPMENT_VIEW_DRAFT_KEY = 'equipment/library-view';
  const states = new WeakMap();
  const bodyAreas = data.bodyAreas || [];
  const equipmentTypes = data.equipmentTypes || [];
  const scannerCore = window.YOURGYM_SCANNER_CORE || null;
  let sharedEquipmentCatalog = Array.isArray(data.equipment) ? data.equipment.slice() : [];
  let referencePhotosByEquipment = new Map();
  let catalogueSyncPromise = null;
  const escapeHTML = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[char]));

  const equipment = () => {
    const custom = get(CUSTOM_KEY, []);
    const validCustom = Array.isArray(custom) ? custom.filter(item => item && typeof item.id === 'string' && typeof item.name === 'string') : [];
    return [...sharedEquipmentCatalog, ...validCustom];
  };
  const inventory = () => {
    const saved = get('yg_equipment', []);
    return Array.isArray(saved) ? saved.filter(id => typeof id === 'string') : [];
  };
  const setStatus = (element, text, error = false) => {
    if (element) { element.textContent = text; element.classList.toggle('is-error', error); }
  };
  function urlsForItem(item) {
    const urls = [];
    const add = value => {
      if (typeof value !== 'string') return;
      const url = value.trim();
      if (/^https:\/\//i.test(url)) urls.push(url);
    };
    for (const entry of (Array.isArray(item?.referenceImages) ? item.referenceImages : [])) add(typeof entry === 'string' ? entry : entry?.src || entry?.url);
    for (const entry of (Array.isArray(item?.referencePhotos) ? item.referencePhotos : [])) add(typeof entry === 'string' ? entry : entry?.src || entry?.url);
    for (const entry of (Array.isArray(item?.urls) ? item.urls : [])) add(entry);
    add(item?.image);
    add(item?.imageFallback);
    for (const photo of (referencePhotosByEquipment.get(String(item?.id)) || [])) add(photo?.src);
    return [...new Set(urls)];
  }
  function photoQualityLabel(count) {
    if (count >= 3) return `${count} photos`;
    if (count > 0) return `Only ${count} photo${count === 1 ? '' : 's'} · recognition may be weaker`;
    return 'No reference photos available yet · recognition may be weaker';
  }
  function buildPhotoHealth() {
    const rows = equipment();
    const analyzed = scannerCore?.analyzeEquipmentPhotoHealth?.(rows.map(item => ({
      id:item.id, name:item.name, urls:urlsForItem(item)
    })));
    if (analyzed) return analyzed;
    return { insufficient:[], duplicates:[], machines:[], machineCount:rows.length, distinctUrlCount:0 };
  }
  function renderPhotoHealth(root) {
    const target = root.querySelector('[data-photo-health-results]');
    if (!target) return;
    const health = buildPhotoHealth();
    const lowRows = health.insufficient.map(row => `<li><strong>${escapeHTML(row.name)}</strong><span>${row.distinctPhotoCount ? `${row.distinctPhotoCount} distinct photo${row.distinctPhotoCount === 1 ? '' : 's'}` : 'No reference photos'} · fewer than 3 available URLs</span></li>`).join('');
    const duplicateRows = health.duplicates.map((row, index) => {
      const machineRows = row.machines.map(machine => `<li>${escapeHTML(machine.name)} — ${machine.distinctPhotoCount} distinct photo${machine.distinctPhotoCount === 1 ? '' : 's'}</li>`).join('');
      return `<li><strong>Duplicate group ${index + 1}</strong><small>One exact URL is listed for ${row.machines.length} machines</small><code class="photo-health-url">${escapeHTML(row.url)}</code><ul>${machineRows}</ul></li>`;
    }).join('');
    target.innerHTML = `<p>${health.machineCount} machines checked · ${health.distinctUrlCount} distinct exact HTTPS URL strings · ${health.insufficient.length} machine${health.insufficient.length === 1 ? '' : 's'} with fewer than 3 distinct photo URLs · ${health.duplicates.length} exact duplicate URL group${health.duplicates.length === 1 ? '' : 's'}.</p>${lowRows ? `<h3>Machines with fewer than 3 photos</h3><ul>${lowRows}</ul>` : '<p>Every machine has at least 3 distinct photo URLs in the loaded catalogue.</p>'}${duplicateRows ? `<details class="photo-health-duplicates"><summary>View all ${health.duplicates.length} exact duplicate URL groups</summary><ol>${duplicateRows}</ol></details><p class="field-hint">These are exact URL matches only. They do not prove that image files are pixel-identical, valid, available, or licensed for reuse.</p>` : '<p>No exact duplicate photo URLs were found across the currently loaded items.</p>'}`;
  }

  function fillFilters(state) {
    if (state.bodyFilter) state.bodyFilter.innerHTML = '<option value="">All body areas</option>' + bodyAreas.map(area => `<option value="${escapeHTML(area)}">${escapeHTML(area)}</option>`).join('');
    if (state.typeFilter) state.typeFilter.innerHTML = '<option value="">All equipment types</option>' + equipmentTypes.map(type => `<option value="${escapeHTML(type)}">${escapeHTML(type)}</option>`).join('');
  }
  function renderList(state, resetPage = false) {
    const { list, search, bodyFilter, typeFilter, count, pager, pageLabel, prev, next } = state;
    if (!list) return;
    if (resetPage) state.page = 0;
    const term = (search?.value || '').trim().toLocaleLowerCase();
    const area = bodyFilter?.value || '';
    const type = typeFilter?.value || '';
    const items = equipment().filter(item => String(item.name || '').toLocaleLowerCase().includes(term) && (!area || item.bodyArea === area) && (!type || item.equipmentType === type));
    const pageSize = window.matchMedia('(max-width: 760px)').matches ? 6 : 9;
    const pageCount = Math.max(1, Math.ceil(items.length / pageSize));
    state.page = Math.min(Math.max(0, state.page), pageCount - 1);
    const visibleItems = items.slice(state.page * pageSize, (state.page + 1) * pageSize);
    list.innerHTML = visibleItems.map(item => {
      const references = (referencePhotosByEquipment.get(String(item.id)) || []).filter(photo => photo.origin === 'supabase-shared-approved-reference');
      const urls = urlsForItem(item);
      const photoUrl = references[0]?.src || urls[0] || '';
      const photoMarkup = photoUrl
        ? `<img src="${escapeHTML(photoUrl)}" alt="${escapeHTML(item.name)} machine only" loading="lazy" decoding="async" referrerpolicy="no-referrer">`
        : '<span class="equipment-photo-placeholder">Machine-only photo unavailable</span>';
      return `<a class="equipment-card" href="equipment-detail.html?id=${encodeURIComponent(item.id)}" aria-label="View ${escapeHTML(item.name)} details"><span class="equipment-card-image${photoUrl ? ' is-loading' : ' is-empty'}">${photoMarkup}</span><span class="equipment-card-name">${escapeHTML(item.name)}</span><small class="equipment-photo-quality">${escapeHTML(photoQualityLabel(urls.length))}</small></a>`;
    }).join('') || '<div class="empty-state equipment-empty">No equipment matches these filters. Try another search or clear a filter.</div>';
    list.querySelectorAll('img').forEach(img => {
      const frame = img.parentElement;
      img.addEventListener('load', () => frame?.classList.remove('is-loading'), { once:true, signal:state.abort.signal });
      img.addEventListener('error', () => {
        if (!frame) return;
        frame.classList.remove('is-loading');
        frame.classList.add('has-missing-image');
        frame.innerHTML = '<span class="equipment-photo-placeholder">Machine-only photo unavailable</span>';
      }, { once:true, signal:state.abort.signal });
    });
    if (count) count.textContent = String(items.length);
    if (pager) {
      pager.hidden = pageCount <= 1;
      if (pageLabel) pageLabel.textContent = `Page ${state.page + 1} of ${pageCount}`;
      if (prev) prev.disabled = state.page <= 0;
      if (next) next.disabled = state.page >= pageCount - 1;
    }
    renderPhotoHealth(state.root);
  }

  function renderDetail(state, route) {
    const detail = state.detail;
    if (!detail) return;
    const id = route?.searchParams?.get('id') || '';
    const item = equipment().find(record => record.id === id);
    if (!item) {
      detail.innerHTML = '<div class="equipment-not-found"><div class="empty-state"><h2>Equipment not found</h2><p>This link may be invalid or the imported item may no longer be saved.</p><a class="button button-dark" href="equipment.html">Back to equipment library</a></div></div>';
      return;
    }
    state.detailItem = item;
    const safeName = escapeHTML(item.name);
    const primary = Array.isArray(item.primaryMuscles) ? item.primaryMuscles : [];
    const secondary = Array.isArray(item.secondaryMuscles) ? item.secondaryMuscles : [];
    const exercises = Array.isArray(item.associatedExercises) ? item.associatedExercises : [];
    const photoCount = urlsForItem(item).length;
    detail.innerHTML = `<div class="equipment-detail-top"><div><div class="equipment-detail-image" data-equipment-hero><span class="equipment-photo-placeholder">Machine-only photo unavailable</span></div></div><div class="equipment-detail-copy"><span class="tag">${escapeHTML(item.bodyArea || 'Equipment')} · ${escapeHTML(item.equipmentType || 'Machine')}</span><h2>${safeName}</h2><p class="equipment-photo-quality" data-detail-photo-quality>${escapeHTML(photoQualityLabel(photoCount))}</p><button class="button button-outline equipment-inventory-toggle" type="button" data-detail-inventory></button><span class="form-message" data-inventory-status aria-live="polite"></span><p>${escapeHTML(item.description || '')}</p><section class="equipment-detail-section"><h3>How to use</h3><p>${escapeHTML(item.howToUse || 'Follow the machine instructions and use a comfortable, controlled range of motion.')}</p></section></div></div><div class="equipment-detail-grid"><section class="equipment-detail-section"><h2>Muscles worked</h2><h3>Primary</h3><ul>${primary.map(value => `<li>${escapeHTML(value)}</li>`).join('')}</ul><h3>Secondary</h3><ul>${secondary.map(value => `<li>${escapeHTML(value)}</li>`).join('')}</ul></section><section class="equipment-detail-section"><h2>Associated exercises</h2><ul>${exercises.map(value => `<li>${escapeHTML(value)}</li>`).join('')}</ul></section></div><section class="equipment-reference-gallery" data-equipment-reference-gallery aria-labelledby="equipment-reference-heading"><div class="equipment-reference-gallery-heading"><div><h2 id="equipment-reference-heading">Machine-only photos</h2><p>Approved shared reference views appear here. Personal correction photos remain private.</p></div><span class="tag" data-equipment-reference-count>Loading photos…</span></div><div class="equipment-reference-grid" data-equipment-reference-grid><p class="field-hint">Loading machine-only photos…</p></div></section><section class="equipment-notes"><label for="equipment-notes"><strong>Personal notes</strong><span>Private to this browser and separate from the equipment reference information.</span></label><textarea id="equipment-notes" rows="5" maxlength="2000" placeholder="Add your own setup tips or reminders…"></textarea><div class="equipment-notes-actions"><span class="form-message" data-notes-status aria-live="polite"></span><button class="button button-dark" type="button" data-save-notes>Save notes</button></div></section>`;
    const notes = get(NOTES_KEY, {});
    const safeNotes = notes && typeof notes === 'object' && !Array.isArray(notes) ? notes : {};
    const notesField = detail.querySelector('#equipment-notes');
    if (notesField) notesField.value = typeof safeNotes[item.id] === 'string' ? safeNotes[item.id] : '';
    updateInventoryButton(state);
  }
  function updateInventoryButton(state) {
    const item = state.detailItem;
    const button = state.detail?.querySelector('[data-detail-inventory]');
    if (!item || !button) return;
    const added = inventory().includes(item.id);
    button.textContent = added ? '✓ In my equipment · Remove' : '+ Add to my equipment';
    button.classList.toggle('button-dark', !added);
    button.classList.toggle('button-outline', added);
  }
  async function loadReferencePhotos(state, generation) {
    if (!window.YGSupabaseVision?.getReferenceLibrary) return;
    try {
      const library = await window.YGSupabaseVision.getReferenceLibrary();
      if (!state.active || state.generation !== generation) return;
      const references = Array.isArray(library?.references) ? library.references : [];
      const photos = state.detailItem
        ? references.filter(photo => photo.origin === 'supabase-shared-approved-reference' && String(photo.equipmentId) === String(state.detailItem.id))
        : references;
      const grouped = new Map();
      for (const photo of references) {
        if (photo?.origin !== 'supabase-shared-approved-reference') continue;
        const key = String(photo?.equipmentId || '');
        if (!key || !photo?.src) continue;
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key).push(photo);
      }
      referencePhotosByEquipment = grouped;
      if (state.detailItem) renderDetailGallery(state, state.detailItem, photos);
      else renderList(state);
    } catch (error) {
      console.warn('YourGym could not load approved equipment photo references.', error);
      const count = state.detail?.querySelector('[data-equipment-reference-count]');
      const grid = state.detail?.querySelector('[data-equipment-reference-grid]');
      if (count) count.textContent = 'Unavailable';
      if (grid) grid.innerHTML = '<p class="field-hint">The shared photo catalogue could not be loaded. You can still use the equipment details.</p>';
    }
  }
  function renderDetailGallery(state, item, photos) {
    const detail = state.detail;
    const referenceGrid = detail?.querySelector('[data-equipment-reference-grid]');
    const referenceCount = detail?.querySelector('[data-equipment-reference-count]');
    const hero = detail?.querySelector('[data-equipment-hero]');
    const quality = detail?.querySelector('[data-detail-photo-quality]');
    const distinctPhotos = [...new Map(photos.filter(photo => photo?.src).map(photo => [photo.src, photo])).values()];
    if (referenceCount) referenceCount.textContent = `${distinctPhotos.length} approved photo${distinctPhotos.length === 1 ? '' : 's'}`;
    if (quality) quality.textContent = photoQualityLabel(Math.max(urlsForItem(item).length, distinctPhotos.length));
    if (hero && distinctPhotos[0]?.src) {
      hero.innerHTML = `<img src="${escapeHTML(distinctPhotos[0].src)}" alt="${escapeHTML(item.name)} machine only" loading="eager" decoding="async" referrerpolicy="no-referrer">`;
      hero.classList.add('is-loading');
      hero.querySelector('img')?.addEventListener('load', () => hero.classList.remove('is-loading'), { once:true, signal:state.abort.signal });
      hero.querySelector('img')?.addEventListener('error', () => {
        hero.classList.remove('is-loading');
        hero.classList.add('has-missing-image');
        hero.innerHTML = '<span class="equipment-photo-placeholder">Machine-only photo unavailable</span>';
      }, { once:true, signal:state.abort.signal });
    }
    if (!referenceGrid) return;
    if (!distinctPhotos.length) {
      referenceGrid.innerHTML = '<p class="field-hint">No approved machine-only photo is available for this machine yet. Recognition may be weaker until suitable references are added.</p>';
      return;
    }
    referenceGrid.innerHTML = distinctPhotos.map(photo => {
      const attribution = photo.attribution || {};
      const source = typeof attribution.sourceUrl === 'string' && /^https:\/\//i.test(attribution.sourceUrl) ? attribution.sourceUrl : '';
      const notes = attribution.notes ? escapeHTML(attribution.notes) : 'Machine-only equipment photograph';
      const title = attribution.title || item.name;
      return `<figure class="equipment-reference-photo"><img src="${escapeHTML(photo.src)}" alt="${escapeHTML(title)} machine only" loading="lazy" decoding="async" referrerpolicy="no-referrer"><figcaption><strong>${escapeHTML(title)}</strong><span>${notes}</span>${source ? `<a href="${escapeHTML(source)}" target="_blank" rel="noreferrer noopener">Open image source and license ↗</a>` : ''}</figcaption></figure>`;
    }).join('');
    referenceGrid.querySelectorAll('img').forEach(img => {
      const frame = img.closest('.equipment-reference-photo');
      img.addEventListener('error', () => {
        img.remove();
        frame?.classList.add('has-missing-image');
        if (frame && !frame.querySelector('.equipment-photo-placeholder')) frame.insertAdjacentHTML('afterbegin', '<span class="equipment-photo-placeholder">Machine-only photo unavailable</span>');
      }, { once:true, signal:state.abort.signal });
    });
  }
  async function syncCatalogue(state, generation) {
    if (catalogueSyncPromise) {
      await catalogueSyncPromise.catch(() => {});
      if (!state.active || state.generation !== generation) return;
    } else if (window.YGSupabaseVision?.syncCatalog) {
      catalogueSyncPromise = window.YGSupabaseVision.syncCatalog(sharedEquipmentCatalog)
        .then(result => {
          if (Array.isArray(result?.equipment) && result.equipment.length) sharedEquipmentCatalog = result.equipment;
        })
        .catch(error => { console.warn('YourGym could not refresh the equipment catalogue.', error); })
        .finally(() => { catalogueSyncPromise = null; });
      await catalogueSyncPromise;
    }
    if (state.active && state.generation === generation) await loadReferencePhotos(state, generation);
  }

  const controller = {
    init(context) {
      const root = context.root;
      const state = {
        root, abort:new AbortController(), windowAbort:null, active:false, generation:0, page:0, scrollFrame:0, restoreTimer:0,
        search:root.querySelector('[data-equipment-search]'),
        list:root.querySelector('[data-equipment-list]'),
        bodyFilter:root.querySelector('[data-body-filter]'),
        typeFilter:root.querySelector('[data-type-filter]'),
        count:root.querySelector('[data-equipment-count]'),
        pager:root.querySelector('[data-equipment-pagination]'),
        pageLabel:root.querySelector('[data-equipment-page-label]'),
        prev:root.querySelector('[data-equipment-prev]'),
        next:root.querySelector('[data-equipment-next]'),
        detail:root.querySelector('[data-equipment-detail]'),
        detailItem:null
      };
      states.set(root, state);
      const signal = state.abort.signal;
      if (state.list) {
        fillFilters(state);
        const saved = window.YGDraftStore?.getJSON(EQUIPMENT_VIEW_DRAFT_KEY, null);
        if (saved && typeof saved === 'object') {
          if (state.search && typeof saved.search === 'string') state.search.value = saved.search.slice(0, 120);
          if (state.bodyFilter && bodyAreas.includes(saved.bodyArea)) state.bodyFilter.value = saved.bodyArea;
          if (state.typeFilter && equipmentTypes.includes(saved.equipmentType)) state.typeFilter.value = saved.equipmentType;
          state.page = Math.max(0, Math.min(999, Number(saved.page) || 0));
        }
        const persistView = () => window.YGDraftStore?.setJSON(EQUIPMENT_VIEW_DRAFT_KEY, {
          search:state.search?.value || '', bodyArea:state.bodyFilter?.value || '',
          equipmentType:state.typeFilter?.value || '', page:state.page,
          scrollY:Math.max(0, Number(window.scrollY) || 0)
        });
        state.persistView = persistView;
        state.search?.addEventListener('input', () => { renderList(state, true); persistView(); }, { signal });
        state.bodyFilter?.addEventListener('change', () => { renderList(state, true); persistView(); }, { signal });
        state.typeFilter?.addEventListener('change', () => { renderList(state, true); persistView(); }, { signal });
        root.querySelector('[data-clear-equipment-filters]')?.addEventListener('click', () => {
          if (state.search) state.search.value = '';
          if (state.bodyFilter) state.bodyFilter.value = '';
          if (state.typeFilter) state.typeFilter.value = '';
          renderList(state, true);
          persistView();
          state.search?.focus();
        }, { signal });
        state.prev?.addEventListener('click', () => { state.page = Math.max(0, state.page - 1); renderList(state); persistView(); }, { signal });
        state.next?.addEventListener('click', () => { state.page += 1; renderList(state); persistView(); }, { signal });
      }
      root.addEventListener('click', event => {
        const inventoryButton = event.target.closest('[data-detail-inventory]');
        if (inventoryButton && state.detail?.contains(inventoryButton) && state.detailItem) {
          const current = inventory();
          const next = current.includes(state.detailItem.id) ? current.filter(value => value !== state.detailItem.id) : [...current, state.detailItem.id];
          try {
            set('yg_equipment', next);
            updateInventoryButton(state);
            setStatus(state.detail.querySelector('[data-inventory-status]'), next.includes(state.detailItem.id) ? 'Added to your equipment list.' : 'Removed from your equipment list.');
          } catch { setStatus(state.detail.querySelector('[data-inventory-status]'), 'Could not update your equipment list in this browser.', true); }
        }
        const saveNotes = event.target.closest('[data-save-notes]');
        if (saveNotes && state.detail?.contains(saveNotes) && state.detailItem) {
          const field = state.detail.querySelector('#equipment-notes');
          const stored = get(NOTES_KEY, {});
          const notes = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
          notes[state.detailItem.id] = field?.value || '';
          try { set(NOTES_KEY, notes); setStatus(state.detail.querySelector('[data-notes-status]'), 'Personal notes saved on this browser.'); }
          catch { setStatus(state.detail.querySelector('[data-notes-status]'), 'Could not save notes in this browser.', true); }
        }
      }, { signal });
    },
    activate(context) {
      const state = states.get(context.root);
      if (!state) return;
      state.active = true;
      state.windowAbort?.abort();
      state.windowAbort = new AbortController();
      const activeSignal = state.windowAbort.signal;
      if (state.list) {
        window.addEventListener('resize', () => { if (state.active) renderList(state); }, { signal:activeSignal, passive:true });
        window.addEventListener('scroll', () => {
          if (state.scrollFrame || !state.active) return;
          state.scrollFrame = window.requestAnimationFrame(() => { state.scrollFrame = 0; if (state.active) state.persistView?.(); });
        }, { signal:activeSignal, passive:true });
      }
      const generation = ++state.generation;
      state.detailItem = null;
      if (state.detail) renderDetail(state, context.route);
      else if (state.list) {
        const saved = window.YGDraftStore?.getJSON(EQUIPMENT_VIEW_DRAFT_KEY, null);
        if (saved && typeof saved === 'object') {
          if (state.search && typeof saved.search === 'string') state.search.value = saved.search.slice(0, 120);
          if (state.bodyFilter && bodyAreas.includes(saved.bodyArea)) state.bodyFilter.value = saved.bodyArea;
          if (state.typeFilter && equipmentTypes.includes(saved.equipmentType)) state.typeFilter.value = saved.equipmentType;
          state.page = Math.max(0, Math.min(999, Number(saved.page) || 0));
        }
        renderList(state);
      }
      void syncCatalogue(state, generation);
      if (state.list) {
        const saved = window.YGDraftStore?.getJSON(EQUIPMENT_VIEW_DRAFT_KEY, null);
        if (saved && Number.isFinite(Number(saved.scrollY))) {
          if (state.restoreTimer) window.clearTimeout(state.restoreTimer);
          state.restoreTimer = window.setTimeout(() => {
            state.restoreTimer = 0;
            if (state.active && state.generation === generation) window.scrollTo(0, Math.max(0, Number(saved.scrollY) || 0));
          }, 0);
        }
      }
    },
    deactivate(context) {
      const state = states.get(context.root);
      if (!state) return;
      state.active = false;
      state.generation++;
      state.windowAbort?.abort();
      state.windowAbort = null;
      if (state.scrollFrame) { window.cancelAnimationFrame?.(state.scrollFrame); state.scrollFrame = 0; }
      if (state.restoreTimer) { window.clearTimeout(state.restoreTimer); state.restoreTimer = 0; }
      state.persistView?.();
    },
    destroy(context) {
      const state = states.get(context.root);
      state && (state.active = false);
      state?.windowAbort?.abort();
      if (state?.scrollFrame) window.cancelAnimationFrame?.(state.scrollFrame);
      if (state?.restoreTimer) window.clearTimeout(state.restoreTimer);
      state?.abort.abort();
      states.delete(context.root);
    }
  };
  window.YGPageControllers = window.YGPageControllers || Object.create(null);
  window.YGPageControllers.equipment = controller;
  window.YGPages?.register?.('equipment', controller);
})();
