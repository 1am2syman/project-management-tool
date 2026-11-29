import { diagnostics } from './diagnosticlog.js';
import { esc, openModal, setHTML } from './dom.js';

function showShutdownScreen(savedClean) {
  const app = document.querySelector('#app');
  if (app) { app.inert = true; app.setAttribute('aria-hidden', 'true'); }
  document.title = 'Plan — Shut down';
  let screen = document.querySelector('#shutdown-screen');
  if (!screen) {
    screen = document.createElement('div');
    screen.id = 'shutdown-screen';
    screen.className = 'shutdown-screen';
    screen.setAttribute('role', 'status');
    document.body.appendChild(screen);
  }
  const pillClass = savedClean ? 'quit-status-pill' : 'quit-status-pill warn';
  const pillText = savedClean ? 'All work saved to this computer' : 'Closed with unconfirmed or unsubmitted changes';
  setHTML(screen, `<div class="shutdown-card">` +
    `<div class="shutdown-head"><span class="logo" aria-hidden="true"></span><h1>Plan has shut down</h1></div>` +
    `<span class="${pillClass}"><span class="quit-status-dot"></span>${esc(pillText)}</span>` +
    `<p>The local Plan server has stopped cleanly. You can close this browser tab now, or relaunch Plan whenever you\u2019re ready.</p>` +
    `</div>`);
}

export function createQuit(ctx, { grid, flushSelection }) {
  const { store, storage } = ctx;
  const btn = document.querySelector('#quitbtn');
  const sep = document.querySelector('.quit-sep');
  if (!btn) return null;

  if (storage.mode?.() === 'browser') {
    btn.hidden = true;
    if (sep) sep.hidden = true;
    return null;
  }

  let quitting = false, activeDialog = null;

  async function requestServerShutdown(scenario, dialog) {
    if (quitting) return;
    quitting = true;
    btn.disabled = true;
    dialog.setPending(true);
    const errEl = dialog.body.querySelector('[data-quit-error]');
    if (errEl) errEl.textContent = '';
    diagnostics.record('app.quit', { scenario });
    storage.allowQuitUnload?.();
    globalThis.PlanAppSession?.close?.();
    try {
      const response = await fetch(new URL('api/shutdown', document.baseURI), {
        method: 'POST',
        cache: 'no-store',
        headers: { 'X-Plan-Shutdown': '1' },
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) {
        let message = `Could not stop the local server (${response.status}).`;
        try { const payload = await response.json(); if (payload?.error) message = payload.error; } catch { /* ignore */ }
        throw new Error(message);
      }
      dialog.setPending(false);
      dialog.close();
      showShutdownScreen(scenario === 'clean' || scenario === 'readonly');
      try { window.close(); } catch { /* browsers may ignore close() on user-opened tabs */ }
    } catch (error) {
      quitting = false;
      btn.disabled = false;
      dialog.setPending(false);
      const message = error?.message || 'Could not stop the local server.';
      if (errEl) errEl.textContent = message;
      else ctx.toast(message);
      diagnostics.record('app.quit.error', { error }, 'error');
    }
  }

  async function openQuitDialog() {
    if (quitting) return;
    if (activeDialog) { activeDialog.el.querySelector('.modal')?.focus(); return; }
    if (await grid.commitEdit() === false) return;
    flushSelection?.();
    if (store.pending) {
      try { await store.whenIdle?.(); } catch { /* surfaced via storage.hasUnconfirmed() / store.suspended */ }
    }

    const unconfirmed = !!(storage.hasUnconfirmed?.() || store.suspended);
    const unsubmitted = !!store.unsubmitted;
    const readOnly = !!store.locked;

    let scenario = 'clean';
    let title = 'Quit Plan?';
    let pillWarn = false;
    let pillText = 'All changes saved to this computer';
    let summary = 'Plan will stop its local server and close this window. Any other open Plan tabs will disconnect.';
    let showDownload = false;
    let confirmLabel = 'Quit Plan';

    if (unconfirmed) {
      scenario = 'unconfirmed';
      title = 'Unconfirmed changes';
      pillWarn = true;
      pillText = 'Action unconfirmed · not yet saved';
      summary = 'Your latest edit has not been confirmed by local storage yet. Download a copy first, or cancel and retry before quitting.';
      showDownload = true;
      confirmLabel = 'Quit anyway';
    } else if (unsubmitted) {
      scenario = 'unsubmitted';
      title = 'Unsubmitted edits';
      pillWarn = true;
      pillText = 'Unsubmitted input · not yet saved';
      summary = 'Finish or apply your current edit before quitting, or discard it and quit now.';
      showDownload = true;
      confirmLabel = 'Quit anyway';
    } else if (readOnly) {
      scenario = 'readonly';
      title = 'Another Plan tab is open';
      pillWarn = true;
      pillText = 'Read-only · writer in another tab';
      summary = 'Quitting will stop the local Plan server for all open tabs. Make sure any edits in the active window are finished.';
      confirmLabel = 'Quit Plan';
    }

    const bodyMarkup =
      `<span class="quit-status-pill${pillWarn ? ' warn' : ''}"><span class="quit-status-dot"></span>${esc(pillText)}</span>` +
      `<p class="quit-summary">${esc(summary)}</p>` +
      `<div class="set-err" data-quit-error role="alert"></div>` +
      `<div class="quit-foot">` +
      (showDownload ? `<button type="button" class="lnk" data-quit-download>Download copy</button>` : '') +
      `<span class="grow"></span>` +
      `<button type="button" data-quit-cancel>Cancel</button>` +
      `<button type="button" class="danger" data-quit-confirm>${esc(confirmLabel)}</button>` +
      `</div>`;

    const dialog = openModal(title, bodyMarkup, { onClose: () => { activeDialog = null; } });
    dialog.el.querySelector('.modal')?.classList.add('quit-modal');
    activeDialog = dialog;

    dialog.body.querySelector('[data-quit-cancel]')?.addEventListener('click', () => dialog.close());
    dialog.body.querySelector('[data-quit-download]')?.addEventListener('click', () => {
      document.querySelector('#downloadcopybtn')?.click();
    });
    const confirmBtn = dialog.body.querySelector('[data-quit-confirm]');
    confirmBtn?.addEventListener('click', () => { void requestServerShutdown(scenario, dialog); });
    setTimeout(() => { if (dialog.el.isConnected) confirmBtn?.focus(); }, 0);
  }

  btn.addEventListener('click', () => { void openQuitDialog(); });
  return { open: openQuitDialog };
}
