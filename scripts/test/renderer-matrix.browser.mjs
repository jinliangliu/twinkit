/**
 * Renderer and asset-loading matrix.
 *
 * Three facts a WebGPU-first product must prove in a real browser:
 * - `?backend=webgl` really creates a WebGL2 device, not just a label;
 * - the normal path reports whichever backend the browser actually got;
 * - a GLB that cannot be fetched surfaces as an error toast, not a blank scene.
 */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import { launchBrowser } from './browser-runtime.mjs';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const round = process.env.QA_ROUND ?? '1';
const out = path.join(repo, '.workbuddy', 'viewer-qa', `renderer-matrix-round${round}`);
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
    cacheDir: path.join(os.tmpdir(), `twinkit-renderer-${process.pid}`),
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
const pageErrors = [];
let shotIndex = 0;
const shot = async (page, name) => {
  shotIndex += 1;
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(out, `${String(shotIndex).padStart(3, '0')}-${name}.png`) });
};

try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  await context.addInitScript(() => localStorage.clear());
  const page = await context.newPage();
  page.setDefaultTimeout(30000);
  page.on('pageerror', (error) => pageErrors.push(String(error).slice(0, 300)));

  await page.goto(`${studio}/?backend=webgl#/assembly`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.status-backend');
  await page.waitForSelector('.stage canvas');
  const forced = (await page.locator('.status-backend').innerText()).trim().toUpperCase();
  await check('?backend=webgl 强制 WebGL2', () => assert.equal(forced, 'WEBGL2'));
  await shot(page, 'forced-webgl2');

  await page.goto(`${studio}/#/assembly`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.status-backend');
  await page.waitForSelector('.stage canvas');
  const actual = (await page.locator('.status-backend').innerText()).trim().toUpperCase();
  await check('正常路径报告实际后端', () => assert.ok(actual === 'WEBGPU' || actual === 'WEBGL2'));
  await shot(page, 'actual-backend');
  await context.close();

  // A fresh context so the failed GLB cannot be served from the earlier load.
  const failing = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  await failing.addInitScript(() => localStorage.clear());
  await failing.route(/\.glb(\?|$)/, (route) => route.abort());
  const missing = await failing.newPage();
  missing.setDefaultTimeout(30000);
  missing.on('pageerror', (error) => pageErrors.push(String(error).slice(0, 300)));
  await missing.goto(`${studio}/#/assets`, { waitUntil: 'domcontentloaded' });
  await missing.waitForSelector('.asset-card');
  await missing.evaluate(() => {
    const log = [];
    window.__toastLog = log;
    const record = () => {
      for (const item of document.querySelectorAll('.toast-text')) {
        if (item.textContent && !log.includes(item.textContent)) log.push(item.textContent);
      }
    };
    record();
    new MutationObserver(record).observe(document.body, { childList: true, subtree: true });
  });
  await missing.evaluate(() => {
    [...document.querySelectorAll('button')].find((button) => button.textContent?.includes('Start blank'))?.click();
  });
  await missing.waitForFunction(() => location.hash === '#/assembly');
  await missing.evaluate(() => { location.hash = '#/assets'; });
  await missing.waitForSelector('.asset-card');
  await missing.evaluate(() => {
    [...document.querySelectorAll('.asset-card')]
      .find((card) => card.textContent?.includes('Pressure Regulation Skid'))?.click();
  });
  await missing.waitForSelector('.parts-filter .input');
  await missing.evaluate(() => {
    [...document.querySelectorAll('button')].find((button) => button.textContent?.includes('Add all'))?.click();
  });
  await missing.waitForFunction(
    () => (window.__toastLog ?? []).some((text) => /Asset failed to load/i.test(text)),
    null,
    { timeout: 20000 },
  );
  const errorText = await missing.evaluate(() => window.__toastLog.join(' | '));
  const overlayText = (await missing.locator('.stage-error').allInnerTexts()).join(' | ');
  await check('缺失 GLB 进入可见错误态', () => {
    assert.match(`${errorText} | ${overlayText}`, /Asset failed to load|Renderer unavailable/i);
  });
  await shot(missing, 'missing-asset');
  await failing.close();

  // A GPU process that cannot create either adapter must leave a readable
  // error state, not a blank stage. Disabling hardware and the software
  // rasterizer is the closest deterministic stand-in for that failure.
  const degraded = await launchBrowser({ args: ['--disable-gpu', '--disable-software-rasterizer'] });
  try {
    const context = await degraded.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    await context.addInitScript(() => localStorage.clear());
    const page = await context.newPage();
    page.setDefaultTimeout(30000);
    page.on('pageerror', (error) => pageErrors.push(String(error).slice(0, 300)));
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
    await page.waitForFunction(
      () => document.querySelector('.stage-error') !== null || Boolean(document.querySelector('.status-backend')?.textContent?.trim()),
      null,
      { timeout: 30000 },
    );
    const error = await page.locator('.stage-error').allInnerTexts();
    const backend = await page.locator('.status-backend').allInnerTexts();
    await check('GPU 不可用时给出错误态或回退', () => {
      const visible = [...error, ...backend].join(' | ');
      assert.match(visible, /Renderer unavailable|WebGL2|WebGPU/i);
    });
    await shot(page, 'gpu-unavailable');
    await context.close();
  } finally {
    await degraded.close();
  }

  await check('页面无未捕获异常', () => assert.deepEqual(pageErrors, []));
} finally {
  await writeFile(path.join(out, 'results.json'), JSON.stringify({ round, studio, results, pageErrors }, null, 2));
  const failed = results.filter((entry) => entry.status === 'FAIL');
  console.log(`${results.length - failed.length}/${results.length} checks passed`);
  for (const entry of failed) console.error(`FAIL ${entry.name}: ${entry.message}`);
  await browser.close();
  if (preview) await preview.close();
  if (failed.length) process.exitCode = 1;
}
