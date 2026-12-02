/* Per-computer list of equipment available at the member's gym. */
(function (root) {
  'use strict';
  const KEY = 'yg_my_gym_equipment_v1';
  const escapeHTML = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[char]));
  function readSelection() {
    try {
      const raw = root.localStorage?.getItem(KEY);
      if (raw === null || raw === undefined) return null;
      const value = JSON.parse(raw);
      if (Array.isArray(value)) {
        const selected = [...new Set(value.filter(id => typeof id === 'string'))];
        return { selected, known:selected }; // migrate the earlier array-only format
      }
      if (value && typeof value === 'object' && Array.isArray(value.selected) && Array.isArray(value.known)) {
        return { selected:[...new Set(value.selected.filter(id => typeof id === 'string'))], known:[...new Set(value.known.filter(id => typeof id === 'string'))] };
      }
      return null;
    } catch { return null; }
  }
  function getSelectedIds(items = root.YOURGYM_DATA?.equipment || []) {
    const all = (Array.isArray(items) ? items : []).map(item => String(item?.id || '')).filter(Boolean);
    const saved = readSelection();
    if (saved === null) return all;
    const known = new Set(saved.known);
    const selected = new Set(saved.selected);
    // New items added to the shared catalogue are selected by default until the
    // member explicitly reviews them in the checklist.
    return all.filter(id => !known.has(id) || selected.has(id));
  }
  function filterEquipment(items = root.YOURGYM_DATA?.equipment || []) {
    const selected = new Set(getSelectedIds(items));
    return (Array.isArray(items) ? items : []).filter(item => item?.id && selected.has(String(item.id)));
  }
  function saveSelection(ids, knownItems = root.YOURGYM_DATA?.equipment || []) {
    const selected = [...new Set((Array.isArray(ids) ? ids : []).filter(id => typeof id === 'string'))];
    const known = [...new Set((Array.isArray(knownItems) ? knownItems : []).map(item => typeof item === 'string' ? item : item?.id).filter(id => typeof id === 'string'))];
    try { root.localStorage.setItem(KEY, JSON.stringify({ selected, known })); return true; }
    catch { return false; }
  }
  function isConfigured() { return readSelection() !== null; }
  function createEditor(rootElement, items, options = {}) {
    if (!rootElement) return null;
    const equipment = (Array.isArray(items) ? items : []).filter(item => item && typeof item.id === 'string' && typeof item.name === 'string');
    const selected = new Set(getSelectedIds(equipment));
    const grouped = new Map();
    for (const item of equipment) {
      const area = String(item.bodyArea || 'Full Body');
      if (!grouped.has(area)) grouped.set(area, []);
      grouped.get(area).push(item);
    }
    const markup = [...grouped.entries()].map(([area, rows]) => `<fieldset class="gym-equipment-group"><legend>${escapeHTML(area)}</legend><div class="gym-equipment-grid">${rows.map(item => `<label class="gym-equipment-option" data-equipment-search="${escapeHTML(`${item.name} ${area} ${item.equipmentType || ''}`.toLowerCase())}"><input type="checkbox" data-gym-equipment value="${escapeHTML(item.id)}" ${selected.has(item.id) ? 'checked' : ''}><span><strong>${escapeHTML(item.name)}</strong><small>${escapeHTML(item.equipmentType || 'Equipment')}</small></span></label>`).join('')}</div></fieldset>`).join('');
    rootElement.innerHTML = markup || '<p class="empty-state">The equipment catalogue could not be loaded.</p>';
    const inputs = [...rootElement.querySelectorAll('[data-gym-equipment]')];
    function applySearch(query = '') {
      const term = String(query || '').trim().toLowerCase();
      rootElement.querySelectorAll('[data-equipment-search]').forEach(label => { label.hidden = !!term && !String(label.dataset.equipmentSearch || '').includes(term); });
    }
    function setAll(checked) { inputs.forEach(input => { input.checked = checked; }); }
    function currentSelection() { return inputs.filter(input => input.checked).map(input => input.value); }
    return { applySearch, setAll, currentSelection, total:inputs.length, checkedCount:() => inputs.filter(input => input.checked).length, save:() => saveSelection(currentSelection(), equipment), items:equipment };
  }
  function showFirstLaunchSetup(items = root.YOURGYM_DATA?.equipment || []) {
    if (isConfigured() || !root.document?.body || !Array.isArray(items) || !items.length || root.document.querySelector('[data-first-gym-setup]')) return;
    const dialog = root.document.createElement('dialog');
    dialog.className = 'gym-setup-dialog';
    dialog.dataset.firstGymSetup = 'true';
    dialog.innerHTML = `<form method="dialog" class="gym-setup-card"><span class="eyebrow">YOUR GYM · YOUR EQUIPMENT</span><h2>Which equipment does your gym have?</h2><p>All equipment starts selected. Remove machines your gym does not have to make scanner suggestions more relevant. You can change this any time in Settings.</p><div class="gym-setup-tools"><input type="search" data-gym-setup-search placeholder="Search equipment" aria-label="Search equipment"><button type="button" class="button button-outline" data-gym-setup-all>Select all</button><button type="button" class="button button-outline" data-gym-setup-clear>Clear</button></div><div class="gym-setup-list" data-gym-setup-list></div><div class="gym-setup-actions"><button type="button" class="button button-outline" data-gym-setup-skip>Use all equipment</button><button type="submit" class="button button-dark" data-gym-setup-save>Save my gym</button></div></form>`;
    root.document.body.append(dialog);
    const editor = createEditor(dialog.querySelector('[data-gym-setup-list]'), items);
    dialog.querySelector('[data-gym-setup-search]')?.addEventListener('input', event => editor?.applySearch(event.target.value));
    dialog.querySelector('[data-gym-setup-all]')?.addEventListener('click', () => editor?.setAll(true));
    dialog.querySelector('[data-gym-setup-clear]')?.addEventListener('click', () => editor?.setAll(false));
    const finish = useAll => {
      saveSelection(useAll ? items.map(item => item.id) : editor?.currentSelection() || items.map(item => item.id), items);
      dialog.close();
      dialog.remove();
    };
    dialog.querySelector('[data-gym-setup-skip]')?.addEventListener('click', () => finish(true));
    dialog.addEventListener('submit', event => { event.preventDefault(); finish(false); });
    try { dialog.showModal(); } catch { dialog.setAttribute('open', ''); }
  }
  const api = Object.freeze({ KEY, readSelection, getSelectedIds, filterEquipment, saveSelection, isConfigured, createEditor, showFirstLaunchSetup });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.YGGymEquipment = api;
})(typeof window !== 'undefined' ? window : globalThis);
