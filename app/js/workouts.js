(() => {
  'use strict';
  const data = window.YOURGYM_DATA;
  const core = window.YG_WORKOUT_CORE;
  const get = window.YG?.get;
  const set = window.YG?.set;
  if (!data || !core || !get || !set || typeof core.createRouteStateManager !== 'function') return;

  const instances = new WeakMap();
  function createWorkoutInstance(root) {
    const query = selector => root.querySelector(selector);
    const areaSelect = query('[data-workout-area]');
    const goalSelect = query('[data-workout-goal]');
    const experienceSelect = query('[data-workout-experience]');
    const durationSelect = query('[data-workout-duration]');
    const generateButton = query('[data-generate-workout]');
    const generateAIButton = query('[data-generate-ai-workout]');
    const scrambleButton = query('[data-scramble-workout]');
    const saveButton = query('[data-save-workout]');
    const savedCountLabel = query('[data-saved-count]');
    const logButton = query('[data-log-workout]');
    const workoutRoot = query('[data-generated-workout]');
    const actions = query('[data-generated-actions]');
    const status = query('[data-workout-status]');
    const ownedCount = query('[data-owned-count]');
    let initialized = false;
    let destroyed = false;

  const WORKOUT_HISTORY_KEY = 'yg_workout_history';
  const SAVED_WORKOUTS_KEY = 'yg_saved_workouts';
  const EXERCISE_FEEDBACK_KEY = 'yg_exercise_feedback';
  const draftStore = window.YGDraftStore || null;
  const WORKOUT_DRAFT_KEY = 'workouts/generated';
  const escapeHTML = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[char]));
  const isHttpURL = value => typeof value === 'string' && /^https:\/\//i.test(value);
  let currentWorkout = null;
  let currentSavedRouteId = null;
  let activeAbortController = null;

  const GOALS = Object.freeze({
    'general-fitness':'General fitness',
    'movement-practice':'Movement practice',
    'strength-technique':'Strength skills'
  });
  const readWorkoutSettings = () => ({
    goal:GOALS[goalSelect?.value] ? goalSelect.value : 'general-fitness',
    experience:experienceSelect?.value === 'familiar' ? 'familiar' : 'new',
    durationMinutes:[20, 30, 45].includes(Number(durationSelect?.value)) ? Number(durationSelect.value) : 30
  });
  const exerciseLimitForDuration = duration => duration <= 20 ? 3 : duration <= 30 ? 4 : 5;
  const prescriptionFor = (exercise, settings = currentWorkout || readWorkoutSettings()) => core.exercisePrescription(exercise, settings);

  const allEquipment = () => {
    const custom = get('yg_custom_equipment', []);
    return [...(Array.isArray(data.equipment) ? data.equipment : []), ...(Array.isArray(custom) ? custom.filter(item => item && typeof item.id === 'string') : [])];
  };
  const equipmentById = () => new Map(allEquipment().map(item => [item.id, item]));
  const ownedEquipmentIds = () => {
    const known = equipmentById();
    const saved = get('yg_equipment', []);
    const scans = get('yg_scan_history', []);
    const ids = new Set(Array.isArray(saved) ? saved.filter(id => typeof id === 'string' && known.has(id)) : []);
    if (Array.isArray(scans)) scans.forEach(scan => {
      if (scan && typeof scan.equipmentId === 'string' && known.has(scan.equipmentId)) ids.add(scan.equipmentId);
    });
    return ids;
  };
  const exerciseEquipmentIds = exercise => core.exerciseEquipmentIds(exercise);
  const availableExercises = (ids = ownedEquipmentIds()) => (Array.isArray(data.exercises) ? data.exercises : []).filter(exercise => {
    if (!exercise || typeof exercise.id !== 'string' || typeof exercise.name !== 'string') return false;
    if (!Array.isArray(data.bodyAreas) || !data.bodyAreas.includes(exercise.bodyArea)) return false;
    if (!Array.isArray(exercise.primaryMuscles) || !Array.isArray(exercise.secondaryMuscles) || typeof exercise.instructions !== 'string' || !exercise.instructions.trim()) return false;
    return exerciseEquipmentIds(exercise).every(id => ids.has(id));
  });
  const exerciseFeedback = () => {
    const feedback = get(EXERCISE_FEEDBACK_KEY, {});
    return feedback && typeof feedback === 'object' && !Array.isArray(feedback) ? feedback : {};
  };
  const savedWorkouts = () => core.normalizeSavedWorkouts(get(SAVED_WORKOUTS_KEY, []));
  const setStatus = (message, error = false) => {
    if (!status) return;
    status.hidden = false;
    status.textContent = message;
    status.classList.toggle('is-error', error);
  };

  function syncSavedWorkoutControls() {
    const stored = savedWorkouts();
    if (savedCountLabel) savedCountLabel.textContent = `${stored.length} saved`;
    if (!saveButton) return;
    const duplicate = !!currentWorkout && stored.some(plan => core.workoutSignature(plan) === core.workoutSignature(currentWorkout));
    saveButton.disabled = !currentWorkout || duplicate;
    saveButton.textContent = duplicate ? 'Already saved' : 'Save workout';
    saveButton.title = duplicate ? 'This workout is already saved.' : 'Save this workout to your Saved Workouts tab.';
  }

  function renderWorkoutControls() {
    if (workoutRoot) workoutRoot.hidden = false;
    if (generateButton) generateButton.disabled = false;
    if (scrambleButton) scrambleButton.disabled = !currentWorkout;
    if (logButton) logButton.disabled = !currentWorkout;
    syncSavedWorkoutControls();
  }

  function renderEquipmentCount() {
    const count = ownedEquipmentIds().size;
    if (ownedCount) ownedCount.textContent = `${count} saved item${count === 1 ? '' : 's'} · bodyweight included`;
  }

  const fallbackForArea = area => ({
    'Legs':'legs.svg','Chest':'chest.svg','Back':'back.svg','Shoulders':'shoulders.svg','Arms':'arms.svg',
    'Biceps':'biceps.svg','Triceps':'triceps.svg','Abs':'abs.svg','Glutes':'glutes.svg','Full Body':'full-body.svg'
  }[area] || 'full-body.svg');

  function renderExercise(exercise, equipmentMap, settings) {
    const items = exerciseEquipmentIds(exercise).map(id => equipmentMap.get(id)).filter(Boolean);
    const equipmentLinks = items.length ? items.map(item => `<a class="exercise-equipment-link" href="equipment-detail.html?id=${encodeURIComponent(item.id)}">${escapeHTML(item.name)} <span aria-hidden="true">↗</span></a>`).join(' · ') : '';
    const preference = exerciseFeedback()[exercise.id] || '';
    const imageKey = exercise.imageKey || 'local-fallback';
    const localOnly = imageKey === 'local-fallback';
    const photoBase = localOnly ? '' : `https://raw.githubusercontent.com/yuhonas/free-exercise-db/main/exercises/${encodeURIComponent(imageKey)}/`;
    const fallbackSrc = `assets/exercises/${fallbackForArea(exercise.bodyArea)}`;
    const equipmentFallback = items[0]?.image || '';
    const equipmentBackup = items[0]?.imageFallback || '';
    const imageAttrs = (primaryFallback = equipmentFallback, backup = equipmentBackup) =>
      `data-exercise-image data-fallback-src="${escapeHTML(primaryFallback || fallbackSrc)}" data-fallback-next-src="${escapeHTML(backup || fallbackSrc)}" data-local-fallback-src="${fallbackSrc}" data-fallback-step="0"`;
    let demoMarkup = '';
    if (items.length && !localOnly) {
      demoMarkup = `<div class="exercise-demo" aria-label="${escapeHTML(exercise.name)} movement demonstration"><figure><img src="${photoBase}0.jpg" ${imageAttrs()} alt="${escapeHTML(exercise.name)} demonstration, starting position" loading="lazy" decoding="async"><figcaption>Start position</figcaption></figure><figure><img src="${photoBase}1.jpg" ${imageAttrs()} alt="${escapeHTML(exercise.name)} demonstration, movement position" loading="lazy" decoding="async"><figcaption>Movement position</figcaption></figure></div>`;
    }
    const equipmentVisuals = items.length ? `<div class="exercise-equipment-visuals"><strong>Equipment to use</strong><div class="exercise-equipment-visuals-grid">${items.map(item => {
      const itemFallback = typeof item.imageFallback === 'string' ? item.imageFallback : fallbackSrc;
      const itemImage = isHttpURL(item.image) ? item.image : itemFallback;
      const reference = Array.isArray(item.referenceImages) ? item.referenceImages.find(entry => entry && entry.src === itemImage) : null;
      const source = isHttpURL(reference?.source) ? reference.source : '';
      const credit = typeof reference?.credit === 'string' ? reference.credit : 'Product photo';
      const image = `<img src="${escapeHTML(itemImage)}" ${imageAttrs(itemFallback, fallbackSrc)} alt="${escapeHTML(item.name)} equipment photo" loading="lazy" decoding="async">`;
      return `<figure class="exercise-equipment-visual">${source ? `<a class="exercise-equipment-image-link" href="${escapeHTML(source)}" target="_blank" rel="noopener noreferrer" aria-label="View ${escapeHTML(item.name)} product photo source">${image}</a>` : image}<figcaption><span>${escapeHTML(item.name)}</span><small>${escapeHTML(credit)}</small></figcaption></figure>`;
    }).join('')}</div></div>` : '';
    const setupMarkup = items.length ? `<div class="exercise-equipment-links"><strong>Setup</strong>${equipmentLinks}</div>` : '';
    const prescription = exercise.prescription && typeof exercise.prescription === 'object' ? exercise.prescription : prescriptionFor(exercise, settings);
    const prescriptionMarkup = `<dl class="exercise-prescription"><div><dt>Sets</dt><dd>${escapeHTML(prescription.sets)}</dd></div><div><dt>Reps / time</dt><dd>${escapeHTML(prescription.reps)}</dd></div><div><dt>Rest</dt><dd>${escapeHTML(prescription.rest)}</dd></div></dl>`;
    return `<article class="exercise-card" data-exercise-card="${escapeHTML(exercise.id)}"><div class="exercise-card-heading"><h3>${escapeHTML(exercise.name)}</h3>${setupMarkup}</div>${demoMarkup}${equipmentVisuals}<div class="exercise-muscles"><p><strong>Primary</strong> ${exercise.primaryMuscles.map(escapeHTML).join(', ') || 'Not listed'}</p><p><strong>Secondary</strong> ${exercise.secondaryMuscles.map(escapeHTML).join(', ') || 'Not listed'}</p></div>${prescriptionMarkup}<p class="exercise-instructions">${escapeHTML(exercise.instructions)}</p><div class="exercise-feedback" aria-label="Personalize exercise suggestions"><span>Was this useful?</span><button class="exercise-feedback-button${preference === 'useful' ? ' is-selected' : ''}" type="button" data-exercise-rating="useful" data-exercise-id="${escapeHTML(exercise.id)}" aria-pressed="${preference === 'useful'}">Useful</button><button class="exercise-feedback-button${preference === 'skip' ? ' is-selected' : ''}" type="button" data-exercise-rating="skip" data-exercise-id="${escapeHTML(exercise.id)}" aria-pressed="${preference === 'skip'}">Not for me</button></div></article>`;
  }

  function persistGeneratedDraft() {
    if (currentSavedRouteId || !draftStore) return;
    if (!currentWorkout) { draftStore.removeJSON(WORKOUT_DRAFT_KEY); return; }
    const snapshot = snapshotCurrentWorkout();
    if (snapshot) {
      const result = draftStore.setJSON(WORKOUT_DRAFT_KEY, snapshot);
      if (!result?.persisted) setStatus('Your workout is visible, but it could not be saved as a draft for the next launch.', true);
    }
  }

  function renderGenerated(exercises, area, settings = readWorkoutSettings()) {
    const equipmentMap = equipmentById();
    if (workoutRoot) workoutRoot.hidden = false;
    if (!exercises.length) {
      currentWorkout = null;
      persistGeneratedDraft();
      workoutRoot.innerHTML = `<div class="empty-state workout-empty"><strong>No library exercises available for ${escapeHTML(area)} with your current setup.</strong><p>Choose another body area, or update your available equipment in Scan or Machine Library.</p></div>`;
      actions.hidden = true;
      syncSavedWorkoutControls();
      return;
    }
    const normalizedSettings = {
      goal:GOALS[settings.goal] ? settings.goal : 'general-fitness',
      experience:settings.experience === 'familiar' ? 'familiar' : 'new',
      durationMinutes:[20, 30, 45].includes(Number(settings.durationMinutes)) ? Number(settings.durationMinutes) : 30
    };
    const prescribedExercises = exercises.map(exercise => ({ ...exercise, prescription:exercise.prescription || prescriptionFor(exercise, normalizedSettings) }));
    currentWorkout = { bodyArea:area, ...normalizedSettings, exercises:prescribedExercises, equipmentIds:[...new Set(prescribedExercises.flatMap(exerciseEquipmentIds))] };
    const items = currentWorkout.equipmentIds.map(id => equipmentMap.get(id)).filter(Boolean);
    const equipmentSummary = items.length ? `<div class="workout-equipment-links"><strong>Using your saved equipment</strong>${items.map(item => `<a href="equipment-detail.html?id=${encodeURIComponent(item.id)}">${escapeHTML(item.name)} ↗</a>`).join('')}</div>` : '';
    const goalLabel = GOALS[currentWorkout.goal];
    const durationLabel = `${currentWorkout.durationMinutes} minute plan`;
    workoutRoot.innerHTML = `<div class="generated-heading"><div><span class="eyebrow">${escapeHTML(goalLabel.toUpperCase())} · ${escapeHTML(durationLabel.toUpperCase())}</span><h2>${escapeHTML(area)} workout</h2><p class="panel-subtitle">${currentWorkout.experience === 'new' ? 'Starter-friendly' : 'For someone with some exercise experience'} suggestions. Keep movement comfortable and controlled.</p></div>${equipmentSummary}</div><div class="exercise-list">${prescribedExercises.map(exercise => renderExercise(exercise, equipmentMap, currentWorkout)).join('')}</div><p class="workout-safety-note">These are general starting suggestions, not a requirement to complete every movement. Use a comfortable range, take breaks when needed, and ask a qualified coach to check unfamiliar equipment or technique.</p>`;
    actions.hidden = false;
    if (logButton) { logButton.disabled = false; logButton.textContent = 'Log this workout'; }
    if (scrambleButton) scrambleButton.disabled = false;
    const withoutEquipment = exercises.filter(exercise => !exerciseEquipmentIds(exercise).length).length;
    setStatus(`Generated ${exercises.length} ${area} exercises${withoutEquipment ? `, including ${withoutEquipment} that need no equipment` : ' using your available equipment'}.`);
    syncSavedWorkoutControls();
    persistGeneratedDraft();
  }

  function generate(area = areaSelect.value, { scramble = false } = {}) {
    const settings = readWorkoutSettings();
    const previousExercises = currentWorkout?.bodyArea === area ? currentWorkout.exercises : [];
    if (!area || !data.bodyAreas.includes(area)) {
      currentWorkout = null;
      workoutRoot.innerHTML = '<div class="empty-state workout-empty">Choose a body area to generate an equipment-matched workout.</div>';
      actions.hidden = true;
      setStatus('Choose a body area first.', true);
      syncSavedWorkoutControls();
      persistGeneratedDraft();
      return;
    }
    const ids = ownedEquipmentIds();
    const candidates = availableExercises(ids).filter(exercise => exercise.bodyArea === area);
    if (!candidates.length) {
      currentWorkout = null;
      renderGenerated([], area);
      setStatus('No exercises match this body area and your available equipment. Scan equipment, add machines to your list, or choose another body area.', true);

      return;
    }
    const result = core.selectWorkout(candidates, previousExercises, exerciseFeedback(), { scramble, limit:exerciseLimitForDuration(settings.durationMinutes), goal:settings.goal });
    renderGenerated(result.items, area, settings);
    if (scramble) {
      if (result.changedSet) setStatus(`Scrambled your ${area} workout and swapped in a different exercise. Save it if you want to keep this version.`);
      else if (result.changedOrder) setStatus(`Scrambled the exercise order. Your current setup has no extra matching movements to swap in yet. Scan or add equipment to expand your options.`);
      else if (previousExercises.length && !result.canChange) setStatus('Your current setup has too few matching movements to make a different workout yet. Scan or add equipment, or choose another body area.', true);
      else setStatus('Workout mixed. Save it if you want to keep this version.');
    }
  }

  async function generateWithAI() {
    const area = areaSelect.value;
    if (!area || !data.bodyAreas.includes(area)) { setStatus('Choose a body area first.', true); return; }
    const ids = ownedEquipmentIds();
    const candidates = availableExercises(ids).filter(exercise => exercise.bodyArea === area);
    const settings = readWorkoutSettings();
    if (candidates.length < 2) { setStatus('Your saved setup does not currently provide enough exercises for this body area. Add or scan equipment, or use another body area.', true); return; }
    if (!window.YGWorkoutAI?.generateWorkout) { setStatus('The optional AI Workout Generator could not be loaded. The standard Generate workout option is still available.', true); return; }
    const equipment = [...ids].map(id => equipmentById().get(id)).filter(Boolean).map(item => ({ id:item.id, name:item.name }));
    if (generateAIButton) { generateAIButton.disabled = true; generateAIButton.textContent = 'Preparing AI…'; }
    if (generateButton) generateButton.disabled = true;
    const activation = activeAbortController;
    try {
      setStatus('The optional on-device AI is starting. On first use it may download about 1.8 GB of model files; this does not affect the standard generator.');
      const result = await window.YGWorkoutAI.generateWorkout({ area, exercises:candidates, equipment, ...settings }, message => setStatus(message));
      if (activation?.signal.aborted) return;
      const allowedIds = new Set(candidates.map(exercise => exercise.id));
      const selected = result.exercises.filter(exercise => allowedIds.has(exercise.id) && exercise.bodyArea === area && exerciseEquipmentIds(exercise).every(id => ids.has(id)));
      if (selected.length < 2) throw new Error('The AI response did not pass equipment and exercise validation. Try again or use the standard generator.');
      renderGenerated(selected.slice(0, exerciseLimitForDuration(settings.durationMinutes)), area, settings);
      if (currentWorkout) currentWorkout.source = 'on-device AI';
      setStatus(`Your on-device AI selected ${selected.length} exercises from your approved library${result.backend ? ` using ${result.backend}` : ''}. Review the instructions and keep every movement comfortable and controlled.${result.note ? ` ${result.note}` : ''}`);
    } catch (error) {
      if (activation?.signal.aborted) return;
      console.error('YourGym AI workout generation failed:', error);
      setStatus(`${error?.message || 'The optional AI generator could not finish.'} Your standard workout generator remains available.`, true);
    } finally {
      if (activation?.signal.aborted) return;
      if (generateAIButton) { generateAIButton.disabled = false; generateAIButton.textContent = 'Generate with AI'; }
      if (generateButton) generateButton.disabled = false;
    }
  }

  function snapshotCurrentWorkout() {
    if (!currentWorkout) return null;
    const exercises = currentWorkout.exercises.map(exercise => ({
      id: exercise.id,
      name: exercise.name,
      equipmentId: typeof exercise.equipmentId === 'string' ? exercise.equipmentId : '',
      requiredEquipmentIds: Array.isArray(exercise.requiredEquipmentIds) ? [...exercise.requiredEquipmentIds] : [],
      bodyArea: exercise.bodyArea,
      primaryMuscles: Array.isArray(exercise.primaryMuscles) ? [...exercise.primaryMuscles] : [],
      secondaryMuscles: Array.isArray(exercise.secondaryMuscles) ? [...exercise.secondaryMuscles] : [],
      imageKey: typeof exercise.imageKey === 'string' ? exercise.imageKey : 'local-fallback',
      instructions: exercise.instructions,
      prescription:prescriptionFor(exercise, currentWorkout),
      sets:prescriptionFor(exercise, currentWorkout).sets,
      reps:prescriptionFor(exercise, currentWorkout).reps,
      rest:prescriptionFor(exercise, currentWorkout).rest
    }));
    return {
      id: `saved-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name: `${currentWorkout.bodyArea} workout`,
      bodyArea: currentWorkout.bodyArea,
      goal:currentWorkout.goal,
      experience:currentWorkout.experience,
      durationMinutes:currentWorkout.durationMinutes,
      savedAt: new Date().toISOString(),
      equipmentIds: [...currentWorkout.equipmentIds],
      exercises
    };
  }

  function saveCurrentWorkout() {
    if (!currentWorkout) return;
    const snapshot = snapshotCurrentWorkout();
    const result = core.addSavedWorkout(get('yg_saved_workouts', []), snapshot);
    if (!result.ok) {
      if (result.reason === 'duplicate') setStatus('You already saved this exercise combination. Scramble the workout first to create a different version.');
      else setStatus('Could not save this workout because its exercise data is incomplete.', true);
      syncSavedWorkoutControls();
      return;
    }
    try {
      set('yg_saved_workouts', result.workouts);
      syncSavedWorkoutControls();
      setStatus(`Saved ${snapshot.name}. You now have ${result.workouts.length} saved workouts. Open Saved Workouts to revisit it.`);
    } catch {
      setStatus('Could not save this workout because this device may be low on available storage. Free up disk space and try again.', true);
    }
  }

  function logWorkout() {
    if (!currentWorkout) return;
    const nowOwned = ownedEquipmentIds();
    if (currentWorkout.equipmentIds.some(id => !nowOwned.has(id))) {
      currentWorkout = null;
      actions.hidden = true;
      setStatus('Your available equipment changed. Generate again to use only your current setup.', true);
      syncSavedWorkoutControls();
      return;
    }
    try {
      const current = get(WORKOUT_HISTORY_KEY, []);
      const history = Array.isArray(current) ? current : [];
      const entry = { id:`workout-${Date.now()}`, date:new Date().toISOString(), bodyArea:currentWorkout.bodyArea, exerciseIds:currentWorkout.exercises.map(exercise => exercise.id) };
      set(WORKOUT_HISTORY_KEY, [entry, ...history].slice(0, 100));
      logButton.disabled = true;
      logButton.textContent = 'Workout logged ✓';
      setStatus(`Logged ${entry.bodyArea} workout to your workout history.`);
    } catch {
      setStatus('Could not save workout history in this browser. Check local storage space and try again.', true);
    }
  }


  function openSavedWorkout(saved) {
    currentSavedRouteId = saved.id;
    areaSelect.value = data.bodyAreas.includes(saved.bodyArea) ? saved.bodyArea : '';
    if (goalSelect) goalSelect.value = GOALS[saved.goal] ? saved.goal : 'general-fitness';
    if (experienceSelect) experienceSelect.value = saved.experience === 'familiar' ? 'familiar' : 'new';
    if (durationSelect) durationSelect.value = String([20, 30, 45].includes(Number(saved.durationMinutes)) ? Number(saved.durationMinutes) : 30);
    renderGenerated(saved.exercises, saved.bodyArea, { goal:saved.goal, experience:saved.experience, durationMinutes:saved.durationMinutes });
    setStatus(`Loaded “${saved.name}” from Saved Workouts. You can scramble it, log it, or save a different version.`);
    query('[data-generator-heading]')?.scrollIntoView?.({ behavior:'smooth', block:'start' });
  }

  function showMissingSavedWorkout(savedId) {
    currentSavedRouteId = savedId;
    currentWorkout = null;
    if (workoutRoot) {
      workoutRoot.hidden = false;
      workoutRoot.innerHTML = '<div class="empty-state workout-empty"><strong>This saved workout is no longer available.</strong><p>It may have been removed from Saved Workouts. Return to Saved Workouts to choose another plan.</p></div>';
    }
    if (actions) actions.hidden = true;
    setStatus('That saved workout was not found. It may have been removed from Saved Workouts.', true);
    syncSavedWorkoutControls();
  }

  function restoreGeneratedDraft() {
    if (!draftStore) return false;
    const draft = draftStore.getJSON(WORKOUT_DRAFT_KEY, null);
    if (!draft || !data.bodyAreas.includes(draft.bodyArea) || !Array.isArray(draft.exercises)) return false;
    const library = new Map((data.exercises || []).map(exercise => [exercise.id, exercise]));
    const exercises = draft.exercises.map(saved => {
      const base = library.get(saved.id);
      return base ? { ...base, prescription:saved.prescription || { sets:saved.sets, reps:saved.reps, rest:saved.rest } } : null;
    }).filter(Boolean);
    if (!exercises.length) { draftStore.removeJSON(WORKOUT_DRAFT_KEY); return false; }
    areaSelect.value = draft.bodyArea;
    if (goalSelect) goalSelect.value = GOALS[draft.goal] ? draft.goal : 'general-fitness';
    if (experienceSelect) experienceSelect.value = draft.experience === 'familiar' ? 'familiar' : 'new';
    if (durationSelect) durationSelect.value = String([20,30,45].includes(Number(draft.durationMinutes)) ? Number(draft.durationMinutes) : 30);
    renderGenerated(exercises, draft.bodyArea, { goal:draft.goal, experience:draft.experience, durationMinutes:draft.durationMinutes });
    setStatus('Your unfinished generated workout was restored. It has not been added to Saved Workouts.');
    return true;
  }

  function initialize() {
    if (initialized) return true;
    if (!areaSelect || !workoutRoot || !actions) return false;
    renderWorkoutControls();
    areaSelect.innerHTML = '<option value="">Choose a body area</option>' + data.bodyAreas.map(area => `<option value="${escapeHTML(area)}">${escapeHTML(area)}</option>`).join('');
    renderEquipmentCount();
    workoutRoot.innerHTML = '<div class="empty-state workout-empty">Choose a body area to see exercises that match your saved or scanned equipment.</div>';
    initialized = true;
    return true;
  }

  function bindActiveEvents(signal) {
    const options = { signal };
    generateButton?.addEventListener('click', () => generate(), options);
    generateAIButton?.addEventListener('click', () => { void generateWithAI(); }, options);
    scrambleButton?.addEventListener('click', () => generate(areaSelect.value, { scramble:true }), options);
    saveButton?.addEventListener('click', saveCurrentWorkout, options);
    logButton?.addEventListener('click', logWorkout, options);
    [goalSelect, experienceSelect, durationSelect].filter(Boolean).forEach(control => control.addEventListener('change', () => {
      if (!currentWorkout) return;
      currentWorkout = null;
      actions.hidden = true;
      workoutRoot.innerHTML = '<div class="empty-state workout-empty">Your settings changed. Generate again to apply them.</div>';
      setStatus('Settings updated. Generate a new workout to use these choices.');
      syncSavedWorkoutControls();
      persistGeneratedDraft();
    }, options));
    areaSelect?.addEventListener('change', () => {
      currentWorkout = null;
      actions.hidden = true;
      workoutRoot.innerHTML = '<div class="empty-state workout-empty">Press “Generate workout” to create an exercise list for this body area.</div>';
      if (status) status.textContent = '';
      syncSavedWorkoutControls();
      persistGeneratedDraft();
    }, options);
    workoutRoot?.addEventListener('click', event => {
      const button = event.target.closest('[data-exercise-rating]');
      if (!button) return;
      const exerciseId = button.dataset.exerciseId;
      const rating = button.dataset.exerciseRating;
      if (!exerciseId || !['useful', 'skip'].includes(rating)) return;
      const feedback = exerciseFeedback();
      feedback[exerciseId] = feedback[exerciseId] === rating ? '' : rating;
      try {
        set(EXERCISE_FEEDBACK_KEY, feedback);
        button.closest('[data-exercise-card]')?.querySelectorAll('[data-exercise-rating]').forEach(control => {
          const selected = feedback[exerciseId] === control.dataset.exerciseRating;
          control.classList.toggle('is-selected', selected);
          control.setAttribute('aria-pressed', String(selected));
        });
        setStatus(feedback[exerciseId] ? 'Preference saved on this device; future workouts will rank this exercise accordingly.' : 'Exercise preference cleared on this device.');
      } catch {
        setStatus('Could not save this preference in browser storage.', true);
      }
    }, options);
    workoutRoot?.addEventListener('error', event => {
      const image = event.target;
      if (!(image instanceof root.ownerDocument.defaultView.HTMLImageElement) || !image.matches('[data-exercise-image]')) return;
      const fallbacks = [image.dataset.fallbackSrc, image.dataset.fallbackNextSrc, image.dataset.localFallbackSrc || 'assets/exercises/full-body.svg'].filter(Boolean);
      const resolvesToCurrent = source => {
        try { return image.src === new URL(source, root.ownerDocument.baseURI).href; }
        catch { return image.src === source; }
      };
      let nextIndex = Number(image.dataset.fallbackStep || 0);
      while (nextIndex < fallbacks.length && resolvesToCurrent(fallbacks[nextIndex])) nextIndex++;
      if (nextIndex >= fallbacks.length) {
        image.alt = `${image.alt.replace(/;.*$/, '')}; image unavailable`;
        image.classList.add('is-fallback');
        image.removeAttribute('src');
        return;
      }
      image.dataset.fallbackStep = String(nextIndex + 1);
      image.classList.add('is-fallback');
      image.src = fallbacks[nextIndex];
      const cardTitle = image.closest('[data-exercise-card]')?.querySelector('h3')?.textContent || 'this exercise';
      const caption = image.closest('figure')?.querySelector('figcaption');
      if (/^https:\/\//i.test(fallbacks[nextIndex])) {
        image.alt = `${cardTitle} equipment photo; exact movement demonstration unavailable`;
        if (caption && !image.closest('.exercise-equipment-visual')) caption.textContent = 'Equipment photo · movement demo unavailable';
      } else if (/^assets\//.test(fallbacks[nextIndex])) {
        image.alt = `Local illustration for ${cardTitle}; online photo unavailable`;
        if (caption && image.closest('.exercise-equipment-visual')) {
          const credit = caption.querySelector('small');
          if (credit) credit.textContent = 'Local illustration · product photo unavailable';
        } else if (caption) caption.textContent = 'Local illustration';
      }
    }, { ...options, capture:true });

    window.addEventListener('pageshow', () => {
      renderWorkoutControls();
      renderEquipmentCount();
      syncSavedWorkoutControls();
    }, options);
    window.addEventListener('storage', event => {
      const keys = ['yg_equipment','yg_custom_equipment','yg_scan_history','yg_workout_history','yg_saved_workouts'];
      if (event.key === null || keys.some(key => event.key === key || event.key?.startsWith(`${key}::`))) {
        renderEquipmentCount();
        syncSavedWorkoutControls();
      }
    }, options);
  }

  const routeState = core.createRouteStateManager({
    findSaved:id => savedWorkouts().find(plan => plan.id === id) || null,
    onLoadSaved:(_root, saved) => openSavedWorkout(saved),
    onMissing:(_root, id) => showMissingSavedWorkout(id),
    onRestoreDraft:() => {
      currentSavedRouteId = null;
      if (!restoreGeneratedDraft()) {
        currentWorkout = null;
        workoutRoot.innerHTML = '<div class="empty-state workout-empty">Choose a body area to see exercises that match your saved or scanned equipment.</div>';
        actions.hidden = true;
        syncSavedWorkoutControls();
      }
    }
  });

  return {
    activate(context = {}) {
      if (destroyed || !initialize()) return false;
      activeAbortController?.abort();
      activeAbortController = new AbortController();
      bindActiveEvents(activeAbortController.signal);
      renderWorkoutControls();
      renderEquipmentCount();
      routeState.activate(root, context.route || context.url || new URL(location.href));
      syncSavedWorkoutControls();
      return true;
    },
    deactivate() {
      if (currentSavedRouteId === null) persistGeneratedDraft();
      activeAbortController?.abort();
      activeAbortController = null;
    },
    destroy() {
      if (destroyed) return;
      this.deactivate();
      destroyed = true;
      routeState.destroy(root);
    }
  };
  }

  const controller = {
    init(context = {}) {
      const root = context.root;
      if (!root || typeof root !== 'object') return false;
      let instance = instances.get(root);
      if (!instance) { instance = createWorkoutInstance(root); instances.set(root, instance); }
      return true;
    },
    activate(context = {}) {
      const root = context.root;
      if (!root || typeof root !== 'object') return false;
      let instance = instances.get(root);
      if (!instance) { instance = createWorkoutInstance(root); instances.set(root, instance); }
      return instance.activate(context);
    },
    deactivate(context = {}) { instances.get(context.root)?.deactivate(); },
    destroy(context = {}) {
      const root = context.root;
      const instance = root && instances.get(root);
      if (!instance) return false;
      instance.destroy();
      instances.delete(root);
      return true;
    }
  };

  window.YGPageControllers = window.YGPageControllers || Object.create(null);
  window.YGPageControllers.workouts = controller;
  window.YGPages?.register?.('workouts', controller);
})();
