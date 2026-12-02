(() => {
  'use strict';
  if (!window.YG) return;
  const states = new WeakMap();

  function updateIdentity(name) {
    document.querySelectorAll('[data-user-name], [data-sidebar-name]').forEach(el => { el.textContent = name; });
    document.querySelectorAll('[data-user-initial]').forEach(el => { el.textContent = name.charAt(0).toUpperCase(); });
  }
  function loadProfile(root) {
    const form = root.querySelector('[data-profile-form]');
    const field = form?.elements.namedItem('name');
    const data = window.YG.get('yg_profile', {});
    const saved = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    const fallbackName = document.querySelector('[data-user-name]')?.textContent?.trim() || 'YourGym member';
    if (field) field.value = typeof saved.name === 'string' && saved.name.trim() ? saved.name : fallbackName;
    if (saved.name) updateIdentity(saved.name);
  }

  const controller = {
    init(context) {
      const root = context.root;
      const form = root.querySelector('[data-profile-form]');
      const field = form?.elements.namedItem('name');
      const message = root.querySelector('[data-profile-message]');
      const abort = new AbortController();
      states.set(root, { abort });
      form?.addEventListener('submit', event => {
        event.preventDefault();
        const name = String(field?.value || '').trim();
        if (name.length < 2 || name.length > 40) {
          if (message) { message.textContent = 'Enter a display name between 2 and 40 characters.'; message.classList.add('is-error'); }
          field?.focus();
          return;
        }
        try {
          window.YG.set('yg_profile', { name });
          updateIdentity(name);
          if (message) { message.textContent = 'Profile saved on this computer.'; message.classList.remove('is-error'); }
        } catch {
          if (message) { message.textContent = 'Could not save your profile in this browser. Check storage availability.'; message.classList.add('is-error'); }
        }
      }, { signal:abort.signal });
    },
    activate(context) { loadProfile(context.root); },
    deactivate() {},
    destroy(context) { states.get(context.root)?.abort.abort(); states.delete(context.root); }
  };
  window.YGPageControllers = window.YGPageControllers || Object.create(null);
  window.YGPageControllers.profile = controller;
  window.YGPages?.register?.('profile', controller);
})();
