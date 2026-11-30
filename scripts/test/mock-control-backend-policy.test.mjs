import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createMockControlBackend } from '../lib/mock-control-backend.js';

const TOKEN = 'policy_control_credential_32_chars_ok';
const TELEMETRY_TOKEN = 'policy_telemetry_credential_32_chars';
const SIGNAL = 'PLC.policy_test';

async function fakeTwin(t) {
  const frames = [];
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/telemetry') {
      res.writeHead(404);
      res.end();
      return;
    }
    const token = /^Bearer +(.+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (token !== TELEMETRY_TOKEN) {
      res.writeHead(401);
      res.end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    frames.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.writeHead(202);
    res.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { base: `http://127.0.0.1:${server.address().port}`, frames };
}

const intent = (nodeId, value, nonce, command = 'setAngle') => ({
  type: 'control.request',
  nodeId,
  command,
  value,
  nonce,
});

test('policy, persisted idempotency and audit survive a backend restart', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'twinkit-control-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const storeFile = path.join(dir, 'store.json');
  const twin = await fakeTwin(t);

  const options = {
    controlToken: TOKEN,
    twinUrl: twin.base,
    telemetryToken: TELEMETRY_TOKEN,
    signal: SIGNAL,
    allowedNodes: ['valve_handwheel_01', 'valve_stem_01', 'other_node_01'],
    rejectNodes: ['valve_stem_01'],
    deniedCommands: ['setPosition'],
    storeFile,
    auditLimit: 50,
    delayMs: 0,
  };

  let backend = await createMockControlBackend(options);
  t.after(() => backend.close());
  const call = async (body) => {
    const response = await fetch(`${backend.base}/control`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };

  const policy = await (await fetch(`${backend.base}/policy`)).json();
  assert.deepEqual(policy.allowedNodes, ['valve_handwheel_01', 'valve_stem_01', 'other_node_01']);
  assert.deepEqual(policy.deniedCommands, ['setPosition']);
  assert.equal(policy.persistentStore, storeFile);

  const accepted = await call(intent('valve_handwheel_01', 42, 'policy-accept-0001'));
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.accepted, true);
  assert.equal(twin.frames.length, 1);
  assert.equal(twin.frames[0].value, 42);

  const disallowed = await call(intent('not_in_allow_list', 10, 'policy-node-0002'));
  assert.equal(disallowed.body.accepted, false);
  assert.equal(disallowed.body.reason, 'node_not_allowed');

  const deniedCommand = await call(intent('valve_handwheel_01', 0.1, 'policy-command-0003', 'setPosition'));
  assert.equal(deniedCommand.body.reason, 'command_not_allowed');

  const replay = await call(intent('valve_handwheel_01', 42, 'policy-accept-0001'));
  assert.equal(replay.body.duplicate, true);
  assert.equal(twin.frames.length, 1, 'a replay must not publish telemetry twice');

  const collision = await call(intent('valve_handwheel_01', 43, 'policy-accept-0001'));
  assert.equal(collision.status, 409);

  const audit = await (await fetch(`${backend.base}/audit`)).json();
  assert.deepEqual(audit.entries.map((entry) => entry.decision), [
    'accepted', 'refused', 'refused', 'duplicate', 'collision',
  ]);
  assert.equal(audit.entries[0].accepted, true);
  assert.equal(audit.entries[0].value, 42);

  await backend.close();
  backend = await createMockControlBackend(options);
  const afterRestart = await call(intent('valve_handwheel_01', 42, 'policy-accept-0001'));
  assert.equal(afterRestart.body.duplicate, true, 'the nonce store must survive a restart');
  assert.equal(twin.frames.length, 1);
});
