/**
 * Studio interaction regression.
 *
 * These are the edits that can silently corrupt an assembly rather than just
 * look wrong: reparenting, undo/redo, publish preflight, anchor snapping and an
 * export/import round trip. The test drives the real UI at 1440x900 and keeps a
 * few screenshots as evidence; it does not replace a design review.
 */
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import { launchBrowser } from './browser-runtime.mjs';

const require = createRequire(import.meta.url);

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const round = process.env.QA_ROUND ?? '1';
const out = path.join(repo, '.workbuddy', 'viewer-qa', `studio-interactions-round${round}`);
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
    cacheDir: path.join(os.tmpdir(), `twinkit-studio-${process.pid}`),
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

const nodes = () => page.evaluate(() => window.__studio.store.state.draft.nodes.map((node) => ({
  id: node.id,
  parentId: node.parentId,
  position: [...node.position],
})));
const node = (id) => nodes().then((items) => items.find((item) => item.id === id));
const documentCount = () => page.evaluate(() => window.__studio.store.state.documents.length);

try {
  await page.goto(`${studio}/#/assets`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.asset-card');
  await page.evaluate(() => {
    [...document.querySelectorAll('button')].find((button) => button.textContent?.includes('Start blank'))?.click();
  });
  await page.waitForFunction(() => location.hash === '#/assembly');
  await page.evaluate(() => { location.hash = '#/assets'; });
  await page.waitForSelector('.asset-card');
  await page.evaluate(() => {
    [...document.querySelectorAll('.asset-card')]
      .find((card) => card.textContent?.includes('Pressure Regulation Skid'))?.click();
  });
  await page.waitForSelector('.parts-filter .input');
  await page.evaluate(() => {
    [...document.querySelectorAll('button')].find((button) => button.textContent?.includes('Add all'))?.click();
  });
  await page.waitForFunction(() => (window.__studio?.store.state.draft.nodes.length ?? 0) === 4);
  await page.waitForSelector('.stage canvas');
  await page.waitForTimeout(500);
  const fold = page.locator('.tree-fold-all');
  if ((await fold.textContent())?.trim() === 'Expand') await fold.click();
  await page.waitForTimeout(250);

  // Reparent a node to a different legal parent, then walk it back through
  // history. The asset's ids are content-derived, so pick them from the draft.
  const initialNodes = await nodes();
  const reparent = initialNodes.find((item) => item.parentId) ?? initialNodes[1] ?? initialNodes[0];
  const nextParent = reparent.parentId
    ? ''
    : initialNodes.find((item) => item.id !== reparent.id)?.id;
  assert.ok(nextParent !== undefined, 'need a second node to reparent onto');
  await page.locator('.tree-row').filter({ hasText: reparent.id }).click();
  const parent = page.locator('.inspector').getByLabel('Parent');
  await parent.selectOption(nextParent === '' ? { label: '— root —' } : { value: nextParent });
  await page.waitForTimeout(300);
  await check('重父级写入草稿', async () => {
    assert.equal((await node(reparent.id)).parentId, nextParent === '' ? undefined : nextParent);
  });
  await shot('reparented');

  await page.keyboard.press('Control+z');
  await page.waitForTimeout(300);
  await check('撤销恢复原父级', async () => {
    assert.equal((await node(reparent.id)).parentId, reparent.parentId);
  });
  await page.keyboard.press('Control+Shift+z');
  await page.waitForTimeout(300);
  await check('重做再次应用新父级', async () => {
    assert.equal((await node(reparent.id)).parentId, nextParent === '' ? undefined : nextParent);
  });
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(300);

  // Preflight must agree with the document the UI shows.
  const preflight = await page.evaluate(() => window.__studio.preflight);
  await check('发布预检接受当前装配', () => {
    assert.equal(preflight.ok, true, JSON.stringify(preflight.validation?.issues ?? []));
    assert.equal(preflight.stats.nodes, initialNodes.length);
  });
  const verdict = await page.locator('.publish-verdict').innerText();
  await check('发布面板显示可发布', () => assert.match(verdict, /Ready/));
  await shot('preflight');

  // A registry write token must not be persisted in localStorage. It lives in
  // sessionStorage, and the URL preference is the only value left behind.
  const registryToken = 'ci-registry-token-not-a-real-secret';
  const tokenInput = page.getByPlaceholder('optional bearer token');
  await tokenInput.scrollIntoViewIfNeeded();
  await tokenInput.fill(registryToken);
  await tokenInput.press('Tab');
  await page.waitForTimeout(250);
  const storage = await page.evaluate((token) => ({
    local: localStorage.getItem('twinkit.studio.registry.v1') ?? '',
    session: sessionStorage.getItem('twinkit.studio.registry.token.v1') ?? '',
    token,
  }), registryToken);
  await check('registry token 不落 localStorage', () => {
    assert.equal(storage.session, storage.token);
    assert.ok(!storage.local.includes(storage.token), storage.local);
  });

  // Snap a part onto an anchor on another part, then undo it. Not every asset
  // carries anchors, so find the first node whose inspector exposes Snap.
  let snapId;
  let snapSection;
  for (const candidate of initialNodes) {
    await page.locator('.tree-row').filter({ hasText: candidate.id }).click();
    const section = page.locator('.inspector-section').filter({ hasText: 'Snap' });
    if (await section.count() > 0) {
      snapId = candidate.id;
      snapSection = section;
      break;
    }
  }
  await check('存在可吸附节点', () => assert.ok(snapId && snapSection));
  await snapSection.locator('select').nth(0).selectOption({ index: 1 });
  await snapSection.locator('select').nth(1).selectOption({ index: 1 });
  const beforeSnap = (await node(snapId)).position;
  // Alignment was split from connection in P2: this button only moves the part.
  await snapSection.getByRole('button', { name: 'Align only', exact: true }).click();
  await page.waitForTimeout(400);
  const afterSnap = (await node(snapId)).position;
  await check('锚点吸附改变位置', () => assert.notDeepEqual(afterSnap, beforeSnap));
  await shot('snapped');
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(300);
  await check('吸附可一次撤销', async () => {
    assert.deepEqual((await node(snapId)).position, beforeSnap);
  });

  // Export, then import the downloaded document as a new document.
  const beforeImport = await documentCount();
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export JSON', exact: true }).click();
  const download = await downloadPromise;
  const exported = path.join(out, 'round-trip.json');
  await download.saveAs(exported);
  const exportedJson = JSON.parse(await readFile(exported, 'utf8'));
  await page.locator('.file-picker').last().setInputFiles(exported);
  await page.waitForFunction((count) => window.__studio.store.state.documents.length > count, beforeImport);
  await page.waitForTimeout(400);
  await check('导出再导入保留节点', async () => {
    assert.equal(await documentCount(), beforeImport + 1);
    assert.equal((await nodes()).length, exportedJson.nodes.length);
  });
  await shot('round-trip');
  await check('页面无未捕获异常', () => assert.deepEqual(pageErrors, []));
} finally {
  await writeFile(path.join(out, 'results.json'), JSON.stringify({
    round, studio, results, pageErrors,
  }, null, 2));
  const failed = results.filter((entry) => entry.status === 'FAIL');
  console.log(`${results.length - failed.length}/${results.length} checks passed`);
  for (const entry of failed) console.error(`FAIL ${entry.name}: ${entry.message}`);
  await browser.close();
  if (preview) await preview.close();
  if (failed.length) process.exitCode = 1;
}
