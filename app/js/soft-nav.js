/* Soft navigation between trusted app pages. The shell and each visited page stay alive. */
(() => {
  'use strict';
  if (window.__YG_SOFT_NAV__) return;
  const APP_ORIGIN = location.origin;
  const ROUTES = new Set([
    '/home.html', '/scan.html', '/scan-history.html', '/settings.html', '/workouts.html',
    '/saved-workouts.html', '/equipment.html', '/equipment-detail.html', '/profile.html'
  ]);
  const SHARED_SCRIPTS = new Set([
    'data.js', 'app.js', 'supabase-config.js', 'supabase-auth.js', 'sheet-database.js',
    'supabase-vision-database.js', 'scanner-config.js', 'scanner-photo-tools.js',
    'scanner-photo-store.js', 'siglip2-vision.js', 'scanner-core.js', 'scanner-learning.js', 'scanner-benchmark.js',
    'scanner-quality.js', 'gym-equipment.js', 'model-network.js', 'workout-ai.js',
    'workout-core.js', 'workouts.js', 'draft-store.js', 'equipment.js', 'soft-nav.js'
  ]);
  const pageCache = new Map();
  const globalScriptsLoaded = new Set();
  const pageScriptsLoaded = new Map();
  const controllers = window.YGPageControllers || (window.YGPageControllers = Object.create(null));
  const initializedRoots = new Map();
  const liveRootsByPage = new Map();
  const pageContext = () => ({ root:appContent.querySelector('.app-main'), page:currentPage, key:currentKey, url:new URL(location.href) });
  window.YGPages = window.YGPages || Object.freeze({
    register(page, controller) {
      const name = String(page || '').toLowerCase();
      if (!/^[a-z][a-z0-9-]{0,40}$/.test(name) || !controller || typeof controller !== 'object') return false;
      const existing = controllers[name];
      if (existing && existing !== controller) return false;
      controllers[name] = controller;
      if (!initializedRoots.has(name)) initializedRoots.set(name, new WeakSet());
      if (!liveRootsByPage.has(name)) liveRootsByPage.set(name, new Set());
      return true;
    },
    unregister(page, controller) {
      const name = String(page || '').toLowerCase();
      if (!/^[a-z][a-z0-9-]{0,40}$/.test(name)) return false;
      if (!controllers[name] || (controller && controllers[name] !== controller)) return false;
      // Cached roots still depend on their page controller even while inactive.
      // The controller can be unregistered only after every owned root is destroyed.
      if ((liveRootsByPage.get(name)?.size || 0) > 0) return false;
      delete controllers[name];
      initializedRoots.delete(name);
      liveRootsByPage.delete(name);
      return true;
    },
    get(page) { return controllers[String(page || '').toLowerCase()] || null; },
    current:pageContext
  });
  let currentKey = '';
  let currentPage = document.body.dataset.page || '';
  let transitionToken = 0;
  let scrollSaveQueued = false;
  const appContent = document.querySelector('.app-content');
  const sidebar = document.querySelector('.sidebar');
  const topbar = document.querySelector('.app-topbar');
  const mobileNav = document.querySelector('[data-mobile-nav]');
  if (!appContent || !topbar || !document.querySelector('.app-main')) return;

  function routeInfo(value) {
    let url;
    try { url = new URL(value, location.href); } catch { return null; }
    if (url.origin !== APP_ORIGIN || !ROUTES.has(url.pathname.toLowerCase())) return null;
    const path = url.pathname.toLowerCase();
    if (path === '/equipment-detail.html') {
      const ids = url.searchParams.getAll('id');
      if (ids.length !== 1 || !/^[a-z0-9][a-z0-9_-]{1,90}$/i.test(ids[0])) return null;
      for (const key of url.searchParams.keys()) if (key !== 'id') return null;
    } else if (path === '/workouts.html' && url.search) {
      const saved = url.searchParams.getAll('saved');
      if (saved.length !== 1 || !/^[a-z0-9][a-z0-9_-]{1,100}$/i.test(saved[0])) return null;
      for (const key of url.searchParams.keys()) if (key !== 'saved') return null;
    } else if (url.search) return null;
    return { url, pathname:url.pathname.toLowerCase(), page:url.pathname.toLowerCase().replace(/^\//, '').replace(/\.html$/, ''), key:`${url.pathname.toLowerCase()}${url.search}${url.hash}` };
  }
  function saveHistoryScroll() {
    if (scrollSaveQueued) return;
    scrollSaveQueued = true;
    window.requestAnimationFrame(() => {
      scrollSaveQueued = false;
      try {
        const state = history.state || {};
        if (state.ygSoftNav) history.replaceState({ ...state, scrollY:window.scrollY }, '', location.href);
      } catch { /* History state is an optional enhancement. */ }
    });
  }
  function saveCurrentEntry() {
    try {
      const state = history.state || {};
      history.replaceState({ ...state, ygSoftNav:true, key:currentKey, page:currentPage, scrollY:window.scrollY }, '', location.href);
    } catch { /* Full-page fallback remains available. */ }
  }
  function updateNavigation(pathname, page) {
    const active = pathname === '/equipment-detail.html' ? '/equipment.html' : pathname;
    for (const root of [sidebar, mobileNav]) {
      if (!root) continue;
      root.querySelectorAll('a[href]').forEach(link => {
        const target = new URL(link.href, location.href);
        const selected = target.origin === APP_ORIGIN && target.pathname.toLowerCase() === active;
        link.classList.toggle('active', selected);
        if (selected) link.setAttribute('aria-current', 'page');
        else link.removeAttribute('aria-current');
      });
    }
    document.body.dataset.page = page;
  }
  function updateTopbar(sourceHeader) {
    if (!sourceHeader) return;
    // Keep the current shell controls alive. Cloning the whole header on every
    // transition detached the original topbar controls and could lose listeners
    // added by app.js; only the breadcrumb is route-specific.
    const breadcrumb = sourceHeader.querySelector('.breadcrumb');
    if (!breadcrumb) return;
    const currentBreadcrumb = topbar.querySelector('.breadcrumb');
    const replacement = breadcrumb.cloneNode(true);
    if (currentBreadcrumb) currentBreadcrumb.replaceWith(replacement);
    else topbar.insertBefore(replacement, topbar.querySelector('.app-top-actions, .user-avatar') || null);
  }
  function pageScripts(sourceDocument, targetUrl) {
    return Array.from(sourceDocument.querySelectorAll('head script[src]')).map(script => {
      const src = String(script.getAttribute('src') || '');
      const url = new URL(src, targetUrl);
      if (url.origin !== APP_ORIGIN || !/^\/js\/[a-z0-9._-]+\.js$/i.test(url.pathname)) return null;
      return { url:url.href, name:url.pathname.split('/').pop(), shared:SHARED_SCRIPTS.has(url.pathname.split('/').pop()) };
    }).filter(Boolean);
  }
  async function loadScript(entry, pageKey) {
    if (entry.shared && globalScriptsLoaded.has(entry.name)) return;
    const routeScriptKey = `${pageKey}::${entry.url}`;
    if (!entry.shared && pageScriptsLoaded.has(routeScriptKey)) return;
    await new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = entry.url;
      script.async = false;
      script.dataset.ygSoftNavigationScript = 'true';
      script.onload = () => resolve();
      script.onerror = () => reject(new Error(`Could not initialize page script ${entry.name}.`));
      document.head.append(script);
    });
    if (entry.shared) globalScriptsLoaded.add(entry.name);
    else {
      const routeScripts = pageScriptsLoaded.get(pageKey) || new Set();
      routeScripts.add(routeScriptKey);
      pageScriptsLoaded.set(pageKey, routeScripts);
    }
  }
  function cachedCurrent() {
    const main = appContent.querySelector('.app-main');
    if (main && currentKey) {
      let pathname = location.pathname.toLowerCase();
      try { pathname = new URL(currentKey, location.href).pathname.toLowerCase(); } catch { /* Keep current path. */ }
      pageCache.set(currentKey, { main, page:currentPage, title:document.title, topbar:topbar.cloneNode(true), pathname });
    }
  }
  function pruneCache() {
    const maxEntries = 16;
    for (const [key, cached] of pageCache) {
      if (pageCache.size <= maxEntries) break;
      if (key === currentKey) continue;
      pageCache.delete(key);
      // A page removed from the live cache may need its page controller and
      // scripts to initialize again if the user returns to that exact route.
      const scripts = pageScriptsLoaded.get(key);
      if (scripts) {
        pageScriptsLoaded.delete(key);
      }
      // Each cached route owns a distinct root. Destroy that root's state even when
      // another route for the same page remains cached; the shared controller itself
      // stays registered until its owner explicitly unregisters it.
      try { controllers[cached.page]?.destroy?.({ page:cached.page, key, root:cached.main, route:new URL(key, location.href) }); }
      catch (error) { console.warn('YourGym page destruction reported an error.', error); }
      initializedRoots.get(cached.page)?.delete?.(cached.main);
      liveRootsByPage.get(cached.page)?.delete(cached.main);
      if (liveRootsByPage.get(cached.page)?.size === 0) liveRootsByPage.delete(cached.page);
    }
  }
  async function deactivatePage(nextPage) {
    const root = appContent.querySelector('.app-main');
    let route = null;
    try { route = new URL(currentKey, location.href); } catch { route = new URL(location.href); }
    try { await controllers[currentPage]?.deactivate?.({ page:currentPage, from:currentPage, to:nextPage, root, key:currentKey, route }); }
    catch (error) { console.warn('YourGym page cleanup reported an error.', error); }
  }
  async function activatePage(page, route = null) {
    const root = appContent.querySelector('.app-main');
    const controller = controllers[page];
    if (!controller || !root) return;
    let roots = initializedRoots.get(page);
    if (!roots) { roots = new WeakSet(); initializedRoots.set(page, roots); }
    const context = { page, root, route:route?.url || new URL(location.href), key:currentKey };
    if (!liveRootsByPage.has(page)) liveRootsByPage.set(page, new Set());
    liveRootsByPage.get(page).add(root);
    try {
      if (typeof window.YG?.guardAuth === 'function' && !window.YG.guardAuth()) return;
      window.YG?.bindContent?.(root);
      if (!roots.has(root)) {
        await controller.init?.(context);
        roots.add(root);
      }
      await controller.activate?.(context);
    } catch (error) {
      console.warn('YourGym page activation reported an error.', error);
      throw error;
    }
  }
  async function transition(target, options = {}) {
    const route = routeInfo(target);
    if (!route) { location.assign(target); return false; }
    if (route.key === currentKey) {
      if (options.push) history.replaceState({ ...(history.state || {}), ygSoftNav:true, key:currentKey }, '', route.url.href);
      return true;
    }
    const token = ++transitionToken;
    const fromPage = currentPage;
    await deactivatePage(route.page);
    if (token !== transitionToken) return false;
    if (!options.pop) saveCurrentEntry();
    cachedCurrent();
    let cached = pageCache.get(route.key);
    let nextMain = cached?.main || null;
    let sourceDocument = null;
    if (!nextMain) {
      try {
        const response = await fetch(route.url.href, { method:'GET', credentials:'same-origin', cache:'no-store' });
        if (!response.ok) throw new Error(`Page request failed with HTTP ${response.status}.`);
        const html = await response.text();
        sourceDocument = new DOMParser().parseFromString(html, 'text/html');
      } catch (error) {
        console.warn('YourGym soft navigation could not load the requested page; using a full page load.', error);
        location.assign(route.url.href);
        return false;
      }
      if (!sourceDocument.querySelector('.app-shell .app-content .app-main') || !sourceDocument.body?.dataset?.page || sourceDocument.body.dataset.page !== route.page && !(route.page === 'equipment-detail' && sourceDocument.body.dataset.page === 'equipment')) {
        location.assign(route.url.href); return false;
      }
      nextMain = sourceDocument.querySelector('.app-shell .app-content .app-main').cloneNode(true);
    }
    if (token !== transitionToken) return false;
    const oldMain = appContent.querySelector('.app-main');
    const placeholder = document.createElement('div');
    placeholder.className = 'app-main soft-nav-loading';
    placeholder.setAttribute('role', 'status');
    placeholder.setAttribute('aria-live', 'polite');
    placeholder.textContent = 'Opening YourGym…';
    if (oldMain) oldMain.replaceWith(placeholder);
    nextMain.style.visibility = 'hidden';
    placeholder.replaceWith(nextMain);
    if (sourceDocument) {
      const sourceHeader = sourceDocument.querySelector('.app-shell .app-content .app-topbar');
      updateTopbar(sourceHeader);
      document.title = sourceDocument.title || 'YourGym';
    } else if (cached?.topbar) {
      const sourceHeader = cached.topbar;
      updateTopbar(sourceHeader);
      document.title = cached.title || 'YourGym';
    }
    currentPage = route.page === 'equipment-detail' ? 'equipment' : (sourceDocument?.body?.dataset?.page || cached?.page || route.page);
    currentKey = route.key;
    updateNavigation(route.pathname, currentPage);
    if (options.push) {
      try { history.pushState({ ygSoftNav:true, key:route.key, page:currentPage, scrollY:0 }, '', route.url.href); }
      catch { location.assign(route.url.href); return false; }
    }
    if (sourceDocument) {
      const scripts = pageScripts(sourceDocument, route.url);
      try {
        for (const entry of scripts) {
          if (token !== transitionToken) return false;
          await loadScript(entry, route.key);
        }
      } catch (error) {
        console.warn('YourGym soft navigation fell back to a full page load.', error);
        location.assign(route.url.href);
        return false;
      }
      pageCache.set(route.key, { main:nextMain, page:currentPage, title:document.title, topbar:topbar.cloneNode(true), pathname:route.pathname });
    }
    if (token !== transitionToken) return false;
    nextMain.style.removeProperty('visibility');
    nextMain.setAttribute('tabindex', '-1');
    nextMain.focus?.({ preventScroll:true });
    try {
      await activatePage(currentPage, route);
    } catch (error) {
      console.warn('YourGym page controller could not initialize; falling back to a full page load.', error);
      location.assign(route.url.href);
      return false;
    }
    if (options.restoreScroll) window.scrollTo(0, Math.max(0, Number(options.scrollY) || 0));
    else if (options.pop) window.scrollTo(0, Math.max(0, Number(options.scrollY) || 0));
    else window.scrollTo(0, 0);
    pruneCache();
    return true;
  }

  currentKey = routeInfo(location.href)?.key || `${location.pathname.toLowerCase()}${location.search}${location.hash}`;
  try { history.replaceState({ ...(history.state || {}), ygSoftNav:true, key:currentKey, page:currentPage, scrollY:window.scrollY }, '', location.href); } catch {}
  pageCache.set(currentKey, { main:document.querySelector('.app-main'), page:currentPage, title:document.title, topbar:topbar.cloneNode(true), pathname:location.pathname.toLowerCase() });
  if (!liveRootsByPage.has(currentPage)) liveRootsByPage.set(currentPage, new Set());
  liveRootsByPage.get(currentPage).add(document.querySelector('.app-main'));
  document.head.querySelectorAll('script[src]').forEach(script => {
    try { const name = new URL(script.src, location.href).pathname.split('/').pop(); if (SHARED_SCRIPTS.has(name)) globalScriptsLoaded.add(name); } catch { /* Ignore non-local scripts. */ }
  });
  window.history.scrollRestoration = 'manual';
  void activatePage(currentPage, routeInfo(location.href));
  document.addEventListener('click', event => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.target?.closest?.('a[href]');
    if (!link || link.hasAttribute('download') || link.target === '_blank' || link.rel?.split(/\s+/).includes('external')) return;
    const route = routeInfo(link.href);
    if (!route) return;
    event.preventDefault();
    void transition(route.url.href, { push:true });
  }, true);
  window.addEventListener('popstate', event => {
    const route = routeInfo(location.href);
    if (!route) { location.assign(location.href); return; }
    void transition(route.url.href, { pop:true, scrollY:event.state?.scrollY || 0 });
  });
  window.addEventListener('scroll', saveHistoryScroll, { passive:true });
  window.__YG_SOFT_NAV__ = Object.freeze({ navigate:url => transition(url, { push:true }), getCurrent:() => ({ key:currentKey, page:currentPage }), cachedPages:() => pageCache.size });
})();
