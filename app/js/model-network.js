/* Shared network/runtime loader for YourGym's on-device models.
 * Only runtime code and model weights are fetched. User photos/prompts are not uploaded.
 */
(() => {
  'use strict';
  const RUNTIME_URLS = Object.freeze([
    'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2',
    'https://esm.sh/@huggingface/transformers@4.3.2'
  ]);
  let runtime = null;
  let runtimePromise = null;
  let runtimeSource = '';

  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  function errorText(error) {
    return String(error?.message || error || 'Unknown network error').slice(0, 600);
  }
  function isTransientNetworkError(error) {
    const message = errorText(error).toLowerCase();
    if (/out of memory|insufficient memory|allocation failed|unsupported.*webgpu|webgpu.*unsupported|invalid model|invalid graph|unsupported operator/.test(message)) return false;
    return /failed to fetch|fetch failed|networkerror|network error|err_internet_disconnected|err_name_not_resolved|err_connection|connection reset|timed? ?out|timeout|http[^\n]{0,8}(429|500|502|503|504)|status[^\n]{0,8}(429|500|502|503|504)|temporarily unavailable/.test(message);
  }

  async function loadTransformersRuntime() {
    if (runtime) return runtime;
    if (runtimePromise) return runtimePromise;
    runtimePromise = (async () => {
      const failures = [];
      for (const url of RUNTIME_URLS) {
        try {
          if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            throw new Error('YourGym is offline. Connect to the internet to download missing AI runtime or model files.');
          }
          const module = await import(url);
          const hasWorkoutTextApi = typeof module?.AutoProcessor?.from_pretrained === 'function' &&
            typeof module?.Qwen3_5ForConditionalGeneration?.from_pretrained === 'function';
          if (!hasWorkoutTextApi) throw new Error('The downloaded Transformers.js runtime does not expose the required Workout Generator model APIs.');
          runtime = module;
          runtimeSource = url;
          return runtime;
        } catch (error) {
          failures.push(`${new URL(url).hostname}: ${errorText(error)}`);
          console.warn(`YourGym could not load AI runtime from ${new URL(url).hostname}; trying the next source.`, error);
        }
      }
      const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
      throw new Error(`${offline ? 'YourGym currently has no internet connection.' : 'YourGym could not download the AI runtime from either available source.'} Connect to the internet and retry. Details: ${failures.join(' | ')}`);
    })().catch(error => {
      runtimePromise = null;
      throw error;
    });
    try { return await runtimePromise; }
    catch (error) { runtimePromise = null; throw error; }
  }

  async function withNetworkRetry(operation, options = {}) {
    const attempts = Math.max(0, Math.min(3, Number.isInteger(options.attempts) ? options.attempts : 2));
    const baseDelayMs = Math.max(150, Math.min(5000, Number(options.baseDelayMs) || 850));
    let lastError;
    for (let attempt = 0; attempt <= attempts; attempt++) {
      try { return await operation(attempt); }
      catch (error) {
        lastError = error;
        if (attempt >= attempts || !isTransientNetworkError(error) ||
            (typeof navigator !== 'undefined' && navigator.onLine === false)) throw error;
        try { options.onRetry?.({ attempt:attempt + 1, error }); } catch {}
        await delay(baseDelayMs * (2 ** attempt));
      }
    }
    throw lastError || new Error('AI model operation failed.');
  }


  async function fetchWithNetworkRetry(input, init) {
    if (typeof window.fetch !== 'function') throw new Error('YourGym browser networking is unavailable in this app window.');
    return withNetworkRetry(async () => {
      const response = await window.fetch(input, init);
      if (response && [429, 500, 502, 503, 504].includes(Number(response.status))) {
        throw new Error(`Temporary AI file-host response: HTTP ${Number(response.status)}.`);
      }
      return response;
    }, { attempts:2, baseDelayMs:850 });
  }

  window.YGModelNetwork = Object.freeze({
    loadTransformersRuntime,
    withNetworkRetry,
    fetchWithNetworkRetry,
    isTransientNetworkError,
    getRuntimeSource:() => runtimeSource,
    runtimeHosts:RUNTIME_URLS.map(url => new URL(url).hostname)
  });
})();
