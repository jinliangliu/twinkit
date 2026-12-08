/**
 * The viewer with its sub view wired in, against a mock twin.
 *
 * The stage's two passes are covered by `viewer-subview.browser.mjs`; what is
 * left is the part only the app can get wrong — the toggle, the selection that
 * retargets the window, the frame following the canvas, and V as a shortcut.
 * A mock twin keeps this offline and deterministic: one assembly, one pose.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { launchBrowser } from './browser-runtime.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const dist = path.join(repo, 'apps/viewer/dist');
const out = path.join(repo, '.workbuddy/viewer-qa', 'subview-app');
await mkdir(out, { recursive: true });

const glb = await readFile(path.join(repo, 'examples/joint-animation/valve.glb'));
const sha = createHash('sha256').update(glb).digest('hex');
const manifest = JSON.parse(await readFile(path.join(repo, 'examples/joint-animation/valve.asset.json'), 'utf8'));
const catalog = [{ ...manifest, glb: { ...manifest.glb, uri: `assets/${sha}.glb`, sha256: sha, bytes: glb.length } }];
const sceneId = 'c'.repeat(64);
const definition = {
  assemblyId: 'lib_valve_demo_v1',
  version: '1.0.0',
  views: [{ id: 'inspection-body', target: 'occ_valve_body_01', camera: { projection: 'orthographic', view: 'front' } }],
  viewGroups: [{ id: 'valve-drive', nodeIds: ['occ_valve_body_01', 'occ_valve_stem_01', 'occ_valve_handwheel_01'] }],
  nodes: manifest.nodes.map((node) => ({
    id: node.id,
    assetId: manifest.assetId,
    assetNodeId: node.id,
    ...(node.parentId ? { parentId: node.parentId } : {}),
    transform: {
      position: [node.transform[12], node.transform[13], node.transform[14]],
      rotation: [0, 0, 0, 1],
    },
  })),
};
const state = {
  sceneId, assemblyId: definition.assemblyId, version: definition.version,
  frames: 1, telemetryStatus: 'idle', joints: [],
};

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.glb': 'model/gltf-binary', '.wasm': 'application/wasm', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.ico': 'image/x-icon',
};

const eventStreams = new Set();
const server = createServer(async (request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  const pathname = decodeURIComponent(url.pathname);
  if (pathname === '/scene') {
    response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    response.end(JSON.stringify({ sceneId, definition, catalog, state }));
    return;
  }
  if (pathname === '/geo') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ configured: false }));
    return;
  }
  if (pathname === '/events') {
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    response.write(`event: ready\ndata: ${JSON.stringify(state)}\n\n`);
    eventStreams.add(response);
    response.on('close', () => eventStreams.delete(response));
    return; // Held open like a real twin; closing early makes the viewer retry.
  }
  if (pathname === `/assets/${sha}.glb`) {
    response.writeHead(200, { 'content-type': 'model/gltf-binary', 'content-length': String(glb.length) });
    response.end(glb);
    return;
  }
  // `__shutdown` is how the script ends the held-open stream.
  if (pathname === '/__shutdown') {
    response.writeHead(200);
    response.end('bye');
    server.closeAllConnections();
    return;
  }
  const file = path.join(dist, pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, ''));
  if (!file.startsWith(dist)) {
    response.writeHead(403);
    response.end();
    return;
  }
  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error('not a file');
    const body = await readFile(file);
    response.writeHead(200, {
      'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
      'content-length': String(body.length),
      'cache-control': 'no-store',
    });
    response.end(body);
  } catch {
    response.writeHead(404, { 'content-type': 'text/plain' });
    response.end('not found');
  }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

let browser;
const results = [];
try {
  browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  page.setDefaultTimeout(30000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));

  let shotIndex = 0;
  const shot = async (name) => {
    await page.waitForTimeout(280);
    const file = `${String(++shotIndex).padStart(3, '0')}-${name}.png`;
    await page.screenshot({ path: path.join(out, file), animations: 'disabled' });
    return file;
  };
  const check = async (name, fn) => {
    try {
      const evidence = await fn();
      results.push({ name, status: 'PASS', evidence });
      console.log(`PASS: ${name}`);
    } catch (error) {
      results.push({ name, status: 'FAIL', message: error.stack ?? String(error) });
      process.exitCode = 1;
      console.error(`FAIL: ${name}: ${error.message}`);
    }
  };

  await page.goto(`${origin}/?twin=${encodeURIComponent(origin)}&sub=1`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__viewer !== undefined && document.querySelectorAll('.tree-row').length > 0);

  await check('?sub=1 打开窗口并停在空态', async () => {
    const status = await page.evaluate(() => ({
      sub: window.__viewer.subView(),
      pressed: document.querySelector('.subview-toggle')?.getAttribute('aria-pressed'),
      label: document.querySelector('.subview-toggle')?.textContent,
      rows: document.querySelectorAll('.tree-row').length,
    }));
    assert.equal(status.sub.enabled, true);
    assert.equal(status.sub.reason, 'no-selection');
    assert.equal(status.pressed, 'true');
    // The label states what the control is, not what state it is in: "ON" as a
    // button caption reads as an action.
    assert.equal(status.label, 'Sub view');
    assert.ok(status.rows >= 4, `树里应当有零件行: ${status.rows}`);
    await shot('open-empty');
    return status;
  });

  await check('选中零件后窗口跟随并贴合渲染矩形', async () => {
    const target = await page.evaluate(() => {
      const row = document.querySelector('.tree-row[data-node-id="occ_valve_body_01"]');
      if (!row) throw new Error('缺少目标零件行');
      row.click();
      return 'occ_valve_body_01';
    });
    await page.waitForFunction((id) => window.__viewer.subView().targetId === id, target);
    const boxes = await page.evaluate(() => {
      const box = document.querySelector('.subview').getBoundingClientRect();
      // The shell is positioned inside the stage, so its page coordinates carry
      // the stage's offset (the tree panel). Compare like with like.
      const stage = document.querySelector('.stage').getBoundingClientRect();
      const rect = window.__viewer.subViewRect();
      return {
        shell: { x: box.x - stage.x, y: box.y - stage.y, width: box.width, height: box.height },
        rect,
        status: window.__viewer.subView(),
        camera: window.__viewer.subCamera(),
        main: window.__viewer.scene.cameraState,
        subject: (() => {
          const el = document.querySelector('.subview-subject');
          const style = getComputedStyle(el);
          return { text: el.textContent, client: el.clientWidth, scroll: el.scrollWidth,
            overflow: style.textOverflow, display: style.display };
        })(),
      };
    });
    for (const key of ['x', 'y', 'width', 'height']) {
      assert.ok(Math.abs(boxes.shell[key] - boxes.rect[key]) <= 1.5, `${key}: ${boxes.shell[key]} vs ${boxes.rect[key]}`);
    }
    assert.ok(boxes.status.partCount >= 2);
    await shot('selected');
    return { target, boxes };
  });

  await check('V 关闭再打开，窗口不改变主相机', async () => {
    const before = await page.evaluate(() => window.__viewer.scene.cameraState);
    await page.keyboard.press('v');
    await page.waitForFunction(() => window.__viewer.subView().enabled === false);
    const closed = await page.evaluate(() => ({
      hidden: document.querySelector('.subview').hidden,
      rect: window.__viewer.subViewRect(),
      main: window.__viewer.scene.cameraState,
    }));
    assert.equal(closed.hidden, true);
    assert.deepEqual(closed.main, before, '关窗不得移动主相机');
    await page.keyboard.press('v');
    await page.waitForFunction(() => window.__viewer.subView().enabled === true);
    const opened = await page.evaluate(() => window.__viewer.subView());
    assert.equal(opened.enabled, true);
    assert.ok(opened.targetId, '再次打开应回到原目标');
    return { closed: { hidden: closed.hidden }, opened };
  });

  await check('拖动边缘与键盘都能改变宽度', async () => {
    const rect = await page.evaluate(() => window.__viewer.subViewRect());
    const handle = await page.locator('.subview-handle').boundingBox();
    assert.ok(handle, '必须存在缩放手柄');
    await page.mouse.move(handle.x + 3, handle.y + handle.height / 2);
    await page.mouse.down();
    await page.mouse.move(handle.x - 60, handle.y + handle.height / 2, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(200);
    const wider = await page.evaluate(() => window.__viewer.subViewRect());
    assert.ok(wider.width > rect.width + 20, `拖动后应变宽: ${rect.width} -> ${wider.width}`);

    await page.locator('.subview-handle').focus();
    const beforeKey = wider.width;
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(200);
    const narrower = await page.evaluate(() => window.__viewer.subViewRect());
    assert.ok(narrower.width < beforeKey, `ArrowRight 应收窄: ${beforeKey} -> ${narrower.width}`);
    await shot('resized');
    return { start: rect.width, dragged: wider.width, keyed: narrower.width };
  });

  await check('画布变窄时先缩成紧凑窗口，而不是直接消失', async () => {
    await page.setViewportSize({ width: 780, height: 700 });
    await page.waitForTimeout(450);
    const compact = await page.evaluate(() => ({
      rect: window.__viewer.subViewRect(),
      collapsed: document.querySelector('.subview').classList.contains('is-collapsed'),
      hidden: document.querySelector('.subview').hidden,
    }));
    assert.equal(compact.collapsed, false);
    assert.equal(compact.hidden, false);
    assert.ok(compact.rect, '窄画布仍需给出窗口矩形');
    assert.ok(compact.rect.width >= 200 && compact.rect.width < 320,
      `紧凑窗口宽度应在 200..320: ${compact.rect.width}`);
    const subject = await page.evaluate(() => {
      const el = document.querySelector('.subview-subject');
      const style = getComputedStyle(el);
      return { client: el.clientWidth, scroll: el.scrollWidth, overflow: style.textOverflow,
        hidden: el.hidden, title: el.title };
    });
    // Truncation must be a declared ellipsis with the full name in the tooltip,
    // not a hard clip at the window edge.
    assert.equal(subject.overflow, 'ellipsis');
    assert.equal(subject.hidden, false);
    assert.ok(subject.title.length > 0, '完整零件名必须留在 tooltip 里');
    assert.ok(subject.scroll >= subject.client, `${subject.scroll} < ${subject.client}`);
    await shot('compact');
    return { ...compact, subject };
  });

  await check('画布过窄时折叠成状态条，而不是静默消失', async () => {
    await page.setViewportSize({ width: 400, height: 620 });
    await page.waitForTimeout(500);
    const state = await page.evaluate(() => {
      const el = document.querySelector('.subview');
      const box = el.getBoundingClientRect();
      return {
        collapsed: el.classList.contains('is-collapsed'),
        hidden: el.hidden,
        text: el.textContent ?? '',
        height: Math.round(box.height),
        rect: window.__viewer.subViewRect(),
      };
    });
    assert.equal(state.collapsed, true);
    assert.equal(state.hidden, false);
    assert.match(state.text, /too narrow/);
    assert.ok(state.height <= 40, `折叠条应保持一行: ${JSON.stringify(state)}`);
    assert.equal(state.rect, undefined);
    await shot('collapsed-strip');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(400);
    const restored = await page.evaluate(() => ({
      collapsed: document.querySelector('.subview').classList.contains('is-collapsed'),
      rect: window.__viewer.subViewRect(),
    }));
    assert.equal(restored.collapsed, false);
    assert.ok(restored.rect, '恢复宽度后应重新变回窗口');
    return { state, restored };
  });

  await check('N fixed cards: grid, drag, close, missing target and limit', async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const main = await page.evaluate(() => window.__viewer.scene.cameraState);
    await page.getByRole('button', { name: 'Views', exact: true }).click();
    await page.getByRole('button', { name: 'Add view', exact: true }).click({ clickCount: 3 });
    // Explicit clicks avoid platform-dependent double-click aggregation.
    while (await page.locator('.fixed-card').count() < 4) await page.getByRole('button', { name: 'Add view', exact: true }).click();
    await page.getByRole('combobox', { name: 'Inspection highlight group', exact: true }).selectOption('valve-drive');
    const group = await page.evaluate(() => ({
      ids: [...window.__viewer.scene.highlightIds],
      selected: window.__viewer.scene.selection,
      orthographic: window.__viewer.scene.cardStates.get('inspection-body')?.halfHeight,
    }));
    assert.equal(group.ids.length, 3);
    assert.ok(group.orthographic > 0);
    await shot('cards-four');
    await page.getByRole('combobox', { name: 'Inspection highlight group', exact: true }).selectOption('');
    assert.equal(await page.evaluate(() => window.__viewer.scene.highlightIds.size), 0);
    assert.equal(await page.locator('.fixed-card').count(), 4);
    const before = await page.evaluate(() => window.__viewer.scene.cards);
    const surface = await page.locator('.card-surface').first().boundingBox();
    await page.mouse.move(surface.x + surface.width / 2, surface.y + surface.height / 2);
    await page.mouse.wheel(0, -300);
    await page.mouse.down(); await page.mouse.move(surface.x + 40, surface.y + 40); await page.mouse.up();
    assert.deepEqual(await page.evaluate(() => window.__viewer.scene.cameraState), main);
    await page.locator('.card-grip').first().focus();
    const gridBoxes = await page.locator('.fixed-card').evaluateAll((cards) => cards.map((card) => {
      const box = card.getBoundingClientRect(); return { x: box.x, y: box.y, width: box.width, height: box.height };
    }));
    await page.keyboard.press('ArrowLeft');
    await shot('cards-moved');
    const freeBoxes = await page.locator('.fixed-card').evaluateAll((cards) => cards.map((card) => {
      const box = card.getBoundingClientRect(); return { x: box.x, y: box.y, width: box.width, height: box.height };
    }));
    for (let i = 1; i < gridBoxes.length; i++) for (const key of ['x', 'y', 'width', 'height']) {
      assert.ok(Math.abs(gridBoxes[i][key] - freeBoxes[i][key]) <= 1.5, `untouched card ${i} ${key} jumped`);
    }
    assert.equal(await page.locator('.card-list').getAttribute('class'), 'card-list');
    await page.getByRole('button', { name: 'Close view', exact: true }).first().click();
    await shot('cards-closed');
    assert.equal(await page.locator('.fixed-card').count(), 3);
    await page.getByRole('button', { name: 'Restore closed', exact: true }).click();
    assert.equal(await page.locator('.fixed-card').count(), 4);
    assert.equal(await page.locator('.card-identity').count(), 4);
    await shot('cards-restored');
    await page.getByRole('button', { name: 'Collapse views', exact: true }).click();
    await page.waitForFunction(() => window.__viewer.scene.cards.length === 0);
    assert.deepEqual(await page.evaluate(() => window.__viewer.scene.cameraState), main);
    await shot('cards-collapsed');
    await page.getByRole('button', { name: 'Expand views', exact: true }).click();
    await page.waitForFunction(() => window.__viewer.scene.cards.length === 4);
    const select = page.locator('.fixed-card select').first();
    await select.evaluate((element) => {
      element.add(new Option('missing target', 'missing-target'));
      element.value = 'missing-target'; element.dispatchEvent(new Event('change'));
    });
    await page.waitForTimeout(100);
    await shot('cards-missing-target');
    assert.equal(await page.evaluate(() => window.__viewer.scene.cards[0].reason), 'no-target');
    while (await page.locator('.fixed-card').count() < 8) await page.getByRole('button', { name: 'Add view', exact: true }).click();
    assert.equal(await page.getByRole('button', { name: 'Add view', exact: true }).isDisabled(), true);
    await shot('cards-limit');
    assert.match(await page.locator('.card-message').textContent(), /Maximum 8/);
    assert.equal(await page.locator('.fixed-card').count(), 8);
    const alignment = await page.evaluate(() => {
      const canvas = document.querySelector('canvas').getBoundingClientRect();
      return Array.from(document.querySelectorAll('.card-surface'), (surface, i) => {
        const box = surface.getBoundingClientRect(), rect = window.__viewer.scene.cards[i].rect;
        return Math.max(Math.abs(box.left - canvas.left - rect.x), Math.abs(box.top - canvas.top - rect.y),
          Math.abs(box.width - rect.width), Math.abs(box.height - rect.height));
      });
    });
    assert.ok(alignment.every((error) => error <= 1.5), `DOM/render alignment: ${alignment}`);
    const after = await page.evaluate(() => window.__viewer.scene.cards);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__viewer !== undefined && document.querySelectorAll('.tree-row').length > 0);
    await page.getByRole('button', { name: 'Views', exact: true }).click();
    assert.equal(await page.locator('.fixed-card').count(), 8, 'cards persist across reload');
    assert.equal(await page.locator('.fixed-card select').first().inputValue(), 'missing-target');
    return { before, after, alignment, persisted: true };
  });

  await check('presentation SSE focuses a matching scene without changing the main camera', async () => {
    const main = await page.evaluate(() => window.__viewer.scene.cameraState);
    const intent = { kind: 'view.focus', sceneId, assemblyId: definition.assemblyId, version: definition.version,
      nodeId: 'occ_valve_stem_01', issuedAt: new Date().toISOString(), nonce: 'browser-view-test-0001' };
    for (const stream of eventStreams) stream.write(`event: view\ndata: ${JSON.stringify(intent)}\n\n`);
    await page.waitForFunction(() => window.__viewer.subView().targetId === 'occ_valve_stem_01' && window.__viewer.subView().enabled);
    assert.deepEqual(await page.evaluate(() => window.__viewer.scene.cameraState), main);
    await shot('intent-focused');
    for (const stream of eventStreams) stream.write(`event: view\ndata: ${JSON.stringify({ ...intent, sceneId: 'wrong', nodeId: 'occ_valve_body_01' })}\n\n`);
    await page.waitForTimeout(100);
    assert.equal(await page.evaluate(() => window.__viewer.subView().targetId), 'occ_valve_stem_01');
    return { focused: intent.nodeId, wrongSceneIgnored: true };
  });

  await check('无未捕获异常', async () => {
    assert.deepEqual(errors, []);
    return { errors };
  });

  await context.close();
} finally {
  await browser?.close();
  try {
    await fetch(`${origin}/__shutdown`);
  } catch {
    // The server may already be gone; nothing to clean up then.
  }
  await new Promise((resolve) => server.close(resolve));
}

const summary = { date: new Date().toISOString(), results, failures: results.filter((result) => result.status === 'FAIL') };
await (await import('node:fs/promises')).writeFile(path.join(out, 'results.json'), JSON.stringify(summary, null, 2));
const passed = results.filter((result) => result.status === 'PASS').length;
console.log(`\nviewer app sub view: ${passed}/${results.length} passed`);
if (summary.failures.length > 0) process.exitCode = 1;
