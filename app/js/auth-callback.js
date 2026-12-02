(() => {
  'use strict';
  const cloud = window.YGCloudAuth;
  const target = document.querySelector('[data-callback-message]');
  const message = text => { if (target) target.textContent = text; };
  const originalSearch = location.search || '';
  const originalHash = location.hash || '';
  const tokens = cloud?.readSessionFragment(originalHash, originalSearch) || {};
  // Keep reset tokens only for the immediate transition to the reset form; clear the callback URL otherwise.
  if (tokens.type !== 'recovery' && (originalHash || originalSearch) && history.replaceState) {
    history.replaceState(null, document.title, location.pathname);
  }

  async function finish() {
    if (tokens.error) throw new Error('The confirmation link was rejected or has expired. Request a new link and try again.');
    if (tokens.type === 'recovery') {
      location.replace(`reset-password.html${originalSearch}${originalHash}`);
      return;
    }
    if (!cloud?.configured) throw new Error('YourGym online authentication is not configured. Return to Log In and try again.');
    let accessToken = tokens.access_token;
    let sessionResponse = null;
    let sessionUser = null;
    if (!accessToken && tokens.code) {
      const session = await cloud.exchangeOAuthCode(tokens.code);
      sessionResponse = session;
      accessToken = String(session?.access_token || '');
      sessionUser = session?.user || null;
    }
    if (!accessToken) throw new Error('The link did not contain a valid YourGym sign-in session. It may have expired; return to Log In and try again.');
    const user = sessionUser || await cloud.getUser(accessToken);
    cloud.persistSession?.(sessionResponse || { access_token:accessToken, refresh_token:tokens.refresh_token, expires_in:Number(tokens.expires_in) || 3600, user });
    const email = String(user?.email || '').trim().toLowerCase();
    if (!email) throw new Error('The confirmation completed, but no account email was returned. Please log in again.');
    const prior = window.YG.get('yg_accounts', []);
    const list = Array.isArray(prior) ? prior : [];
    const found = list.find(item => item && String(item.email || '').trim().toLowerCase() === email) || {};
    const metadata = user?.user_metadata || {};
    const username = String(metadata.username || metadata.full_name || metadata.name || metadata.preferred_username || found.username || email.split('@')[0]);
    const safe = { ...found, email, username, remoteAuth: true, remoteAuthPending: false };
    delete safe.salt;
    delete safe.passwordHash;
    const next = list.filter(item => !item || String(item.email || '').trim().toLowerCase() !== email);
    next.push(safe);
    window.YG.set('yg_accounts', next);
    window.YG.set('yg_user', { email, username });
    if (typeof cloud.upsertProfile === 'function' && user?.id && accessToken) {
      const candidate = String(metadata.username || found.username || metadata.preferred_username || email.split('@')[0] || '').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 32);
      try {
        await cloud.upsertProfile(accessToken, user.id, {
          username: candidate.length >= 2 ? candidate : null,
          display_name: String(metadata.full_name || metadata.name || username).slice(0, 80),
          avatar_url: typeof metadata.avatar_url === 'string' ? metadata.avatar_url.slice(0, 500) : null
        });
      } catch (profileError) {
        // Authentication must still succeed if a username is already taken or profile sync is offline.
        console.warn('YourGym profile sync was skipped:', profileError);
      }
    }
    location.replace('home.html');
  }

  finish().catch(error => message(error?.message || 'YourGym could not finish account confirmation. Return to Log In and try again.'));
})();
