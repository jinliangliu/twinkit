/**
 * Record the Studio tour clips shown on the TwinKit landing page.
 *
 * Every clip is a real interaction with the built Studio at 1440x900, using the
 * 95-node pressure regulation skid CAD asset — never the abstract demo valve.
 * A prepared workspace (the same localStorage mirror Studio writes itself) is
 * injected before recording so each clip opens directly on the real assembly.
 *
 * Frames are captured as JPEG right after each step and piped to the bundled
 * VP9 encoder at a fixed 12 fps. This avoids recording slow browser startup and
 * actionability waits into the delivered clips, and keeps every clip 8–9 s.
 *
 * Usage: node scripts/record-studio-tour.mjs
 * Output: site/media/<name>.webm, site/media/<name>.jpg, site/media/manifest.json
 */
import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { launchBrowser } from './test/browser-runtime.mjs';

const require = createRequire(import.meta.url);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mediaDir = path.join(repo, 'site', 'media');
const viewport = { width: 1440, height: 900 };
const SKID = 'lib_pressure_regulation_skid_montajassem1_v1';
const WORKSPACE_KEY = 'twinkit.studio.workspace.v1';
const FPS = 12;
const FORBIDDEN_ASSET = 'lib_valve_demo_v1';

/** Prefer an explicit FFMPEG_PATH, then any Playwright-bundled ffmpeg, then PATH. */
function findFfmpeg() {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  const roots = [
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'ms-playwright'),
    path.join(os.homedir(), 'AppData', 'Local', 'ms-playwright'),
    path.join(os.homedir(), '.cache', 'ms-playwright'),
  ].filter(Boolean);
  for (const root of roots) {
    if (!existsSync(root)) continue;
    const dirs = readdirSync(root).filter((name) => name.startsWith('ffmpeg-')).sort().reverse();
    for (const dir of dirs) {
      for (const name of ['ffmpeg-win64.exe', 'ffmpeg-linux', 'ffmpeg-mac']) {
        const candidate = path.join(root, dir, name);
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  return process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
}
const FFMPEG = findFfmpeg();

const wait = (page, ms) => page.waitForTimeout(ms);

async function clickButton(page, text) {
  const found = await page.evaluate((label) => {
    const button = [...document.querySelectorAll('button')]
      .find((item) => !item.disabled && (item.textContent ?? '').includes(label));
    if (!button) return false;
    button.click();
    return true;
  }, text);
  if (!found) throw new Error(`button not found: ${text}`);
}

async function domClick(page, selector) {
  const found = await page.locator(selector).first().evaluate((el) => {
    if (typeof el.click === 'function') el.click();
    else el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    return true;
  });
  if (!found) throw new Error(`element not found: ${selector}`);
}

async function setRange(page, selector, value) {
  await page.locator(selector).evaluate((input, next) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(input, String(next));
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, value);
}

/** Build the real 95-node skid workspace once and capture its persisted mirror. */
async function prepareWorkspace(browser, url) {
  const context = await browser.newContext({ viewport });
  await context.addInitScript(() => localStorage.clear());
  const page = await context.newPage();
  page.setDefaultTimeout(30000);
  await page.goto(`${url}/#/assets`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.asset-card');
  const catalogHasForbidden = await page.evaluate(async (badId) => {
    const response = await fetch('./library/catalog.json');
    const catalog = await response.json();
    return catalog.some((item) => item.assetId === badId);
  }, FORBIDDEN_ASSET);
  if (catalogHasForbidden) throw new Error('Studio catalog still ships the forbidden demo valve');
  await clickButton(page, 'Start blank');
  await page.waitForFunction(() => location.hash === '#/assembly');
  await page.evaluate(() => { location.hash = '#/assets'; });
  await page.waitForSelector(`[data-asset-id="${SKID}"]`);
  await page.evaluate((id) => document.querySelector(`[data-asset-id="${id}"]`).click(), SKID);
  await page.waitForSelector('.parts-filter .input');
  await clickButton(page, 'Add all');
  await page.waitForFunction(() => (window.__studio?.store.state.draft.nodes.length ?? 0) >= 95);
  const usedDemoValve = await page.evaluate((badId) => (window.__studio?.store.state.draft.nodes ?? [])
    .some((node) => node.sourceAssetId === badId || String(node.id).includes(badId)), FORBIDDEN_ASSET);
  if (usedDemoValve) throw new Error('prepared workspace contains the forbidden demo valve');
  await wait(page, 900); // allow the workspace mirror's trailing write to settle
  const stored = await page.evaluate((key) => localStorage.getItem(key), WORKSPACE_KEY);
  await context.close();
  if (!stored) throw new Error('workspace mirror was not persisted');
  const parsed = JSON.parse(stored);
  console.log('prepared workspace:', JSON.stringify({
    keys: Object.keys(parsed),
    documents: (parsed.documents ?? []).map((doc) => ({
      id: doc.id,
      nodes: (doc.draft?.nodes ?? doc.nodes ?? []).length,
    })),
    activeId: parsed.activeId,
  }));
  return stored;
}

/** Wait until the geometry is loaded and at least two frames have been drawn. */
async function openAssembly(page, url) {
  await page.goto(`${url}/#/assembly`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.stage canvas');
  await page.waitForFunction(() => (window.__studio?.store.state.draft.nodes.length ?? 0) >= 95);
  await page.evaluate(() => window.__studio?.viewport);
  await wait(page, 2600);
}

/**
 * Capture `total` frames while firing `steps` at their assigned frame numbers.
 * The poster is taken from `posterFrame` so it always matches a real frame.
 */
async function recordTimeline(page, clip, steps, posterFrame = 0) {
  const target = path.join(mediaDir, `${clip.name}.webm`);
  const encoder = spawn(FFMPEG, [
    '-y', '-f', 'image2pipe', '-vcodec', 'mjpeg', '-framerate', String(FPS),
    '-i', 'pipe:0', '-c:v', 'libvpx-vp9', '-crf', '34', '-b:v', '0',
    '-deadline', 'realtime', '-cpu-used', '6', '-pix_fmt', 'yuv420p', target,
  ], { stdio: ['pipe', 'ignore', 'pipe'] });
  let ffmpegLog = '';
  encoder.stderr.on('data', (chunk) => { ffmpegLog += String(chunk); });
  const finished = new Promise((resolve, reject) => {
    encoder.on('error', reject);
    encoder.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited ${code}: ${ffmpegLog.slice(-800)}`));
    });
  });

  const byFrame = new Map(steps.map((step) => [step.at, step.run]));
  let poster;
  try {
    for (let frame = 0; frame < clip.frames; frame += 1) {
      const run = byFrame.get(frame);
      if (run) await run();
      const jpeg = await page.screenshot({ type: 'jpeg', quality: 78 });
      if (frame === posterFrame) poster = jpeg;
      if (!encoder.stdin.write(jpeg)) await once(encoder.stdin, 'drain');
    }
    encoder.stdin.end();
    await finished;
  } catch (error) {
    encoder.stdin.destroy();
    encoder.kill();
    throw error;
  }
  if (poster) await writeFile(path.join(mediaDir, `${clip.name}.jpg`), poster);
  const info = await stat(target);
  return info.size;
}

const clips = [
  {
    name: 'assemble',
    title: '95-node industrial assembly',
    caption: '真实调压撬 CAD 资产的 95 节点（84 零件）装配为场景树，并可通过方位立方体切换视角。',
    frames: 108,
    steps: [
      { at: 16, run: async (page) => {
        const fold = page.locator('.tree-fold-all');
        if ((await fold.textContent())?.trim() === 'Expand') await domClick(page, '.tree-fold-all');
      } },
      { at: 42, run: (page) => domClick(page, '.view-cube [aria-label="top view"]') },
      { at: 66, run: (page) => domClick(page, '[aria-label="Isometric view"]') },
      { at: 72, run: (page) => domClick(page, '.view-cube [aria-label="right view"]') },
      { at: 94, run: (page) => domClick(page, '[aria-label="Isometric view"]') },
    ],
  },
  {
    name: 'explode',
    title: 'Section & explode',
    caption: '零件 / 模块两级爆炸与轴向剖切，数学由 core/presentation.ts 在 Viewer 与 Studio 间共享。',
    frames: 108,
    posterFrame: 106,
    steps: [
      { at: 10, run: (page) => domClick(page, '[aria-label="Explode (E)"]') },
      { at: 18, run: (page) => setRange(page, '.explode-offset', 0.45) },
      { at: 38, run: (page) => domClick(page, '[data-mode="modules"]') },
      { at: 42, run: (page) => setRange(page, '.explode-offset', 0.65) },
      { at: 62, run: (page) => clickButton(page, 'Collapse') },
      { at: 68, run: async (page) => {
        await domClick(page, '[aria-label="Explode (E)"]');
        await page.mouse.move(720, 450);
        await domClick(page, '[aria-label="Section (S)"]');
      } },
      { at: 74, run: (page) => domClick(page, '[data-axis="x"]') },
      { at: 80, run: async (page) => {
        await setRange(page, '.section-offset', -0.15);
        await page.mouse.move(720, 450);
      } },
    ],
  },
  {
    name: 'inspect',
    title: 'Select, isolate & collapse',
    caption: '点选零件查看检查器，一次隔离整组，左视图可收成 36 px 窄轨让出画布。',
    frames: 108,
    posterFrame: 66,
    steps: [
      { at: 10, run: async (page) => {
        const fold = page.locator('.tree-fold-all');
        if ((await fold.textContent())?.trim() === 'Expand') await domClick(page, '.tree-fold-all');
      } },
      { at: 18, run: (page) => page.locator('.tree-row[data-node-id]').nth(12).evaluate((el) => el.click()) },
      { at: 36, run: (page) => clickButton(page, 'Isolate (I)') },
      { at: 58, run: (page) => domClick(page, '[aria-label="Collapse the scene tree"]') },
      { at: 76, run: (page) => domClick(page, '.panel-collapse-expand') },
      { at: 88, run: (page) => clickButton(page, 'Show all') },
      { at: 96, run: (page) => domClick(page, '[aria-label="Isometric view"]') },
    ],
  },
  {
    name: 'publish',
    title: 'Preflight & export',
    caption: '发布预检校验节点、关节与绑定，导出唯一契约 Assembly_Definition.json。',
    frames: 96,
    posterFrame: 94,
    steps: [
      { at: 10, run: (page) => page.locator('.publish-verdict').evaluate((el) => el.scrollIntoView({ block: 'center' })) },
      { at: 42, run: (page) => clickButton(page, 'Export JSON') },
    ],
  },
  {
    name: 'mario',
    title: 'Mario design-time assistant',
    caption: 'Mario 在浏览器内基于当前工作区回答预检与资产统计，并可跳转到对应面板；全程本地、无设备通道。',
    frames: 144,
    posterFrame: 44,
    steps: [
      { at: 6, run: (page) => domClick(page, '[aria-label="Open Mario, the design-time assistant"]') },
      { at: 24, run: (page) => clickButton(page, 'Check assembly') },
      { at: 50, run: async (page) => {
        await page.locator('.mario-input').fill('go to assets');
        await page.locator('.mario-send').click();
      } },
      { at: 82, run: async (page) => {
        await page.evaluate(() => { location.hash = '#/assembly'; });
        await page.waitForSelector('.stage canvas');
        await domClick(page, '[aria-label="Open Mario, the design-time assistant"]');
      } },
      { at: 106, run: async (page) => {
        await page.locator('.mario-input').fill('what can you do?');
        await page.locator('.mario-send').click();
      } },
    ],
  },
];

async function main() {
  await mkdir(mediaDir, { recursive: true });
  if (!require('node:fs').existsSync(FFMPEG)) throw new Error(`ffmpeg not found: ${FFMPEG}`);

  const viteEntry = require.resolve('vite', { paths: [path.join(repo, 'apps/studio')] });
  const { preview: createPreview } = await import(
    new URL(`file:///${viteEntry.replace(/index\.cjs$/, 'dist/node/index.js')}`).href
  );
  const preview = await createPreview({
    root: path.join(repo, 'apps/studio'),
    cacheDir: path.join(os.tmpdir(), `twinkit-tour-${process.pid}`),
    preview: { host: '127.0.0.1', port: 0, strictPort: false },
  });
  const address = preview.httpServer.address();
  const url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;

  const browser = await launchBrowser();
  const manifest = [];
  try {
    const workspace = await prepareWorkspace(browser, url);
    for (const clip of clips) {
      const context = await browser.newContext({ viewport, deviceScaleFactor: 1, acceptDownloads: true });
      await context.addInitScript(([key, value]) => {
        localStorage.clear();
        localStorage.setItem(key, value);
        localStorage.removeItem('twinkit.studio.treeCollapsed.v1');
        // A stable placeholder keeps the registry field out of random-port noise.
        localStorage.setItem('twinkit.studio.registry.v1', JSON.stringify({ url: 'https://registry.example.com/api/registry' }));
      }, [WORKSPACE_KEY, workspace]);
      const page = await context.newPage();
      page.setDefaultTimeout(30000);
      const errors = [];
      page.on('pageerror', (error) => errors.push(String(error)));
      await openAssembly(page, url);
      const steps = clip.steps.map((step) => ({ at: step.at, run: () => step.run(page) }));
      const bytes = await recordTimeline(page, clip, steps, clip.posterFrame ?? 0);
      manifest.push({
        name: clip.name,
        title: clip.title,
        caption: clip.caption,
        video: `${clip.name}.webm`,
        poster: `${clip.name}.jpg`,
        frames: clip.frames,
        fps: FPS,
        bytes,
        errors,
      });
      console.log(`${clip.name}: ${(bytes / 1024 / 1024).toFixed(2)} MB (${clip.frames / FPS}s), errors=${errors.length}`);
      if (errors.length) throw new Error(`${clip.name} page errors: ${errors.join('; ')}`);
      await context.close();
    }
  } finally {
    await browser.close();
    await preview.close();
  }

  await writeFile(path.join(mediaDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
}

await main();
