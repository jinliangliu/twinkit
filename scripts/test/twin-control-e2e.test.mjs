import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { TwinService } from '../../apps/twin/dist/server.js';
import { createMockControlBackend } from '../lib/mock-control-backend.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (relative) => JSON.parse(readFileSync(path.join(repo, relative), 'utf8'));
const definition = read('examples/valve-assembly/Assembly_Definition.json');
const manifest = read('examples/joint-animation/valve.asset.json');

const SIGNAL = 'PLC.valve_01_status';
const TELEMETRY_TOKEN = 'e2e_telemetry_credential_32_chars';
const CONTROL_TOKEN = 'e2e_control_credential_32_chars_ok';
const HANDWHEEL = 'valve_handwheel_01';
const STEM = 'valve_stem_01';

async function startWorld(t, { rejectNodes = [] } = {}) {
  let backend;
  const twin = await TwinService.create({
    load: async () => ({ definition: structuredClone(definition), assets: [manifest], label: 'e2e' }),
    heartbeatMs: 60_000,
    writeAccess: { telemetry: { token: TELEMETRY_TOKEN, signals: [SIGNAL] } },
    control: {
      nodes: [HANDWHEEL, STEM],
      transport: async (request) => {
        const response = await fetch(`${backend.base}/control`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${CONTROL_TOKEN}`,
          },
          body: JSON.stringify(request),
        });
        const body = await response.json();
        if (!response.ok) throw new Error(body.error?.message ?? `HTTP ${response.status}`);
        return body;
      },
    },
  });

  const server = createServer((req, res) => {
    twin.handler(req, res).catch((error) => {
      res.writeHead(500);
      res.end(String(error));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  backend = await createMockControlBackend({
    twinUrl: base,
    telemetryToken: TELEMETRY_TOKEN,
    controlToken: CONTROL_TOKEN,
    delayMs: 0,
    rejectNodes,
  });

  t.after(async () => {
    await backend.close();
    await twin.close();
    await new Promise((resolve) => server.close(resolve));
  });

  const call = async (path, body) => {
    const response = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const state = async () => (await (await fetch(`${base}/state`)).json());
  const joint = async (id) => (await state()).joints.find((item) => item.nodeId === id);

  return { base, call, state, joint, backend, twin };
}

const request = (nodeId, value, nonce) => ({
  type: 'control.request',
  nodeId,
  command: 'setAngle',
  value,
  nonce,
});

test('service roots explain themselves instead of returning a bare 404', async (t) => {
  const { base, backend } = await startWorld(t);
  const twinRoot = await (await fetch(`${base}/`)).json();
  assert.equal(twinRoot.service, 'twinkit-twin');
  assert.ok(twinRoot.routes.includes('/control'));
  const controlRoot = await (await fetch(`${backend.base}/control`)).json();
  assert.equal(controlRoot.method, 'POST');
  assert.equal(controlRoot.path, '/control');
});

test('a control intent travels through the twin to the backend and back as telemetry', async (t) => {
  const { call, joint, backend, state } = await startWorld(t);
  const before = await joint(HANDWHEEL);

  const result = await call('/control', request(HANDWHEEL, 45, 'nonce-accept-0001'));
  assert.equal(result.status, 200);
  assert.equal(result.body.accepted, true);
  assert.equal(result.body.ack.nonce, 'nonce-accept-0001');
  assert.equal(result.body.ack.telemetry.accepted, true);

  const after = await joint(HANDWHEEL);
  assert.equal(after.jointValue, 45, 'the backend telemetry must pose the bound joint');
  assert.notDeepEqual(after.localMatrix, before.localMatrix);
  assert.equal((await state()).frames, 1);
  assert.equal(backend.state().setpoints[HANDWHEEL], 45);
});

test('a replayed nonce is idempotent and a reused nonce with new content is refused', async (t) => {
  const { call, state } = await startWorld(t);
  const payload = request(HANDWHEEL, 30, 'nonce-idempotent-0002');

  const first = await call('/control', payload);
  assert.equal(first.status, 200);
  assert.equal((await state()).frames, 1);

  const replay = await call('/control', payload);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.ack.duplicate, true);
  assert.equal((await state()).frames, 1, 'a replay must not publish telemetry twice');

  const collision = await call('/control', request(HANDWHEEL, 31, 'nonce-idempotent-0002'));
  assert.equal(collision.status, 502);
  assert.equal(collision.body.error.code, 'control_failed');
  assert.match(collision.body.error.message, /different command/i);
  assert.equal((await state()).frames, 1);
});

test('the backend can refuse a node and the twin reports the reason', async (t) => {
  const { call, joint, state } = await startWorld(t, { rejectNodes: [STEM] });
  const before = await joint(STEM);

  const result = await call('/control', request(STEM, 60, 'nonce-refused-0003'));
  assert.equal(result.status, 200);
  assert.equal(result.body.accepted, false);
  assert.equal(result.body.ack.reason, 'node_not_allowed');
  assert.deepEqual(await joint(STEM), before);
  assert.equal((await state()).frames, 0);
});

test('the twin validates shape, node and allow-list before forwarding', async (t) => {
  const { call, backend } = await startWorld(t);

  assert.equal((await call('/control', { type: 'telemetry', signal: SIGNAL, value: 1, ts: 1 })).status, 400);
  assert.equal((await call('/control', request('no_such_node', 1, 'nonce-bad-0004'))).status, 404);
  assert.equal((await call('/control', request('valve_body_01', 1, 'nonce-bad-0005'))).status, 403);
  assert.equal(backend.state().requests, 0, 'invalid intents must not reach the backend');
});

test('a twin without a control backend advertises and enforces read-only control', async (t) => {
  const { TwinService: Service } = await import('../../apps/twin/dist/server.js');
  const twin = await Service.create({
    load: async () => ({ definition: structuredClone(definition), assets: [manifest] }),
  });
  const server = createServer((req, res) => {
    twin.handler(req, res).catch(() => { res.writeHead(500); res.end(); });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await twin.close();
    await new Promise((resolve) => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const health = await (await fetch(`${base}/health`)).json();
  assert.equal(health.controlEnabled, false);
  const response = await fetch(`${base}/control`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request(HANDWHEEL, 10, 'nonce-disabled-0006')),
  });
  assert.equal(response.status, 403);
  assert.equal((await response.json()).error.code, 'control_disabled');
});
