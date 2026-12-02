(() => {
  'use strict';
  const get = window.YG?.get;
  const set = window.YG?.set;
  const core = window.YG_WORKOUT_CORE;
  if (!get || !set || !core) return;

  const STORAGE_KEY = 'yg_saved_workouts';
  const states = new WeakMap();
  const desktopPageSize = 2;
  const isMobileLayout = () => window.matchMedia('(max-width: 760px)').matches;
  const escapeHTML = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[char]));
  const savedItems = () => core.normalizeSavedWorkouts(get(STORAGE_KEY, []));
  const formatDate = value => {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? 'Saved date unavailable' : `Saved ${date.toLocaleDateString([], { dateStyle:'medium' })}`;
  };
  function setStatus(state, message, error = false) {
    if (!state.status) return;
    state.status.hidden = !message;
    state.status.textContent = message;
    state.status.classList.toggle('is-error', error);
  }
  function render(state) {
    const { list, count, pager, pagerLabel, prev, next } = state;
    if (!list) return;
    const items = savedItems();
    if (count) count.textContent = `${items.length} saved`;
    const stored = get(STORAGE_KEY, []);
    if (JSON.stringify(stored) !== JSON.stringify(items)) {
      try { set(STORAGE_KEY, items); } catch { /* The rendered list remains usable when storage is read-only. */ }
    }
    if (!items.length) {
      state.currentPage = 0;
      if (pager) pager.hidden = true;
      list.innerHTML = '<div class="empty-state saved-workouts-empty"><span class="saved-workout-empty-icon" aria-hidden="true">▣</span><h3>No saved workouts yet</h3><p>Generate a routine, then choose <strong>Save workout</strong>. Your saved plans will appear here; there is no built-in plan-count limit.</p><a class="button button-dark" href="workouts.html">Generate a workout ↗</a></div>';
      return;
    }
    const mobile = isMobileLayout();
    const pageSize = mobile ? Math.max(items.length, 1) : desktopPageSize;
    const pageCount = Math.max(1, Math.ceil(items.length / pageSize));
    state.currentPage = Math.min(Math.max(0, state.currentPage), pageCount - 1);
    const visibleItems = mobile ? items : items.slice(state.currentPage * pageSize, (state.currentPage + 1) * pageSize);
    if (pager) pager.hidden = mobile || pageCount <= 1;
    if (pagerLabel) pagerLabel.textContent = `Page ${state.currentPage + 1} of ${pageCount}`;
    if (prev) prev.disabled = state.currentPage <= 0;
    if (next) next.disabled = state.currentPage >= pageCount - 1;
    list.innerHTML = visibleItems.map(plan => {
      const names = plan.exercises.slice(0, 5).map(exercise => {
        const sets = exercise.sets || exercise.prescription?.sets || '';
        const reps = exercise.reps || exercise.prescription?.reps || '';
        const rest = exercise.rest || exercise.prescription?.rest || '';
        const prescription = sets || reps || rest ? `<small class="saved-workout-prescription">${escapeHTML([sets, reps, rest].filter(Boolean).join(' · '))}</small>` : '';
        return `<li>${escapeHTML(exercise.name)}${prescription}</li>`;
      }).join('');
      const more = plan.exercises.length > 5 ? `<li class="saved-workout-more">+ ${plan.exercises.length - 5} more exercises</li>` : '';
      const exerciseIds = plan.exercises.map(exercise => exercise.id).filter(id => typeof id === 'string');
      return `<article class="saved-workout-card" data-saved-workout="${escapeHTML(plan.id)}"><div class="saved-workout-card-main"><div class="saved-workout-card-heading"><span class="eyebrow">${escapeHTML(plan.bodyArea.toUpperCase())}</span><span class="tag">${plan.exercises.length} exercises</span></div><h3>${escapeHTML(plan.name)}</h3><p class="saved-workout-date">${escapeHTML(plan.durationMinutes ? `${plan.durationMinutes} minutes` : 'Duration not saved')} · ${escapeHTML(plan.goal || 'General fitness')}</p><p class="saved-workout-date">${escapeHTML(formatDate(plan.savedAt))}</p><ul class="saved-workout-exercise-list">${names}${more}</ul><small class="saved-workout-signature">${escapeHTML(exerciseIds.length)} saved exercise references</small></div><div class="saved-workout-card-actions"><a class="button button-dark" href="workouts.html?saved=${encodeURIComponent(plan.id)}">Open in generator ↗</a><button class="button button-outline" type="button" data-remove-saved-workout="${escapeHTML(plan.id)}">Remove</button></div></article>`;
    }).join('');
  }

  const controller = {
    init(context) {
      const root = context.root;
      const state = {
        root, currentPage:0,
        list:root.querySelector('[data-saved-workouts-list]'),
        count:root.querySelector('[data-saved-workouts-count]'),
        status:root.querySelector('[data-saved-workouts-status]'),
        active:false, windowAbort:null,
        pager:root.querySelector('[data-saved-pagination]'),
        pagerLabel:root.querySelector('[data-saved-page-label]'),
        prev:root.querySelector('[data-saved-prev]'),
        next:root.querySelector('[data-saved-next]'),
        abort:new AbortController()
      };
      states.set(root, state);
      const signal = state.abort.signal;
      state.list?.addEventListener('click', event => {
        const button = event.target.closest('[data-remove-saved-workout]');
        if (!button) return;
        const id = button.dataset.removeSavedWorkout;
        if (!id) return;
        try {
          set(STORAGE_KEY, savedItems().filter(plan => plan.id !== id));
          setStatus(state, 'Workout removed from this device.');
          render(state);
        } catch { setStatus(state, 'Could not remove that workout from local storage. Check available device storage and try again.', true); }
      }, { signal });
      state.prev?.addEventListener('click', () => { state.currentPage = Math.max(0, state.currentPage - 1); render(state); }, { signal });
      state.next?.addEventListener('click', () => { state.currentPage += 1; render(state); }, { signal });
    },
    activate(context) {
      const state = states.get(context.root);
      if (!state) return;
      state.active = true;
      state.windowAbort?.abort();
      state.windowAbort = new AbortController();
      const signal = state.windowAbort.signal;
      window.addEventListener('resize', () => { if (state.active) render(state); }, { signal, passive:true });
      window.addEventListener('storage', event => {
        if (state.active && (event.key === null || event.key === STORAGE_KEY || event.key?.startsWith(`${STORAGE_KEY}::`))) render(state);
      }, { signal });
      render(state);
    },
    deactivate(context) {
      const state = states.get(context.root);
      if (!state) return;
      state.active = false;
      state.windowAbort?.abort();
      state.windowAbort = null;
    },
    destroy(context) { const state = states.get(context.root); state && (state.active = false); state?.windowAbort?.abort(); state?.abort.abort(); states.delete(context.root); }
  };
  window.YGPageControllers = window.YGPageControllers || Object.create(null);
  window.YGPageControllers['saved-workouts'] = controller;
  window.YGPages?.register?.('saved-workouts', controller);
})();
