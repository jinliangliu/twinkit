/**
 * Catalog-issue visibility regression.
 *
 * A healthy library with one broken manifest used to look clean: the problem
 * appeared only in the empty-state panel and in a toast that faded. This
 * drives the real Studio at 1440x900 with a deliberately malformed manifest
 * injected into catalog.json, and keeps fixed-angle screenshots of the closed
 * and open states for the UI review.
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
const out = path.join(repo, '.workbuddy', 'viewer-qa', `asset-issues-round${round}`);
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
    cacheDir: path.join(os.tmpdir(), `twinkit-asset-issues-${process.pid}`),
    preview: { host: '127.0.0.1', port: 0, strictPort: false },
  });
  const address = preview.httpServer.address();
  studio = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
}

const results = [];
const check = async (name, fn) => {
  try {
    await fn();
    results.push({ name, status: 'PASS' });
  } catch (error) {
    results.push({ name, status: 'FAIL', message: error instanceof Error ? error.message : String(error) });
    throw error;
  }
};

const browser = await launchBrowser();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
await context.addInitScript(() => localStorage.clear());
const page = await context.newPage();
page.setDefaultTimeout(30000);
const pageErrors = [];
page.on('pageerror', (error) => pageErrors.push(String(error).slice(0, 300)));

let shotIndex = 0;
const shot = async (name) => {
  shotIndex += 1;
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(out, `${String(shotIndex).padStart(3, '0')}-${name}.png`) });
};

try {
  // Inject one malformed manifest alongside the real, healthy catalog.
  await page.route('**/library/catalog.json', async (route) => {
    const response = await route.fetch();
    const manifests = await response.json();
    const broken = {
      schemaVersion: 1,
      assetId: 'broken_asset',
      version: '1.0.0',
      units: 'mm', // TwinKit requires metres; buildCatalog reports this.
      source: { type: 'step', name: 'broken.step' },
      glb: { uri: 'broken.glb', bytes: 1 },
      nodes: [{ id: 'n1', name: 'n1', parentId: null, transform: { position: [0, 0, 0], rotation: [0, 0, 0, 1] } }],
    };
    await route.fulfill({ response, body: JSON.stringify([...manifests, broken]) });
  });

  await page.goto(`${studio}/#/assets`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.asset-card');

  await check('a healthy library with one bad manifest still renders assets', async () => {
    const cards = await page.locator('.asset-card').count();
    assert.ok(cards > 0);
  });

  await check('catalog issues are reachable while the library is non-empty', async () => {
    const trigger = page.locator('.asset-issues-button');
    assert.equal(await trigger.isVisible(), true);
    assert.match(await trigger.innerText(), /1 library issue/);
    assert.equal(await page.locator('#asset-issues-report').isVisible(), false, 'report starts closed');
  });

  await shot('issues-collapsed');

  await check('the report lists every issue without hiding the asset list', async () => {
    await page.locator('.asset-issues-button').click();
    const report = page.locator('#asset-issues-report');
    assert.equal(await report.isVisible(), true);
    const items = report.locator('.asset-issue-list .asset-issue');
    const lines = await items.allInnerTexts();
    assert.ok(lines.length >= 1);
    assert.ok(lines.some((line) => /broken_asset|units|metre/i.test(line)), `unexpected issues: ${lines.join(' | ')}`);
    assert.equal(await page.locator('.toast-warn').count(), 0, 'no redundant toast while Assets is already open');
    // Opening one problem reveals its full validator detail without pushing
    // the asset cards off screen.
    await items.first().locator('summary').click();
    assert.match(await items.first().innerText(), /rootId|node\[|units|metre/i);
    assert.ok(await page.locator('.asset-card').count() > 0);
  });

  await shot('issues-expanded');

  await check('no page errors', async () => {
    assert.deepEqual(pageErrors, []);
  });
} finally {
  await browser.close();
  await preview?.httpServer.close();
}

const failed = results.filter((item) => item.status === 'FAIL');
for (const item of results) {
  console.log(`${item.status} ${item.name}${item.message ? ` — ${item.message}` : ''}`);
}
console.log(`${results.length - failed.length}/${results.length} checks passed; screenshots: ${out}`);
process.exitCode = failed.length === 0 ? 0 : 1;
