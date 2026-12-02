(() => {
  'use strict';

  const accountDataKeys = new Set([
    'yg_equipment', 'yg_equipment_notes', 'yg_custom_equipment', 'yg_scan_history',
    'yg_scan_submissions', 'yg_scan_photo_learning',
    'yg_workout_history', 'yg_saved_workouts', 'yg_exercise_feedback', 'yg_coach_feedback', 'yg_coach_context',
    'yg_training_days', 'yg_settings', 'yg_profile'
  ]);
  const boundContentRoots = new WeakSet();
  const storageKey = key => {
    if (!accountDataKeys.has(key)) return key;
    try {
      const session = JSON.parse(localStorage.getItem('yg_user') || 'null');
      const email = typeof session?.email === 'string' ? session.email.trim().toLowerCase() : '';
      const accounts = JSON.parse(localStorage.getItem('yg_accounts') || '[]');
      if (!email || !Array.isArray(accounts) || !accounts.some(account => account && String(account.email || '').toLowerCase() === email)) return key;
      const scoped = `${key}::${encodeURIComponent(email)}`;
      if (localStorage.getItem(scoped) === null) {
        const legacy = localStorage.getItem(key);
        if (legacy !== null) {
          localStorage.setItem(scoped, legacy);
          localStorage.removeItem(key);
        }
      }
      return scoped;
    } catch { return key; }
  };
  const get = (key, fallback) => {
    try { return JSON.parse(localStorage.getItem(storageKey(key))) ?? fallback; }
    catch { return fallback; }
  };
  const set = (key, value) => localStorage.setItem(storageKey(key), JSON.stringify(value));

  function accountContext() {
    const user = get('yg_user', null);
    const savedAccounts = get('yg_accounts', []);
    const accounts = Array.isArray(savedAccounts) ? savedAccounts : [];
    const sessionEmail = typeof user?.email === 'string' ? user.email.trim().toLowerCase() : '';
    const activeAccount = sessionEmail
      ? accounts.find(account => account && typeof account.email === 'string' && account.email.trim().toLowerCase() === sessionEmail)
      : null;
    return { user, activeAccount, sessionEmail };
  }

  function guardAuth() {
    const page = document.body?.dataset?.page;
    const { activeAccount } = accountContext();
    if (page && !activeAccount) {
      try {
        const currentTarget = `${location.pathname.split('/').pop()}${location.search}${location.hash}`;
        sessionStorage.setItem('yg_after_auth', currentTarget);
      } catch { /* Optional return target. */ }
      let returnTarget = '';
      try { returnTarget = sessionStorage.getItem('yg_after_auth') || ''; } catch { /* Optional. */ }
      location.replace(returnTarget ? `login.html?returnTo=${encodeURIComponent(returnTarget)}` : 'login.html');
      return false;
    }
    return true;
  }

  function refreshIdentity(root = null) {
    const { user, activeAccount } = accountContext();
    const savedProfile = get('yg_profile', {});
    const profileName = savedProfile && typeof savedProfile.name === 'string' ? savedProfile.name.trim() : '';
    const displayName = String(profileName || activeAccount?.username || activeAccount?.name || user?.username || user?.name || 'YourGym member');
    const roots = [document, root].filter(Boolean);
    for (const scope of roots) {
      scope.querySelectorAll?.('[data-user-name], [data-sidebar-name]').forEach(el => { el.textContent = displayName; });
      scope.querySelectorAll?.('[data-user-initial]').forEach(el => { el.textContent = displayName.charAt(0).toUpperCase(); });
      scope.querySelectorAll?.('[data-local-account]').forEach(el => { el.textContent = activeAccount?.email || 'No local account signed in'; });
      scope.querySelectorAll?.('[data-year]').forEach(el => { el.textContent = String(new Date().getFullYear()); });
    }
    return { displayName, activeAccount };
  }

  let deferredInstallPrompt = null;
  function installMessage(root, text, error = false) {
    const target = root?.querySelector?.('[data-install-message]') || document.querySelector('[data-install-message]');
    if (!target) return;
    target.hidden = false;
    target.textContent = text;
    target.classList.toggle('is-error', error);
  }

  function bindContent(root) {
    if (!root || typeof root.addEventListener !== 'function') return false;
    refreshIdentity(root);
    root.querySelectorAll?.('[data-install-instructions], [data-install-help]').forEach(el => {
      const ua = navigator.userAgent || '';
      const isIOS = /iPad|iPhone|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
      const isAndroid = /Android/i.test(ua);
      el.textContent = isIOS
        ? 'On iPhone or iPad: open this page in Safari, tap Share, then choose Add to Home Screen. If the option is missing, scroll the Share menu to find it.'
        : isAndroid
          ? 'On Android: open this page in Chrome, tap the menu (⋮), then choose Install app or Add to Home screen. The install button appears if your browser supports a direct install prompt.'
          : 'On desktop: use the browser menu and choose Install app or Install this site as an app. The Windows .exe is only for Windows computers.';
    });
    root.querySelectorAll?.('[data-pwa-install]').forEach(button => { if (deferredInstallPrompt) button.hidden = false; });
    if (boundContentRoots.has(root)) return false;
    boundContentRoots.add(root);

    // Delegation means newly rendered controls work without binding them twice.
    root.addEventListener('click', async event => {
      const logout = event.target?.closest?.('[data-logout]');
      if (logout && root.contains(logout)) {
        try { localStorage.removeItem('yg_user'); window.YGCloudAuth?.clearSession?.(); }
        catch { window.alert('Could not clear the local session on this computer.'); return; }
        location.href = 'login.html';
        return;
      }

      const removeData = event.target?.closest?.('[data-delete-local-data]');
      if (removeData && root.contains(removeData)) {
        const confirmed = window.confirm('Delete all local YourGym data from this computer? This permanently removes local accounts, your current session, saved workouts, equipment, scan history, and preferences. This action cannot be undone.');
        if (!confirmed) return;
        removeData.disabled = true;
        try {
          await Promise.all([
            window.YGDraftStore?.clearAll?.(),
            window.YGSiglip2Vision?.clearAllLocalData?.()
          ]);
          Object.keys(localStorage).filter(key => key.startsWith('yg_') || key.startsWith('account:')).forEach(key => localStorage.removeItem(key));
          location.href = 'login.html';
        } catch (error) {
          removeData.disabled = false;
          console.error('YourGym local-data deletion failed:', error);
          window.alert('Some local data could not be deleted. Close other YourGym windows and try again.');
        }
        return;
      }

      const install = event.target?.closest?.('[data-pwa-install]');
      if (install && root.contains(install)) {
        if (!deferredInstallPrompt) {
          installMessage(root, 'Your browser has not offered one-click installation here. In Microsoft Edge, open the menu and choose Apps → Install this site as an app.', true);
          return;
        }
        try {
          await deferredInstallPrompt.prompt();
          const choice = await deferredInstallPrompt.userChoice;
          deferredInstallPrompt = null;
          installMessage(root, choice?.outcome === 'accepted' ? 'YourGym installation was accepted. Look for it in Start or your apps list.' : 'Installation was cancelled. You can keep using the web version.');
        } catch {
          installMessage(root, 'The browser could not open its install prompt. Use the browser menu to install YourGym.', true);
        }
        return;
      }

      const download = event.target?.closest?.('[data-app-download], [data-windows-installer]');
      if (download && root.contains(download)) {
        if (window.yourgymDesktop?.isElectron || location.protocol === 'app:' || new URLSearchParams(location.search).get('desktop') === '1') {
          event.preventDefault();
          location.href = 'login.html?desktop=1';
          return;
        }
        const platform = navigator.userAgentData?.platform || navigator.platform || '';
        const isWindows = /win/i.test(platform);
        const isInstalled = window.matchMedia?.('(display-mode: standalone)').matches;
        if (!isWindows && !isInstalled) {
          event.preventDefault();
          location.href = 'install.html';
        }
      }
    });

    root.addEventListener('change', event => {
      const form = event.target?.closest?.('[data-settings-form]');
      if (!form || !root.contains(form)) return;
      const next = {};
      form.querySelectorAll('[name]').forEach(el => { next[el.name] = !!el.checked; });
      const message = form.querySelector('[data-form-message]') || root.querySelector('[data-form-message]');
      try {
        set('yg_settings', next);
        if (message) { message.textContent = 'Your preferences have been saved.'; message.classList.remove('is-error'); }
      } catch {
        if (message) { message.textContent = 'Could not save preferences in this browser.'; message.classList.add('is-error'); }
      }
    });

    const form = root.querySelector?.('[data-settings-form]');
    if (form) {
      const saved = get('yg_settings', {});
      form.querySelectorAll('[name]').forEach(el => { if (saved[el.name] !== undefined) el.checked = !!saved[el.name]; });
    }
    return true;
  }

  window.YG = { get, set, storageKey, guardAuth, refreshIdentity, bindContent };

  const savedEquipment = get('yg_equipment', null);
  if (Array.isArray(savedEquipment)) {
    const migratedEquipment = [...new Set(savedEquipment.map(id => id === 'bench' ? 'adjustable-bench' : id).filter(id => id !== 'resistance-bands' && id !== 'yoga-mat'))];
    if (JSON.stringify(savedEquipment) !== JSON.stringify(migratedEquipment)) {
      try { set('yg_equipment', migratedEquipment); } catch { /* Preserve the readable saved value if storage is unavailable. */ }
    }
  }

  if (!guardAuth()) return;
  const page = document.body.dataset.page;
  const { activeAccount } = accountContext();
  refreshIdentity();

  if (page) {
    const nav = [
      ['home.html','⌂','Home','home','Home'],
      ['scan.html','⌖','Scan','scan','Scan'],
      ['scan-history.html','◷','Scan History','scan-history','History'],
      ['workouts.html','↗','Workout Generator','workouts','Workout'],
      ['saved-workouts.html','▣','Saved Workouts','saved-workouts','Saved'],
      ['equipment.html','▤','Machine Library','equipment','Machines'],
      ['profile.html','◉','Profile','profile','Profile'],
    ];
    const isActivePage = key => page === key || (key === 'equipment' && page === 'equipment-detail');
    const navMarkup = root => nav.map(([href, icon, label, , mobileLabel]) => `<a href="${href}" aria-label="${label}"><span aria-hidden="true">${icon}</span>${root.classList.contains('mobile-nav') ? mobileLabel : label}</a>`).join('');
    const syncNavigation = root => {
      if (!root) return;
      root.innerHTML = navMarkup(root);
      root.querySelectorAll('a[href]').forEach(link => {
        const entry = nav.find(([href]) => href === link.getAttribute('href'));
        const active = !!entry && isActivePage(entry[3]);
        link.classList.toggle('active', active);
        if (active) link.setAttribute('aria-current', 'page');
        else link.removeAttribute('aria-current');
      });
    };
    syncNavigation(document.querySelector('[data-side-nav]'));
    syncNavigation(document.querySelector('[data-mobile-nav]'));

    const shell = document.querySelector('.app-shell');
    const sidebar = shell?.querySelector('.sidebar');
    const topbar = shell?.querySelector('.app-topbar');
    const desktopMode = !!window.yourgymDesktop?.isElectron || location.protocol === 'app:';
    if (desktopMode) document.body.classList.add('yg-desktop-shell');

    if (shell && sidebar && topbar && !topbar.querySelector('.mobile-menu-toggle')) {
      sidebar.id = 'yg-mobile-sidebar';
      const { sessionEmail } = accountContext();
      const sidebarStateKey = sessionEmail ? `yg_sidebar_collapsed::${encodeURIComponent(sessionEmail)}` : 'yg_sidebar_collapsed';
      let savedCollapsed = false;
      try {
        const scopedValue = localStorage.getItem(sidebarStateKey);
        if (scopedValue === null && sessionEmail) {
          const legacyValue = localStorage.getItem('yg_sidebar_collapsed');
          if (legacyValue !== null) localStorage.setItem(sidebarStateKey, legacyValue);
          savedCollapsed = legacyValue === '1';
        } else savedCollapsed = scopedValue === '1';
      } catch { /* Sidebar preferences are optional. */ }
      if (desktopMode && savedCollapsed) shell.classList.add('nav-collapsed');
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'mobile-menu-toggle';
      toggle.setAttribute('aria-controls', sidebar.id);
      toggle.setAttribute('aria-expanded', String(!desktopMode || !shell.classList.contains('nav-collapsed')));
      toggle.setAttribute('aria-label', desktopMode && shell.classList.contains('nav-collapsed') ? 'Show navigation' : 'Hide navigation');
      toggle.innerHTML = '<span></span><span></span><span></span>';
      const breadcrumb = topbar.querySelector('.breadcrumb');
      topbar.insertBefore(toggle, breadcrumb || topbar.firstChild);

      const closeButton = document.createElement('button');
      closeButton.type = 'button';
      closeButton.className = 'mobile-sidebar-close';
      closeButton.setAttribute('aria-label', 'Close navigation');
      closeButton.textContent = '×';
      const sidebarBrand = sidebar.querySelector('.brand');
      if (sidebarBrand) sidebarBrand.insertAdjacentElement('afterend', closeButton);
      const backdrop = document.createElement('button');
      backdrop.type = 'button';
      backdrop.className = 'mobile-nav-backdrop';
      backdrop.setAttribute('aria-label', 'Close navigation');
      shell.insertBefore(backdrop, sidebar);

      const isMobile = () => window.matchMedia('(max-width: 760px)').matches;
      const closeDrawer = () => {
        sidebar.classList.remove('is-open');
        backdrop.classList.remove('is-visible');
        document.body.classList.remove('mobile-nav-open');
      };
      const setCollapsedPreference = collapsed => {
        try { localStorage.setItem(sidebarStateKey, collapsed ? '1' : '0'); } catch { /* In-memory navigation still works. */ }
      };
      const toggleNavigation = () => {
        if (isMobile()) {
          const open = !sidebar.classList.contains('is-open');
          sidebar.classList.toggle('is-open', open);
          backdrop.classList.toggle('is-visible', open);
          document.body.classList.toggle('mobile-nav-open', open);
          toggle.setAttribute('aria-expanded', String(open));
          toggle.setAttribute('aria-label', open ? 'Close navigation' : 'Open navigation');
          if (open) closeButton.focus({ preventScroll:true });
        } else {
          closeDrawer();
          shell.classList.toggle('nav-collapsed');
          const collapsed = shell.classList.contains('nav-collapsed');
          const visible = !collapsed;
          toggle.setAttribute('aria-expanded', String(visible));
          toggle.setAttribute('aria-label', visible ? 'Hide navigation' : 'Show navigation');
          setCollapsedPreference(collapsed);
        }
      };
      toggle.addEventListener('click', toggleNavigation);
      closeButton.addEventListener('click', closeDrawer);
      backdrop.addEventListener('click', closeDrawer);
      sidebar.addEventListener('click', event => { if (event.target?.closest?.('a[href]')) closeDrawer(); });
      document.addEventListener('keydown', event => {
        if (event.key !== 'Escape') return;
        closeDrawer();
        if (!isMobile()) {
          shell.classList.add('nav-collapsed');
          toggle.setAttribute('aria-expanded', 'false');
          toggle.setAttribute('aria-label', 'Show navigation');
          setCollapsedPreference(true);
        }
      });
      window.addEventListener('resize', () => {
        if (!isMobile()) {
          closeDrawer();
          const visible = !shell.classList.contains('nav-collapsed');
          toggle.setAttribute('aria-expanded', String(visible));
          toggle.setAttribute('aria-label', visible ? 'Hide navigation' : 'Show navigation');
        } else {
          shell.classList.remove('nav-collapsed');
          const open = sidebar.classList.contains('is-open');
          toggle.setAttribute('aria-expanded', String(open));
          toggle.setAttribute('aria-label', open ? 'Close navigation' : 'Open navigation');
        }
      }, { passive:true });
    }
  }

  window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    deferredInstallPrompt = event;
    document.querySelectorAll('[data-pwa-install]').forEach(button => { button.hidden = false; });
  });
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    window.addEventListener('load', () => navigator.serviceWorker.register('service-worker.js').catch(error => {
      console.warn('YourGym offline support could not be enabled in this browser context.', error);
    }), { once:true });
  }
  bindContent(document.querySelector('.app-main'));
})();
