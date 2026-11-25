import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { TwinService } from '../dist/server.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const example = JSON.parse(readFileSync(path.join(repo, 'examples/valve-assembly/Assembly_Definition.json'), 'utf8'));
const manifest = JSON.parse(readFileSync(path.join(repo, 'examples/joint-animation/valve.asset.json'), 'utf8'));

const definition = (version = '1.0.0') => ({ ...structuredClone(example), version });

async function startTwin(t, load, options = {}) {
  const service = await TwinService.create({ load, heartbeatMs: 60_000, ...options });
  const server = createServer((req, res) => {
    service.handler(req, res).catch((error) => {
      res.writeHead(500);
      res.end(String(error));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await service.close();
    await new Promise((resolve) => server.close(resolve));
  });

  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path_, init) => {
    const response = await fetch(`${base}${path_}`, init);
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : undefined };
  };
  const post = (body) => ({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  return { service, base, call, post };
}

const frame = (value, signal = 'PLC.valve_01_status') => ({ type: 'telemetry', signal, value, ts: Date.now() });

test('a twin serves its definition and reports what it holds', async (t) => {
  const { call } = await startTwin(t, async () => ({ definition: definition(), assets: [manifest], label: 'fixture' }));

  const health = await call('/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.nodes, 4);
  assert.equal(health.body.assets, 1);
  assert.equal(health.body.unresolvedAssets, 0);
  assert.equal(health.body.version, '1.0.0');

  const served = await call('/definition');
  assert.equal(served.body.definition.nodes.length, 4);
  assert.equal(served.body.label, 'fixture');

  const state = await call('/state');
  assert.equal(state.body.joints.length, 4);
  assert.equal(state.body.frames, 0);
  assert.equal(state.body.lastFrameAt, null);
});

test('telemetry moves only the bound joint and is counted', async (t) => {
  const { call, post } = await startTwin(t, async () => ({ definition: definition(), assets: [manifest] }));

  const applied = await call('/telemetry', post(frame(45)));
  assert.equal(applied.status, 202);
  // The example binds the same signal to the stem and the handwheel, which is
  // the normal case: one sensor, two parts that turn together.
  assert.deepEqual(applied.body.moved, ['valve_stem_01', 'valve_handwheel_01']);
  for (const nodeId of ['valve_stem_01', 'valve_handwheel_01']) {
    const joint = applied.body.state.joints.find((item) => item.nodeId === nodeId);
    assert.equal(joint.jointValue, 45, nodeId);
  }
  assert.ok(applied.body.state.lastFrameAt);

  // A frame with no bound node is accepted and moves nothing.
  const unbound = await call('/telemetry', post(frame(45, 'PLC.nothing_here')));
  assert.equal(unbound.status, 202);
  assert.deepEqual(unbound.body.moved, []);

  const state = await call('/state');
  assert.equal(state.body.frames, 2);
});

test('malformed telemetry is rejected', async (t) => {
  const { call, post } = await startTwin(t, async () => ({ definition: definition() }));
  assert.equal((await call('/telemetry', post({ type: 'telemetry', signal: 'x' }))).status, 400);
  assert.equal((await call('/telemetry', post({ hello: 'world' }))).status, 400);

  const badJson = await call('/telemetry', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{nope',
  });
  assert.equal(badJson.status, 400);
});

test('reload swaps the definition atomically and survives a bad one', async (t) => {
  let next = definition('1.0.0');
  const { call, post } = await startTwin(t, async () => ({ definition: next }));

  const extra = {
    id: 'valve_spare_01',
    assetId: 'lib_valve_demo_v1',
    assetNodeId: 'valve_body_01',
    transform: { position: [0, 0, 0], rotation: [0, 0, 0, 1] },
  };
  next = { ...definition('1.1.0'), nodes: [...definition().nodes, extra] };

  const reloaded = await call('/reload', post({}));
  assert.equal(reloaded.status, 200);
  assert.equal(reloaded.body.version, '1.1.0');
  assert.equal((await call('/health')).body.nodes, 5);

  next = { assemblyId: 'broken', version: '2.0.0', nodes: 'nope' };
  const refused = await call('/reload', post({}));
  assert.equal(refused.status, 422);
  assert.equal(refused.body.serving, 'tyz_station_001@1.1.0', 'the running twin is untouched');
  assert.equal((await call('/health')).body.nodes, 5);
});

test('an unchanged definition answers 304', async (t) => {
  const { call } = await startTwin(t, async () => ({ definition: definition() }));

  const first = await call('/definition');
  const etag = first.headers.get('etag');
  assert.ok(etag);

  const second = await call('/definition', { headers: { 'if-none-match': etag } });
  assert.equal(second.status, 304);
});

test('state is pushed to subscribers as it changes', async (t) => {
  const { base, post } = await startTwin(t, async () => ({ definition: definition(), assets: [manifest] }));

  const controller = new AbortController();
  t.after(() => controller.abort());

  const response = await fetch(`${base}/events`, { signal: controller.signal });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const first = decoder.decode((await reader.read()).value);
  assert.match(first, /event: ready/);
  assert.match(first, /tyz_station_001/);

  await fetch(`${base}/telemetry`, post(frame(30)));
  const second = decoder.decode((await reader.read()).value);
  assert.match(second, /event: state/);
  assert.match(second, /valve_handwheel_01/);

  await reader.cancel();
});

test('the twin serves the library a viewer needs', async (t) => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
  const os = await import('node:os');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'twinkit-twin-lib-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'glb'), { recursive: true });
  await writeFile(path.join(dir, 'glb', 'demo.glb'), 'glTF-fake');

  const manifest = {
    ...JSON.parse(readFileSync(path.join(repo, 'examples/joint-animation/valve.asset.json'), 'utf8')),
    glb: { uri: 'glb/demo.glb', bytes: 10 },
  };

  const { call, base } = await startTwin(t, async () => ({ definition: definition(), assets: [manifest] }), {
    libraryDir: dir,
  });

  const catalog = await call('/catalog.json');
  assert.equal(catalog.status, 200);
  assert.equal(catalog.body[0].assetId, manifest.assetId);
  assert.equal(catalog.body[0].glb.uri, 'assets/demo.glb', 'the GLB URL resolves next to the catalog');

  const asset = await fetch(`${base}/assets/demo.glb`);
  assert.equal(asset.status, 200);
  assert.equal(asset.headers.get('content-type'), 'model/gltf-binary');
  assert.equal(await asset.text(), 'glTF-fake');

  assert.equal((await call('/assets/../package.json')).status, 404, 'no walking out of the folder');

  const health = await call('/health');
  assert.equal(health.body.servedAssets, 1);
});
