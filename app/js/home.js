(() => {
  'use strict';
  const get = window.YG?.get;
  const data = window.YOURGYM_DATA;
  if (!get || !data) return;

  const states = new WeakMap();
  const firstLaunchShown = new WeakSet();

  const listRow = (iconText, title, detail) => {
    const row = document.createElement('div');
    row.className = 'list-row';
    const icon = document.createElement('span');
    icon.className = 'row-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = iconText || '▤';
    const copy = document.createElement('span');
    copy.className = 'row-copy';
    const heading = document.createElement('strong');
    heading.textContent = title;
    const small = document.createElement('small');
    small.textContent = detail;
    copy.append(heading, small);
    row.append(icon, copy);
    return row;
  };
  const emptyState = (text, href, label) => {
    const paragraph = document.createElement('p');
    paragraph.className = 'empty-state';
    paragraph.append(document.createTextNode(`${text} `));
    const link = document.createElement('a');
    link.className = 'simple-link';
    link.href = href;
    link.textContent = label;
    paragraph.append(link);
    return paragraph;
  };

  function render(root) {
    const workouts = get('yg_workout_history', []);
    const custom = get('yg_custom_equipment', []);
    const savedWorkouts = get('yg_saved_workouts', []);
    const workoutRows = Array.isArray(workouts) ? workouts.filter(item => item && data.bodyAreas.includes(item.bodyArea)) : [];
    const customEquipment = Array.isArray(custom) ? custom.filter(item => item && typeof item.id === 'string' && typeof item.name === 'string') : [];
    const allEquipment = [...(Array.isArray(data.equipment) ? data.equipment : []), ...customEquipment];
    const equipmentById = new Map(allEquipment.filter(item => item && typeof item.id === 'string' && typeof item.name === 'string').map(item => [item.id, item]));
    const savedIds = get('yg_equipment', []);
    const ownedIds = [...new Set((Array.isArray(savedIds) ? savedIds : []).filter(id => typeof id === 'string' && equipmentById.has(id)))];
    const setText = (selector, value) => {
      const element = root.querySelector(selector);
      if (element) element.textContent = String(value);
    };

    const trainingDates = new Set(workoutRows.map(item => {
      const date = new Date(item?.date);
      return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 10);
    }).filter(Boolean));
    const legacyTrainingDays = get('yg_training_days', []);
    const daysCount = Array.isArray(legacyTrainingDays) ? Math.max(legacyTrainingDays.length, trainingDates.size) : trainingDates.size;
    setText('[data-done-count]', workoutRows.length);
    setText('[data-saved-workout-count]', Array.isArray(savedWorkouts) ? savedWorkouts.length : 0);
    setText('[data-days-count]', daysCount);

    const equipmentRoot = root.querySelector('[data-home-equipment]');
    if (equipmentRoot) {
      equipmentRoot.replaceChildren();
      const visibleItems = ownedIds.slice(0, 4).map(id => equipmentById.get(id)).filter(Boolean);
      if (visibleItems.length) visibleItems.forEach(item => equipmentRoot.append(listRow(item.icon, item.name, item.equipmentType || 'Equipment')));
      else equipmentRoot.append(emptyState('No equipment added yet.', 'equipment.html', 'Browse the equipment library ↗'));
    }

    const workoutRoot = root.querySelector('[data-home-workouts]');
    if (workoutRoot) {
      workoutRoot.replaceChildren();
      const recent = [...workoutRows].filter(item => item && typeof item.bodyArea === 'string').sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()).slice(0, 3);
      if (recent.length) {
        recent.forEach(item => {
          const date = new Date(item.date);
          const label = Number.isNaN(date.getTime()) ? 'Date unavailable' : date.toLocaleDateString([], { dateStyle:'medium' });
          workoutRoot.append(listRow('↗', `${item.bodyArea} workout`, label));
        });
      } else {
        workoutRoot.append(emptyState('No workouts logged yet.', 'workouts.html', 'Build a workout ↗'));
      }
    }
  }

  const controller = {
    init(context) {
      states.set(context.root, { timer:null, active:false });
    },
    activate(context) {
      const root = context.root;
      const state = states.get(root) || { timer:null, active:false };
      state.active = true;
      states.set(root, state);
      render(root);
      if (!firstLaunchShown.has(root) && state.timer === null) {
        state.timer = window.setTimeout(() => {
          state.timer = null;
          if (state.active && root.isConnected !== false) {
            firstLaunchShown.add(root);
            window.YGGymEquipment?.showFirstLaunchSetup?.(data.equipment || []);
          }
        }, 350);
      }
    },
    deactivate(context) {
      const state = states.get(context.root);
      if (!state) return;
      state.active = false;
      if (state.timer !== null) { window.clearTimeout(state.timer); state.timer = null; }
    },
    destroy(context) {
      const state = states.get(context.root);
      if (state?.timer !== null && state?.timer !== undefined) window.clearTimeout(state.timer);
      states.delete(context.root);
    }
  };
  window.YGPageControllers = window.YGPageControllers || Object.create(null);
  window.YGPageControllers.home = controller;
  window.YGPages?.register?.('home', controller);
})();
