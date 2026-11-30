// Exercise real editor save barriers and update UI; route only update operations.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const temp = await mkdtemp(join(tmpdir(), 'plan-update-ui-'));
const server = spawn(process.env.PYTHON || 'python3', ['-B', 'start.py', '--port', '0', '--no-open', '--data-dir', temp, '--file-access', 'off'], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
let browser, log = '';
server.stderr.on('data', c => { log += c; });
try {
  const url = await new Promise((yes, no) => {
    const timer = setTimeout(() => no(new Error(log)), 10000);
    server.once('exit', code => { clearTimeout(timer); no(new Error(`Server exited ${code}: ${log}`)); });
    server.stdout.on('data', c => { log += c; const m = log.match(/Plan is running: (http:\/\/127\.0\.0\.1:\d+\/)/); if (m) { clearTimeout(timer); yes(m[1]); } });
  });
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM, headless: true });
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 } });
  let check = { token: 'approval', available: false, current: 'oldhash', target: 'newhash', backupRequired: false };
  let starts = 0, startBody, starting = false, failStart = false, loseResponse = false, failStatus = false;
  await context.route('**/*', async route => {
    const requestUrl = new URL(route.request().url());
    if (requestUrl.origin !== new URL(url).origin) return route.abort();
    if (requestUrl.pathname === '/api/update') {
      if (failStatus) return route.abort();
      return route.fulfill({ json: { available: true, starting } });
    }
    if (requestUrl.pathname === '/api/update/check') return route.fulfill({ json: check });
    if (requestUrl.pathname === '/api/update/start') {
      starts++; startBody = route.request().postDataJSON();
      if (failStart) return route.fulfill({ status: 409, json: { error: 'App files changed since the check. Check again.' } });
      starting = true;
      if (loseResponse) return route.abort();
      return route.fulfill({ json: { starting: true } });
    }
    return route.continue();
  });
  const page = await context.newPage(), errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(url);
  await page.waitForFunction(() => document.querySelector('#save-status')?.dataset.state === 'saved');
  const button = page.locator('#updatebtn');
  await button.waitFor();
  await page.waitForFunction(() => !document.querySelector('#updatebtn').disabled);
  // Rightmost footer control remains visible at desktop and narrow widths.
  for (const width of [1366, 700]) {
    await page.setViewportSize({ width, height: 768 });
    const b = await button.boundingBox(), footer = await page.locator('#sheetbar').boundingBox();
    assert(b.x >= 0 && b.x + b.width <= width, `Update must fit at ${width}px`);
    assert(b.y >= footer.y && b.y + b.height <= footer.y + footer.height);
    assert.equal(await button.evaluate(el => el === el.parentElement.lastElementChild), true);
  }
  await page.setViewportSize({ width: 1366, height: 768 });
  await button.click();
  const dialog = page.getByRole('dialog', { name: 'Update Plan', exact: true });
  await dialog.getByText('Plan is up to date', { exact: false }).waitFor();
  await dialog.locator('[data-update-close]').click();
  assert.equal(starts, 0);
  assert.equal(await page.locator('#app').evaluate(el => el.inert), false);

  // Same-version local changes offer restore wording without a self-arrow version line.
  check = { token: 'approval', available: true, current: 'samehash', target: 'samehash', backupRequired: true, restoreOnly: true };
  await button.click();
  await dialog.getByRole('button', { name: 'Restore & restart', exact: true }).waitFor();
  assert.equal(await dialog.getByText('Version samehash', { exact: true }).count(), 1);
  assert.equal(await dialog.getByText('→').count(), 0);
  assert.equal(await dialog.locator('[data-update-confirm]').isDisabled(), true);
  await dialog.locator('[data-update-cancel]').click();

  // A cell edit must reach SQLite before any update confirmation is shown.
  await page.locator('#gbody .r[data-id="3"] [data-col=name]').dblclick();
  await page.locator('.editor').fill('Persist before update');
  check = { token: 'approval', available: true, current: 'oldhash', target: 'newhash', backupRequired: true, restoreOnly: false };
  await button.click();
  await dialog.getByRole('button', { name: 'Update & restart', exact: true }).waitFor();
  assert.equal(await dialog.getByText('Version oldhash → newhash', { exact: true }).count(), 1);
  const saved = await (await page.request.get(`${url}api/projects`)).json();
  assert.equal(saved.state.workbook.sheets[0].data.tasks.find(t => t.id === 3).name, 'Persist before update');
  assert.equal(await dialog.locator('[data-update-confirm]').isDisabled(), true);
  await dialog.locator('[data-update-backup]').check();
  assert.equal(await dialog.locator('[data-update-confirm]').isEnabled(), true);
  if (process.env.PLAN_TEST_ARTIFACTS) {
    await mkdir(process.env.PLAN_TEST_ARTIFACTS, { recursive: true });
    await page.screenshot({ path: join(process.env.PLAN_TEST_ARTIFACTS, 'update-confirmation.png') });
  }
  await dialog.locator('[data-update-cancel]').click();
  assert.equal(starts, 0, 'Cancel must not start an update');

  // A read-only second tab cannot shut down the writer through Update.
  const second = await context.newPage();
  await second.goto(url);
  await second.waitForFunction(() => document.querySelector('#save-status')?.dataset.state === 'readonly');
  await second.locator('#updatebtn').click();
  await second.locator('#toast').filter({ hasText: 'editing Plan window' }).waitFor();
  assert.equal(await second.locator('[data-update-confirm]').count(), 0);
  await second.close();

  // Definitive start rejection keeps the app open and allows cancellation.
  failStart = true;
  check = { ...check, backupRequired: false };
  await button.click();
  await dialog.locator('[data-update-confirm]').click();
  await dialog.locator('[data-update-error]').filter({ hasText: 'App files changed' }).waitFor();
  assert.equal(await dialog.locator('[data-update-confirm]').isEnabled(), true);
  await dialog.locator('[data-update-cancel]').click();
  assert.equal(await page.locator('#app').evaluate(el => el.inert), false);

  // Unconfirmed storage must block the update even when the network is available.
  await page.route('**/api/projects/changes', route => route.fulfill({ status: 503, json: { error: 'Temporary outage' } }));
  await page.locator('[data-act="add"]').click();
  await page.waitForFunction(() => document.querySelector('#save-status').dataset.state === 'error');
  await button.click();
  assert.equal(await page.locator('[data-update-confirm]').count(), 0);
  await page.unroute('**/api/projects/changes');
  await page.locator('#save-status').click();
  await page.waitForFunction(() => document.querySelector('#save-status').dataset.state === 'saved');

  // Lost start AND status responses must never cause another automatic start.
  failStart = false; loseResponse = true;
  await page.evaluate(() => { window.close = () => {}; });
  await button.click();
  failStatus = true;
  await dialog.locator('[data-update-confirm]').click();
  await dialog.getByRole('button', { name: 'Check status', exact: true }).waitFor();
  const count = starts;
  assert.equal(await dialog.locator('[data-update-cancel]').isDisabled(), true);
  await page.keyboard.press('Escape');
  assert.equal(await dialog.isVisible(), true, 'An unknown handoff cannot be cancelled by closing the dialog');
  failStatus = false;
  await dialog.getByRole('button', { name: 'Check status', exact: true }).click();
  await dialog.locator('[data-update-summary]').filter({ hasText: 'Updating Plan…' }).waitFor();
  assert.equal(starts, count, 'Status reconciliation must not issue a second start');
  assert(startBody.revision && startBody.token === 'approval' && startBody.backup === false);
  assert.equal(await page.locator('#app').evaluate(el => el.inert), true);
  assert.deepEqual(errors, []);
  await context.close();
  console.log('PASS browser-update: footer right, saved edits, backup consent/cancel, read-only and unconfirmed guards, rejection, lost-response reconciliation');
} finally {
  await browser?.close();
  server.kill();
  await new Promise(done => server.exitCode !== null || server.signalCode !== null ? done() : server.once('exit', done));
  await rm(temp, { recursive: true, force: true });
}
