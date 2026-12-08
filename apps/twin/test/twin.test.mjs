import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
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
  const post = (body, token) => ({
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });

  return { service, base, call, post };
}

test('presentation is separately authorized, fresh, replay-safe and never controls equipment', async (t) => {
  const presentToken = 'test-presentation-credential-32-chars';
  const { base, call, post, service } = await startTwin(t, async () => ({ definition: definition() }), {
    writeAccess: { ...writeAccess, presentToken },
    control: { transport: async () => { throw new Error('presentation reached control'); } },
  });
  const intent = { kind: 'view.focus', assemblyId: example.assemblyId, version: '1.0.0',
    nodeId: example.nodes[0].id, issuedAt: new Date().toISOString(), nonce: 'presentation-test-0001' };
  assert.equal((await call('/present', post(intent))).status, 401);
  assert.equal((await call('/present', post(intent, reloadToken))).status, 401);
  assert.equal((await call('/present', post({ ...intent, command: 'setAngle' }, presentToken))).status, 400);
  assert.equal((await call('/present', post({ ...intent, nodeId: 'absent' }, presentToken))).status, 404);
  assert.equal((await call('/present', post({ ...intent, issuedAt: new Date(0).toISOString() }, presentToken))).status, 409);
  const abort = new AbortController();
  const response = await fetch(`${base}/events`, { signal: abort.signal });
  const reader = response.body.getReader();
  await reader.read();
  const stateBefore = service.state;
  assert.equal((await call('/present', post(intent, presentToken))).status, 202);
  const frame = new TextDecoder().decode((await reader.read()).value);
  assert.match(frame, /event: view/);
  assert.match(frame, /view.focus/);
  assert.doesNotMatch(frame, /control.request/);
  assert.deepEqual(service.state, stateBefore);
  assert.equal((await call('/present', post(intent, presentToken))).status, 409);
  abort.abort();
  await reader.cancel().catch(() => {});
});

test('slow presentation viewers retain only the latest intent and close releases pending state', async () => {
  const service = await TwinService.create({ load: async () => ({ definition: definition() }), heartbeatMs: 60_000 });
  const writes = [];
  const sink = { write(frame) { writes.push(frame); return false; }, end() {} };
  try {
    service.streams.add(sink);
    const intent = { kind: 'view.focus', assemblyId: example.assemblyId, version: '1.0.0',
      nodeId: example.nodes[0].id, issuedAt: new Date().toISOString(), nonce: 'slow-first' };
    service.presentView(intent);
    assert.equal(writes.length, 1);
    assert.equal(service.streams.isCongested(sink), true);
    for (let i = 0; i < 100; i++) service.presentView({ ...intent, nonce: `slow-${i}` });
    assert.equal(writes.length, 1, 'a congested socket must not receive more writes');
    assert.equal(service.pendingViews.size, 1);
    assert.match(service.pendingViews.get(sink), /slow-99/);
    await service.close();
    assert.equal(service.pendingViews.size, 0);
    assert.equal(service.streams.size, 0);
  } finally { await service.close(); }
});

const frame = (value, signal = 'PLC.valve_01_status') => ({ type: 'telemetry', signal, value, ts: Date.now() });

test('health carries a trace id, asset resolution and bounded counters', async (t) => {
  const { base, call, post } = await startTwin(t, async () => ({ definition: definition(), assets: [manifest] }), { writeAccess });
  const health = await call('/health');
  assert.match(health.headers.get('x-request-id') ?? '', /^[A-Za-z0-9._:-]{8,128}$/);
  assert.deepEqual(health.body.assetResolution, { resolved: 1, unresolved: 0, served: 0 });
  assert.equal(typeof health.body.metrics.requests, 'number');
  assert.equal(health.body.metrics.telemetryRejected, 0);

  const rejected = post({ type: 'telemetry', signal: 'PLC.not_authorized', value: 1, ts: Date.now() }, telemetryToken);
  assert.equal((await call('/telemetry', rejected)).status, 403);
  const after = await call('/health');
  assert.equal(after.body.metrics.telemetryRejected, 1);

  const metrics = await fetch(`${base}/metrics`);
  const text = await metrics.text();
  assert.equal(metrics.status, 200);
  assert.match(text, /twinkit_twin_requests_total \d+/);
  assert.match(text, /twinkit_twin_telemetry_rejected_total 1/);
  assert.match(text, /twinkit_twin_assets_resolved 1/);
});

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

const telemetryToken = 'test-telemetry-credential-32-chars';
const reloadToken = 'test-reload-credential-32-chars-ok';
const sampleSignal = 'PLC.valve_01_status';
const writeAccess = { telemetry: { token: telemetryToken, signals: [sampleSignal, 'PLC.nothing_here'] }, reloadToken };

test('twin writes are disabled unless explicitly configured; reads remain open', async (t) => {
  let loads = 0;
  const { call, post } = await startTwin(t, async () => {
    loads += 1;
    return { definition: definition() };
  });
  assert.equal((await call('/telemetry', post(frame(45), telemetryToken))).status, 403);
  assert.equal((await call('/reload', post({}, reloadToken))).status, 403);
  assert.equal((await call('/definition')).status, 200);
  assert.equal((await call('/state')).body.frames, 0);
  assert.equal(loads, 1);
});

test('twin credentials are scoped to the operation and exact telemetry points', async (t) => {
  let loads = 0;
  const { call, post } = await startTwin(t, async () => ({ definition: definition(`1.0.${loads++}`) }), { writeAccess });
  const before = (await call('/state')).body;
  const denied = await call('/telemetry', { method: 'POST', body: '{not-json' });
  assert.equal(denied.status, 401, 'request authorization precedes JSON parsing');
  assert.match(denied.headers.get('www-authenticate'), /^Bearer\b/);
  assert.equal((await call('/telemetry', post(frame(45), reloadToken))).status, 401);
  assert.equal((await call('/reload', post({}, telemetryToken))).status, 401);
  assert.equal((await call('/reload', post({}))).status, 401);
  assert.equal((await call('/telemetry', post(frame(45, `${sampleSignal}.other`), telemetryToken))).status, 403);
  assert.deepEqual((await call('/state')).body, before);
  assert.equal(loads, 1);

  assert.equal((await call('/telemetry', post(frame(45), telemetryToken))).status, 202);
  assert.equal((await call('/state')).body.frames, 1);
  assert.equal((await call('/reload', post({}, reloadToken))).status, 200);
  assert.equal((await call('/state')).body.version, '1.0.1');
});

test('partial and ambiguous write policies are rejected before loading the twin', async () => {
  const load = async () => { throw new Error('load must not be reached'); };
  await assert.rejects(TwinService.create({ load, writeAccess: { reloadToken: 'short' } }), /reload token/i);
  await assert.rejects(TwinService.create({ load, writeAccess: { telemetry: { token: telemetryToken, signals: [] } } }), /telemetry signals/i);
  await assert.rejects(TwinService.create({ load, writeAccess: { ...writeAccess, reloadToken: telemetryToken } }), /distinct/i);
});

test('the CLI rejects incomplete credentials and reuse of the registry token', () => {
  const cli = fileURLToPath(new URL('../dist/main.js', import.meta.url));
  const { TWIN_TELEMETRY_TOKEN, TWIN_TELEMETRY_SIGNALS, TWIN_RELOAD_TOKEN, REGISTRY_TOKEN, ...env } = process.env;
  // spawnSync's timeout kills the child, so a slow cold start on a loaded runner
  // is reported as a test failure rather than a slow test. The CLI exits in
  // milliseconds once it starts, so a generous ceiling costs nothing.
  const run = (vars) => spawnSync(process.execPath, [cli], { env: { ...env, ...vars }, encoding: 'utf8', timeout: 30_000 });
  const incomplete = run({ TWIN_TELEMETRY_TOKEN: telemetryToken });
  assert.equal(incomplete.status, 1);
  assert.match(incomplete.stderr, /set TWIN_TELEMETRY_TOKEN and TWIN_TELEMETRY_SIGNALS together/i);
  const reused = run({ TWIN_RELOAD_TOKEN: reloadToken, REGISTRY_TOKEN: reloadToken });
  assert.equal(reused.status, 1);
  assert.match(reused.stderr, /distinct from the registry token/i);
  assert.ok(!reused.stderr.includes(reloadToken));
});

test('telemetry moves only the bound joint and is counted', async (t) => {
  const { call, post } = await startTwin(t, async () => ({ definition: definition(), assets: [manifest] }), { writeAccess });

  const applied = await call('/telemetry', post(frame(45), telemetryToken));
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
  const unbound = await call('/telemetry', post(frame(45, 'PLC.nothing_here'), telemetryToken));
  assert.equal(unbound.status, 202);
  assert.deepEqual(unbound.body.moved, []);

  const state = await call('/state');
  assert.equal(state.body.frames, 2);
});

// The SSE watchdog is a wall-clock budget, not an assertion: this body finishes
// in well under a second, but a loaded CI runner can starve the event loop long
// enough that a 5 s test budget (or a 4 s stream budget) fires mid-read and
// reports a false failure on `expected another SSE event`. Every assertion below
// still has to pass — only the deadlines are loosened.
test('freshness expires with SSE open, ignores unbound frames, and leaves the pose intact', { timeout: 30_000 }, async (t) => {
  const abort = new AbortController();
  t.after(() => abort.abort());
  let next = definition();
  const { base, call, post } = await startTwin(t, async () => ({ definition: next }), {
    writeAccess, telemetryStaleAfterMs: 350,
  });
  const stream = await fetch(`${base}/events`, { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(25_000)]) });
  const decoder = stream.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  const readEvent = async () => {
    while (!buffer.includes('\n\n')) {
      const { value, done } = await decoder.read();
      assert.ok(!done, 'expected another SSE event');
      buffer += value;
    }
    const end = buffer.indexOf('\n\n');
    const event = buffer.slice(0, end);
    buffer = buffer.slice(end + 2);
    return JSON.parse(event.split('\ndata: ')[1]);
  };
  assert.equal((await readEvent()).telemetryStatus, 'idle');
  const ts = Date.now();
  const submit = (value, signal, timestamp) => call('/telemetry', post({ ...frame(value, signal), ts: timestamp }, telemetryToken));
  assert.equal((await submit(12, 'PLC.nothing_here', ts + 100)).body.state.telemetryStatus, 'idle');
  assert.equal((await readEvent()).telemetryStatus, 'idle');
  const received = await submit(45, sampleSignal, ts);
  assert.equal(received.body.state.telemetryStatus, 'fresh', 'another point has an independent timestamp');
  const fresh = await readEvent();
  assert.equal(fresh.telemetryStatus, 'fresh');
  const stopped = await readEvent();
  assert.equal(stopped.telemetryStatus, 'stale');
  assert.deepEqual(stopped, { ...fresh, telemetryStatus: 'stale' });
  assert.equal((await call('/health')).body.telemetryStatus, 'stale');
  for (const [value, timestamp] of [[0, ts - 1], [45, ts], [0, ts]]) {
    const refused = await submit(value, sampleSignal, timestamp);
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error.code, 'telemetry_not_newer');
    assert.deepEqual((await call('/state')).body, stopped, 'rejection must not change pose, count or freshness');
  }
  assert.deepEqual((await call('/scene')).body.state, stopped);
  const unbound = await submit(12, 'PLC.nothing_here', ts + 101);
  assert.equal(unbound.body.state.telemetryStatus, 'stale');
  assert.deepEqual(await readEvent(), unbound.body.state, 'rejected frames must not be broadcast');
  assert.deepEqual((await submit(45, sampleSignal, ts + 1)).body.state.joints, stopped.joints, 'a newer sample with the same value still refreshes');
  assert.equal((await readEvent()).telemetryStatus, 'fresh');
  await call('/reload', post({}, reloadToken));
  assert.equal((await call('/state')).body.telemetryStatus, 'fresh', 'same scene keeps freshness and pose');
  next = definition('1.1.0');
  await call('/reload', post({}, reloadToken));
  const switched = await readEvent();
  assert.equal(switched.telemetryStatus, 'idle');
  assert.equal(switched.frames, 0);
  await decoder.cancel();
});

test('the per-point ordering watermark survives reloads and resets with a new service', async (t) => {
  let next = definition();
  const active = await startTwin(t, async () => ({ definition: next }), { writeAccess });
  const ts = Date.now();
  const original = { ...frame(45), ts };
  const submit = (twin, payload) => twin.call('/telemetry', twin.post(payload, telemetryToken));
  assert.equal((await submit(active, original)).status, 202);

  assert.equal((await active.call('/reload', active.post({}, reloadToken))).body.reloaded, false);
  assert.equal((await submit(active, original)).status, 409);
  next = { ...definition(), nodes: null };
  assert.equal((await active.call('/reload', active.post({}, reloadToken))).status, 422);
  assert.equal((await submit(active, { ...original, ts: ts - 1 })).status, 409);

  next = definition('1.1.0');
  assert.equal((await active.call('/reload', active.post({}, reloadToken))).body.reloaded, true);
  assert.equal((await submit(active, original)).status, 409);
  const switched = (await active.call('/state')).body;
  assert.equal(switched.frames, 0);
  assert.equal(switched.telemetryStatus, 'idle');
  assert.equal((await submit(active, { ...original, ts: ts + 1 })).status, 202);

  const restarted = await startTwin(t, async () => ({ definition: next }), { writeAccess });
  assert.equal((await submit(restarted, original)).status, 202, 'a new process has no stored watermark');
});

test('concurrent deliveries of the same sample increment the frame count only once', async (t) => {
  const { call, post } = await startTwin(t, async () => ({ definition: definition() }), { writeAccess });
  const payload = frame(45);
  const responses = await Promise.all([
    call('/telemetry', post(payload, telemetryToken)),
    call('/telemetry', post(payload, telemetryToken)),
  ]);
  assert.deepEqual(responses.map(({ status }) => status).sort(), [202, 409]);
  assert.equal((await call('/state')).body.frames, 1);
});

test('HTTP ingest requires a non-negative safe integer timestamp', async (t) => {
  const { call, post } = await startTwin(t, async () => ({ definition: definition() }), { writeAccess });
  for (const ts of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const refused = await call('/telemetry', post({ ...frame(45), ts }, telemetryToken));
    assert.equal(refused.status, 400);
    assert.equal(refused.body.error.code, 'invalid_timestamp');
  }
  assert.equal((await call('/state')).body.frames, 0);
  assert.equal((await call('/telemetry', post({ ...frame(45), ts: 0 }, telemetryToken))).status, 202);
});

test('rejects invalid telemetry timeouts before loading a scene', async () => {
  const load = async () => { throw new Error('load must not be reached'); };
  for (const telemetryStaleAfterMs of [0, 1.5, -1, 2 ** 31, Infinity, NaN]) {
    await assert.rejects(TwinService.create({ load, telemetryStaleAfterMs }), /TWIN_TELEMETRY_STALE_AFTER_MS/);
  }
});

test('the CLI rejects an invalid telemetry freshness setting', () => {
  const cli = fileURLToPath(new URL('../dist/main.js', import.meta.url));
  const result = spawnSync(process.execPath, [cli, '--definition', 'unused.json'], {
    env: { ...process.env, TWIN_TELEMETRY_STALE_AFTER_MS: '1e3' }, encoding: 'utf8', timeout: 30_000,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /TWIN_TELEMETRY_STALE_AFTER_MS/);
});

test('malformed telemetry is rejected', async (t) => {
  const { call, post } = await startTwin(t, async () => ({ definition: definition() }), { writeAccess });
  assert.equal((await call('/telemetry', post({ type: 'telemetry', signal: 'x' }, telemetryToken))).status, 400);
  assert.equal((await call('/telemetry', post({ hello: 'world' }, telemetryToken))).status, 400);

  const badJson = await call('/telemetry', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${telemetryToken}` },
    body: '{nope',
  });
  assert.equal(badJson.status, 400);
});

test('reload swaps the definition atomically and survives a bad one', async (t) => {
  let next = definition('1.0.0');
  const { call, post } = await startTwin(t, async () => ({ definition: next }), { writeAccess });

  const extra = {
    id: 'valve_spare_01',
    assetId: 'lib_valve_demo_v1',
    assetNodeId: 'valve_body_01',
    transform: { position: [0, 0, 0], rotation: [0, 0, 0, 1] },
  };
  next = { ...definition('1.1.0'), nodes: [...definition().nodes, extra] };

  const reloaded = await call('/reload', post({}, reloadToken));
  assert.equal(reloaded.status, 200);
  assert.equal(reloaded.body.version, '1.1.0');
  assert.equal((await call('/health')).body.nodes, 5);

  next = { assemblyId: 'broken', version: '2.0.0', nodes: 'nope' };
  const refused = await call('/reload', post({}, reloadToken));
  assert.equal(refused.status, 422);
  assert.equal(refused.body.serving, 'tyz_station_001@1.1.0', 'the running twin is untouched');
  assert.equal((await call('/health')).body.nodes, 5);
});

test('a reload whose asset disappeared keeps the old scene', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'twinkit-stale-asset-'));
  const glb = path.join(dir, 'valve.glb');
  copyFileSync(path.join(repo, 'examples/joint-animation/valve.glb'), glb);
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let next = definition('1.0.0');
  const { call, post } = await startTwin(
    t,
    async () => ({ definition: next, assets: [manifest] }),
    { writeAccess, libraryDir: dir },
  );
  const before = (await call('/scene')).body;
  assert.equal((await call('/health')).body.version, '1.0.0');

  unlinkSync(glb);
  next = definition('1.1.0');
  const refused = await call('/reload', post({}, reloadToken));
  assert.equal(refused.status, 422);
  assert.match(refused.body.error.message, /valve\.glb|asset|GLB|missing|ENOENT/i);

  // The failed candidate must not replace the served snapshot.
  const health = (await call('/health')).body;
  assert.equal(health.version, '1.0.0');
  assert.equal((await call('/scene')).body.sceneId, before.sceneId);

  copyFileSync(path.join(repo, 'examples/joint-animation/valve.glb'), glb);
  const reloaded = await call('/reload', post({}, reloadToken));
  assert.equal(reloaded.status, 200);
  assert.equal(reloaded.body.version, '1.1.0');
  assert.equal((await call('/health')).body.version, '1.1.0');
  assert.notEqual((await call('/scene')).body.sceneId, before.sceneId);
});

test('a slow reload does not expose a candidate or let another reload overtake it', async (t) => {
  const entered = Promise.withResolvers();
  const candidate = Promise.withResolvers();
  let loads = 0;
  const { call, post } = await startTwin(t, async () => {
    if (loads++ === 0) return { definition: definition() };
    entered.resolve();
    return candidate.promise;
  }, { writeAccess });
  const oldScene = (await call('/scene')).body;
  const pending = call('/reload', post({}, reloadToken));
  await entered.promise;
  try {
    assert.equal((await call('/reload', post({}, reloadToken))).status, 409);
    assert.deepEqual((await call('/scene')).body, oldScene);
  } finally {
    candidate.resolve({ definition: definition('1.1.0') });
  }
  assert.equal((await pending).status, 200);
  assert.notEqual((await call('/scene')).body.sceneId, oldScene.sceneId);
  assert.equal(loads, 2);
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
  const { base, call, post } = await startTwin(t, async () => ({ definition: definition(), assets: [manifest] }), { writeAccess });
  const { sceneId } = (await call('/scene')).body;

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
  assert.equal(JSON.parse(first.split('data: ')[1].trim()).sceneId, sceneId);

  const applied = await fetch(`${base}/telemetry`, post(frame(30), telemetryToken));
  assert.equal(applied.status, 202);
  await applied.json();
  const second = decoder.decode((await reader.read()).value);
  assert.match(second, /event: state/);
  assert.match(second, /valve_handwheel_01/);
  assert.equal(JSON.parse(second.split('data: ')[1].trim()).sceneId, sceneId);

  await reader.cancel();
});

test('scene, catalog, bytes and pose switch together; rejected reloads preserve the active scene', async (t) => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
  const os = await import('node:os');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'twinkit-twin-lib-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'glb'), { recursive: true });
  const file = path.join(dir, 'glb', 'demo.glb');
  const glb = readFileSync(path.join(repo, 'examples/joint-animation/valve.glb'));
  const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
  await writeFile(file, glb);
  const assetManifest = { ...manifest, glb: { uri: 'glb/demo.glb', bytes: glb.length, sha256: digest(glb) } };
  const original = { definition: definition(), assets: [assetManifest] };
  let next = original;
  const { call, base, post } = await startTwin(t, async () => next, { libraryDir: dir, writeAccess });
  const originalScene = (await call('/scene')).body;
  assert.match(originalScene.sceneId, /^[a-f0-9]{64}$/);
  const uri = originalScene.catalog[0].glb.uri;
  assert.equal(uri, `assets/${digest(glb)}.glb`);
  assert.deepEqual((await call('/catalog.json')).body, originalScene.catalog);
  assert.equal((await call('/definition')).body.sceneId, originalScene.sceneId);
  assert.equal(originalScene.state.sceneId, originalScene.sceneId);
  const assertServed = async (resource, expected) => {
    const response = await fetch(`${base}/${resource}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'model/gltf-binary');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected);
  };
  await assertServed(uri, glb);
  await call('/telemetry', post(frame(35), telemetryToken));
  const before = (await call('/scene')).body;
  assert.equal(before.state.frames, 1);
  assert.equal((await call('/reload', post({}, reloadToken))).body.reloaded, false);
  assert.deepEqual((await call('/scene')).body, before, 'reloading identical content does not reset live positions');

  next = { definition: definition('2.0.0'), assets: [] };
  assert.equal((await call('/reload', post({}, reloadToken))).status, 422, 'missing manifest');
  next = { definition: definition('2.0.0'), assets: [{ ...assetManifest, glb: { ...assetManifest.glb, uri: 'glb/missing.glb' } }] };
  assert.equal((await call('/reload', post({}, reloadToken))).status, 422, 'missing GLB');

  const changed = Buffer.from(glb);
  changed[changed.length - 1] ^= 1;
  await writeFile(file, changed);
  next = { definition: definition('2.0.0'), assets: [assetManifest] };
  assert.equal((await call('/reload', post({}, reloadToken))).status, 422, 'hash mismatch');
  assert.deepEqual((await call('/scene')).body, before);
  await assertServed(uri, glb);

  const nextDef = definition('2.0.0');
  nextDef.nodes.pop();
  next = { definition: nextDef, assets: [{ ...assetManifest, glb: { ...assetManifest.glb, sha256: digest(changed) } }] };
  assert.equal((await call('/reload', post({}, reloadToken))).status, 200);
  const active = (await call('/scene')).body;
  assert.notEqual(active.sceneId, originalScene.sceneId);
  assert.equal(active.definition.nodes.length, 3);
  assert.equal(active.state.version, '2.0.0');
  assert.equal(active.state.sceneId, active.sceneId);
  assert.equal(active.state.frames, 0);
  assert.equal((await call(`/${uri}`)).status, 404, 'the old URI never aliases the new bytes');
  await assertServed(active.catalog[0].glb.uri, changed);

  await writeFile(file, glb);
  next = original;
  assert.equal((await call('/reload', post({}, reloadToken))).status, 200);
  assert.equal((await call('/scene')).body.sceneId, originalScene.sceneId);
  await assertServed(uri, glb);
  assert.equal((await call('/health')).body.servedAssets, 1);
});
