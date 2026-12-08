import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { launchBrowser } from './browser-runtime.mjs';

// 仅内存测试页；直接导入 viewport 源码，不依赖 Studio UI 或已构建的 viewport。
const require = createRequire(import.meta.url);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const studioRoot = path.join(repo, 'apps/studio');
const fsUrl = (file) => `/@fs/${file.replaceAll('\\', '/')}`;
const entry = fsUrl(path.join(repo, 'packages/viewport/src/index.ts'));
const assetsEntry = fsUrl(path.join(repo, 'packages/viewport/src/assets.ts'));
const manifest = JSON.parse(await readFile(path.join(repo, 'examples/joint-animation/valve.asset.json'), 'utf8'));
const glbUrl = fsUrl(path.join(repo, 'examples/joint-animation/valve.glb'));
const decoderEntry = require.resolve('@loaders.gl/draco', { paths: [studioRoot] });
const dracoBase = '/__qa/';
const decoderDir = path.join(path.dirname(decoderEntry), 'libs');
const harnessPath = '/__part-instances-qa.html';
const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<title>Stage 多实例回归</title><style>
html,body,#stage{margin:0;width:100%;height:100%;overflow:hidden;background:#eef3f5}
.viewport-host{position:relative;width:100%;height:100%;overflow:hidden}
.viewport-host canvas{display:block;width:100%;height:100%}
</style><div id="stage"></div></html>`;
const rounds = process.env.QA_ROUND ? [process.env.QA_ROUND] : ['1', '2'];
assert.ok(rounds.every((round) => /^[12]$/.test(round)), 'QA_ROUND 只能为 1 或 2');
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
      cacheDir: path.join(os.tmpdir(), `twinkit-part-instances-${process.pid}`),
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
  for (const round of rounds) {
    const out = path.join(repo, '.workbuddy/viewer-qa', `part-instances-round${round}`);
    await mkdir(out, { recursive: true });
    const results = [];
    const errors = [];
    let shotIndex = 0;
    const settle = async (page) => {
      const frame = await page.evaluate(() => window.qa.frames);
      await page.waitForFunction((previous) => window.qa.frames >= previous + 4, frame);
    };
    const shot = async (page, name) => {
      await settle(page);
      const file = `${String(++shotIndex).padStart(3, '0')}-${name}.png`;
      const image = await page.screenshot({ path: path.join(out, file), animations: 'disabled' });
      return { file, image };
    };
    // 对浏览器实际截图解码，避免 canvas 的 preserveDrawingBuffer/后端读回差异。
    const diff = async (page, first, second, rect) => page.evaluate(async ({ first, second, rect }) => {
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

    for (const mode of modes) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
      const page = await context.newPage();
      page.setDefaultTimeout(30000);
      page.on('pageerror', (error) => errors.push({ mode, message: String(error) }));
      await page.route(`**${harnessPath}*`, (route) => route.fulfill({ contentType: 'text/html', body: html }));
      await page.route('**/__missing-instance.glb', (route) => route.fulfill({ status: 404, body: '测试用缺失资产' }));
      for (const file of ['draco_wasm_wrapper.js', 'draco_decoder.wasm']) {
        const body = await readFile(path.join(decoderDir, file));
        await page.route(`**/__qa/draco/${file}`, (route) => route.fulfill({
          contentType: file.endsWith('.wasm') ? 'application/wasm' : 'text/javascript', body,
        }));
      }
      let actualBackend;
      const check = async (name, fn) => {
        const screenshotsBefore = shotIndex;
        try {
          const evidence = await fn();
          results.push({ mode, actualBackend, name, status: 'PASS', evidence });
          console.log(`PASS round${round}/${mode}: ${name}`);
        } catch (error) {
          const result = { mode, actualBackend, name, status: 'FAIL', message: error.stack ?? String(error) };
          try {
            result.evidence = await page.evaluate(() => {
              const stage = window.qa.stage;
              return { ids: stage.nodeIds, skipped: stage.skippedNodes, selected: stage.selectedId,
                outline: stage.hasOutline, hidden: [...stage.hiddenIds],
                boxes: Object.fromEntries(stage.nodeIds.map((id) => [id, stage.worldBox(id)])) };
            });
          } catch (stateError) { result.stateError = String(stateError); }
          try { result.screenshot = (await shot(page, `${mode}-failure-${results.length + 1}`)).file; }
          catch (captureError) { result.captureError = String(captureError); }
          results.push(result);
          process.exitCode = 1;
          console.error(`FAIL round${round}/${mode}: ${name}: ${error.message}`);
        }
        results.at(-1).screenshotRange = [screenshotsBefore + 1, shotIndex];
      };
      try {
        await page.goto(`${studio}${harnessPath}${mode === 'webgl' ? '?backend=webgl' : ''}`, { waitUntil: 'domcontentloaded' });
        await page.evaluate(async ({ entry, assetsEntry, manifest, glbUrl, dracoBase }) => {
          const { Stage } = await import(entry);
          const { getModelAttributes } = await import(assetsEntry);
          class TestStage extends Stage {
            static create(container) {
              return this.mount(container, { label: '多实例真实 GLB 回归画布' }, (host, device, backend) => new TestStage(host, device, backend, {}));
            }
            afterRender() { if (window.qa) window.qa.frames++; }
            screenRect(id) {
              const box = this.worldBox(id);
              const view = this.overlayView();
              if (!box || !view) return undefined;
              const points = [];
              for (const x of [box.min[0], box.max[0]]) for (const y of [box.min[1], box.max[1]]) for (const z of [box.min[2], box.max[2]]) {
                const point = this.project(view, [x, y, z]);
                if (point) points.push(point);
              }
              if (!points.length) return undefined;
              const x = Math.min(...points.map((p) => p.x));
              const y = Math.min(...points.map((p) => p.y));
              return { x: x - 3, y: y - 3, width: Math.max(...points.map((p) => p.x)) - x + 6, height: Math.max(...points.map((p) => p.y)) - y + 6 };
            }
          }
          const stage = await TestStage.create(document.querySelector('#stage'));
          const matrix = (x = 0, y = 0, z = 0) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];
          const node = (id, x, parentId, assetNodeId = manifest.rootId) => ({
            id, assetId: manifest.assetId, assetNodeId, parentId,
            position: [x, 0, 0], rotation: [0, 0, 0, 1], localMatrix: matrix(x),
          });
          const pair = () => [node('instance-A', -1.25), node('instance-B', 1.25)];
          // 在页面内保留真实对象引用；不能用资源 id 或跨页面序列化代替 ===。
          const modelsIn = (source) => {
            const models = [];
            const visit = (current, key) => {
              if (current.model) models.push({ key, model: current.model });
              for (const [index, child] of (current.children ?? []).entries()) visit(child, `${key}/${index}`);
            };
            if (!source) throw new Error('缺少待检查的场景节点');
            visit(source, 'root');
            return models;
          };
          const geometrySnapshot = () => {
            const asset = stage.assets.get(manifest.assetId);
            const part = manifest.nodes.find((node) => node.id === manifest.rootId);
            const source = asset?.byNodeId.get(manifest.rootId) ?? asset?.byNodeId.get(part?.name);
            const templates = modelsIn(source);
            if (!templates.length) throw new Error('模板必须包含真实 Model');
            const templateByKey = new Map(templates.map(({ key, model }) => [key, model]));
            const vertexBuffers = new Set();
            const indexBuffers = new Set();
            const templateBuffers = new Set();
            const modelIdentities = new Set(templates.map(({ model }) => model));
            const materialIdentities = new Set(templates.map(({ model }) => model.material));
            const shaderInputIdentities = new Set(templates.map(({ model }) => model.shaderInputs));
            const materialInputIdentities = new Set(templates.map(({ model }) => model.material?.shaderInputs));
            let modelCount = 0;
            let vertexBindings = 0;
            let indexBindings = 0;
            const require = (condition, message) => { if (!condition) throw new Error(message); };
            for (const { model } of templates) {
              const attributes = Object.values(getModelAttributes(model));
              require(attributes.length > 0, '模板必须包含真实 vertex buffer');
              for (const buffer of attributes) templateBuffers.add(buffer);
              if (model.indexBuffer) templateBuffers.add(model.indexBuffer);
            }
            for (const [id, mounted] of stage.mounted) {
              const models = modelsIn(mounted.source);
              require(models.length === templates.length, `${id}: Model 数必须与同源模板一致`);
              for (const { key, model } of models) {
                const template = templateByKey.get(key);
                require(Boolean(template), `${id}/${key}: 缺少对应模板 Model`);
                require(!modelIdentities.has(model), `${id}/${key}: Model 必须独立`);
                require(model.material && !materialIdentities.has(model.material), `${id}/${key}: material 必须独立`);
                require(model.shaderInputs && !shaderInputIdentities.has(model.shaderInputs), `${id}/${key}: shaderInputs 必须独立`);
                require(model.material.shaderInputs && !materialInputIdentities.has(model.material.shaderInputs), `${id}/${key}: material.shaderInputs 必须独立`);
                modelIdentities.add(model);
                materialIdentities.add(model.material);
                shaderInputIdentities.add(model.shaderInputs);
                materialInputIdentities.add(model.material.shaderInputs);
                const attributes = getModelAttributes(model);
                const templateAttributes = getModelAttributes(template);
                const names = Object.keys(templateAttributes);
                require(Object.keys(attributes).length === names.length, `${id}/${key}: vertex 属性数量不一致`);
                for (const name of names) {
                  const buffer = attributes[name];
                  require(buffer && buffer === templateAttributes[name], `${id}/${key}/${name}: vertex buffer 必须与模板严格 ===`);
                  require(buffer.destroyed === false, `${id}/${key}/${name}: vertex buffer 已销毁`);
                  vertexBuffers.add(buffer);
                  vertexBindings++;
                }
                require(model.indexBuffer === template.indexBuffer, `${id}/${key}: index buffer 必须与模板严格 ===`);
                if (model.indexBuffer) {
                  require(model.indexBuffer.destroyed === false, `${id}/${key}: index buffer 已销毁`);
                  indexBuffers.add(model.indexBuffer);
                  indexBindings++;
                }
                modelCount++;
              }
            }
            const buffers = new Set([...vertexBuffers, ...indexBuffers]);
            require(indexBindings > 0, '真实 GLB 必须覆盖 index buffer 身份检查');
            require(buffers.size === templateBuffers.size && [...templateBuffers].every((buffer) => buffers.has(buffer)), '去重后的几何 buffers 必须与模板集合完全相同');
            return { buffers, evidence: {
              mountedNodes: stage.mounted.size, modelsPerInstance: templates.length, modelCount,
              independentModels: true, independentMaterials: true, independentShaderInputs: true,
              independentMaterialShaderInputs: true, vertexBindings, indexBindings,
              uniqueVertexBuffers: vertexBuffers.size, uniqueIndexBuffers: indexBuffers.size,
              uniqueGeometryBuffers: buffers.size, templateGeometryBuffers: templateBuffers.size,
              strictTemplateBufferIdentity: true, allGeometryBuffersAlive: true,
            } };
          };
          window.qa = { stage, frames: 0, matrix, node, pair, manifest, glbUrl, dracoBase, geometrySnapshot,
            reset(nodes = pair()) {
              stage.setSelection(undefined);
              stage.showAllNodes();
              stage.setSection({ enabled: false });
              stage.setExplode(0);
              stage.setNodes(nodes);
              stage.setPartColors(false);
              stage.setCameraPose({ position: [0.2, 3.6, 8], target: [0, 0.35, 0] });
            },
            pickPoint(id) {
              const rect = stage.screenRect(id);
              if (!rect) throw new Error(`实例未挂载或无几何: ${id}`);
              const x = rect.x + rect.width / 2;
              const y = rect.y + rect.height / 2;
              if (stage.pick(x, y) !== id) throw new Error(`实例中心拾取不匹配: ${id}`);
              return { x, y };
            },
          };
          stage.onSelect = (id) => stage.setSelection(id);
          const failures = await stage.loadAssets([{ assetId: manifest.assetId, manifest, glbUrl }], { dracoBase });
          if (failures.length) throw new Error(failures.join('\n'));
          window.qa.reset([]);
        }, { entry, assetsEntry, manifest, glbUrl, dracoBase });
        actualBackend = await page.evaluate(() => window.qa.stage.backend);
        await check('实际后端与 1440×900 画布', async () => {
          assert.ok(['webgl2', 'webgpu'].includes(actualBackend));
          if (mode === 'webgl') assert.equal(actualBackend, 'webgl2');
          const rect = await page.locator('canvas').boundingBox();
          assert.equal(rect.width, 1440);
          assert.equal(rect.height, 900);
          await shot(page, `${mode}-empty`);
          return { actualBackend, rect, camera: await page.evaluate(() => window.qa.stage.cameraPose) };
        });
        await check('相同真实 GLB 同源零件的两个实例均挂载且可见', async () => {
          await page.evaluate(() => window.qa.reset());
          const visible = await shot(page, `${mode}-two-instances`);
          const state = await page.evaluate(() => ({ ids: window.qa.stage.nodeIds, skipped: window.qa.stage.skippedNodes }));
          assert.deepEqual(state.ids, ['instance-A', 'instance-B']);
          assert.deepEqual(state.skipped, []);
          const regions = await page.evaluate(() => ['instance-A', 'instance-B'].map((id) => window.qa.stage.screenRect(id)));
          await page.evaluate(() => window.qa.stage.setHidden(['instance-A', 'instance-B']));
          const hidden = await shot(page, `${mode}-both-hidden`);
          const pixels = await Promise.all(regions.map((rect) => diff(page, visible, hidden, rect)));
          assert.ok(pixels.every((count) => count > 80), `每个实例必须贡献真实像素: ${pixels}`);
          await page.evaluate(() => window.qa.stage.showAllNodes());
          return { ...state, pixels, regions };
        });
        await check('真实浏览器同源实例独立 Model/material/shaderInputs 并共享模板几何 buffers', async () => {
          const evidence = await page.evaluate(() => {
            window.qa.reset();
            return window.qa.geometrySnapshot().evidence;
          });
          assert.equal(evidence.mountedNodes, 2);
          assert.equal(evidence.modelCount, evidence.modelsPerInstance * 2);
          assert.ok(evidence.uniqueVertexBuffers > 0 && evidence.uniqueIndexBuffers > 0);
          return evidence;
        });
        for (const id of ['instance-A', 'instance-B']) {
          await check(`点击选择与 GPU 高亮独立: ${id}`, async () => {
            await page.evaluate(() => window.qa.reset());
            const baseline = await shot(page, `${mode}-${id}-unselected`);
            const point = await page.evaluate((id) => window.qa.pickPoint(id), id);
            await page.mouse.click(point.x, point.y);
            const selected = await shot(page, `${mode}-${id}-selected`);
            const state = await page.evaluate(() => ({ selected: window.qa.stage.selectedId, outline: window.qa.stage.hasOutline }));
            assert.equal(state.selected, id);
            assert.equal(state.outline, true);
            const rect = await page.evaluate((id) => window.qa.stage.screenRect(id), id);
            const pixels = await diff(page, baseline, selected, rect);
            assert.ok(pixels > 25, `几何区域无可见高亮: ${pixels}`);
            return { ...state, pixels, point };
          });
        }
        await check('隐藏一个实例不影响另一个实例', async () => {
          await page.evaluate(() => window.qa.reset());
          const before = await shot(page, `${mode}-before-hide`);
          const regions = await page.evaluate(() => ['instance-A', 'instance-B'].map((id) => window.qa.stage.screenRect(id)));
          assert.ok(regions.every(Boolean), '两个实例均应有实际世界包围盒');
          await page.evaluate(() => window.qa.stage.setNodeVisible('instance-A', false));
          const after = await shot(page, `${mode}-hide-A`);
          const pixels = await Promise.all(regions.map((rect) => diff(page, before, after, rect)));
          assert.ok(pixels[0] > 80, `隐藏 A 未改变像素: ${pixels}`);
          assert.ok(pixels[1] < 20, `隐藏 A 改变了 B: ${pixels}`);
          const point = await page.evaluate(() => window.qa.pickPoint('instance-B'));
          assert.equal(await page.evaluate(() => window.qa.stage.hiddenCount), 1);
          return { pixels, remainingPick: point };
        });
        await check('移动实例 A 不改变 B 的矩阵、世界包围盒或像素', async () => {
          await page.evaluate(() => window.qa.reset());
          const before = await shot(page, `${mode}-before-move`);
          const original = await page.evaluate(() => ({ box: window.qa.stage.worldBox('instance-B'), matrix: window.qa.stage.nodeMatrix('instance-B'), rect: window.qa.stage.screenRect('instance-B'), a: window.qa.stage.worldBox('instance-A') }));
          assert.ok(original.box && original.a, '移动前应挂载两个实例');
          await page.evaluate(() => window.qa.stage.setNodeMatrix('instance-A', window.qa.matrix(-2.3, 0.6, 0)));
          const after = await shot(page, `${mode}-move-A`);
          const next = await page.evaluate(() => ({ box: window.qa.stage.worldBox('instance-B'), matrix: window.qa.stage.nodeMatrix('instance-B'), a: window.qa.stage.worldBox('instance-A') }));
          assert.deepEqual(next.box, original.box);
          assert.deepEqual(next.matrix, original.matrix);
          assert.ok(Math.abs(next.a.min[0] - original.a.min[0] + 1.05) < 1e-5);
          const pixels = await diff(page, before, after, original.rect);
          assert.ok(pixels < 20, `移动 A 改变了 B 像素: ${pixels}`);
          assert.ok(await diff(page, before, after) > 80);
          return { pixels, original, next };
        });
        await check('删除 A 与反复重建保留 B 的几何和选择', async () => {
          await page.evaluate(() => { window.qa.reset(); window.qa.stage.setSelection('instance-B'); });
          const original = await page.evaluate(() => window.qa.stage.worldBox('instance-B'));
          assert.ok(original, '删除前 B 应真实挂载');
          const geometry = await page.evaluate(() => {
            const { stage, pair, geometrySnapshot } = window.qa;
            const before = geometrySnapshot();
            const verifyRetained = () => {
              const current = geometrySnapshot();
              if (current.buffers.size !== before.buffers.size || [...before.buffers].some((buffer) => buffer.destroyed !== false || !current.buffers.has(buffer))) {
                throw new Error('移除或重建实例后，保留实例的共享 buffer 身份改变或被销毁');
              }
              return current;
            };
            for (let i = 0; i < 4; i++) {
              stage.setNodes([pair()[1]]);
              verifyRetained();
              stage.setNodes(pair());
              verifyRetained();
            }
            stage.setNodes([pair()[1]]);
            const after = verifyRetained();
            return { before: before.evidence, after: after.evidence, sameBufferSet: true, retainedBuffersNotDestroyed: true, rebuildCycles: 4 };
          });
          await shot(page, `${mode}-delete-A-rebuild-B`);
          const state = await page.evaluate(() => ({ ids: window.qa.stage.nodeIds, skipped: window.qa.stage.skippedNodes, selected: window.qa.stage.selectedId, outline: window.qa.stage.hasOutline, box: window.qa.stage.worldBox('instance-B') }));
          assert.deepEqual(state.ids, ['instance-B']);
          assert.deepEqual(state.skipped, []);
          assert.equal(state.selected, 'instance-B');
          assert.equal(state.outline, true);
          assert.deepEqual(state.box, original);
          await page.evaluate(() => window.qa.pickPoint('instance-B'));
          return { ...state, geometry };
        });
        await check('父子实例的变换与父级隐藏向下传播', async () => {
          await page.evaluate(() => window.qa.reset([window.qa.node('parent', -1.25), window.qa.node('child', 2.5, 'parent')]));
          const before = await shot(page, `${mode}-parent-child`);
          const initial = await page.evaluate(() => ({ parent: window.qa.stage.worldBox('parent'), child: window.qa.stage.worldBox('child') }));
          assert.ok(initial.parent && initial.child, '父子同源实例必须同时挂载');
          await page.evaluate(() => window.qa.stage.setNodeMatrix('parent', window.qa.matrix(-1, 0.4, 0)));
          const moved = await page.evaluate(() => ({ parent: window.qa.stage.worldBox('parent'), child: window.qa.stage.worldBox('child') }));
          for (const id of ['parent', 'child']) assert.ok(Math.abs(moved[id].min[1] - initial[id].min[1] - 0.4) < 1e-5);
          await page.evaluate(() => window.qa.stage.setNodeVisible('parent', false));
          const hidden = await shot(page, `${mode}-parent-hidden`);
          assert.equal(await page.evaluate(() => window.qa.stage.visibleBounds()), undefined);
          assert.equal(await page.evaluate(() => window.qa.stage.pick(720, 450)), undefined);
          assert.ok(await diff(page, before, hidden) > 80);
          return { initial, moved };
        });
        await check('父子实例截面裁剪产生实际像素变化并可恢复', async () => {
          await page.evaluate(() => window.qa.reset([window.qa.node('parent', -1.25), window.qa.node('child', 2.5, 'parent')]));
          const intact = await shot(page, `${mode}-section-off`);
          const state = await page.evaluate(() => {
            const { stage } = window.qa;
            stage.setSection({ enabled: true, axis: 'x', offset: 0 });
            return ['parent', 'child'].map((id) => { const box = stage.worldBox(id); return box ? stage.survivesSection(box) : null; });
          });
          const clipped = await shot(page, `${mode}-section-x`);
          assert.deepEqual(state, [true, false]);
          const pixels = await diff(page, intact, clipped);
          assert.ok(pixels > 80, `裁剪未改变真实像素: ${pixels}`);
          await page.evaluate(() => window.qa.stage.setSection({ enabled: false }));
          const restored = await shot(page, `${mode}-section-restored`);
          assert.ok(await diff(page, intact, restored) < 20, '关闭截面后未还原');
          return { survives: state, pixels };
        });
        await check('异常引用被明确跳过，GLB 加载失败有真实错误结果', async () => {
          const state = await page.evaluate(async () => {
            const { stage, node, manifest, dracoBase } = window.qa;
            window.qa.reset([{ ...node('missing-asset', 0), assetId: 'not-loaded' }, node('missing-part', 0, undefined, 'not-a-source-node')]);
            stage.setSelection('missing-part');
            stage.setNodeVisible('not-mounted', false);
            const failures = await stage.loadAssets([{ assetId: 'broken-glb', manifest, glbUrl: '/__missing-instance.glb' }], { dracoBase });
            return { ids: stage.nodeIds, skipped: stage.skippedNodes, selected: stage.selectedId, outline: stage.hasOutline, failures, hidden: stage.hiddenCount };
          });
          await shot(page, `${mode}-invalid-references`);
          assert.deepEqual(state.ids, []);
          assert.deepEqual(state.skipped, ['missing-asset', 'missing-part']);
          assert.equal(state.selected, undefined);
          assert.equal(state.outline, false);
          assert.equal(state.hidden, 0);
          assert.equal(state.failures.length, 1);
          assert.match(state.failures[0], /broken-glb/);
          return state;
        });
        await check('长名称含标记文本保持纯文本且标签不溢出', async () => {
          const id = `超长实例-${'零件重复名称'.repeat(45)}-<img src=x onerror=window.__qaInjected=true>`;
          await page.evaluate((id) => { window.qa.reset([window.qa.node(id, 0)]); window.qa.stage.setSelection(id); }, id);
          await shot(page, `${mode}-long-name`);
          const label = page.locator('.selection-locator-label');
          assert.equal(await page.evaluate(() => window.qa.stage.selectedId), id);
          assert.equal(await label.locator('img').count(), 0);
          assert.equal(await page.evaluate(() => window.__qaInjected), undefined);
          assert.ok((await label.innerText()).includes(id));
          const rect = await label.boundingBox();
          assert.ok(rect && rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= 1440 && rect.y + rect.height <= 900);
          assert.ok(rect.width <= 240);
          return { nameLength: id.length, rect };
        });
        await check('清空后无残余几何、拾取或高亮，并可再次添加两个实例', async () => {
          await page.evaluate(() => window.qa.reset([]));
          await shot(page, `${mode}-cleared`);
          const state = await page.evaluate(() => ({ ids: window.qa.stage.nodeIds, skipped: window.qa.stage.skippedNodes, bounds: window.qa.stage.visibleBounds(), outline: window.qa.stage.hasOutline, pick: window.qa.stage.pick(720, 450) }));
          assert.deepEqual(state, { ids: [], skipped: [], bounds: undefined, outline: false, pick: undefined });
          await page.evaluate(() => window.qa.reset());
          await shot(page, `${mode}-readded`);
          assert.deepEqual(await page.evaluate(() => window.qa.stage.nodeIds), ['instance-A', 'instance-B']);
          return state;
        });
        await check('526 个同源合成实例：几何 buffers 恒定与 526→526 setNodes 短基准', async () => {
          const evidence = await page.evaluate(async () => {
            const { stage, node, pair, geometrySnapshot, manifest } = window.qa;
            const originalNodes = stage.nodes;
            const originalCamera = stage.cameraPose;
            const originalSelection = stage.selectedId;
            const originalHidden = [...stage.hiddenIds];
            const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
            const sizes = [];
            const samplesMs = [];
            const verify = (expectedNodes, reference) => {
              const snapshot = geometrySnapshot();
              if (stage.mounted.size !== expectedNodes || stage.nodeIds.length !== expectedNodes || stage.skippedNodes.length) {
                throw new Error(`同源合成实例必须全部挂载且无跳过: ${expectedNodes}`);
              }
              if (reference && (snapshot.buffers.size !== reference.buffers.size || [...reference.buffers].some((buffer) => buffer.destroyed !== false || !snapshot.buffers.has(buffer)))) {
                throw new Error(`实例数 ${expectedNodes}: 去重几何 buffer 集合增长、身份改变或资源被销毁`);
              }
              return snapshot;
            };
            let result;
            try {
              stage.setSelection(undefined);
              stage.setNodes([pair()[0]]);
              const single = verify(1);
              sizes.push(single.evidence);
              stage.setNodes(pair());
              sizes.push(verify(2, single).evidence);
              // 单个真实 GLB 的同源复制；不是一个真实 526 节点装配样本。
              const nodes = Array.from({ length: 526 }, (_, index) => node(`synthetic-${index}`, (index % 23 - 11) * 1.5));
              stage.setNodes(nodes);
              sizes.push(verify(526, single).evidence);
              await nextFrame();
              for (let i = 0; i < 2; i++) {
                stage.setNodes(nodes);
                verify(526, single);
                await nextFrame();
              }
              for (let i = 0; i < 5; i++) {
                const start = performance.now();
                stage.setNodes(nodes);
                samplesMs.push(performance.now() - start);
                // 身份检查、帧等待和采样统计不计入同步 setNodes 耗时。
                verify(526, single);
                await nextFrame();
              }
              const sorted = [...samplesMs].sort((a, b) => a - b);
              result = {
                scenario: '单个真实 GLB 的 526 个同源合成实例，不是真实 526 节点装配',
                assetId: manifest.assetId, assetNodeId: manifest.rootId, nodeCount: 526,
                geometryBufferScope: '仅 vertex/index buffers；不要求总 uniform buffer 数量恒定',
                geometryByNodeCount: sizes, sameGeometryBufferSetAtAllSizesAndRebuilds: true,
                benchmark: {
                  operation: 'setNodes(526→526)', clock: 'performance.now', unit: 'ms',
                  scope: '同步 setNodes，排除身份验收、帧等待、GLB 加载及截图；不是 GPU 帧耗时',
                  warmupIterations: 2, measuredIterations: 5, samplesMs,
                  medianMs: sorted[2], maxMs: sorted.at(-1),
                },
                cameraBefore: originalCamera, cameraAfterStress: stage.cameraPose,
              };
            } finally {
              stage.setNodes(originalNodes);
              stage.showAllNodes();
              stage.setHidden(originalHidden);
              stage.setSelection(originalSelection);
              if (JSON.stringify(stage.cameraPose) !== JSON.stringify(originalCamera)) stage.setCameraPose(originalCamera);
            }
            return { ...result, restored: {
              ids: stage.nodeIds, skipped: stage.skippedNodes, camera: stage.cameraPose,
              selection: stage.selectedId, hidden: [...stage.hiddenIds], geometry: geometrySnapshot().evidence,
            } };
          });
          assert.deepEqual(evidence.geometryByNodeCount.map((item) => item.mountedNodes), [1, 2, 526]);
          assert.equal(new Set(evidence.geometryByNodeCount.map((item) => item.uniqueGeometryBuffers)).size, 1);
          assert.equal(evidence.benchmark.samplesMs.length, 5);
          assert.ok(evidence.benchmark.samplesMs.every((ms) => Number.isFinite(ms) && ms >= 0));
          assert.deepEqual(evidence.cameraAfterStress, evidence.cameraBefore, '压力测不得改变主镜头');
          assert.deepEqual(evidence.restored.camera, evidence.cameraBefore);
          assert.deepEqual(evidence.restored.ids, ['instance-A', 'instance-B']);
          assert.deepEqual(evidence.restored.skipped, []);
          assert.equal(evidence.restored.selection, undefined);
          assert.deepEqual(evidence.restored.hidden, []);
          console.log(`同源合成短基准 round${round}/${mode}/${actualBackend}: setNodes(526→526), median=${evidence.benchmark.medianMs.toFixed(3)} ms, max=${evidence.benchmark.maxMs.toFixed(3)} ms`);
          return evidence;
        });
      } catch (error) {
        results.push({ mode, actualBackend, name: '浏览器或 Stage 初始化', status: 'FAIL', message: error.stack ?? String(error) });
        process.exitCode = 1;
        console.error(`FAIL round${round}/${mode} 初始化: ${error.message}`);
        try {
          const file = `${String(++shotIndex).padStart(3, '0')}-${mode}-initialization-failed.png`;
          await page.screenshot({ path: path.join(out, file) });
          results.at(-1).screenshot = file;
        } catch (captureError) { results.at(-1).captureError = String(captureError); }
      } finally {
        try { await page.evaluate(() => window.qa?.stage.destroy()); } catch { /* 页面可能已关闭。 */ }
        await context.close();
      }
    }
    if (errors.length) { results.push({ name: '无未捕获页面异常', status: 'FAIL', errors }); process.exitCode = 1; }
    else results.push({ name: '无未捕获页面异常', status: 'PASS' });
    const summary = { round, studio, asset: { glbUrl, bytes: manifest.glb.bytes }, viewport: { width: 1440, height: 900 }, results, errors };
    await writeFile(path.join(out, 'results.json'), JSON.stringify(summary, null, 2));
    allResults.push(...results);
    console.log(`round${round}: ${results.filter((r) => r.status === 'PASS').length}/${results.length} 项通过；截图与结果: ${out}`);
  }
} finally {
  await browser?.close();
  await server?.close();
}
if (allResults.some((result) => result.status === 'FAIL')) process.exitCode = 1;
