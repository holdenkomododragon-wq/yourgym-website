(() => {
  'use strict';
  const cloud = window.YGCloudAuth;
  const form = document.querySelector('[data-reset-form]');
  const message = text => { const el = document.querySelector('[data-form-message]'); if (el) el.textContent = text; };
  const tokens = cloud?.readSessionFragment() || {};
  let email = '';
  let accessToken = tokens.access_token;
  let tokenStatus = tokens.type;
  if (location.hash && history.replaceState) history.replaceState(null, document.title, `${location.pathname}${location.search}`);

  async function initialize() {
    if (tokens.error) return message('This recovery link is invalid or has expired. Request a new password-reset email.');
    if (!cloud?.configured || !accessToken || tokenStatus !== 'recovery') {
      message('No valid recovery session was found. Open the newest YourGym reset link from your email, or request another link.');
      if (form) form.querySelectorAll('input,button').forEach(el => { el.disabled = true; });
      return;
    }
    try {
      const user = await cloud.getUser(accessToken);
      email = String(user?.email || '').trim().toLowerCase();
      if (!email) throw new Error('The recovery link does not identify an account.');
      message(`Resetting the password for ${email}.`);
    } catch {
      message('This recovery link is invalid or has expired. Request a new password-reset email.');
      form?.querySelectorAll('input,button').forEach(el => { el.disabled = true; });
    }
  }

  form?.addEventListener('submit', async event => {
    event.preventDefault();
    const data = new FormData(form);
    const password = String(data.get('password') || '');
    const confirm = String(data.get('confirmPassword') || '');
    if (password.length < 8) return message('Use at least 8 characters for your new password.');
    if (password !== confirm) return message('The passwords do not match.');
    if (!accessToken || tokenStatus !== 'recovery') return message('Your recovery link is no longer valid. Request a new one.');
    const submit = form.querySelector('[type="submit"]');
    if (submit) submit.disabled = true;
    try {
      await cloud.updatePassword(accessToken, password);
      // Mark this local record as online-authenticated so an old local verifier cannot bypass a reset.
      const current = window.YG.get('yg_accounts', []);
      if (Array.isArray(current) && email) {
        const next = current.map(account => {
          if (!account || String(account.email || '').trim().toLowerCase() !== email) return account;
          const safe = { ...account, remoteAuth: true, remoteAuthPending: false };
          delete safe.salt;
          delete safe.passwordHash;
          return safe;
        });
        window.YG.set('yg_accounts', next);
      }
      localStorage.removeItem('yg_user');
      message('Your password has been updated. You can now sign in with the new password.');
      form.querySelectorAll('input,button').forEach(el => { el.disabled = true; });
      const link = document.createElement('a');
      link.href = 'login.html?reset=success';
      link.className = 'button button-dark';
      link.style.display = 'inline-flex';
      link.style.marginTop = '12px';
      link.textContent = 'Return to Log In';
      form.append(link);
    } catch (error) {
      const raw = `${error?.message || ''} ${error?.code || ''}`.toLowerCase();
      message(raw.includes('password') ? 'The password could not be updated. Choose a longer password or request a fresh reset link.' : 'The reset could not be completed. The link may have expired; request a new one and try again.');
    } finally {
      if (submit && !submit.disabled) submit.disabled = false;
    }
  });

  document.querySelectorAll('[data-password-toggle]').forEach(button => button.addEventListener('click', () => {
    const input = document.getElementById(button.dataset.passwordToggle);
    if (!input) return;
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    button.textContent = show ? 'Hide' : 'Show';
    button.setAttribute('aria-pressed', String(show));
    button.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
  }));
  void initialize();
})();
