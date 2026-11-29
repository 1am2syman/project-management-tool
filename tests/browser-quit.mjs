// Isolated browser end-to-end checks for the in-app Quit button and graceful server shutdown.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const temp = await mkdtemp(join(tmpdir(), 'plan-quit-'));

async function startServer(dataDir) {
  const proc = spawn(process.env.PYTHON || 'python3', ['-B', 'start.py', '--port', '0', '--data-dir', dataDir, '--no-open', '--file-access', 'off'], {
    cwd: repo,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  proc.stderr.on('data', (chunk) => { log += chunk; });
  const exitPromise = new Promise((resolveExit) => {
    proc.once('exit', (code, signal) => resolveExit({ code, signal }));
  });
  const url = await new Promise((yes, no) => {
    const timer = setTimeout(() => no(new Error(`Server start timeout: ${log}`)), 10000);
    proc.once('exit', (code) => { clearTimeout(timer); no(new Error(`Server exited ${code}: ${log}`)); });
    proc.stdout.on('data', (chunk) => {
      log += chunk;
      const m = log.match(/Plan is running: (http:\/\/127\.0\.0\.1:\d+\/)/);
      if (m) { clearTimeout(timer); yes(m[1]); }
    });
  });
  return { proc, url, exitPromise };
}

let browser;
const procs = [];

try {
  browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM });

  // ---- Server 1: clean cancel, read-only warning, unconfirmed-save warning, and confirmed shutdown ----
  const s1 = await startServer(join(temp, 'd1'));
  procs.push(s1.proc);

  const context = await browser.newContext({ viewport: { width: 1840, height: 920 } });
  await context.route('**/*', (route) => new URL(route.request().url()).origin === new URL(s1.url).origin ? route.continue() : route.abort());
  const page = await context.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(s1.url);
  await page.locator('#gbody .r[data-id="21"]').waitFor();
  await page.waitForFunction(() => document.querySelector('#save-status')?.dataset.state === 'saved');

  // 1. Quit button is visible, flat (7px radius, not 9999px pill), and opens clean confirm dialog.
  const quitBtn = page.locator('#quitbtn');
  assert.equal(await quitBtn.isVisible(), true);
  assert.equal(await quitBtn.evaluate((el) => getComputedStyle(el).borderRadius), '7px');
  await quitBtn.click();
  await page.locator('.quit-modal').waitFor();
  assert.equal(await page.locator('.quit-modal .m-head b').textContent(), 'Quit Plan?');
  assert.match(await page.locator('.quit-modal .quit-status-pill').textContent(), /All changes saved to this computer/);
  assert.equal(await page.locator('[data-quit-download]').count(), 0);

  // Cancel keeps server running.
  await page.locator('[data-quit-cancel]').click();
  assert.equal(await page.locator('.quit-modal').count(), 0);
  const health = await fetch(`${s1.url}api/health`);
  assert.equal(health.status, 200);

  // 2. Read-only second tab shows multi-tab warning.
  const roPage = await context.newPage();
  await roPage.goto(s1.url);
  await roPage.locator('#gbody .r[data-id="21"]').waitFor();
  await roPage.waitForFunction(() => document.querySelector('#save-status')?.dataset.state === 'readonly');
  await roPage.locator('#quitbtn').click();
  await roPage.locator('.quit-modal').waitFor();
  assert.equal(await roPage.locator('.quit-modal .m-head b').textContent(), 'Another Plan tab is open');
  assert.match(await roPage.locator('.quit-modal .quit-status-pill').textContent(), /Read-only/);
  await roPage.locator('[data-quit-cancel]').click();
  await roPage.close();

  // 3. Unconfirmed save warns and offers Download copy + Quit anyway.
  let failOnce = true;
  await page.route('**/api/projects/changes', async (route) => {
    if (failOnce) {
      failOnce = false;
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Temporary outage' }) });
    } else {
      await route.continue();
    }
  });
  await page.locator('[data-act="add"]').click();
  await page.waitForFunction(() => document.querySelector('#save-status')?.dataset.state === 'error');
  await quitBtn.click();
  await page.locator('.quit-modal').waitFor();
  assert.equal(await page.locator('.quit-modal .m-head b').textContent(), 'Unconfirmed changes');
  assert.equal(await page.locator('[data-quit-download]').isVisible(), true);
  assert.equal(await page.locator('[data-quit-confirm]').textContent(), 'Quit anyway');
  await page.locator('[data-quit-cancel]').click();
  // Retry and settle back to saved state.
  await page.locator('#save-status').click();
  await page.waitForFunction(() => document.querySelector('#save-status')?.dataset.state === 'saved');
  await page.unroute('**/api/projects/changes');

  // 4. Confirmed Quit stops the Python server cleanly and displays fallback screen when close() is blocked.
  await page.evaluate(() => { window.close = () => {}; });
  await quitBtn.click();
  await page.locator('.quit-modal').waitFor();
  await page.locator('[data-quit-confirm]').click();
  await page.locator('#shutdown-screen').waitFor();
  assert.match(await page.locator('#shutdown-screen').textContent(), /Plan has shut down/);
  assert.equal(await page.locator('#app').evaluate((el) => !!el.inert), true);
  const exitResult = await Promise.race([
    s1.exitPromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('Server did not exit within 5s after Quit')), 5000)),
  ]);
  assert.equal(exitResult.code, 0, `Expected clean exit code 0, got ${JSON.stringify(exitResult)}`);
  assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join('; ')}`);
  await context.close();

  // ---- Server 2: browser-only storage mode hides Quit button ----
  const s2 = await startServer(join(temp, 'd2'));
  procs.push(s2.proc);
  const ctx2 = await browser.newContext({ viewport: { width: 1440, height: 860 } });
  await ctx2.route('**/*', async (route) => {
    const reqUrl = new URL(route.request().url());
    if (reqUrl.origin !== new URL(s2.url).origin) return route.abort();
    if (reqUrl.pathname === '/' || reqUrl.pathname === '/index.html') {
      const resp = await route.fetch();
      const body = (await resp.text()).replace('<html lang="en">', '<html lang="en" data-storage="browser">');
      return route.fulfill({ response: resp, body });
    }
    return route.continue();
  });
  const p2 = await ctx2.newPage();
  await p2.goto(s2.url);
  await p2.locator('#gbody .r[data-id="21"]').waitFor();
  assert.equal(await p2.locator('#quitbtn').isVisible(), false, 'Quit button must be hidden in browser-only mode');
  assert.equal(await p2.locator('#updatebtn').isVisible(), false, 'Update button must be hidden in browser-only mode');
  await ctx2.close();

  console.log('PASS browser-quit: clean confirm/cancel, read-only warning, unconfirmed-save warning, graceful server exit, and browser-only hide');
} finally {
  if (browser) await browser.close();
  for (const p of procs) {
    if (p.exitCode === null) p.kill('SIGTERM');
  }
  await rm(temp, { recursive: true, force: true });
}
