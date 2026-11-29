// Keep this entry point outside the module graph: dependency failures must reach the UI and Log.
(() => {
  const log = window.PlanDiagnostics;
  // Keep desktop-app sessions alive across startup failures and reloads (no-op / 204 outside --app mode).
  let appSession = null;
  const closeAppSession = () => { try { appSession?.close(); appSession = null; } catch { /* ignore */ } };
  window.PlanAppSession = { close: closeAppSession };
  try {
    if (window.EventSource && location.hostname === '127.0.0.1') {
      appSession = new EventSource('/api/app-session');
      window.addEventListener('pagehide', closeAppSession);
    }
  } catch { /* session tracking is optional */ }
  let operation;
  try { operation = log?.begin('app.load'); } catch { /* logging is optional */ }
  import('./main.js').then(() => {
    try { operation?.end(); } catch { /* logging is optional */ }
  }, (error) => {
    try { operation?.fail(error); } catch { /* logging is optional */ }
    const badge = document.querySelector('#save-status');
    if (badge) {
      badge.textContent = 'Startup failed · Open Log';
      badge.dataset.state = 'error';
      badge.disabled = false;
      badge.addEventListener('click', () => document.querySelector('#logbtn')?.click());
    }
    const banner = document.querySelector('#startup-error');
    if (banner) {
      banner.hidden = false;
      banner.querySelector('[data-startup-reload]').addEventListener('click', () => location.reload());
      banner.querySelector('[data-startup-log]').addEventListener('click', () => document.querySelector('#logbtn')?.click());
    }
    const quitBtn = document.querySelector('#quitbtn');
    const quitSep = document.querySelector('.quit-sep');
    if (quitBtn) {
      if (document.documentElement?.dataset.storage === 'browser') {
        quitBtn.hidden = true;
        if (quitSep) quitSep.hidden = true;
      } else {
        quitBtn.addEventListener('click', () => {
          quitBtn.disabled = true;
          closeAppSession();
          fetch(new URL('api/shutdown', document.baseURI), {
            method: 'POST',
            cache: 'no-store',
            headers: { 'X-Plan-Shutdown': '1' },
          }).then((res) => {
            if (!res.ok) { quitBtn.disabled = false; return; }
            const app = document.querySelector('#app');
            if (app) { app.inert = true; app.setAttribute('aria-hidden', 'true'); }
            document.title = 'Plan — Shut down';
            const screen = document.createElement('div');
            screen.id = 'shutdown-screen';
            screen.className = 'shutdown-screen';
            screen.setAttribute('role', 'status');
            screen.textContent = 'Plan has shut down. You can close this tab now.';
            document.body.appendChild(screen);
            try { window.close(); } catch { /* ignore */ }
          }, () => { quitBtn.disabled = false; });
        });
      }
    }
  });
})();
