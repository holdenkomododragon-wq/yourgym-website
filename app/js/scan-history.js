(() => {
  'use strict';
  const get = window.YG?.get;
  const set = window.YG?.set;
  if (!get || !set) return;
  const KEY = 'yg_scan_history';
  const states = new WeakMap();
  const escapeHTML = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[char]));
  const scans = () => {
    const records = get(KEY, []);
    return (Array.isArray(records) ? records : []).filter(item => item && typeof item === 'object' && item.kind !== 'qr').sort((a,b) => new Date(b.date || 0) - new Date(a.date || 0)).slice(0,100);
  };
  function render(state) {
    if (!state?.list) return;
    const rows = scans();
    if (state.count) state.count.textContent = `${rows.length} scans`;
    if (!rows.length) {
      state.list.innerHTML = '<div class="empty-state scan-history-empty"><h3>No scans yet</h3><p>Equipment you identify and confirm will appear here.</p><a class="button button-dark" href="scan.html">Scan equipment ↗</a></div>';
      return;
    }
    state.list.innerHTML = rows.map(scan => {
      const date = new Date(scan.date);
      const dateText = Number.isNaN(date.getTime()) ? 'Date unavailable' : date.toLocaleString([], { dateStyle:'medium', timeStyle:'short' });
      const link = scan.equipmentId ? `equipment-detail.html?id=${encodeURIComponent(scan.equipmentId)}` : '';
      const name = escapeHTML(scan.name || 'Unknown equipment');
      const title = link ? `<a href="${link}">${name} <span aria-hidden="true">↗</span></a>` : `<strong>${name}</strong>`;
      const label = Number.isFinite(scan.score) ? `${scan.score}/100 visual match` : scan.equipmentId ? 'Confirmed' : 'Needs review';
      return `<article class="scan-history-row"><span class="scan-history-icon" aria-hidden="true">${scan.equipmentId ? '✓' : '⌖'}</span><span class="scan-history-copy">${title}<small>${escapeHTML(dateText)}${scan.category ? ` · ${escapeHTML(scan.category)}` : ''}</small></span><span class="tag">${label}</span></article>`;
    }).join('');
  }
  function message(state, text, error = false) {
    if (!state.status) return;
    state.status.hidden = !text;
    state.status.textContent = text;
    state.status.classList.toggle('is-error', error);
  }
  const controller = {
    init({root}) {
      const state = {root,list:root.querySelector('[data-scan-history]'),clear:root.querySelector('[data-clear-history]'),status:root.querySelector('[data-scan-history-status]'),active:false,abort:new AbortController(),watch:null};
      states.set(root,state);
      state.clear?.addEventListener('click', () => {
        if (!scans().length) { message(state,'Scan history is already empty.'); return; }
        if (!window.confirm('Clear saved scan history from this browser?')) return;
        try { set(KEY,[]); render(state); message(state,'Scan history cleared.'); }
        catch { message(state,'Could not clear scan history from local storage.',true); }
      }, {signal:state.abort.signal});
    },
    activate({root}) {
      const state=states.get(root); if(!state)return;
      state.active=true; state.watch?.abort(); state.watch=new AbortController();
      window.addEventListener('storage',event=>{if(state.active && (!event.key || event.key===KEY || event.key.startsWith(`${KEY}::`)))render(state);},{signal:state.watch.signal});
      render(state);
    },
    deactivate({root}) { const state=states.get(root); if(!state)return; state.active=false; state.watch?.abort(); state.watch=null; },
    destroy({root}) { const state=states.get(root); if(!state)return; state.active=false; state.watch?.abort(); state.abort.abort(); states.delete(root); }
  };
  window.YGPageControllers=window.YGPageControllers||Object.create(null);
  window.YGPageControllers['scan-history']=controller;
  window.YGPages?.register?.('scan-history',controller);
})();
