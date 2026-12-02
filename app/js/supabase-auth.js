/* Small REST client for Supabase Auth. Keeps the app independent of a runtime CDN dependency. */
(() => {
  'use strict';
  const config = window.YG_SUPABASE_CONFIG || {};
  const base = String(config.url || '').replace(/\/+$/, '');
  const apiKey = String(config.publishableKey || '');
  const urlHost = (() => { try { return new URL(base).hostname.toLowerCase(); } catch { return ''; } })();
  const publicKey = apiKey.startsWith('sb_publishable_') || /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(apiKey);
  const configured = /^https:\/\//i.test(base) &&
    /^[a-z0-9-]+\.supabase\.co$/.test(urlHost) &&
    String(config.projectRef || '') === urlHost.split('.')[0] &&
    publicKey && !apiKey.startsWith('sb_secret_');

  class AuthError extends Error {
    constructor(message, status = 0, code = '', details = '', hint = '') {
      super(message);
      this.name = 'YourGymAuthError';
      this.status = status;
      this.code = code;
      this.details = String(details || '');
      this.hint = String(hint || '');
    }
  }

  async function request(path, options = {}) {
    if (!configured) throw new AuthError('Online account service is not configured.', 0, 'not_configured');
    let response;
    try {
      response = await fetch(`${base}/auth/v1/${path}`, {
        method: options.method || 'GET',
        headers: {
          apikey: apiKey,
          ...(apiKey.startsWith('sb_publishable_') ? {} : { Authorization: `Bearer ${apiKey}` }),
          'Content-Type': 'application/json',
          ...(options.accessToken ? { Authorization: `Bearer ${options.accessToken}` } : {})
        },
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        cache: 'no-store'
      });
    } catch (error) {
      throw new AuthError(`Could not reach YourGym's online account service. ${error?.message || ''}`.trim(), 0, 'network_error');
    }

    const raw = await response.text();
    let data = {};
    try { data = raw ? JSON.parse(raw) : {}; } catch { data = { message: raw }; }
    if (!response.ok) {
      const message = data.msg || data.message || data.error_description || data.error || `Authentication request failed (${response.status}).`;
      throw new AuthError(String(message), response.status, String(data.code || data.error_code || ''));
    }
    return data;
  }

  const withRedirect = (endpoint, redirect) => `${endpoint}?redirect_to=${encodeURIComponent(redirect)}`;

  function isDesktopRuntime() {
    return typeof window.yourgymDesktop?.openGoogleSignIn === 'function';
  }
  function getAuthRedirectUrl() {
    if (isDesktopRuntime()) return String(config.desktopAuthCallback || 'your-gym://auth/callback');
    return new URL('auth-callback.html', location.href).toString();
  }
  function getPasswordResetRedirectUrl() {
    if (isDesktopRuntime()) return String(config.desktopPasswordResetCallback || 'yourgym://reset-password');
    return new URL('reset-password.html', location.href).toString();
  }

  function base64Url(bytes) {
    return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }

  async function prepareGoogleOAuth() {
    if (!configured) throw new AuthError('Online account service is not configured.', 0, 'not_configured');
    if (!crypto?.getRandomValues || !crypto?.subtle?.digest) throw new AuthError('Secure Google sign-in is unavailable in this environment.', 0, 'crypto_unavailable');
    const random = crypto.getRandomValues(new Uint8Array(32));
    const verifier = base64Url(random);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    const challenge = base64Url(new Uint8Array(digest));
    localStorage.setItem('yg_oauth_pkce_verifier', verifier);
    localStorage.setItem('yg_oauth_pkce_started_at', String(Date.now()));
    return challenge;
  }

  function clearOAuthVerifier() {
    try {
      localStorage.removeItem('yg_oauth_pkce_verifier');
      localStorage.removeItem('yg_oauth_pkce_started_at');
    } catch { /* Storage cleanup is best effort. */ }
  }

  function googleOAuthUrl(codeChallenge, redirectTo = getAuthRedirectUrl()) {
    if (!configured) throw new AuthError('Online account service is not configured.', 0, 'not_configured');
    if (!/^[A-Za-z0-9_-]{43}$/.test(String(codeChallenge || ''))) throw new AuthError('The Google sign-in security challenge is missing. Please try again.', 0, 'invalid_pkce_challenge');
    const url = new URL(`${base}/auth/v1/authorize`);
    url.searchParams.set('provider', 'google');
    url.searchParams.set('redirect_to', String(redirectTo));
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    return url.toString();
  }

  async function exchangeOAuthCode(code) {
    let verifier = '';
    let startedAt = 0;
    try {
      verifier = localStorage.getItem('yg_oauth_pkce_verifier') || '';
      startedAt = Number(localStorage.getItem('yg_oauth_pkce_started_at') || 0);
    } catch { /* handled as missing verifier below */ }
    if (!verifier || !startedAt || Date.now() - startedAt > 10 * 60 * 1000) {
      clearOAuthVerifier();
      throw new AuthError('This Google sign-in request has expired. Return to Log In and try again.', 401, 'oauth_verifier_expired');
    }
    try {
      return await request('token?grant_type=pkce', { method: 'POST', body: { auth_code: code, code_verifier: verifier } });
    } finally {
      clearOAuthVerifier();
    }
  }

  async function signUp(email, password, username) {
    return request(withRedirect('signup', getAuthRedirectUrl()), {
      method: 'POST', body: { email, password, data: { username } }
    });
  }

  async function signIn(email, password) {
    return request('token?grant_type=password', { method: 'POST', body: { email, password } });
  }

  async function requestPasswordReset(email) {
    return request(withRedirect('recover', getPasswordResetRedirectUrl()), { method: 'POST', body: { email } });
  }

  async function updatePassword(accessToken, password) {
    return request('user', { method: 'PUT', accessToken, body: { password } });
  }

  async function getUser(accessToken) {
    return request('user', { accessToken });
  }

  async function upsertProfile(accessToken, userId, profile = {}) {
    if (!configured) throw new AuthError('Online account service is not configured.', 0, 'not_configured');
    if (typeof accessToken !== 'string' || !accessToken || typeof userId !== 'string' || !userId) {
      throw new AuthError('A signed-in session is required to save your profile.', 401, 'missing_session');
    }
    const record = {
      id: userId,
      username: typeof profile.username === 'string' && profile.username.length >= 2 ? profile.username : null,
      display_name: typeof profile.display_name === 'string' ? profile.display_name.slice(0, 80) : null,
      avatar_url: typeof profile.avatar_url === 'string' ? profile.avatar_url.slice(0, 500) : null,
      updated_at: new Date().toISOString()
    };
    let response;
    try {
      response = await fetch(`${base}/rest/v1/profiles?on_conflict=id`, {
        method: 'POST',
        headers: {
          apikey: apiKey,
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          Prefer: 'resolution=merge-duplicates,return=minimal'
        },
        body: JSON.stringify(record),
        cache: 'no-store'
      });
    } catch (error) {
      throw new AuthError(`Could not save the online profile. ${error?.message || ''}`.trim(), 0, 'profile_network_error');
    }
    if (!response.ok) {
      const raw = await response.text();
      let data = {};
      try { data = raw ? JSON.parse(raw) : {}; } catch { data = { message: raw }; }
      throw new AuthError(String(data.message || data.details || 'The online profile could not be saved.'), response.status, String(data.code || 'profile_save_failed'));
    }
    return { ok: true };
  }

  async function verifyRecoveryOtp(email, token) {
    return request('verify', { method: 'POST', body: { email, token, type: 'recovery' } });
  }

  function readSessionFragment(hash = location.hash, search = location.search) {
    const fragmentParams = new URLSearchParams(String(hash || '').replace(/^#/, ''));
    const queryParams = new URLSearchParams(String(search || '').replace(/^\?/, ''));
    const get = key => fragmentParams.get(key) || queryParams.get(key) || '';
    return {
      access_token: get('access_token'),
      refresh_token: get('refresh_token'),
      token_type: get('token_type') || 'bearer',
      type: get('type'),
      code: get('code'),
      error: get('error_description') || get('error') || ''
    };
  }

  const SESSION_STORAGE_KEY = 'yg_supabase_session';
  function readStoredSession() {
    try {
      const value = JSON.parse(localStorage.getItem(SESSION_STORAGE_KEY) || 'null');
      return value && typeof value.access_token === 'string' ? value : null;
    } catch { return null; }
  }
  function persistSession(response) {
    if (!response || typeof response.access_token !== 'string' || !response.access_token) return null;
    const current = readStoredSession() || {};
    const expiresIn = Math.max(60, Number(response.expires_in) || 3600);
    const expiresAtRaw = Number(response.expires_at) || 0;
    const expiresAt = expiresAtRaw > 1000000000000 ? expiresAtRaw : expiresAtRaw > 0 ? expiresAtRaw * 1000 : Date.now() + expiresIn * 1000;
    const next = {
      access_token:response.access_token,
      refresh_token:typeof response.refresh_token === 'string' && response.refresh_token ? response.refresh_token : current.refresh_token || '',
      token_type:response.token_type || 'bearer',
      expires_at:expiresAt,
      user:response.user || current.user || null
    };
    try { localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(next)); }
    catch { throw new AuthError('Your online session could not be saved on this computer. Check local storage and sign in again.', 0, 'session_storage_failed'); }
    return next;
  }
  async function refreshSession() {
    const current = readStoredSession();
    if (!current?.refresh_token) return null;
    if (!configured) throw new AuthError('Online account service is not configured.', 0, 'not_configured');
    let response;
    try {
      response = await fetch(`${base}/auth/v1/token?grant_type=refresh_token`, {
        method:'POST', headers:{ apikey:apiKey, ...(apiKey.startsWith('sb_publishable_') ? {} : { Authorization:`Bearer ${apiKey}` }), 'Content-Type':'application/json' },
        body:JSON.stringify({ refresh_token:current.refresh_token }), cache:'no-store'
      });
    } catch (error) {
      throw new AuthError(`Could not refresh the online session. ${error?.message || ''}`.trim(), 0, 'refresh_network_error');
    }
    const raw = await response.text();
    const data = parseAuthResponse(raw);
    if (!response.ok) {
      try { localStorage.removeItem(SESSION_STORAGE_KEY); } catch {}
      throw new AuthError(String(data.msg || data.message || data.error_description || 'Your online session expired. Please sign in again.'), response.status, String(data.code || data.error_code || 'refresh_failed'));
    }
    return persistSession(data);
  }
  function parseAuthResponse(raw) {
    try { return raw ? JSON.parse(raw) : {}; } catch { return { message:raw }; }
  }
  async function getSession() {
    const current = readStoredSession();
    if (!current) return null;
    if (current.expires_at && Number(current.expires_at) <= Date.now() + 60000) {
      try { return await refreshSession(); }
      catch (error) { console.warn('YourGym could not refresh its Supabase session.', error); return null; }
    }
    return current;
  }
  async function getAccessToken() {
    const session = await getSession();
    return String(session?.access_token || '');
  }

  // Shared PostgREST + Storage transport for every feature that uses the
  // already-connected Supabase project. It reuses this module's URL, key,
  // and current Auth session instead of creating a second project client.
  async function requestApi(path, options = {}) {
    if (!configured) throw new AuthError('Online account service is not configured.', 0, 'not_configured');
    const endpoint = String(path || '');
    if (!/^\/(rest|storage)\/v1\//.test(endpoint)) {
      throw new AuthError('The Supabase API path is not allowed.', 0, 'invalid_api_path');
    }

    let accessToken = String(options.accessToken || '');
    if (options.authenticated && !accessToken) {
      accessToken = await getAccessToken();
      if (!accessToken) throw new AuthError('A signed-in YourGym session is required for this action.', 401, 'missing_session');
    } else if (!accessToken && options.useSession !== false) {
      try { accessToken = await getAccessToken(); } catch { accessToken = ''; }
    }

    const body = options.body;
    const isBlob = typeof Blob !== 'undefined' && body instanceof Blob;
    const isFormData = typeof FormData !== 'undefined' && body instanceof FormData;
    const headers = {
      apikey:apiKey,
      // New sb_publishable_ keys are API gateway keys, not JWTs. Do not send
      // them as Bearer tokens; use the signed-in user's access token when one
      // exists, and retain Bearer anon-JWT compatibility for older projects.
      ...(accessToken ? { Authorization:`Bearer ${accessToken}` } :
        apiKey.startsWith('sb_publishable_') ? {} : { Authorization:`Bearer ${apiKey}` }),
      ...(isBlob ? { 'Content-Type':options.contentType || body.type || 'application/octet-stream' } :
        isFormData ? {} : body !== undefined ? { 'Content-Type':'application/json' } : {}),
      ...(options.headers || {})
    };

    let response;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const requestTimer = controller ? setTimeout(() => controller.abort(), 20000) : null;
    try {
      response = await fetch(`${base}${endpoint}`, {
        method:options.method || 'GET',
        headers,
        ...(body !== undefined ? { body:isBlob || isFormData ? body : JSON.stringify(body) } : {}),
        cache:options.cache || 'no-store',
        ...(controller ? { signal:controller.signal } : {})
      });
    } catch (error) {
      if (controller?.signal.aborted) {
        throw new AuthError('The connected Supabase project did not respond within 20 seconds. Check internet access, firewall, or proxy settings.', 0, 'api_timeout');
      }
      throw new AuthError(`Could not reach YourGym's connected Supabase project. ${error?.message || ''}`.trim(), 0, 'api_network_error');
    } finally {
      if (requestTimer !== null) clearTimeout(requestTimer);
    }

    const raw = await response.text();
    let data = {};
    try { data = raw ? JSON.parse(raw) : {}; } catch { data = { message:raw }; }
    if (!response.ok) {
      const message = data.message || data.msg || data.error_description || data.error || data.details || `Supabase request failed (${response.status}).`;
      throw new AuthError(
        String(message), response.status,
        String(data.code || data.error_code || 'api_request_failed'),
        String(data.details || ''), String(data.hint || '')
      );
    }
    return data;
  }

  function getPublicStorageUrl(bucket, path) {
    const bucketName = String(bucket || '');
    if (!/^[A-Za-z0-9_-]+$/.test(bucketName)) throw new AuthError('Invalid Supabase Storage bucket.', 0, 'invalid_bucket');
    const encodedPath = String(path || '').split('/').filter(Boolean).map(encodeURIComponent).join('/');
    return `${base}/storage/v1/object/public/${encodeURIComponent(bucketName)}/${encodedPath}`;
  }

  function resolveSupabaseUrl(value) {
    const url = String(value || '');
    if (/^https:\/\//i.test(url)) return url;
    if (url.startsWith('/storage/v1/')) return `${base}${url}`;
    if (url.startsWith('/object/')) return `${base}/storage/v1${url}`;
    return `${base}/storage/v1/${url.replace(/^\/+/, '')}`;
  }

  function clearSession() {
    try { localStorage.removeItem(SESSION_STORAGE_KEY); } catch { /* Best-effort local session cleanup. */ }
  }

  window.YGCloudAuth = Object.freeze({
    configured,
    config,
    persistSession,
    getSession,
    getAccessToken,
    requestApi,
    getPublicStorageUrl,
    resolveSupabaseUrl,
    refreshSession,
    clearSession,
    AuthError,
    request,
    signUp,
    signIn,
    prepareGoogleOAuth,
    clearOAuthVerifier,
    googleOAuthUrl,
    getAuthRedirectUrl,
    getPasswordResetRedirectUrl,
    exchangeOAuthCode,
    requestPasswordReset,
    updatePassword,
    getUser,
    upsertProfile,
    verifyRecoveryOtp,
    readSessionFragment
  });
})();
