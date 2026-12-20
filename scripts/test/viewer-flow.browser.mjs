/**
 * Flow replay overlay (P1 / L0) browser regression.
 *
 * Runs the built viewer against a mock twin and two static sidecars, then
 * checks the contract: no overlay without `?flow=`, a pressure ramp over the
 * axis with a working timeline and device readings, explicit "not CFD" text,
 * and friendly errors for a missing or malformed sidecar. Fixed screenshots
 * of every state go to .workbuddy/viewer-qa/flow-replay-round1/ for blind QA.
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
const out = path.join(repo, '.workbuddy/viewer-qa', 'flow-replay-skid');
await mkdir(out, { recursive: true });

// A real regulation skid — DN80 pipe, butterfly valve and flanges — not the
// abstract box "valve" demo. The axis is read from POSITION accessor min/max
// of actual pipe nodes: baked STEP nodes have zero transform translation, so
// their mesh vertices are already in world metres.
const assetDir = path.join(repo, 'assets/pressure-regulation-skid-montajassem1');
const glb = await readFile(path.join(assetDir, 'model.glb'));
const sha = createHash('sha256').update(glb).digest('hex');
const manifest = JSON.parse(await readFile(path.join(assetDir, 'asset.manifest.json'), 'utf8'));
const catalog = [{ ...manifest, glb: { ...manifest.glb, uri: `assets/${sha}.glb`, sha256: sha, bytes: glb.length } }];
const definition = {
  assemblyId: manifest.assetId,
  version: manifest.version,
  nodes: manifest.nodes.map((node) => ({
    id: node.id,
    assetId: manifest.assetId,
    assetNodeId: node.id,
    ...(node.parentId ? { parentId: node.parentId } : {}),
    transform: { position: [node.transform[12], node.transform[13], node.transform[14]], rotation: [0, 0, 0, 1] },
  })),
};
const sceneId = 'c'.repeat(64);
const state = { sceneId, assemblyId: definition.assemblyId, version: definition.version, frames: 1, telemetryStatus: 'idle', joints: [] };

const gltf = JSON.parse(glb.subarray(20, 20 + glb.readUInt32LE(12)).toString('utf8'));
const nodeCenter = (id) => {
  const node = manifest.nodes.find((item) => item.id === id);
  const accessor = gltf.accessors[gltf.meshes[node.meshIndex]?.primitives?.[0]?.attributes?.POSITION];
  if (!accessor?.min || !accessor?.max) throw new Error(`No world bounds for ${id}`);
  return [0, 1, 2].map((i) => +((accessor.min[i] + accessor.max[i]) / 2).toFixed(4));
};
// The DN80 inlet run is selected from real parts by name and ordered by the
// Z of each part's accessor bounds. Seven nodes give six continuous segments
// along the visible pipe, not three points that looked like a floating chip.
// No node id is hard-coded: the axis always follows the actual asset.
const RUN = manifest.nodes
  .filter((node) => /^DN80 |^dn80 \d/.test(node.name) && nodeCenter(node.id)[1] < 0.3)
  .sort((a, b) => nodeCenter(a.id)[2] - nodeCenter(b.id)[2]);
const RUN_IDS = RUN.map((node) => node.id);
const axis = RUN_IDS.map(nodeCenter);
const PIPE_TEE = RUN_IDS.find((id) => manifest.nodes.find((n) => n.id === id)?.name.includes('te-'));
const network = {
  schema: 'twinkit.flow-network.v1',
  assemblyId: definition.assemblyId,
  definitionVersion: definition.version,
  sampleOffsets: [0, axis.length],
  channels: [
    { name: 'p', kind: 'pressure', unit: 'Pa' },
    { name: 'vx', kind: 'velocity', unit: 'm/s', vector: { group: 'v', component: 'x' } },
    { name: 'vy', kind: 'velocity', unit: 'm/s', vector: { group: 'v', component: 'y' } },
    { name: 'vz', kind: 'velocity', unit: 'm/s', vector: { group: 'v', component: 'z' } },
  ],
  paths: [{ id: 'dn80_run', nodeIds: RUN_IDS, axis, innerRadius: 0.0445, medium: 'natural gas' }],
  // Readings bind to real parts on the path. deviceSampleIndex resolves a
  // node by its position in path.nodeIds, so the valve regulator reading is
  // attached to the tee — the skid's real junction on this DN80 run.
  devices: [{ id: 'dn80_tee_pressure', nodeId: PIPE_TEE, kind: 'regulator', channel: 'p', unit: 'Pa' }],
};

function seriesBytes({ frames = 2, times = [0, 10], badMagic = false, nan = false } = {}) {
  const samples = axis.length;
  const channels = network.channels.length;
  const buffer = new ArrayBuffer(16 + frames * 4 + frames * samples * channels * 4);
  const view = new DataView(buffer);
  const magic = badMagic ? 'BAD1' : 'TKF1';
  for (let i = 0; i < 4; i += 1) view.setUint8(i, magic.charCodeAt(i));
  view.setUint32(4, frames, true);
  view.setUint32(8, samples, true);
  view.setUint32(12, channels, true);
  let offset = 16;
  for (const time of times) { view.setFloat32(offset, time, true); offset += 4; }
  for (let frame = 0; frame < frames; frame += 1) {
    for (let sample = 0; sample < samples; sample += 1) {
      for (let channel = 0; channel < channels; channel += 1) {
        const index = frame * samples * channels + sample * channels + channel;
        // Pressure drops along the flow (+Z) — inventing a gradient that rises
        // downstream contradicts the arrows. Frame change keeps scrubbing
        // observable; velocity runs along +Z (the pipe tangent).
        const value = nan && index === 0
          ? Number.NaN
          : channel === 0
            ? 150 - sample * 20 + frame * 10
            : channel === 3
              ? 2 + sample * 0.5 + frame
              : 0;
        view.setFloat32(offset, value, true);
        offset += 4;
      }
    }
  }
  return Buffer.from(buffer);
}

let mode = 'ok';
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.glb': 'model/gltf-binary', '.wasm': 'application/wasm', '.png': 'image/png', '.svg': 'image/svg+xml',
};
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
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
    response.write(`event: ready\ndata: ${JSON.stringify(state)}\n\n`);
    request.on('close', () => {});
    return;
  }
  if (pathname === '/flow/flow-network.json') {
    if (mode === 'missing-network') { response.writeHead(404); response.end('no'); return; }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(network));
    return;
  }
  if (pathname === '/flow/flow-series.bin') {
    response.writeHead(200, { 'content-type': 'application/octet-stream' });
    response.end(seriesBytes({ badMagic: mode === 'bad-magic', nan: mode === 'nan' }));
    return;
  }
  if (pathname === `/assets/${sha}.glb`) {
    response.writeHead(200, { 'content-type': 'model/gltf-binary', 'content-length': String(glb.length) });
    response.end(glb);
    return;
  }
  const file = path.join(dist, pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, ''));
  if (!file.startsWith(dist)) { response.writeHead(403); response.end(); return; }
  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error('not a file');
    const body = await readFile(file);
    response.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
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
const check = async (name, fn) => {
  try { await fn(); results.push({ name, status: 'PASS' }); console.log(`PASS ${name}`); }
  catch (error) { results.push({ name, status: 'FAIL', message: error.message }); console.error(`FAIL ${name}: ${error.message}`); }
};

try {
  browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  page.setDefaultTimeout(30000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error).slice(0, 200)));
  let shotIndex = 0;
  const shot = async (name) => {
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(out, `${String(++shotIndex).padStart(3, '0')}-${name}.png`), animations: 'disabled' });
  };

  await check('without ?flow= the viewer shows no overlay', async () => {
    mode = 'ok';
    await page.goto(`${origin}/?twin=${origin}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.hud-status');
    await page.waitForTimeout(600);
    assert.equal(await page.locator('.flow-overlay').count(), 0);
    await shot('no-flow');
  });

  await check('with ?flow= the overlay renders ramp, timeline and reading', async () => {
    mode = 'ok';
    await page.goto(`${origin}/?twin=${origin}&flow=${origin}/flow`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.flow-overlay:not([hidden])', { timeout: 15000 });
    assert.equal(await page.locator('.flow-overlay-timeline').getAttribute('type'), 'range');
    assert.match(await page.locator('.flow-overlay-note').innerText(), /not CFD, not measured/);
    assert.match(await page.locator('.flow-overlay-time').innerText(), /s \/ 10\.0 s/);
    assert.ok((await page.locator('.flow-reading-value').first().innerText()).includes('Pa'));
    await shot('flow-initial');
  });

  await check('L1 arrows and L2 particles render along the pipe with a speed legend', async () => {
    assert.equal(await page.locator('.flow-overlay').getAttribute('data-arrows'), '6');
    const particles = Number(await page.locator('.flow-overlay').getAttribute('data-particles'));
    assert.ok(particles > 0, `expected particles on the run, got ${particles}`);
    assert.equal(await page.locator('.flow-speed-legend').isVisible(), true);
    assert.match(await page.locator('.flow-speed-legend .flow-legend-tick').first().innerText(), /m\/s/);
    // Per-frame budget: median of 15 redraws (<2 ms), not one sample —
    // a single headless draw can spike on GC. Matches the plan's median rule.
    const drawTimes = [];
    for (let i = 1; i <= 15; i += 1) {
      await page.locator('.flow-overlay-timeline').evaluate((input, value) => {
        input.value = String(value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }, i * 60);
      drawTimes.push(Number(await page.locator('.flow-overlay').getAttribute('data-draw-ms')));
    }
    drawTimes.sort((a, b) => a - b);
    const median = drawTimes[Math.floor(drawTimes.length / 2)];
    assert.ok(Number.isFinite(median) && median < 2, `median draw ${median} ms of ${drawTimes.join(', ')}`);
    // Restore the start so the following test's round-trip baseline is t0.
    await page.locator('.flow-overlay-timeline').evaluate((input) => {
      input.value = '0';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  });

  await check('scrubbing the timeline changes the reading deterministically', async () => {
    const before = await page.locator('.flow-reading-value').first().innerText();
    await page.locator('.flow-overlay-timeline').evaluate((input) => {
      input.value = '1000';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const after = await page.locator('.flow-reading-value').first().innerText();
    assert.notEqual(after, before);
    assert.match(await page.locator('.flow-overlay-time').innerText(), /10\.0 s \/ 10\.0 s/);
    assert.equal(await page.locator('.flow-overlay-play').getAttribute('aria-label'), 'Replay from start');
    await shot('flow-end');
    // Time travel back must restore the exact earlier reading.
    await page.locator('.flow-overlay-timeline').evaluate((input) => {
      input.value = '0';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    assert.equal(await page.locator('.flow-reading-value').first().innerText(), before);
  });

  await check('play advances the timeline and pauses', async () => {
    await page.locator('.flow-overlay-play').click();
    assert.equal(await page.locator('.flow-overlay-play').getAttribute('aria-label'), 'Pause replay');
    await page.waitForFunction(
      () => Number(document.querySelector('.flow-overlay-timeline')?.value ?? '0') > 0,
      undefined,
      { timeout: 5000 },
    );
    const advanced = Number(await page.locator('.flow-overlay-timeline').inputValue());
    assert.ok(advanced > 0, `timeline advanced to ${advanced}`);
    await page.locator('.flow-overlay-play').click();
    assert.equal(await page.locator('.flow-overlay-play').getAttribute('aria-label'), 'Play replay');
  });

  await check('a missing sidecar gives a friendly error with retry', async () => {
    mode = 'missing-network';
    await page.goto(`${origin}/?twin=${origin}&flow=${origin}/flow`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.flow-overlay-error:not([hidden])', { timeout: 15000 });
    const text = await page.locator('.flow-overlay-error-text').innerText();
    assert.match(text, /not available at this address/i);
    assert.doesNotMatch(text, /HTTP 404|TKF1/);
    assert.equal(await page.getByRole('button', { name: 'Retry' }).isVisible(), true);
    assert.equal(await page.getByRole('button', { name: 'Dismiss' }).isVisible(), true);
    assert.equal(await page.locator('.flow-overlay-timeline').isDisabled(), true);
    assert.equal(await page.locator('.flow-overlay-play').isDisabled(), true);
    await shot('error-missing');
  });

  await check('a malformed binary is rejected in human language, detail collapsed', async () => {
    mode = 'bad-magic';
    await page.goto(`${origin}/?twin=${origin}&flow=${origin}/flow`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.flow-overlay-error:not([hidden])', { timeout: 15000 });
    const primary = await page.locator('.flow-overlay-error-text').innerText();
    assert.match(primary, /malformed or from an incompatible export/i);
    assert.doesNotMatch(primary, /magic|TKF1/);
    // The <details> is collapsed, so innerText is empty; textContent still
    // carries the diagnostic for an operator who chooses to expand it.
    const detail = await page.locator('.flow-overlay-error-detail pre').textContent();
    assert.match(detail ?? '', /magic/);
    await shot('error-bad-magic');
    assert.deepEqual(errors, []);
  });

  await check('the legend carries unit and full range', async () => {
    mode = 'ok';
    await page.goto(`${origin}/?twin=${origin}&flow=${origin}/flow`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.flow-overlay:not([hidden])', { timeout: 15000 });
    const pressureLegend = page.locator('.flow-overlay-legend:not(.flow-speed-legend)');
    assert.match(await pressureLegend.locator('.flow-legend-title').innerText(), /Pressure/);
    assert.match(await pressureLegend.locator('.flow-legend-tick').first().innerText(), /Pa/);
    assert.match(await pressureLegend.locator('.flow-legend-tick').last().innerText(), /Pa/);
  });
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}

const failed = results.filter((item) => item.status === 'FAIL');
for (const item of results) console.log(`${item.status} ${item.name}${item.message ? ` — ${item.message}` : ''}`);
console.log(`${results.length - failed.length}/${results.length} checks passed; screenshots: ${out}`);
process.exitCode = failed.length === 0 ? 0 : 1;
