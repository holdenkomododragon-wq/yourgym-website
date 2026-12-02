/* YourGym's sole AI feature: optional on-device workout planning. */
(() => {
  'use strict';
  const MODEL_ID = 'onnx-community/Qwen3.5-2B-ONNX-OPT';
  const MODEL_REVISION = '2ea7886f48b926aca97de8b0e041ffca7e3ebaa9';
  const CACHE_KEY = 'yourgym-model-cache-20261110-v2';
  let runtime = null;
  let processor = null;
  let model = null;
  let loading = null;
  let backend = '';
  const notify = (callback, message) => { try { callback?.(message); } catch {} };
  async function loadModel(onProgress) {
    if (model && processor) return { model, processor };
    if (loading) return loading;
    loading = (async () => {
      notify(onProgress, 'Loading the AI runtime. This happens only after you choose Generate with AI…');
      if (!window.YGModelNetwork?.loadTransformersRuntime) throw new Error('The optional AI runtime loader is missing. Use the standard Generate workout button instead.');
      runtime = await window.YGModelNetwork.loadTransformersRuntime();
      const { AutoProcessor, Qwen3_5ForConditionalGeneration, env } = runtime;
      if (typeof AutoProcessor?.from_pretrained !== 'function' || typeof Qwen3_5ForConditionalGeneration?.from_pretrained !== 'function') {
        throw new Error('The downloaded AI runtime does not expose the required Qwen model API.');
      }
      try { await navigator.storage?.persist?.(); } catch {}
      env.allowLocalModels = false;
      env.allowRemoteModels = true;
      env.useBrowserCache = true;
      env.useWasmCache = true;
      env.cacheKey = CACHE_KEY;
      if (window.YGModelNetwork.fetchWithNetworkRetry) env.fetch = window.YGModelNetwork.fetchWithNetworkRetry;
      const progress = info => {
        const file = String(info?.file || '').split('/').pop();
        const percent = Number.isFinite(Number(info?.progress)) ? ` ${Math.round(Number(info.progress))}%` : '';
        notify(onProgress, info?.status === 'done' ? `Saved ${file || 'model file'}.` : `Preparing ${file || 'AI model files'}${percent}…`);
      };
      notify(onProgress, 'Checking cached model files and downloading only what is missing…');
      const processorOptions = { revision:MODEL_REVISION, progress_callback:progress };
      const nextProcessor = await window.YGModelNetwork.withNetworkRetry(
        () => AutoProcessor.from_pretrained(MODEL_ID, processorOptions),
        { attempts:2, onRetry:() => notify(onProgress, 'Network interrupted. Retrying the model download…') }
      );
      if (!nextProcessor || typeof nextProcessor.apply_chat_template !== 'function') throw new Error('The AI text processor did not initialize correctly.');
      const modelOptions = {
        revision:MODEL_REVISION,
        dtype:{ embed_tokens:'q4', vision_encoder:'q4', decoder_model_merged:'q4' },
        progress_callback:progress
      };
      let nextModel = null;
      if (navigator.gpu && typeof Qwen3_5ForConditionalGeneration.from_pretrained === 'function') {
        try {
          notify(onProgress, 'Preparing compatible hardware acceleration…');
          nextModel = await window.YGModelNetwork.withNetworkRetry(
            () => Qwen3_5ForConditionalGeneration.from_pretrained(MODEL_ID, { ...modelOptions, device:'webgpu' }),
            { attempts:1 }
          );
          backend = 'WebGPU';
        } catch (error) {
          console.info('YourGym workout AI is falling back to the compatible WASM backend.', error);
          notify(onProgress, 'Hardware acceleration is unavailable. Switching to the compatible local backend…');
        }
      }
      if (!nextModel) {
        nextModel = await window.YGModelNetwork.withNetworkRetry(
          () => Qwen3_5ForConditionalGeneration.from_pretrained(MODEL_ID, modelOptions),
          { attempts:2, onRetry:() => notify(onProgress, 'Model initialization was interrupted. Retrying…') }
        );
        backend = 'WASM';
      }
      if (!nextModel || typeof nextModel.generate !== 'function') throw new Error('The local AI model did not initialize correctly.');
      processor = nextProcessor;
      model = nextModel;
      notify(onProgress, `Local AI is ready (${backend}). Creating your workout…`);
      return { model, processor };
    })().catch(error => {
      loading = null;
      model = null;
      processor = null;
      throw error;
    });
    try { return await loading; }
    finally { if (model && processor) loading = null; }
  }
  function extractText(result) {
    if (Array.isArray(result)) {
      const first = result[0];
      if (typeof first === 'string') return first;
      if (typeof first?.generated_text === 'string') return first.generated_text;
      if (typeof first?.text === 'string') return first.text;
    }
    return String(result?.generated_text || result?.text || '');
  }
  function parseResult(text, allowed) {
    const clean = String(text || '').replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/```(?:json)?/gi, '').replace(/```/g, '').trim();
    const start = clean.indexOf('{');
    const end = clean.lastIndexOf('}');
    if (start < 0 || end <= start) throw new Error('The AI did not return a structured workout. Please try again or use the standard generator.');
    let value;
    try { value = JSON.parse(clean.slice(start, end + 1)); }
    catch { throw new Error('The AI workout response was not valid JSON. Please try again.'); }
    const allow = new Set(allowed.map(row => row.id));
    const ids = [...new Set((Array.isArray(value.exerciseIds) ? value.exerciseIds : []).filter(id => typeof id === 'string' && allow.has(id)))].slice(0, 6);
    if (ids.length < 2) throw new Error('The AI did not choose enough valid exercises from your available equipment. Use the standard generator or try again.');
    return { exerciseIds:ids, note:typeof value.note === 'string' ? value.note.slice(0, 220) : '' };
  }
  async function generateWorkout({ area, exercises, equipment, goal = 'general-fitness', experience = 'new', durationMinutes = 30 }, onProgress) {
    if (!area || !Array.isArray(exercises) || exercises.length < 2) throw new Error('Choose a body area with at least two exercises available from your saved equipment.');
    const allowed = exercises.filter(row => row && typeof row.id === 'string' && row.bodyArea === area && typeof row.name === 'string');
    if (allowed.length < 2) throw new Error('Your current equipment does not unlock enough exercises for this body area.');
    const safeGoal = ['general-fitness', 'movement-practice', 'strength-technique'].includes(goal) ? goal : 'general-fitness';
    const safeExperience = experience === 'familiar' ? 'familiar' : 'new';
    const safeDuration = [20, 30, 45].includes(Number(durationMinutes)) ? Number(durationMinutes) : 30;
    const loaded = await loadModel(onProgress);
    const catalog = allowed.slice(0, 60).map(row => ({
      id:row.id,
      name:row.name,
      equipment:[row.equipmentId, ...(Array.isArray(row.requiredEquipmentIds) ? row.requiredEquipmentIds : [])].filter(Boolean),
      muscles:Array.isArray(row.primaryMuscles) ? row.primaryMuscles.slice(0, 3) : [],
      description:String(row.instructions || '').slice(0, 170)
    }));
    const message = `Create a balanced, age-appropriate exercise session for the selected body area: ${area}.\nGoal: ${safeGoal}. Experience: ${safeExperience}. Time available: about ${safeDuration} minutes.\nChoose a sensible number of movements for that time (about 3 for 20 minutes, 4 for 30 minutes, or 5 for 45 minutes, fewer if the approved library is limited).\n\nThe person has access ONLY to this confirmed equipment list: ${JSON.stringify(equipment || [])}.\n\nYou may select ONLY exercise IDs from the approved exercise list below. Never invent an exercise ID, equipment item, machine, movement, set, weight or rep target. The app supplies conservative set, repetition and rest guidance separately.\n${JSON.stringify(catalog)}\n\nReturn exactly one JSON object: {"exerciseIds":["id1","id2"],"note":"brief explanation"}. Select distinct exercises only from the approved list. Keep the order sensible. Do not include unsafe challenges, maximal-effort instructions, or extreme volume. Use only the provided IDs. No markdown and no extra text.`;
    const messages = [
      { role:'system', content:'You are the YourGym Workout Generator. Work only from the supplied equipment and exercise catalog. Output valid JSON only. If the catalog is insufficient, select only the valid available exercises; never invent equipment or exercises.' },
      { role:'user', content:message }
    ];
    const prompt = loaded.processor.apply_chat_template(messages, { add_generation_prompt:true });
    const inputs = await loaded.processor(prompt);
    notify(onProgress, 'YourGym AI is arranging exercises from your approved library…');
    const output = await loaded.model.generate({
      ...inputs,
      max_new_tokens:220,
      do_sample:false,
      repetition_penalty:1.08
    });
    const promptLength = inputs?.input_ids?.dims?.at?.(-1);
    if (!Number.isFinite(promptLength)) throw new Error('The model could not determine the response boundary. Please retry.');
    const decoded = loaded.processor.batch_decode(output.slice(null, [promptLength, null]), { skip_special_tokens:true });
    const response = extractText(decoded);
    const result = parseResult(response, allowed);
    const byId = new Map(allowed.map(row => [row.id, row]));
    const selected = result.exerciseIds.map(id => byId.get(id)).filter(Boolean);
    if (selected.some(row => row.bodyArea !== area)) throw new Error('The model returned an exercise outside the selected body area. Please retry.');
    return { exercises:selected, note:result.note, backend };
  }
  window.YGWorkoutAI = Object.freeze({ generateWorkout, isLoaded:() => !!(model && processor), backend:() => backend });
})();
