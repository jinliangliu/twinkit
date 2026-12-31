/**
 * Mario (design-time assistant) regression.
 *
 * Drives the real Studio at 1440x900 and keeps fixed-angle screenshots of the
 * robot, the launch state and the open drawer. The assistant is local-only:
 * these checks also assert that no control endpoint is contacted.
 */
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import { launchBrowser } from './browser-runtime.mjs';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const round = process.env.QA_ROUND ?? '1';
const out = path.join(repo, '.workbuddy', 'viewer-qa', `mario-round${round}`);
await mkdir(out, { recursive: true });

let preview;
let studio = process.env.STUDIO_URL;
if (!studio) {
  const viteEntry = require.resolve('vite', { paths: [path.join(repo, 'apps/studio')] });
  const { preview: createPreview } = await import(
    new URL(`file:///${viteEntry.replace(/index\.cjs$/, 'dist/node/index.js')}`).href
  );
  preview = await createPreview({
    root: path.join(repo, 'apps/studio'),
    cacheDir: path.join(os.tmpdir(), `twinkit-mario-${process.pid}`),
    preview: { host: '127.0.0.1', port: 0, strictPort: false },
  });
  const address = preview.httpServer.address();
  studio = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
}

const results = [];
const check = async (name, fn) => {
  try { await fn(); results.push({ name, status: 'PASS' }); }
  catch (error) {
    results.push({ name, status: 'FAIL', message: error instanceof Error ? error.message : String(error) });
    throw error;
  }
};

const browser = await launchBrowser();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
// Clear on the first document only: a plain init script would also clear on
// the later reload, erasing the preference that the persistence test checks.
await context.addInitScript(() => {
  if (!sessionStorage.getItem('__mario_test_init')) {
    localStorage.clear();
    sessionStorage.setItem('__mario_test_init', '1');
  }
});
const page = await context.newPage();
page.setDefaultTimeout(30000);
const pageErrors = [];
const controlRequests = [];
page.on('pageerror', (error) => pageErrors.push(String(error).slice(0, 300)));
page.on('request', (request) => {
  if (/\/control|telemetry|\/plc/i.test(request.url())) controlRequests.push(request.url());
});

let shotIndex = 0;
const shot = async (name) => {
  shotIndex += 1;
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(out, `${String(shotIndex).padStart(3, '0')}-${name}.png`) });
};

try {
  await page.goto(`${studio}/#/assembly`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.mario-fab');

  await check('Mario starts as a visible entry point, not an open drawer', async () => {
    assert.equal(await page.locator('.mario-fab').isVisible(), true);
    assert.equal(await page.locator('.mario-drawer').isVisible(), false);
  });
  await shot('robot-idle');

  await check('clicking the robot launches it and opens the drawer', async () => {
    await page.locator('.mario-fab').click();
    await page.waitForSelector('.mario-drawer:not([hidden])', { timeout: 5000 });
    assert.match(await page.locator('.mario-title strong').innerText(), /Mario/);
  });
  await shot('drawer-open');

  await check('the robot is a parted SVG, not a single icon', async () => {
    const parts = await page.locator('.mario-badge .bot-head, .mario-badge .bot-eye, .mario-badge .bot-antenna').count();
    assert.ok(parts >= 4, `expected parted SVG, got ${parts} parts`);
  });

  await check('local preflight answer is present', async () => {
    const notes = await page.locator('.mario-note-text').allInnerTexts();
    assert.ok(notes.length >= 1);
    assert.ok(notes.some((text) => /Ready|problem|warning|empty/i.test(text)), notes.join(' | '));
  });

  await check('shortcut asks for a local check and appends an answer', async () => {
    const before = await page.locator('.mario-note').count();
    await page.getByRole('button', { name: 'Check assembly' }).click();
    assert.ok(await page.locator('.mario-note').count() > before);
  });
  await shot('after-check');

  await check('typed question receives a deterministic local answer', async () => {
    await page.locator('.mario-input').fill('what can you do');
    await page.locator('.mario-send').click();
    const last = await page.locator('.mario-note-text').last().innerText();
    assert.match(last, /design-time workspace/i);
  });

  await check('pause control stops idle animation without hiding the robot', async () => {
    const pause = page.locator('.mario-acts .mario-act[aria-label="Pause idle animation"]');
    await pause.click();
    assert.equal(await page.locator('.mario-fab').count(), 1); // hidden while drawer open
    assert.equal(await page.locator('.mario-acts .mario-act[aria-label="Resume idle animation"]').count(), 1);
    const anim = await page.locator('.mario-badge .mario-bot').evaluate((node) => getComputedStyle(node).animationName);
    assert.equal(anim, 'none');
  });

  await check('close and reopen use the rocket cycle', async () => {
    await page.locator('.mario-act[aria-label="Close Mario"]').click();
    await page.waitForTimeout(700);
    assert.equal(await page.locator('.mario-drawer').isVisible(), false);
    assert.equal(await page.locator('.mario-fab').isVisible(), true);
    await shot('after-close');
    await page.locator('.mario-fab').click();
    await page.waitForSelector('.mario-drawer:not([hidden])', { timeout: 5000 });
    assert.equal(await page.locator('.mario-drawer').isVisible(), true);
  });

  await check('enlarge panel persists across reload', async () => {
    await page.locator('.mario-expand').click();
    assert.equal(await page.locator('.mario-drawer.expanded').count(), 1);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.mario-drawer');
    assert.equal(await page.locator('.mario-drawer.expanded').count(), 1);
  });

  await check('the action-sequence strip never sits under the Mario entry point', async () => {
    if (await page.locator('.mario-drawer').isVisible()) {
      await page.locator('.mario-act[aria-label="Close Mario"]').click();
      await page.waitForTimeout(700);
    }
    const overlaps = await page.evaluate(() => {
      const stage = document.querySelector('.stage');
      const bar = document.querySelector('.motion-bar');
      if (!stage || !bar) return null;
      bar.hidden = false;
      stage.classList.add('has-motion');
      const fab = document.querySelector('.mario-fab')?.getBoundingClientRect();
      const result = ['.motion-rewind', '.motion-play', '.motion-add'].map((selector) => {
        const rect = document.querySelector(selector)?.getBoundingClientRect();
        if (!fab || !rect) return null;
        const width = Math.max(0, Math.min(fab.right, rect.right) - Math.max(fab.left, rect.left));
        const height = Math.max(0, Math.min(fab.bottom, rect.bottom) - Math.max(fab.top, rect.top));
        return width * height;
      });
      bar.hidden = true;
      stage.classList.remove('has-motion');
      return result;
    });
    assert.deepEqual(overlaps, [0, 0, 0]);
  });

  await check('the open drawer also clears the action-sequence strip', async () => {
    await page.locator('.mario-fab').click();
    await page.waitForSelector('.mario-drawer:not([hidden])', { timeout: 5000 });
    const overlaps = await page.evaluate(() => {
      const stage = document.querySelector('.stage');
      const bar = document.querySelector('.motion-bar');
      if (!stage || !bar) return null;
      bar.hidden = false;
      stage.classList.add('has-motion');
      const drawer = document.querySelector('.mario-drawer')?.getBoundingClientRect();
      const result = ['.motion-rewind', '.motion-play', '.motion-add'].map((selector) => {
        const rect = document.querySelector(selector)?.getBoundingClientRect();
        if (!drawer || !rect) return null;
        const width = Math.max(0, Math.min(drawer.right, rect.right) - Math.max(drawer.left, rect.left));
        const height = Math.max(0, Math.min(drawer.bottom, rect.bottom) - Math.max(drawer.top, rect.top));
        return width * height;
      });
      bar.hidden = true;
      stage.classList.remove('has-motion');
      return result;
    });
    assert.deepEqual(overlaps, [0, 0, 0]);
    await page.locator('.mario-act[aria-label="Close Mario"]').click();
    await page.waitForTimeout(700);
  });

  await check('no equipment path is contacted and no page errors', async () => {
    assert.deepEqual(controlRequests, []);
    assert.deepEqual(pageErrors, []);
  });
} finally {
  await browser.close();
  await preview?.httpServer.close();
}

for (const item of results) console.log(`${item.status} ${item.name}${item.message ? ` — ${item.message}` : ''}`);
const failed = results.filter((item) => item.status === 'FAIL');
console.log(`${results.length - failed.length}/${results.length} checks passed; screenshots: ${out}`);
process.exitCode = failed.length === 0 ? 0 : 1;
