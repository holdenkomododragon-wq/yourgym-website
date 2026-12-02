/* Pure workout helpers shared by the browser UI and automated tests. */
(function (root) {
  'use strict';

  const DEFAULT_WORKOUT_LENGTH = 6;

  function shuffleItems(items, random = Math.random) {
    const output = Array.isArray(items) ? [...items] : [];
    for (let index = output.length - 1; index > 0; index -= 1) {
      const swapIndex = Math.floor(random() * (index + 1));
      [output[index], output[swapIndex]] = [output[swapIndex], output[index]];
    }
    return output;
  }

  function exerciseEquipmentIds(exercise) {
    if (!exercise || typeof exercise !== 'object') return [];
    return [...new Set([exercise.equipmentId, ...(Array.isArray(exercise.requiredEquipmentIds) ? exercise.requiredEquipmentIds : [])]
      .filter(id => typeof id === 'string' && id.trim()))];
  }

  function exerciseScore(exercise, feedback) {
    return feedback?.[exercise?.id] === 'useful' ? 2 : feedback?.[exercise?.id] === 'skip' ? -2 : 0;
  }

  function exercisePrescription(exercise, settings = {}) {
    const name = String(exercise?.name || '').toLowerCase();
    const instructions = String(exercise?.instructions || '').toLowerCase();
    const experience = settings.experience === 'familiar' ? 'familiar' : 'new';
    const timedCardio = /treadmill|stationary bike|exercise bike|elliptical|rowing machine|rower|stair climber|stepper|air bike/.test(name);
    const timedHold = /plank|wall sit|isometric|hold|dead bug|bird dog/.test(`${name} ${instructions}`);
    if (timedCardio) return { sets:'1 easy interval', reps:'3–5 minutes at a comfortable pace', rest:'60–90 seconds before the next movement' };
    if (timedHold) return { sets:experience === 'familiar' ? '2 rounds' : '1 round', reps:'10–20 seconds, with comfortable breathing', rest:'60–90 seconds' };
    return { sets:experience === 'familiar' ? '2 sets' : '1 set', reps:'8–12 controlled repetitions', rest:'60–90 seconds' };
  }

  function workoutSignature(workout) {
    const area = typeof workout?.bodyArea === 'string' ? workout.bodyArea : '';
    const ids = Array.isArray(workout?.exercises)
      ? workout.exercises.map(exercise => exercise?.id).filter(id => typeof id === 'string').sort()
      : [];
    return `${area}|${ids.join('|')}`;
  }

  function movementPattern(exercise) {
    const text = `${exercise?.name || ''} ${(exercise?.primaryMuscles || []).join(' ')} ${(exercise?.secondaryMuscles || []).join(' ')}`.toLowerCase();
    if (/plank|crunch|ab wheel|dead bug|bird dog|woodchop|torso|knee raise|russian twist|anti-rotation/.test(text)) return 'core';
    if (/calf raise|tibialis|ankle/.test(text)) return 'lower-accessory';
    if (/squat|leg press|leg extension|lunge|step-up|step up|split squat|wall sit|knee extension/.test(text)) return 'knee-dominant';
    if (/deadlift|romanian|hip thrust|glute bridge|pull-through|good morning|reverse hyper|hamstring curl|leg curl|hip extension/.test(text)) return 'hip-dominant';
    if (/press|push-up|push up|dip|chest fly|pec deck|lateral raise|overhead extension/.test(text)) return 'push';
    if (/row|pulldown|pull-up|pull up|chin-up|chin up|pullover|face pull|curl/.test(text)) return 'pull';
    if (/carry|sled|bike|treadmill|elliptical|stepper|ski erg|air-bike|rower|rowing ergometer|indoor rowing|conditioning/.test(text)) return 'conditioning';
    return String(exercise?.bodyArea || 'general').toLowerCase();
  }

  function goalPreferenceScore(exercise, goal) {
    const pattern = movementPattern(exercise);
    const usesNoEquipment = exerciseEquipmentIds(exercise).length === 0;
    if (goal === 'movement-practice') {
      return (usesNoEquipment ? 0.75 : 0) + (pattern === 'core' || pattern === 'lower-accessory' ? 0.35 : 0);
    }
    if (goal === 'strength-technique') {
      return ['knee-dominant', 'hip-dominant', 'push', 'pull'].includes(pattern) ? 0.65 : 0;
    }
    return 0;
  }

  function selectDiverse(items, targetSize, feedback, previousIds, random, goal = 'general-fitness') {
    const remaining = shuffleItems(items, random);
    const chosen = [];
    while (chosen.length < targetSize && remaining.length) {
      let bestIndex = 0;
      let bestScore = -Infinity;
      for (let index = 0; index < remaining.length; index++) {
        const exercise = remaining[index];
        const pattern = movementPattern(exercise);
        const primary = new Set((exercise.primaryMuscles || []).map(value => String(value).toLowerCase()));
        const repeatedPattern = chosen.filter(item => movementPattern(item) === pattern).length;
        const overlap = chosen.reduce((total, item) => {
          const muscles = new Set((item.primaryMuscles || []).map(value => String(value).toLowerCase()));
          return total + [...primary].filter(muscle => muscles.has(muscle)).length;
        }, 0);
        const feedbackScore = exerciseScore(exercise, feedback) * 1.6;
        const goalScore = goalPreferenceScore(exercise, goal);
        const repeatPenalty = previousIds.has(exercise.id) ? 0.18 : 0;
        const diversityScore = feedbackScore + goalScore - repeatedPattern * 1.25 - overlap * 0.32 - repeatPenalty + random() * 0.16;
        if (diversityScore > bestScore) { bestScore = diversityScore; bestIndex = index; }
      }
      chosen.push(remaining.splice(bestIndex, 1)[0]);
    }
    return chosen;
  }

  function selectWorkout(candidates, previousExercises = [], feedback = {}, options = {}) {
    const random = typeof options.random === 'function' ? options.random : Math.random;
    const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : DEFAULT_WORKOUT_LENGTH;
    const uniqueCandidates = [...new Map((Array.isArray(candidates) ? candidates : [])
      .filter(item => item && typeof item.id === 'string').map(item => [item.id, item])).values()];
    const targetSize = Math.min(limit, uniqueCandidates.length);
    const goal = ['general-fitness', 'movement-practice', 'strength-technique'].includes(options.goal) ? options.goal : 'general-fitness';
    if (!targetSize) return { items: [], changedSet: false, changedOrder: false, canChange: false, movementPatterns: [] };

    const previous = Array.isArray(previousExercises) ? previousExercises : [];
    const candidateById = new Map(uniqueCandidates.map(item => [item.id, item]));
    const previousValid = [...new Map(previous.filter(item => item && candidateById.has(item.id)).map(item => [item.id, candidateById.get(item.id)])).values()];
    const previousIds = new Set(previousValid.map(item => item.id));
    let selected;

    if (options.scramble && previousValid.length) {
      const unused = uniqueCandidates.filter(item => !previousIds.has(item.id));
      if (unused.length) {
        // Guarantee at least one genuinely new exercise when alternatives exist.
        const replacement = selectDiverse(unused, 1, feedback, previousIds, random, goal)[0];
        const keep = selectDiverse(previousValid.filter(item => item.id !== replacement?.id), Math.min(targetSize - 1, previousValid.length), feedback, new Set(), random, goal);
        const fillPool = uniqueCandidates.filter(item => item.id !== replacement?.id && !keep.some(chosen => chosen.id === item.id));
        const fillers = selectDiverse(fillPool, Math.max(0, targetSize - keep.length - (replacement ? 1 : 0)), feedback, new Set(), random, goal);
        selected = shuffleItems([...keep, ...(replacement ? [replacement] : []), ...fillers].slice(0, targetSize), random);
      } else {
        selected = selectDiverse(uniqueCandidates, targetSize, feedback, new Set(), random, goal);
      }
    } else {
      selected = selectDiverse(uniqueCandidates, targetSize, feedback, previousIds, random, goal);
    }

    const previousSignature = previousValid.map(item => item.id).sort().join('|');
    const newSignature = selected.map(item => item.id).sort().join('|');
    const previousOrder = previousValid.map(item => item.id).join('|');
    const newOrder = selected.map(item => item.id).join('|');
    const changedSet = previousValid.length > 0 && previousSignature !== newSignature;
    const changedOrder = previousValid.length > 1 && previousSignature === newSignature && previousOrder !== newOrder;
    return {
      items: selected,
      changedSet,
      changedOrder,
      canChange: changedSet || changedOrder,
      hasAlternatives: uniqueCandidates.some(item => !previousIds.has(item.id)),
      movementPatterns: [...new Set(selected.map(movementPattern))],
      goal
    };
  }


  function createRouteStateManager(adapters = {}) {
    const states = new WeakMap();
    function savedIdFor(route) {
      try {
        const url = route instanceof URL ? route : new URL(String(route || 'workouts.html'), 'https://yourgym.local/');
        if (url.pathname.toLowerCase().split('/').pop() !== 'workouts.html') return null;
        const values = url.searchParams.getAll('saved');
        if (!values.length) return null;
        if (values.length !== 1 || [...url.searchParams.keys()].some(key => key !== 'saved')) return null;
        const id = String(values[0] || '');
        return /^[a-z0-9][a-z0-9_-]{1,100}$/i.test(id) ? id : null;
      } catch { return null; }
    }
    function activate(root, route) {
      if (!root || (typeof root !== 'object' && typeof root !== 'function')) return { status:'invalid-root', savedId:null };
      const state = states.get(root) || { activated:false, loadedSavedId:null, missing:false, savedId:null };
      const savedId = savedIdFor(route);
      if (savedId) {
        let saved = null;
        try { saved = adapters.findSaved?.(savedId) || null; } catch { saved = null; }
        if (!saved) {
          adapters.onMissing?.(root, savedId);
          state.loadedSavedId = savedId;
          state.missing = true;
        } else {
          // Resolve the saved data on every activation: a cached route may be revisited
          // after another tab removed or changed its saved-workout record.
          adapters.onLoadSaved?.(root, saved, savedId);
          state.loadedSavedId = savedId;
          state.missing = false;
        }
      } else if (!state.activated || state.savedId) {
        adapters.onRestoreDraft?.(root);
        state.loadedSavedId = null;
        state.missing = false;
      }
      state.activated = true;
      state.savedId = savedId;
      states.set(root, state);
      return { status:state.missing ? 'missing' : savedId ? 'saved' : 'generator', savedId, loadedSavedId:state.loadedSavedId };
    }
    function destroy(root) { return states.delete(root); }
    function inspect(root) { const state = states.get(root); return state ? { ...state } : null; }
    return Object.freeze({ activate, destroy, inspect });
  }

  function normalizeSavedWorkouts(value) {
    if (!Array.isArray(value)) return [];
    return value.filter(plan => plan && typeof plan === 'object' && !Array.isArray(plan)
      && typeof plan.id === 'string' && plan.id.length > 0
      && typeof plan.bodyArea === 'string' && plan.bodyArea.length > 0
      && Array.isArray(plan.exercises))
      .map(plan => ({
        ...plan,
        name: typeof plan.name === 'string' && plan.name.trim() ? plan.name.trim() : `${plan.bodyArea} workout`,
        savedAt: typeof plan.savedAt === 'string' ? plan.savedAt : '',
        exercises: plan.exercises.filter(exercise => exercise && typeof exercise.id === 'string' && typeof exercise.name === 'string' && typeof exercise.instructions === 'string')
      }))
      .filter(plan => plan.exercises.length > 0)
      .sort((first, second) => (Date.parse(second.savedAt) || 0) - (Date.parse(first.savedAt) || 0));
  }

  function addSavedWorkout(existing, workout) {
    const current = normalizeSavedWorkouts(existing);
    if (!workout || !Array.isArray(workout.exercises) || !workout.exercises.length) return { ok: false, reason: 'invalid', workouts: current };
    const signature = workoutSignature(workout);
    if (current.some(saved => workoutSignature(saved) === signature)) return { ok: false, reason: 'duplicate', workouts: current };
    return { ok: true, reason: '', workouts: normalizeSavedWorkouts([workout, ...current]) };
  }

  const api = { DEFAULT_WORKOUT_LENGTH, shuffleItems, exerciseEquipmentIds, movementPattern, goalPreferenceScore, exercisePrescription, workoutSignature, selectWorkout, normalizeSavedWorkouts, addSavedWorkout, createRouteStateManager };
  root.YG_WORKOUT_CORE = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
