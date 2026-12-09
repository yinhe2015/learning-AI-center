const sessionChangeKey = 'workbench:session-change';

export function clearRememberedProjects() {
  for (const name of ['localStorage', 'sessionStorage']) {
    try {
      const storage = window[name];
      for (let index = storage.length - 1; index >= 0; index--) {
        const key = storage.key(index);
        if (key?.startsWith('project:')) storage.removeItem(key);
      }
    } catch {}
  }
}

export function announceBrowserSessionChange() {
  clearRememberedProjects();
  try { localStorage.setItem(sessionChangeKey, Date.now() + ':' + Math.random()); } catch {}
}

export function watchBrowserSession() {
  window.addEventListener('storage', event => {
    if (event.key !== sessionChangeKey) return;
    clearRememberedProjects();
    location.reload();
  });
  window.addEventListener('pagehide', event => {
    if (event.persisted) document.body.hidden = true;
  });
  window.addEventListener('pageshow', event => {
    if (event.persisted) location.reload();
  });
}
