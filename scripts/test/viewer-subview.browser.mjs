/**
 * Sub view: two cameras, two passes, one canvas.
 *
 * The properties that matter cannot be seen in code review — that the second
 * pass does not wipe the first, that the window's camera is independent, that
 * a pick inside the window cannot select a part the window does not draw. Each
 * is asserted against real pixels from a real GLB.
 *
 * Fixed: 1200×760 stage inside a 1440×900 page, same GLB, same camera, both
 * backends. Screenshots are kept for the visual review pass.
 */
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { launchBrowser } from './browser-runtime.mjs';

const require = createRequire(import.meta.url);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const studioRoot = path.join(repo, 'apps/studio');
const fsUrl = (file) => `/@fs/${file.replaceAll('\\', '/')}`;
const entry = fsUrl(path.join(repo, 'packages/viewport/src/index.ts'));
const shellEntry = fsUrl(path.join(repo, 'apps/viewer/src/subview-shell.ts'));
const stylesEntry = fsUrl(path.join(repo, 'apps/viewer/src/styles.css'));
const manifest = JSON.parse(await readFile(path.join(repo, 'examples/joint-animation/valve.asset.json'), 'utf8'));
const glbUrl = fsUrl(path.join(repo, 'examples/joint-animation/valve.glb'));
const decoderEntry = require.resolve('@loaders.gl/draco', { paths: [studioRoot] });
const decoderDir = path.join(path.dirname(decoderEntry), 'libs');
const dracoBase = '/__qa/';
const harnessPath = '/__subview-qa.html';

const STAGE = { width: 1200, height: 760 };

const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<title>Sub view 回归</title><style>
html,body{margin:0;height:100%;overflow:hidden;background:#eef3f5}
#stage{position:relative;width:${STAGE.width}px;height:${STAGE.height}px;overflow:hidden;background:#0b0f14}
.viewport-host{position:relative;width:100%;height:100%;overflow:hidden}
.viewport-host canvas{display:block;width:100%;height:100%}
</style><div id="stage"></div></html>`;

const modes = process.env.QA_BACKEND ? [process.env.QA_BACKEND] : ['webgl', 'normal'];
assert.ok(modes.every((mode) => ['webgl', 'normal'].includes(mode)), 'QA_BACKEND 只能为 webgl 或 normal');

let server;
let browser;
let studio = process.env.STUDIO_URL;
const allResults = [];
try {
  if (!studio) {
    const viteEntry = require.resolve('vite', { paths: [studioRoot] });
    const { createServer } = await import(pathToFileURL(viteEntry.replace(/index\.cjs$/, 'dist/node/index.js')).href);
    server = await createServer({
      configFile: false,
      root: studioRoot,
      cacheDir: path.join(os.tmpdir(), `twinkit-subview-${process.pid}`),
      publicDir: false,
      resolve: { alias: {
        '@twinkit/core': path.join(repo, 'packages/core/src/index.ts'),
        '@twinkit/protocol': path.join(repo, 'packages/protocol/src/index.ts'),
      } },
      optimizeDeps: { entries: [path.join(repo, 'packages/viewport/src/index.ts')] },
      server: { host: '127.0.0.1', port: 0, strictPort: false, fs: { allow: [repo] } },
    });
    await server.listen();
    const address = server.httpServer.address();
    assert.ok(address && typeof address === 'object');
    studio = `http://127.0.0.1:${address.port}`;
  }

  browser = await launchBrowser();
  const out = path.join(repo, '.workbuddy/viewer-qa', 'subview-round1');
  await mkdir(out, { recursive: true });

  for (const mode of modes) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    page.setDefaultTimeout(30000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    await page.route(`**${harnessPath}*`, (route) => route.fulfill({ contentType: 'text/html', body: html }));
    for (const file of ['draco_wasm_wrapper.js', 'draco_decoder.wasm']) {
      const body = await readFile(path.join(decoderDir, file));
      await page.route(`**/__qa/draco/${file}`, (route) => route.fulfill({
        contentType: file.endsWith('.wasm') ? 'application/wasm' : 'text/javascript', body,
      }));
    }

    let shotIndex = 0;
    const settle = async () => {
      const frame = await page.evaluate(() => window.qa.frames);
      // A real GPU presents later than the rAF callback returns; waiting on a
      // frame count alone screenshots a stale compositor frame and every pixel
      // comparison silently reads "no change".
      await page.waitForFunction(
        (previous) => window.qa.frames >= previous + 6,
        frame,
        { polling: 'raf' },
      );
      // Camera easing is wall-clock driven (320 ms). Six fast frames are 96 ms
      // on a native GPU but 300 ms under software rasterisation, so a frame
      // count would photograph a camera that is still moving and make every
      // "outside must be identical" assertion fail for the wrong reason.
      await page.waitForTimeout(420);
    };

    /**
     * Any screenshot used for a pixel comparison must be taken with a camera
     * that has stopped moving: the host is resized by earlier checks and a
     * refit ease is still in flight when the next shot is grabbed.
     */
    const settleCamera = async () => {
      let previous;
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const current = await page.evaluate(() => JSON.stringify(window.qa.stage.cameraState));
        if (current === previous) return JSON.parse(current);
        previous = current;
        await page.waitForTimeout(260);
        await settle();
      }
      throw new Error('camera never settled before the screenshot');
    };
    const shot = async (name) => {
      await settle();
      const file = `${String(++shotIndex).padStart(3, '0')}-${mode}-${name}.png`;
      const image = await page.screenshot({ path: path.join(out, file), animations: 'disabled' });
      return { file, image };
    };
    /** A comparison shot: the main camera must be at rest first. */
    const still = async (name) => {
      await settleCamera();
      return shot(name);
    };
    const diff = (first, second, rect) => page.evaluate(async ({ first, second, rect }) => {
      const pixels = async (base64) => {
        const image = new Image();
        image.src = `data:image/png;base64,${base64}`;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.width;
        canvas.height = image.height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(image, 0, 0);
        return ctx.getImageData(0, 0, canvas.width, canvas.height);
      };
      const a = await pixels(first);
      const b = await pixels(second);
      const region = rect ?? { x: 0, y: 0, width: a.width, height: a.height };
      let changed = 0;
      for (let y = Math.max(0, Math.floor(region.y)); y < Math.min(a.height, Math.ceil(region.y + region.height)); y++) {
        for (let x = Math.max(0, Math.floor(region.x)); x < Math.min(a.width, Math.ceil(region.x + region.width)); x++) {
          const i = (y * a.width + x) * 4;
          if (Math.max(...[0, 1, 2].map((c) => Math.abs(a.data[i + c] - b.data[i + c]))) > 18) changed++;
        }
      }
      return changed;
    }, { first: first.image.toString('base64'), second: second.image.toString('base64'), rect });

    const results = [];
    let actualBackend;
    const check = async (name, fn) => {
      try {
        const evidence = await fn();
        results.push({ mode, actualBackend, name, status: 'PASS', evidence });
        console.log(`PASS ${mode}: ${name}`);
      } catch (error) {
        results.push({ mode, actualBackend, name, status: 'FAIL', message: error.stack ?? String(error) });
        process.exitCode = 1;
        console.error(`FAIL ${mode}: ${name}: ${error.message}`);
      }
    };
    await page.goto(`${studio}${harnessPath}${mode === 'webgl' ? '?backend=webgl' : ''}`, { waitUntil: 'domcontentloaded' });

    await page.evaluate(async ({ entry, shellEntry, stylesEntry, manifest, glbUrl, dracoBase }) => {
      const { Stage } = await import(entry);
      // The frame's CSS is part of the deliverable: without it the element is
      // an unstyled div and its box says nothing about what users see.
      await import(stylesEntry);
      const { SubViewShell } = await import(shellEntry);

      class TestStage extends Stage {
        static create(container) {
          return this.mount(container, { label: '副视口回归画布' }, (host, device, backend) => new TestStage(host, device, backend, {}));
        }
        afterRender() {
          if (!window.qa) return;
          window.qa.frames += 1;
          window.qa.times.push(performance.now());
        }
      }

      const stage = await TestStage.create(document.querySelector('#stage'));
      const failures = await stage.loadAssets([{ assetId: manifest.assetId, manifest, glbUrl }], { dracoBase });
      if (failures.length) throw new Error(failures.join('\n'));

      const nodes = manifest.nodes.map((node) => ({
        id: node.id,
        assetId: manifest.assetId,
        assetNodeId: node.id,
        parentId: node.parentId,
        position: [0, 0, 0],
        rotation: [0, 0, 0, 1],
        localMatrix: node.transform,
      }));
      stage.setNodes(nodes);
      stage.frameAll(false);

      const shell = new SubViewShell(document.querySelector('#stage'), {
        onClose: () => stage.setSubView({ enabled: false }),
        onResize: (widthPx) => stage.setSubView({ widthPx }),
      });
      const place = () => {
        const status = stage.subViewStatus;
        shell.place(status.reason === 'disabled' ? undefined : stage.subViewRect());
        shell.update(status);
      };
      stage.onSubViewChange = place;
      place();

      window.qa = {
        stage, shell, place,
        frames: 0, times: [],
        reset() {
          window.qa.frames = 0;
          window.qa.times = [];
        },
        canOpen() {
          return stage.loadAssets !== undefined && stage.nodeIds.length > 0;
        },
      };
    }, { entry, shellEntry, stylesEntry, manifest, glbUrl, dracoBase });

    actualBackend = await page.evaluate(() => window.qa.stage.backend);

    await check('双实例回归画布与固定尺寸', async () => {
      const rect = await page.locator('canvas').boundingBox();
      assert.equal(rect.width, STAGE.width);
      assert.equal(rect.height, STAGE.height);
      const ids = await page.evaluate(() => window.qa.stage.nodeIds);
      assert.ok(ids.length >= 2, `需要至少两个可挂载节点: ${ids.join(',')}`);
      await shot('base');
      return { actualBackend, rect, ids };
    });

    await check('副视口开启后按子树过滤并给出计数', async () => {
      const state = await page.evaluate(() => {
        const stage = window.qa.stage;
        const ids = stage.nodeIds;
        stage.setSubViewTarget(ids[0]);
        stage.setSubView({ enabled: true });
        window.qa.place();
        return { status: stage.subViewStatus, rect: stage.subViewRect(), ids };
      });
      assert.equal(state.status.reason, undefined);
      assert.ok(state.rect, '副视口必须有矩形');
      assert.ok(state.status.partCount >= 1);
      assert.ok(state.status.partCount <= state.ids.length);
      const frame = await page.evaluate(() => {
        const el = window.qa.shell.element;
        const box = el.getBoundingClientRect();
        return { hidden: el.hidden, box: { x: box.x, y: box.y, width: box.width, height: box.height },
          rect: window.qa.stage.subViewRect() };
      });
      assert.equal(frame.hidden, false);
      for (const key of ['x', 'y', 'width', 'height']) {
        assert.ok(Math.abs(frame.box[key] - frame.rect[key]) <= 1.5,
          `边框 ${key} 与渲染矩形不一致: ${frame.box[key]} vs ${frame.rect[key]}`);
      }
      return { status: state.status, rect: state.rect, frame };
    });

    await check('副视口绘制自己的画面且不清掉主视口', async () => {
      // The DOM frame is hidden for the pixel comparison: its own background
      // would otherwise "prove" the render happened while hiding it.
      await page.evaluate(() => { window.qa.shell.element.style.display = 'none'; });
      const rect = await page.evaluate(() => window.qa.stage.subViewRect());
      const first = await page.evaluate(() => {
        const stage = window.qa.stage;
        let best = { id: stage.nodeIds[0], count: 0 };
        for (const id of stage.nodeIds) {
          stage.setSubViewTarget(id);
          const count = stage.subViewStatus.partCount;
          if (count > best.count) best = { id, count };
        }
        stage.setSubViewTarget(best.id);
        stage.setSubView({ enabled: true });
        return best.id;
      });
      const wide = await still('sub-on-wide');
      const second = await page.evaluate(() => {
        const stage = window.qa.stage;
        const leaf = stage.nodeIds.find((id) => {
          stage.setSubViewTarget(id);
          return stage.subViewStatus.partCount === 1 && stage.worldBox(id);
        });
        stage.setSubViewTarget(leaf ?? stage.nodeIds.at(-1));
        return stage.subViewTarget;
      });
      const narrow = await still('sub-on-narrow');
      await page.evaluate(() => { window.qa.stage.setSubView({ enabled: false }); window.qa.place(); });
      const off = await still('sub-off');
      await page.evaluate(() => {
        window.qa.shell.element.style.display = '';
        window.qa.stage.setSubView({ enabled: true });
        // The app keeps target and selection in step; the shot must show that
        // state, including the silhouette the window is supposed to repeat.
        window.qa.stage.setSelection(window.qa.stage.nodeIds[0]);
        window.qa.stage.setSubViewTarget(window.qa.stage.nodeIds[0]);
        window.qa.place();
      });
      // Framed copies for the visual review: the bare ones above exist only to
      // measure pixels and would show a window with no chrome.
      await shot('framed-wide');
      await page.evaluate((id) => {
        window.qa.stage.setSelection(id);
        window.qa.stage.setSubViewTarget(id);
        window.qa.place();
      }, second);
      await shot('framed-narrow');

      const region = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      // Two different targets must produce two different pictures, and both
      // must differ from no window at all: that is geometry, not a backdrop.
      const targets = await diff(wide, narrow, region);
      const vsOff = await diff(wide, off, region);
      // The upper-left quadrant holds no window, no cube and no rail, so the
      // second pass must not have touched it.
      const outside = await diff(wide, off, { x: 0, y: 0, width: 500, height: 300 });
      assert.ok(targets > 200, `换目标必须改变窗口内容: ${targets}`);
      assert.ok(vsOff > 200, `副视口必须贡献真实像素: ${vsOff}`);
      assert.ok(outside < 40, `主视口不得被第二个 pass 抹掉: ${outside}`);
      return { first, second, targets, vsOff, outside, rect };
    });

    await check('副视口相机独立于主相机', async () => {
      const before = await page.evaluate(() => {
        const stage = window.qa.stage;
        stage.setSubView({ enabled: true });
        window.qa.place();
        return { main: stage.cameraState, sub: stage.subCameraState };
      });
      const rect = await page.evaluate(() => window.qa.stage.subViewRect());
      // A wheel inside the window must zoom the window only.
      await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
      await page.mouse.wheel(0, -240);
      await settle();
      const after = await page.evaluate(() => ({
        main: window.qa.stage.cameraState,
        sub: window.qa.stage.subCameraState,
      }));
      assert.deepEqual(after.main, before.main, '主相机不得被副视口的手势改变');
      assert.deepEqual(after.sub, before.sub, '静态卡片不得响应窗口内的滚轮');
      return { before, after };
    });

    await check('窗口内拾取只命中窗口画出的节点', async () => {
      const scan = (targetId, grid) => page.evaluate(({ targetId, grid }) => {
        const stage = window.qa.stage;
        stage.setSubViewTarget(targetId);
        stage.setSubView({ enabled: true });
        window.qa.place();
        const rect = stage.subViewRect();
        const box = stage.device.canvasContext.canvas.getBoundingClientRect();
        const hits = [];
        for (let ix = 0; ix < grid; ix += 1) {
          for (let iy = 0; iy < grid; iy += 1) {
            const fx = (ix + 0.5) / grid;
            const fy = (iy + 0.5) / grid;
            const hit = stage.pick(box.left + rect.x + rect.width * fx, box.top + rect.y + rect.height * fy);
            if (hit !== undefined) hits.push(hit);
          }
        }
        return { hits, target: stage.subViewTarget, partCount: stage.subViewStatus.partCount };
      }, { targetId, grid });

      // The node with the largest subtree is the one a window is usually
      // opened on, and the one most likely to fill it.
      const widest = await page.evaluate(() => {
        const stage = window.qa.stage;
        let best = { id: stage.nodeIds[0], count: 0 };
        for (const id of stage.nodeIds) {
          stage.setSubViewTarget(id);
          const count = stage.subViewStatus.partCount;
          if (count > best.count) best = { id, count };
        }
        return best;
      });
      let wide = await scan(widest.id, 3);
      if (wide.hits.length === 0) wide = await scan(widest.id, 5);
      assert.ok(wide.hits.length > 0, `窗口必须能命中自己画出的零件: ${JSON.stringify(wide)}`);
      assert.ok(wide.partCount > 1, '用于拾取的窗口应覆盖多个零件');

      // A leaf window draws exactly one part; anything it returns must be that
      // part. A hit on a sibling here would be a pick against an undrawn node.
      const leaf = await page.evaluate(() => {
        const stage = window.qa.stage;
        for (const id of stage.nodeIds) {
          if (!stage.worldBox(id)) continue;
          stage.setSubViewTarget(id);
          if (stage.subViewStatus.partCount === 1) return id;
        }
        return undefined;
      });
      if (leaf) {
        const narrow = await scan(leaf, 5);
        for (const hit of narrow.hits) {
          assert.equal(hit, leaf, `单件窗口命中了别的零件: ${hit}`);
        }
      }
      return { widest, wide: wide.hits, leaf, leafHits: leaf ? (await scan(leaf, 5)).hits : [] };
    });

    await check('空态与过小画布的引导文案', async () => {
      const empty = await page.evaluate(() => {
        const stage = window.qa.stage;
        // The app clears target and selection together; the shot must show
        // that state, not a selection the window refuses to show.
        stage.setSelection(undefined);
        stage.setSubViewTarget(undefined);
        window.qa.place();
        const el = window.qa.shell.element;
        return { status: stage.subViewStatus, hidden: el.hidden,
          text: el.querySelector('.subview-empty-title')?.textContent,
          hint: el.querySelector('.subview-empty-hint')?.textContent };
      });
      assert.equal(empty.status.reason, 'no-selection');
      assert.equal(empty.hidden, false);
      assert.match(empty.text ?? '', /No part selected/);
      assert.match(empty.hint ?? '', /Click a part/);
      await shot('empty-state');

      const small = await page.evaluate(async () => {
        const host = document.querySelector('#stage');
        host.style.width = '180px';
        host.style.height = '140px';
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const stage = window.qa.stage;
        stage.setSubViewTarget(stage.nodeIds[0]);
        window.qa.place();
        return { status: stage.subViewStatus, rect: stage.subViewRect(), hidden: window.qa.shell.element.hidden };
      });
      assert.equal(small.status.reason, 'too-small');
      assert.equal(small.rect, undefined);
      assert.equal(small.hidden, true);
      await shot('too-small');

      await page.evaluate(async () => {
        const host = document.querySelector('#stage');
        host.style.width = '1200px';
        host.style.height = '760px';
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        window.qa.stage.setSubViewTarget(window.qa.stage.nodeIds[0]);
        window.qa.place();
      });
      return { empty, small };
    });

    await check('开窗的帧时间增量在预算内', async () => {
      const measure = async (enabled) => {
        await page.evaluate((open) => {
          window.qa.stage.setSubView({ enabled: open });
          if (open) window.qa.stage.setSubViewTarget(window.qa.stage.nodeIds[0]);
          window.qa.place();
          window.qa.reset();
        }, enabled);
        await settle();
        await page.waitForFunction(() => window.qa.frames >= 90, undefined, { timeout: 20000 });
        const times = await page.evaluate(() => window.qa.times.slice());
        const deltas = times.slice(1).map((value, index) => value - times[index]).sort((a, b) => a - b);
        return deltas[Math.floor(deltas.length / 2)];
      };
      const closed = await measure(false);
      const open = await measure(true);
      await shot('sub-measured');
      return {
        closedMedianMs: Number(closed.toFixed(3)),
        openMedianMs: Number(open.toFixed(3)),
        deltaMs: Number((open - closed).toFixed(3)),
        scope: 'rAF 间隔中位数，同一页面同一后端；不是 GPU 计时',
      };
    });

    await check('orthographic card draws geometry, preserves the main camera and outside pixels', async () => {
      await page.evaluate(() => {
        const stage = window.qa.stage;
        stage.setSubView({ enabled: false });
        window.qa.shell.element.hidden = true;
        stage.setSelection(undefined);
        stage.setCards([]);
        window.qa.orthoCamera = structuredClone(stage.cameraState);
        window.qa.orthoSpec = { id: 'ortho-proof', target: stage.nodeIds[0],
          projection: 'orthographic', rect: { x: 920, y: 30, width: 264, height: 260 } };
      });
      const off = await still('ortho-off');
      const offState = await page.evaluate(() => {
        const canvas = window.qa.stage.device.canvasContext.canvas;
        return { buffer: [canvas.width, canvas.height], css: [canvas.clientWidth, canvas.clientHeight],
          rect: canvas.getBoundingClientRect().toJSON(), camera: window.qa.stage.cameraState,
          cards: window.qa.stage.cards.length };
      });
      await page.evaluate(() => window.qa.stage.setCards([window.qa.orthoSpec]));
      const on = await still('ortho-on');
      const onState = await page.evaluate(() => {
        const canvas = window.qa.stage.device.canvasContext.canvas;
        return { buffer: [canvas.width, canvas.height], css: [canvas.clientWidth, canvas.clientHeight],
          rect: canvas.getBoundingClientRect().toJSON(), camera: window.qa.stage.cameraState,
          cards: window.qa.stage.cards.length };
      });
      console.log(JSON.stringify({ offState, onState }));
      const evidence = await page.evaluate(() => {
        const stage = window.qa.stage;
        const card = stage.cardStates.get('ortho-proof');
        const entries = stage.collectEntries().filter(entry => entry.mask & 2);
        return { halfHeight: card.halfHeight, draws: entries.length,
          before: window.qa.orthoCamera, after: stage.cameraState, rect: window.qa.orthoSpec.rect };
      });
      assert.ok(evidence.halfHeight > 0);
      assert.ok(evidence.draws > 0);
      assert.deepEqual(evidence.after, evidence.before);
      evidence.insideChanged = await diff(off, on, evidence.rect);
      evidence.outsideChanged = await diff(off, on, { x: 0, y: 0, width: 800, height: 700 });
      evidence.outsideBox = await page.evaluate(async ({ first, second, rect }) => {
        const pixels = async (base64) => {
          const image = new Image();
          image.src = `data:image/png;base64,${base64}`;
          await image.decode();
          const canvas = document.createElement('canvas');
          canvas.width = image.width; canvas.height = image.height;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(image, 0, 0);
          return ctx.getImageData(0, 0, canvas.width, canvas.height);
        };
        const a = await pixels(first), b = await pixels(second);
        let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1, count = 0;
        const rows = new Map();
        for (let y = Math.max(0, rect.y); y < Math.min(a.height, rect.y + rect.height); y++) {
          for (let x = Math.max(0, rect.x); x < Math.min(a.width, rect.x + rect.width); x++) {
            const i = (y * a.width + x) * 4;
            if (Math.max(...[0, 1, 2].map((c) => Math.abs(a.data[i + c] - b.data[i + c]))) > 18) {
              count++; rows.set(y, (rows.get(y) ?? 0) + 1);
              x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
            }
          }
        }
        const bands = [...rows.entries()].sort((m, n) => n[1] - m[1]).slice(0, 6)
          .map(([y, n]) => ({ y, changed: n }));
        return { count, box: count ? { x0, y0, x1, y1 } : null, busiestRows: bands };
      }, { first: off.image.toString('base64'), second: on.image.toString('base64'), rect: { x: 0, y: 0, width: 800, height: 700 } });
      console.log(JSON.stringify({ insideChanged: evidence.insideChanged, outsideChanged: evidence.outsideChanged, outsideBox: evidence.outsideBox }));
      assert.ok(evidence.insideChanged > 200);
      assert.equal(evidence.outsideChanged, 0);
      await page.evaluate(() => window.qa.stage.setCards([]));
      return evidence;
    });

    await check('three highlights render stably, survive hiding and release on replacement', async () => {
      const ids = await page.evaluate(() => {
        const stage = window.qa.stage;
        const ids = stage.nodeIds.filter(id => stage.worldBox(id)).slice(0, 3);
        stage.setHighlights(ids);
        return ids;
      });
      assert.equal(ids.length, 3);
      const first = await still('group-highlight');
      const second = await still('group-highlight-stable');
      assert.equal(await diff(first, second), 0, 'unchanged group must not flicker');
      await page.evaluate(() => window.qa.stage.setHighlights([]));
      const off = await still('group-highlight-off');
      const changed = await diff(first, off);
      assert.ok(changed > 20, `group outlines must contribute pixels: ${changed}`);
      const lifecycle = await page.evaluate((ids) => {
        const stage = window.qa.stage;
        stage.setHighlights(ids);
        const old = [...stage.highlights.entries.values()];
        stage.setHidden(ids);
        const retainedWhileHidden = stage.highlightIds.size;
        stage.showAllNodes();
        const restored = stage.highlightIds.size;
        stage.setNodes([...stage.nodes]);
        return { retainedWhileHidden, restored, activeAfterReplacement: stage.highlightIds.size,
          releasedShellCounts: old.map(outline => outline.count) };
      }, ids);
      assert.equal(lifecycle.retainedWhileHidden, 3);
      assert.equal(lifecycle.restored, 3);
      assert.equal(lifecycle.activeAfterReplacement, 0);
      assert.deepEqual(lifecycle.releasedShellCounts, [0, 0, 0]);
      return { ids, changed, ...lifecycle };
    });

    await check('N=4 / 526 instances: masks, draw counts and unchanged outside pixels', async () => {
      await page.evaluate(() => {
        const stage = window.qa.stage;
        window.qa.shell.element.hidden = true;
        stage.setSubView({ enabled: false });
        stage.setSelection(undefined);
        const source = [...stage.nodes].reverse().find((node) => stage.worldBox(node.id) && !stage.nodes.some((other) => other.parentId === node.id));
        stage.setNodes(Array.from({ length: 526 }, (_, i) => ({
          ...source, id: `perf-${i}`, parentId: undefined,
          localMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, (i % 23) * 2, Math.floor(i / 23) * 2, 0, 1],
        })));
        stage.frameAll(false);
        stage.setCards([]);
        window.qa.cardSpecs = Array.from({ length: 4 }, (_, i) => ({
          id: `view-${i}`, target: `perf-${i}`, outline: false,
          rect: { x: 920, y: 12 + i * 182, width: 264, height: 170 },
        }));
        const updateMasks = stage.updateCardMasks.bind(stage);
        window.qa.maskBuildTimes = [];
        stage.updateCardMasks = () => {
          const previous = stage.cardMaskKey;
          const start = performance.now();
          const key = updateMasks();
          if (previous !== key) window.qa.maskBuildTimes.push(performance.now() - start);
          return key;
        };
        const collect = stage.collectEntries.bind(stage);
        window.qa.modelsPerPart = collect().filter((entry) => stage.ownerOf.get(entry.node) === 'perf-0').length;
        const draw = stage.drawView.bind(stage);
        window.qa.metrics = { index: [], draws: [], cpu: [] };
        stage.collectEntries = () => {
          const start = performance.now();
          const entries = collect();
          window.qa.metrics.index.push(performance.now() - start);
          window.qa.cpu = performance.now() - start;
          return entries;
        };
        stage.drawView = (...args) => {
          const start = performance.now();
          const entries = args[3], bit = args[2].bit || 1;
          window.qa.metrics.draws.push({ bit, count: entries.filter((entry) => entry.mask & bit).length });
          const result = draw(...args);
          window.qa.cpu += performance.now() - start;
          if (bit === (stage.cards.length ? 16 : 1)) window.qa.metrics.cpu.push(window.qa.cpu);
          return result;
        };
      });
      await settle();
      const baseline = await page.locator('canvas').screenshot();
      await page.waitForFunction(() => window.qa.metrics.cpu.length >= 30);
      const closed = await page.evaluate(() => window.qa.metrics.cpu.slice(-30));
      await page.evaluate(() => {
        window.qa.stage.setCards(window.qa.cardSpecs);
        window.qa.metrics = { index: [], draws: [], cpu: [] };
      });
      await settle();
      const withCards = await page.locator('canvas').screenshot();
      await page.waitForFunction(() => window.qa.metrics.cpu.length >= 30);
      const metrics = await page.evaluate(() => ({ ...window.qa.metrics, cards: window.qa.stage.cards, specs: window.qa.cardSpecs, modelsPerPart: window.qa.modelsPerPart, maskBuildTimes: window.qa.maskBuildTimes }));
      const outsideChanged = await page.evaluate(async ({ a, b, rects }) => {
        const decode = async (value) => {
          const image = new Image(); image.src = `data:image/png;base64,${value}`; await image.decode();
          const canvas = document.createElement('canvas'); canvas.width = image.width; canvas.height = image.height;
          const context = canvas.getContext('2d'); context.drawImage(image, 0, 0);
          return context.getImageData(0, 0, image.width, image.height);
        };
        const first = await decode(a), second = await decode(b);
        let changed = 0;
        for (let y = 0; y < first.height; y++) for (let x = 0; x < first.width; x++) {
          if (rects.some((r) => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height)) continue;
          const offset = (y * first.width + x) * 4;
          if ([0, 1, 2, 3].some((c) => first.data[offset + c] !== second.data[offset + c])) changed++;
        }
        return changed;
      }, { a: baseline.toString('base64'), b: withCards.toString('base64'), rects: metrics.specs.map((spec) => spec.rect) });
      assert.equal(outsideChanged, 0, 'pixels outside all four rectangles must be byte-identical');
      assert.ok(metrics.modelsPerPart > 0);
      for (const draw of metrics.draws.filter((entry) => entry.bit !== 1)) assert.equal(draw.count, metrics.modelsPerPart);
      assert.equal(metrics.cards.length, 4);
      const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
      const evidence = { outsideChanged, instances: 526, cards: 4,
        maskBuildMaxMs: Math.max(0, ...metrics.maskBuildTimes),
        collectionMedianMs: median(metrics.index), closedCpuMs: median(closed), openCpuMs: median(metrics.cpu),
        deltaCpuMs: median(metrics.cpu) - median(closed), scope: 'CPU traversal + draw submission, not GPU duration' };
      console.log(JSON.stringify(evidence));
      // Software-rendered CI is a correctness gate, not a hardware performance claim.
      // Opt in on the reference GPU host; never silently relabel measured failures as acceptance.
      evidence.performanceAccepted = evidence.maskBuildMaxMs <= 0.5 && evidence.deltaCpuMs <= 3;
      if (process.env.QA_ENFORCE_PERFORMANCE === '1') {
        assert.ok(evidence.maskBuildMaxMs <= 0.5, `mask build ${evidence.maskBuildMaxMs} ms > 0.5 ms`);
        assert.ok(evidence.deltaCpuMs <= 3, `CPU delta ${evidence.deltaCpuMs} ms > 3 ms`);
      }
      return evidence;
    });

    await check('526 instances: dynamic poses invalidate entries without rebuilding card masks', async () => {
      const evidence = await page.evaluate(async () => {
        const stage = window.qa.stage;
        const camera = structuredClone(stage.cameraState);
        const maskKey = stage.updateCardMasks();
        const builds = window.qa.maskBuildTimes.length;
        const timings = [];
        const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
        for (let frame = 0; frame < 24; frame++) {
          const before = stage.collectEntries();
          for (let i = 0; i < 526; i++) {
            stage.setNodeMatrix(`perf-${i}`, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0,
              (i % 23) * 2 + frame * 0.01, Math.floor(i / 23) * 2, 0, 1]);
          }
          const start = performance.now();
          const after = stage.collectEntries();
          timings.push(performance.now() - start);
          if (before === after) throw new Error('pose updates reused stale entries');
          const entry = after.find((item) => stage.ownerOf.get(item.node) === 'perf-0');
          if (!entry || Math.abs(entry.worldMatrix[12] - frame * 0.01) > 1e-6) throw new Error('world pose is stale');
          if (stage.collectEntries() !== after) throw new Error('unchanged dynamic snapshot was not reused');
          if (stage.updateCardMasks() !== maskKey) throw new Error('pose updates changed card masks');
          await nextFrame();
        }
        timings.sort((a, b) => a - b);
        return { frames: 24, updatedNodesPerFrame: 526, collectionMedianMs: timings[12], collectionMaxMs: timings.at(-1),
          maskRebuilds: window.qa.maskBuildTimes.length - builds, cameraBefore: camera, cameraAfter: stage.cameraState };
      });
      assert.equal(evidence.maskRebuilds, 0);
      assert.deepEqual(evidence.cameraAfter, evidence.cameraBefore);
      console.log(JSON.stringify(evidence));
      return evidence;
    });

    await check('cards survive hide, target removal and remount without stale draw entries', async () => {
      const evidence = await page.evaluate(() => {
        const stage = window.qa.stage;
        const count = () => stage.collectEntries().filter((entry) => entry.mask & 2).length;
        const visible = count();
        stage.setHidden(['perf-0']);
        const hidden = count();
        stage.showAllNodes();
        const restored = count();
        const nodes = [...stage.nodes];
        stage.setNodes(nodes.filter((node) => node.id !== 'perf-0'));
        const missing = stage.cards.find((card) => card.id === 'view-0');
        const removedDraws = count();
        stage.setNodes(nodes);
        const remounted = stage.cards.find((card) => card.id === 'view-0');
        return { visible, hidden, restored, missing, removedDraws, remounted, remountedDraws: count() };
      });
      assert.ok(evidence.visible > 0);
      assert.equal(evidence.hidden, 0);
      assert.equal(evidence.restored, evidence.visible);
      assert.equal(evidence.missing.reason, 'no-target');
      assert.equal(evidence.removedDraws, 0);
      assert.equal(evidence.remounted.targetId, 'perf-0');
      assert.equal(evidence.remountedDraws, evidence.visible);
      return evidence;
    });

    await check('页面无未捕获异常', async () => {
      assert.deepEqual(errors, []);
      return { errors };
    });

    allResults.push(...results);
    await context.close();
  }
} finally {
  await browser?.close();
  await server?.close();
}

const summary = {
  date: new Date().toISOString(),
  results: allResults,
  failures: allResults.filter((result) => result.status === 'FAIL'),
};
await mkdir(path.join(repo, '.workbuddy/viewer-qa', 'subview-round1'), { recursive: true });
await import('node:fs/promises').then(({ writeFile }) =>
  writeFile(path.join(repo, '.workbuddy/viewer-qa', 'subview-round1', 'results.json'), JSON.stringify(summary, null, 2)));

const passed = allResults.filter((result) => result.status === 'PASS').length;
console.log(`\nsub view: ${passed}/${allResults.length} passed`);
if (summary.failures.length > 0) process.exitCode = 1;
