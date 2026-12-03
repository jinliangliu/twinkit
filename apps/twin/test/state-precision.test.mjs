/**
 * The opt-in state-stream precision.
 *
 * Two things are being pinned: the rounding itself (a value transform, not an
 * encoder), and the fact that turning it on changes only what leaves the
 * process — the pose the twin answers on `/state` stays full precision, so a
 * viewer and a direct reader never disagree about anything visible.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { TwinService } from '../dist/server.js';
import { quantizeJoints } from '../dist/state-precision.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const example = JSON.parse(readFileSync(path.join(repo, 'examples/valve-assembly/Assembly_Definition.json'), 'utf8'));
const manifest = JSON.parse(readFileSync(path.join(repo, 'examples/joint-animation/valve.asset.json'), 'utf8'));
const definition = () => structuredClone(example);

const telemetryToken = 'test-telemetry-credential-32-chars';
const sampleSignal = 'PLC.valve_01_status';
const writeAccess = { telemetry: { token: telemetryToken, signals: [sampleSignal] }, reloadToken: 'test-reload-credential-32-chars-ok' };

async function startTwin(t, options) {
  const service = await TwinService.create({
    load: async () => ({ definition: definition(), assets: [manifest] }),
    heartbeatMs: 60_000,
    writeAccess,
    ...options,
  });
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
  return `http://127.0.0.1:${server.address().port}`;
}

const post = (body) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${telemetryToken}` },
  body: JSON.stringify(body),
});

test('rounding is a value transform: same shape, input untouched', () => {
  const joint = {
    nodeId: 'valve_stem_01',
    jointValue: 12.3456789012,
    position: [0.1234567891, 1, -2.0000004],
    rotation: [0.0000001, 0, 0, 0.9999999],
    localMatrix: [0.7071067811865476, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1.23456789, 0, 0, 1],
  };
  const [rounded] = quantizeJoints([joint], 6);

  assert.equal(rounded.nodeId, 'valve_stem_01');
  assert.equal(rounded.jointValue, 12.345679);
  assert.deepEqual(rounded.position, [0.123457, 1, -2]);
  assert.deepEqual(rounded.rotation, [0, 0, 0, 1]);
  assert.equal(rounded.localMatrix[0], 0.707107);
  assert.equal(rounded.localMatrix[12], 1.234568);

  // The runtime's own arrays are shared with the scene graph; rounding in place
  // would corrupt the pose the twin keeps answering on /state.
  assert.equal(joint.jointValue, 12.3456789012);
  assert.equal(joint.localMatrix[0], 0.7071067811865476);
});

test('negative zero is normalised, and a missing matrix stays missing', () => {
  const [rounded] = quantizeJoints([
    { nodeId: 'a', jointValue: -1e-9, position: [0, 0, 0], rotation: [0, 0, 0, 1], localMatrix: undefined },
  ], 6);
  assert.ok(Object.is(rounded.jointValue, 0), 'expected +0, not -0');
  assert.equal(rounded.localMatrix, undefined);
});

test('an out-of-range precision stops the service instead of being ignored', async () => {
  for (const statePrecision of [Number.NaN, -1, 16, 2.5]) {
    await assert.rejects(
      () => TwinService.create({
        load: async () => ({ definition: definition(), assets: [manifest] }),
        statePrecision,
      }),
      /TWIN_STATE_PRECISION/,
      `statePrecision ${statePrecision} should be refused`,
    );
  }
});

test('the stream is rounded on the wire while /state keeps full precision', async (t) => {
  const base = await startTwin(t, { statePrecision: 6 });
  const events = await fetch(`${base}/events`);
  assert.equal(events.status, 200);
  const reader = events.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  const readEvent = async () => {
    while (!buffer.includes('\n\n')) {
      const { value, done } = await reader.read();
      assert.ok(!done, 'expected another SSE event');
      buffer += value;
    }
    const end = buffer.indexOf('\n\n');
    const event = buffer.slice(0, end);
    buffer = buffer.slice(end + 2);
    return JSON.parse(event.split('\ndata: ')[1]);
  };

  await readEvent(); // initial state
  await fetch(`${base}/telemetry`, post({ type: 'telemetry', signal: sampleSignal, value: 45, ts: Date.now() }));
  const frame_ = await readEvent();

  const joint = frame_.joints.find((item) => item.localMatrix);
  const decimals = (value) => (String(value).split('.')[1] ?? '').length;
  for (const value of joint.localMatrix) {
    assert.ok(decimals(value) <= 6, `localMatrix carried ${value}`);
  }
  for (const value of joint.position) assert.ok(decimals(value) <= 6, `position carried ${value}`);

  // The same pose read directly is not rounded: the switch changes egress, not
  // what the service believes the scene looks like.
  const state = await (await fetch(`${base}/state`)).json();
  const direct = state.joints.find((item) => item.localMatrix);
  assert.ok(
    JSON.stringify(direct.localMatrix).length >= JSON.stringify(joint.localMatrix).length,
    'direct read should not be shorter than the rounded frame',
  );

  const metrics = await (await fetch(`${base}/metrics`)).text();
  assert.match(metrics, /twinkit_twin_sse_frames_total [1-9]/);
  assert.match(metrics, /twinkit_twin_sse_bytes_total [1-9]/);

  await reader.cancel();
});
