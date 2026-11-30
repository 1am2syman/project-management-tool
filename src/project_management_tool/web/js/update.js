import { esc, openModal, setHTML } from './dom.js';
import { diagnostics } from './diagnosticlog.js';

export function createUpdate(ctx, { grid, flushSelection }) {
  const { store, storage } = ctx;
  const btn = document.querySelector('#updatebtn');
  if (!btn) return null;
  if (storage.mode() === 'browser') { btn.hidden = true; return null; }
  let active = false;
  const request = async (path, body) => {
    const response = await fetch(new URL(`api/update${path}`, document.baseURI), {
      method: body === undefined ? 'GET' : 'POST', cache: 'no-store',
      headers: { 'X-Plan-Update': '1', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(path === '/check' ? 70000 : 20000),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'The update request failed.');
    return result;
  };
  // Unsupported installations retain an explanatory tooltip in the footer.
  btn.disabled = true;
  void request('').then(capability => {
    btn.disabled = !capability.available;
    btn.title = capability.available ? 'Check for updates to Plan' : 'In-app updates are available in the Windows desktop app. Close Plan and use update.bat.';
  }).catch(() => { btn.disabled = false; });

  async function savedRevision() {
    if (store.locked) throw new Error('Update from the editing Plan window. Close or finish work in other Plan windows first.');
    if (ctx.files?.isBusy?.()) throw new Error('Finish or cancel the open file operation before updating.');
    if (await grid.commitEdit() === false) throw new Error('Finish or correct the current edit before updating.');
    flushSelection?.();
    return storage.barrier();
  }

  async function open() {
    if (active) return;
    if (document.querySelector('.modal-back')) { ctx.toast('Finish or close the current dialog before updating.'); return; }
    active = true;
    btn.disabled = true;
    let dialog;
    const app = document.querySelector('#app');
    const wasInert = app.inert;
    try {
      await savedRevision();
      app.inert = true;
      dialog = openModal('Update Plan', '<p data-update-summary role="status">Checking for updates…</p><div class="set-err" data-update-error role="alert"></div><div data-update-actions></div>', {
        onClose: () => { active = false; btn.disabled = false; app.inert = wasInert; },
      });
      dialog.setPending(true);
      const summary = dialog.body.querySelector('[data-update-summary]');
      const actions = dialog.body.querySelector('[data-update-actions]');
      const errorEl = dialog.body.querySelector('[data-update-error]');
      let plan;
      try { plan = await request('/check', {}); }
      catch (error) {
        summary.textContent = error.message;
        dialog.setPending(false);
        setHTML(actions, '<button type="button" data-update-close>Close</button>');
        actions.querySelector('button').addEventListener('click', dialog.close);
        return;
      }
      dialog.setPending(false);
      if (!plan.available) {
        summary.textContent = `Plan is up to date (${plan.current}).`;
        setHTML(actions, '<button type="button" data-update-close>Close</button>');
        actions.querySelector('button').addEventListener('click', dialog.close);
        return;
      }
      const restoreOnly = Boolean(plan.restoreOnly ?? (plan.current && plan.current === plan.target));
      const confirmLabel = restoreOnly ? 'Restore & restart' : 'Update & restart';
      summary.textContent = restoreOnly
        ? 'Plan is already on the latest version, but app files in this folder were changed. Plan will close, restore the published files and reopen your saved workspace. Finish work in any other Plan windows first.'
        : 'Plan will close, install the update and reopen your saved workspace. Finish work in any other Plan windows first.';
      setHTML(actions, (plan.backupRequired ?
        '<label class="update-backup"><input type="checkbox" data-update-backup> Back up changed app files, then replace them with the published version.</label><p class="muted">The backup stays in this folder’s update history. It is not reapplied automatically. Your saved projects are kept.</p>' : '') +
        `<p class="muted">${restoreOnly ? `Version ${esc(plan.current)}` : `Version ${esc(plan.current)} → ${esc(plan.target)}`}</p>` +
        `<div class="quit-foot"><span class="grow"></span><button type="button" data-update-cancel>Cancel</button><button type="button" class="primary" data-update-confirm>${confirmLabel}</button></div>`);
      const confirm = actions.querySelector('[data-update-confirm]');
      const backup = actions.querySelector('[data-update-backup]');
      confirm.disabled = !!plan.backupRequired;
      backup?.addEventListener('change', () => { confirm.disabled = !backup.checked; });
      actions.querySelector('[data-update-cancel]').addEventListener('click', dialog.close);
      let uncertain = false;
      const settle = () => {
        dialog.setPending(false);
        if (uncertain) {
          // Closing this dialog cannot cancel an already accepted handoff.
          // Keep editing/closing blocked until status is known; allow only a probe.
          dialog.setPending(true);
          confirm.disabled = false;
        }
      };
      const handedOff = () => {
        storage.allowQuitUnload?.();
        globalThis.PlanAppSession?.close?.();
        dialog.setPending(false);
        summary.textContent = restoreOnly
          ? 'Restoring Plan… It will reopen automatically. If the restore needs attention, a separate window will show the result.'
          : 'Updating Plan… It will reopen automatically. If the update needs attention, a separate window will show the result.';
        setHTML(actions, '');
        dialog.setPending(true);
        diagnostics.record('app.update.handoff');
        // Desktop shutdown closes the window. Keeping this dialog visible also
        // explains the handoff if window.close() is blocked by the browser.
        try { window.close(); } catch { /* server closes the tracked app window */ }
      };
      confirm.addEventListener('click', async () => {
        if (confirm.disabled) return;
        errorEl.textContent = '';
        dialog.setPending(true);
        if (uncertain) {
          try {
            const status = await request('');
            if (status.starting) { handedOff(); return; }
            uncertain = false;
            confirm.textContent = confirmLabel;
            errorEl.textContent = 'No update has started. You can try again.';
          } catch { errorEl.textContent = 'Could not confirm the update status. Keep this window open and check again.'; }
          settle();
          return;
        }
        let revision;
        try { revision = await savedRevision(); }
        catch (error) { dialog.setPending(false); errorEl.textContent = error.message; return; }
        try {
          await request('/start', { token: plan.token, backup: !!backup?.checked, revision });
          handedOff();
        } catch (error) {
          // A timeout may follow a successful handoff. Inspect before offering
          // another start; the backend also deduplicates the approved token.
          try {
            const status = await request('');
            if (status.starting) { handedOff(); return; }
            errorEl.textContent = error.message;
          } catch {
            uncertain = true;
            confirm.textContent = 'Check status';
            errorEl.textContent = 'The update response was lost. Plan may be restarting. Check status before trying again.';
          }
          settle();
        }
      });
    } catch (error) {
      if (dialog) { dialog.setPending(false); dialog.close(); }
      else { active = false; btn.disabled = false; app.inert = wasInert; }
      ctx.toast(error.message);
    }
  }
  btn.addEventListener('click', () => { void open(); });
  return { open };
}
