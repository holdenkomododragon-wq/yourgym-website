(() => {
  'use strict';
  const ACCOUNT_KEY = 'yg_accounts';
  const SESSION_KEY = 'yg_user';
  const get = window.YG.get;
  const set = window.YG.set;
  const cloud = window.YGCloudAuth;
  const message = text => {
    const target = document.querySelector('[data-form-message]');
    if (!target) return;
    target.textContent = text;
    target.setAttribute('role', 'status');
  };
  const normalizeEmail = value => String(value || '').trim().toLowerCase();
  const validEmail = value => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
  const bytesToBase64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)));
  const base64ToBytes = value => Uint8Array.from(atob(value), char => char.charCodeAt(0));

  async function passwordDigest(password, salt) {
    if (!window.crypto?.subtle) throw new Error('Secure password hashing is unavailable in this environment.');
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 120000, hash: 'SHA-256' }, key, 256);
    return bytesToBase64(bits);
  }

  function listAccounts() {
    const value = get(ACCOUNT_KEY, []);
    return Array.isArray(value) ? value.filter(account => account && typeof account.email === 'string') : [];
  }
  function findAccount(email) {
    const key = normalizeEmail(email);
    return listAccounts().find(account => normalizeEmail(account.email) === key) || null;
  }
  function upsertAccount(account) {
    const accounts = listAccounts();
    const email = normalizeEmail(account.email);
    const index = accounts.findIndex(item => normalizeEmail(item.email) === email);
    const merged = index >= 0 ? { ...accounts[index], ...account, email } : { ...account, email };
    // Online credentials belong only to Supabase Auth. Remove stale local password verifiers
    // whenever an account is confirmed online or is waiting for online email confirmation.
    if (merged.remoteAuth === true || merged.remoteAuthPending === true) {
      delete merged.salt;
      delete merged.passwordHash;
    }
    if (index >= 0) accounts[index] = merged;
    else accounts.push(merged);
    set(ACCOUNT_KEY, accounts);
    return merged;
  }
  function stripRemotePasswordCopies() {
    let changed = false;
    const accounts = listAccounts().map(account => {
      if (account.remoteAuth !== true && account.remoteAuthPending !== true) return account;
      if (!Object.prototype.hasOwnProperty.call(account, 'salt') && !Object.prototype.hasOwnProperty.call(account, 'passwordHash')) return account;
      const clean = { ...account };
      delete clean.salt;
      delete clean.passwordHash;
      changed = true;
      return clean;
    });
    if (changed) { try { set(ACCOUNT_KEY, accounts); } catch { /* Optional local migration. */ } }
  }
  stripRemotePasswordCopies();
  function establishSession(account) {
    set(SESSION_KEY, { email: normalizeEmail(account.email), username: String(account.username || account.name || account.email.split('@')[0]) });
  }
  function removeLocalPasswordVerifier(account) {
    const clean = { ...account, remoteAuth: true, remoteAuthPending: false };
    delete clean.salt;
    delete clean.passwordHash;
    return clean;
  }
  function sessionFromResponse(response) {
    return response && typeof response.access_token === 'string' ? response : null;
  }
  function responseUser(response) {
    return response?.user || (response && typeof response.email === 'string' ? response : null);
  }
  function friendlyCloudError(error) {
    if (!error || error.status === 0 || error.status >= 500) return 'YourGym could not reach the online account service. Check your internet connection and try again.';
    const raw = `${error.message || ''} ${error.code || ''}`.toLowerCase();
    if (raw.includes('email_not_confirmed')) return 'Please confirm your email using the link we sent, then sign in again. Your online password is managed securely by YourGym’s account service.';
    if (raw.includes('invalid login credentials') || raw.includes('invalid_credentials')) return 'The email or password is incorrect. If this is an older local account, sign in with its original password once to connect it to email recovery.';
    if (raw.includes('already registered') || raw.includes('already been registered') || raw.includes('user already exists') || raw.includes('user_already_exists') || raw.includes('already has an online account')) return 'That email already has an online account. Use Forgot password to recover it, or sign in with its online password.';
    if (raw.includes('rate limit') || raw.includes('too many requests')) return 'Too many requests were made. Wait a little while and try again.';
    if (raw.includes('redirect') || raw.includes('url') && raw.includes('allow')) return 'The sign-in redirect is not allowed yet. Add your-gym://auth/callback and yourgym://reset-password for the desktop app, plus your https://yourgym.us/auth-callback.html and https://yourgym.us/reset-password.html URLs for the website, in Supabase Authentication → URL Configuration.';
    return 'YourGym could not complete that account request. Please try again; if this continues, check the online auth configuration.';
  }
  function isNetworkFailure(error) { return !error || error.status === 0 || error.status >= 500; }
  async function verifyLegacyPassword(account, password) {
    if (!account?.salt || !account?.passwordHash) return false;
    const candidate = await passwordDigest(password, base64ToBytes(account.salt));
    return candidate === account.passwordHash;
  }
  function usernameForUser(user, fallbackEmail, localAccount) {
    return String(user?.user_metadata?.username || user?.user_metadata?.name || localAccount?.username || localAccount?.name || fallbackEmail.split('@')[0]);
  }
  function postAuthDestination() {
    let target = '';
    try { target = new URLSearchParams(location.search).get('returnTo') || sessionStorage.getItem('yg_after_auth') || ''; } catch { /* optional */ }
    try { sessionStorage.removeItem('yg_after_auth'); } catch { /* optional */ }
    if (!target) return 'home.html';
    const allowed = new Set(['home.html','scan.html','workouts.html','saved-workouts.html','equipment.html','equipment-detail.html','profile.html','settings.html','install.html']);
    try {
      const candidate = new URL(target, location.href);
      const file = candidate.pathname.split('/').pop();
      const currentDir = location.pathname.slice(0, location.pathname.lastIndexOf('/') + 1);
      if (candidate.origin !== location.origin || !candidate.pathname.startsWith(currentDir) || !allowed.has(file)) return 'home.html';
      return `${file}${candidate.search}${candidate.hash}`;
    } catch { return 'home.html'; }
  }
  function addContinueLink(text, href = 'home.html') {
    const target = document.querySelector('[data-form-message]');
    if (!target) return;
    target.textContent = text;
    const link = document.createElement('a');
    link.href = href;
    link.className = 'simple-link';
    link.textContent = 'Continue to YourGym';
    link.style.display = 'inline-block';
    link.style.marginTop = '8px';
    target.append(document.createElement('br'), link);
  }
  function savePendingLocalSession(account) {
    establishSession(account);
    addContinueLink('Your local account is working on this device. Check your inbox to confirm online sign-in; email password recovery becomes available after the online account is confirmed.');
  }

  // Keep protected destinations when moving among the login, signup, and recovery pages.
  let requestedReturnTo = '';
  try { requestedReturnTo = new URLSearchParams(location.search).get('returnTo') || sessionStorage.getItem('yg_after_auth') || ''; } catch { /* optional */ }
  if (requestedReturnTo) {
    const swaps = [
      ['[data-login-form] .auth-switch a[href="signup.html"]', 'signup.html'],
      ['[data-signup-form] .auth-switch a[href="login.html"]', 'login.html'],
      ['[data-login-form] a[href="forgot-password.html"]', 'forgot-password.html'],
      ['[data-forgot-form] .auth-switch a[href="login.html"]', 'login.html']
    ];
    swaps.forEach(([selector, page]) => { const link = document.querySelector(selector); if (link) link.href = `${page}?returnTo=${encodeURIComponent(requestedReturnTo)}`; });
  }

  // Google OAuth is opened through the restricted Electron bridge. The OS
  // deep-link handler brings the authenticated account back to auth-callback.html.
  document.querySelectorAll('[data-google-signin]').forEach(button => {
    button.addEventListener('click', async () => {
      if (!cloud?.configured) {
        message('Google sign-in is unavailable because this build is not connected to your new Supabase project. Configure its Project URL and Publishable key, then rebuild YourGym.');
        return;
      }
      const previousLabel = button.innerHTML;
      button.disabled = true;
      message('');
      try {
        const challenge = await cloud.prepareGoogleOAuth();
        if (window.yourgymDesktop?.openGoogleSignIn) {
          const result = await window.yourgymDesktop.openGoogleSignIn(challenge);
          if (!result?.ok) throw new Error(result?.error || 'Could not open Google sign-in.');
        } else {
          window.location.assign(cloud.googleOAuthUrl(challenge));
          return;
        }
      } catch (error) {
        cloud.clearOAuthVerifier?.();
        message(error?.message || 'Could not open Google sign-in. Please try again.');
        button.disabled = false;
        return;
      }
      button.disabled = false;
      button.innerHTML = previousLabel;
    });
  });

  // Desktop startup should reuse a saved YourGym account instead of showing
  // the login form every time the app is opened. Logout clears yg_user, so
  // this only restores an account the user previously chose to keep signed in.
  async function restoreRememberedDesktopSession() {
    if (window.yourgymDesktop?.isElectron !== true || !cloud?.configured) return;
    const remembered = get(SESSION_KEY, null);
    const rememberedEmail = normalizeEmail(remembered?.email);
    if (validEmail(rememberedEmail) && findAccount(rememberedEmail)) {
      location.replace(postAuthDestination());
      return;
    }
    try {
      const session = await cloud.getSession?.();
      if (!session?.access_token) return;
      const user = session.user?.email ? session.user : await cloud.getUser(session.access_token);
      const email = normalizeEmail(user?.email);
      if (!validEmail(email)) return;
      const prior = findAccount(email) || {};
      const username = usernameForUser(user, email, prior);
      upsertAccount(removeLocalPasswordVerifier({ ...prior, email, username }));
      establishSession({ email, username });
      location.replace(postAuthDestination());
    } catch (error) {
      // Network interruptions must not prevent access to an existing local account.
      console.warn('YourGym could not restore its saved online session automatically.', error);
    }
  }
  void restoreRememberedDesktopSession();

  const signup = document.querySelector('[data-signup-form]');
  signup?.addEventListener('submit', async event => {
    event.preventDefault();
    const form = new FormData(signup);
    const username = String(form.get('username') || '').trim();
    const email = normalizeEmail(form.get('email'));
    const password = String(form.get('password') || '');
    const confirmation = String(form.get('confirmPassword') || '');
    if (!/^[A-Za-z0-9_.-]{2,32}$/.test(username)) return message('Use a username between 2 and 32 characters with only letters, numbers, dots, underscores, or hyphens.');
    if (!validEmail(email)) return message('Enter a valid email address.');
    if (password.length < 8) return message('Use at least 8 characters for your password.');
    if (password !== confirmation) return message('The passwords do not match.');
    if (!cloud?.configured) return message('Online account service is not configured. YourGym cannot create an email-recoverable account right now.');

    const submit = signup.querySelector('[type="submit"]');
    if (submit) submit.disabled = true;
    try {
      const response = await cloud.signUp(email, password, username);
      const session = sessionFromResponse(response);
      if (session) cloud.persistSession?.(response);
      const user = responseUser(response);
      if (!session && Array.isArray(user?.identities) && user.identities.length === 0) {
        throw new cloud.AuthError('That email already has an online account.', 422, 'user_already_exists');
      }
      const account = {
        ...(findAccount(email) || {}), username, email,
        remoteAuth: !!session,
        remoteAuthPending: !session,
        createdAt: findAccount(email)?.createdAt || new Date().toISOString()
      };
      delete account.salt;
      delete account.passwordHash;
      // Passwords for new online accounts are never stored or verified by this client.
      if (session) {
        const storedUsername = usernameForUser(user, email, account);
        upsertAccount(removeLocalPasswordVerifier({ ...account, username: storedUsername }));
        if (typeof cloud.upsertProfile === 'function' && user?.id && response?.access_token) {
          const candidate = String(user?.user_metadata?.username || storedUsername || '').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 32);
          try { await cloud.upsertProfile(response.access_token, user.id, { username: candidate.length >= 2 ? candidate : null, display_name: storedUsername }); }
          catch (profileError) { console.warn('YourGym profile sync was skipped:', profileError); }
        }
        establishSession({ email, username: storedUsername });
        location.href = postAuthDestination();
        return;
      }
      upsertAccount(account);
      message('Your online account request was accepted. Check your email for the confirmation link, then sign in using your email and password. Your password is securely managed by the YourGym account service, not saved in this app. Email delivery depends on the Supabase email configuration.');
      const loginLink = document.createElement('a');
      loginLink.href = `login.html?returnTo=${encodeURIComponent(postAuthDestination())}`;
      loginLink.className = 'simple-link';
      loginLink.textContent = 'Continue to Log In';
      loginLink.style.display = 'inline-block';
      loginLink.style.marginTop = '8px';
      document.querySelector('[data-form-message]')?.append(document.createElement('br'), loginLink);
    } catch (error) {
      message(friendlyCloudError(error));
    } finally {
      if (submit) submit.disabled = false;
    }
  });

  const login = document.querySelector('[data-login-form]');
  login?.addEventListener('submit', async event => {
    event.preventDefault();
    const form = new FormData(login);
    const identifier = normalizeEmail(form.get('email'));
    const password = String(form.get('password') || '');
    if (!identifier || !password) return message('Enter your account email or username and password.');

    let localAccount = findAccount(identifier);
    let email = identifier;
    if (!validEmail(email)) {
      localAccount = listAccounts().find(item => normalizeEmail(item.username || item.name) === identifier) || null;
      if (localAccount) email = normalizeEmail(localAccount.email);
    }
    if (!validEmail(email)) return message('Enter the email address for your online account. You can use a username only if it is saved on this computer.');

    const submit = login.querySelector('[type="submit"]');
    if (submit) submit.disabled = true;
    let remoteError = null;
    try {
      if (!cloud || !cloud.configured) throw new Error('YourGym is not configured for the new Supabase project yet. Run tools\\set-project-url.ps1 with that project’s URL and Publishable key, then rebuild the app.');
      const response = await cloud.signIn(email, password);
      cloud.persistSession?.(response);
      const user = responseUser(response);
      const username = usernameForUser(user, email, localAccount);
      const account = removeLocalPasswordVerifier({ ...(localAccount || {}), email, username, remoteAuth: true, remoteAuthPending: false });
      upsertAccount(account);
      if (typeof cloud.upsertProfile === 'function' && user?.id && response?.access_token) {
        const candidate = String(user?.user_metadata?.username || localAccount?.username || email.split('@')[0] || '').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 32);
        try { await cloud.upsertProfile(response.access_token, user.id, { username: candidate.length >= 2 ? candidate : null, display_name: String(user?.user_metadata?.full_name || user?.user_metadata?.name || username).slice(0, 80) }); }
        catch (profileError) { console.warn('YourGym profile sync was skipped:', profileError); }
      }
      establishSession({ email, username });
      location.href = postAuthDestination();
      return;
    } catch (error) {
      remoteError = error;
    }

    // Keep old on-device accounts usable, then link them to online auth during a successful local sign-in.
    if (localAccount && localAccount.remoteAuth !== true) {
      try {
        const localValid = await verifyLegacyPassword(localAccount, password);
        if (localValid) {
          if (localAccount.remoteAuthPending || isNetworkFailure(remoteError)) {
            establishSession(localAccount);
            if (localAccount.remoteAuthPending) addContinueLink('Signed in locally. Check the confirmation email to finish enabling email recovery.');
            else addContinueLink('Signed in using this device because the online service is unavailable. Email recovery will work after online account linking succeeds.');
            return;
          }
          try {
            const migration = await cloud.signUp(email, password, String(localAccount.username || localAccount.name || email.split('@')[0]));
            const session = sessionFromResponse(migration);
            if (session) {
              cloud.persistSession?.(migration);
              const user = responseUser(migration);
              const username = usernameForUser(user, email, localAccount);
              upsertAccount(removeLocalPasswordVerifier({ ...localAccount, email, username }));
              establishSession({ email, username });
              location.href = postAuthDestination();
              return;
            }
            const pending = upsertAccount({ ...localAccount, email, remoteAuthPending: true, remoteAuth: false });
            savePendingLocalSession(pending);
            return;
          } catch (migrationError) {
            const text = `${migrationError.message || ''} ${migrationError.code || ''}`.toLowerCase();
            if (isNetworkFailure(migrationError)) {
              establishSession(localAccount);
              addContinueLink('Signed in locally. Online recovery could not be enabled because the service is unavailable.');
              return;
            }
            if (text.includes('already registered') || text.includes('already been registered') || text.includes('user already exists') || migrationError.status === 422) {
              message('This device has an older local account, but that email is already registered online. Use Forgot password to recover the online account, then sign in with the new password. Your existing workout data remains stored on this computer.');
              return;
            }
            message(friendlyCloudError(migrationError));
            return;
          }
        }
      } catch (localError) {
        if (!isNetworkFailure(remoteError)) {
          message('The email or password is incorrect. For an older local account, use the original password once to connect it to email recovery.');
          return;
        }
      }
    }
    message(friendlyCloudError(remoteError));
  });

  const forgot = document.querySelector('[data-forgot-form]');
  forgot?.addEventListener('submit', async event => {
    event.preventDefault();
    const form = new FormData(forgot);
    const email = normalizeEmail(form.get('email'));
    if (!validEmail(email)) return message('Enter a valid email address.');
    if (!cloud?.configured) return message('Online password recovery is not configured. Please contact YourGym support.');
    const submit = forgot.querySelector('[type="submit"]');
    if (submit) submit.disabled = true;
    try {
      await cloud.requestPasswordReset(email);
      message('If an online account exists for that address, a password-reset email has been requested. Check your inbox and spam folder. Open the link on a computer where YourGym is installed.');
    } catch (error) {
      message(friendlyCloudError(error));
    } finally {
      if (submit) submit.disabled = false;
    }
  });

  document.querySelectorAll('[data-password-toggle]').forEach(button => {
    button.addEventListener('click', () => {
      const input = document.getElementById(button.dataset.passwordToggle);
      if (!input) return;
      const showing = input.type === 'password';
      input.type = showing ? 'text' : 'password';
      button.textContent = showing ? 'Hide' : 'Show';
      button.setAttribute('aria-pressed', String(showing));
      button.setAttribute('aria-label', showing ? 'Hide password' : 'Show password');
    });
  });

  if (new URLSearchParams(location.search).get('reset') === 'success') {
    message('Your password was changed. Sign in with your new password.');
  }
})();
