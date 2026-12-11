/**
 * Panel collapse/expand regression.
 *
 * The scene tree and the asset library sidebar can now collapse to a rail and
 * come back. This drives the real Studio at 1440x900 and checks the contract:
 * the rail appears in place of the panel, the persisted state survives a
 * reload, expanding restores the panel and its width, and neither view leaks
 * page errors while toggling.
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
const out = path.join(repo, '.workbuddy', 'viewer-qa', `panel-collapse-round${round}`);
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
    cacheDir: path.join(os.tmpdir(), `twinkit-panel-collapse-${process.pid}`),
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
// Clear once per document, not per navigation: the reload persistence check
// needs the written preference to survive.
await context.addInitScript(() => {
  if (!sessionStorage.getItem('twinkit-test-cleared')) {
    localStorage.clear();
    sessionStorage.setItem('twinkit-test-cleared', '1');
  }
});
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
  // ------------------------------------------------------------- asset library
  await page.goto(`${studio}/#/assets`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.asset-card');

  await check('the asset library starts expanded with a collapse control', async () => {
    assert.equal(await page.locator('#asset-library-panel').isVisible(), true);
    assert.equal(await page.locator('.view-library .panel-collapse-rail').isVisible(), false);
    const toggle = page.locator('.library-collapse');
    assert.equal(await toggle.isVisible(), true);
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  });

  await check('collapsing the library swaps the panel for the rail', async () => {
    await page.locator('.library-collapse').click();
    assert.equal(await page.locator('#asset-library-panel').isVisible(), false);
    const rail = page.locator('.view-library .panel-collapse-rail');
    assert.equal(await rail.isVisible(), true);
    assert.match(await rail.innerText(), /Asset library/i);
    assert.equal(await page.locator('.library-collapse').getAttribute('aria-expanded'), 'false');
    // The main panel keeps its column: the create bar is still on screen.
    assert.equal(await page.locator('.asset-create-bar').isVisible(), true);
  });

  await shot('library-collapsed');

  await check('the collapsed library preference survives a reload', async () => {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.view-library');
    assert.equal(await page.locator('#asset-library-panel').isVisible(), false, 'panel stays collapsed after reload');
    assert.equal(await page.locator('.view-library .panel-collapse-rail').isVisible(), true);
  });

  await check('the rail expands the library back', async () => {
    await page.locator('.panel-collapse-expand').click();
    assert.equal(await page.locator('#asset-library-panel').isVisible(), true);
    assert.equal(await page.locator('.view-library .panel-collapse-rail').isVisible(), false);
    assert.equal(await page.locator('.library-collapse').getAttribute('aria-expanded'), 'true');
    assert.ok(await page.locator('.asset-card').count() > 0, 'asset cards are back');
  });

  await shot('library-expanded');

  // ---------------------------------------------------------------- scene tree
  await page.goto(`${studio}/#/assembly`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.panel-tree');

  await check('the scene tree starts expanded with a collapse control', async () => {
    assert.equal(await page.locator('#scene-tree-panel').isVisible(), true);
    assert.equal(await page.locator('.view-workspace .panel-collapse-rail').isVisible(), false);
    const toggle = page.locator('.tree-collapse');
    assert.equal(await toggle.isVisible(), true);
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  });

  await check('collapsing the tree swaps the panel for the rail and hides the splitter', async () => {
    await page.locator('.tree-collapse').click();
    assert.equal(await page.locator('#scene-tree-panel').isVisible(), false);
    const rail = page.locator('.view-workspace .panel-collapse-rail');
    assert.equal(await rail.isVisible(), true);
    assert.match(await rail.innerText(), /Scene tree/i);
    assert.equal(await page.locator('.panel-splitter').isVisible(), false, 'nothing to drag while collapsed');
    // The stage keeps the space: the canvas is still laid out.
    assert.ok(await page.locator('.panel-stage').isVisible());
  });

  await shot('tree-collapsed');

  await check('the collapsed tree preference survives a reload', async () => {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.panel-stage');
    assert.equal(await page.locator('#scene-tree-panel').isVisible(), false, 'tree stays collapsed after reload');
    assert.equal(await page.locator('.view-workspace .panel-collapse-rail').isVisible(), true);
  });

  await check('the rail expands the tree back at its previous width', async () => {
    // The width the resizer chose, read from the custom property the splitter
    // writes — not from the computed grid, which while collapsed is the rail's
    // 36px track by design.
    const wantedWidth = await page.evaluate(() =>
      document.querySelector('.view-workspace').style.getPropertyValue('--tree-w'));
    await page.locator('.panel-collapse-expand').click();
    assert.equal(await page.locator('#scene-tree-panel').isVisible(), true);
    assert.equal(await page.locator('.view-workspace .panel-collapse-rail').isVisible(), false);
    assert.equal(await page.locator('.panel-splitter').isVisible(), true, 'the seam is back');
    assert.equal(await page.locator('.tree-collapse').getAttribute('aria-expanded'), 'true');
    const appliedWidth = await page.evaluate(() =>
      document.querySelector('.view-workspace').style.getPropertyValue('--tree-w'));
    assert.equal(appliedWidth, wantedWidth, 'the tree column returns to the width the operator chose');
    const firstTrack = await page.evaluate(() =>
      getComputedStyle(document.querySelector('.view-workspace')).gridTemplateColumns.split(' ')[0]);
    assert.equal(firstTrack, wantedWidth.trim(), 'the first grid track is that width');
  });

  await shot('tree-expanded');

  await check('no page errors across both views', async () => {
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