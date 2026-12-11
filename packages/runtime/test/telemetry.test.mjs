import assert from 'node:assert/strict';
import test from 'node:test';

import {
  backoffDelay,
  createWebSocketSource,
  TelemetryLink,
  TwinRuntime,
  WebSocketTelemetrySource,
} from '../dist/index.js';
import { createMockGateway } from '../../../scripts/lib/mock-gateway.js';

const identity = [0, 0, 0, 1];
const identityMatrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

const definition = {
  assemblyId: 'telemetry_demo',
  version: '1.0.0',
  nodes: [
    {
      id: 'valve_stem_01',
      assetId: 'lib_valve_demo_v1',
      assetNodeId: 'valve_stem_01',
      transform: { position: [0, 0, 0], rotation: identity },
      constraints: [{ type: 'fixed', axis: [0, 1, 0] }],
    },
    {
      id: 'valve_handwheel_01',
      assetId: 'lib_valve_demo_v1',
      assetNodeId: 'valve_handwheel_01',
      parentId: 'valve_stem_01',
      transform: { position: [0, 0.4, 0], rotation: identity },
      constraints: [
        { type: 'revolute', axis: [0, 1, 0], limits: [0, 90], dataBinding: 'PLC.valve_01_status' },
      ],
    },
  ],
};

const manifest = {
  schemaVersion: 1,
  assetId: 'lib_valve_demo_v1',
  version: '1.0.0',
  units: 'm',
  rootId: 'root',
  triangleCount: 1952,
  glb: { uri: 'valve.glb', bytes: 4128 },
  source: { type: 'gltf', name: 'valve.glb' },
  bounds: { min: [-0.5, -0.1, -0.5], max: [0.5, 0.9, 0.5] },
  nodes: [
    { id: 'root', name: 'valve_stem_01', kind: 'assembly', meshIndex: null, transform: identityMatrix },
    { id: 'hw', name: 'valve_handwheel_01', kind: 'part', meshIndex: 1, transform: identityMatrix },
  ],
};

const frame = (value, ts, signal = 'PLC.valve_01_status') => ({
  type: 'telemetry',
  signal,
  value,
  ts,
});

const close = (a, b) => Math.abs(a - b) < 1e-9;

const newRuntime = () => new TwinRuntime({ definition, assets: [manifest] });

const handwheel = (runtime) => runtime.scene.find((node) => node.id === 'valve_handwheel_01');

async function waitFor(predicate, { timeout = 5000, interval = 20, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

/** Deterministic socket double: no timers, no network. */
class FakeSocket {
  constructor({ openImmediately = true } = {}) {
    this.readyState = 0;
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;
    this.closed = false;
    this.openImmediately = openImmediately;
  }

  open() {
    this.readyState = 1;
    this.onopen?.({});
  }

  deliver(payload) {
    this.onmessage?.({ data: typeof payload === 'string' ? payload : JSON.stringify(payload) });
  }

  /** Simulate the peer hanging up (or a transport failure). */
  drop(code = 1006) {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({ code });
  }

  close() {
    this.drop(1000);
  }
}

test('a frame poses the bound joint and is reported as applied', () => {
  const runtime = newRuntime();
  const link = new TelemetryLink(runtime);
  assert.equal(link.stats.applied, 0);
  const frames = [];
  const linked = new TelemetryLink(runtime, { onFrame: (value) => frames.push(value) });

  const result = linked.ingest(frame(90, 1000));

  assert.deepEqual(result.nodeIds, ['valve_handwheel_01']);
  assert.equal(frames.length, 1);
  assert.equal(linked.stats.applied, 1);
  assert.equal(linked.stats.received, 1);
  assert.equal(link.stats.applied, 0, 'each link keeps its own counters');

  const node = handwheel(runtime);
  assert.equal(node.jointValue, 90);
  assert.ok(close(node.rotation[1], Math.SQRT1_2));
  assert.ok(close(node.rotation[3], Math.SQRT1_2));
  assert.equal(node.localMatrix?.length, 16);
});

test('limits clamp the pose and the clamp is visible in the state', () => {
  const runtime = newRuntime();
  const link = new TelemetryLink(runtime);

  link.ingest(frame(400, 1000));
  assert.equal(handwheel(runtime).jointValue, 90);

  link.ingest(frame(-30, 2000));
  assert.equal(handwheel(runtime).jointValue, 0);
  assert.equal(link.stats.applied, 2);
});

test('a prismatic joint follows telemetry by translating', () => {
  const runtime = new TwinRuntime({
    definition: {
      ...definition,
      nodes: [
        definition.nodes[0],
        {
          ...definition.nodes[1],
          constraints: [
            { type: 'prismatic', axis: [0, 1, 0], limits: [0, 0.2], dataBinding: 'PLC.valve_01_status' },
          ],
        },
      ],
    },
    assets: [manifest],
  });

  runtime.applyTelemetry(frame(0.05, 1000));
  const node = handwheel(runtime);
  assert.equal(node.jointValue, 0.05);
  assert.ok(close(node.position[1], 0.45));
  assert.deepEqual(node.rotation, identity);

  // A replayed frame is the same pose, not another 5 cm of travel.
  runtime.applyTelemetry(frame(0.05, 1000));
  assert.ok(close(node.position[1], 0.45));
});

test('invalid, unknown-signal and stale frames never touch the scene', () => {
  const runtime = newRuntime();
  const rejects = [];
  const errors = [];
  const link = new TelemetryLink(runtime, {
    onReject: (reason, input) => rejects.push([reason, input]),
    onError: (error) => errors.push(error.message),
  });

  assert.equal(link.ingest('not json'), undefined);
  assert.equal(link.ingest({ type: 'telemetry', signal: 'x' }), undefined);
  assert.equal(link.ingest(frame(1, 1000, 'PLC.unknown')), undefined);

  link.ingest(frame(30, 2000));
  // Older than the frame already applied: dropped rather than rewinding.
  assert.equal(link.ingest(frame(90, 1500)), undefined);

  assert.equal(link.stats.received, 5);
  assert.equal(link.stats.applied, 1);
  assert.equal(link.stats.rejected, 2);
  assert.equal(link.stats.unmatched, 1);
  assert.equal(link.stats.stale, 1);
  assert.equal(handwheel(runtime).jointValue, 30);
  assert.deepEqual(rejects.map(([reason]) => reason), ['invalid', 'invalid', 'unmatched', 'stale']);
  assert.equal(errors.length, 2);
});

test('staleness is measured on the link clock', () => {
  let now = 1_000;
  const link = new TelemetryLink(newRuntime(), { now: () => now, staleAfterMs: 500 });

  assert.equal(link.isStale(), true, 'no frame yet counts as stale');

  link.ingest(frame(10, 1_000));
  assert.equal(link.isStale(), false);

  now = 1_400;
  assert.equal(link.isStale(), false);

  now = 1_600;
  assert.equal(link.isStale(), true);
});

test('connect forwards source status and frames', () => {
  const runtime = newRuntime();
  const statuses = [];
  const link = new TelemetryLink(runtime, { onStatus: (status) => statuses.push(status) });

  const source = {
    kind: 'stub',
    handlers: undefined,
    start(handlers) {
      this.handlers = handlers;
    },
    stop() {
      this.stopped = true;
    },
  };

  link.connect(source);
  assert.equal(link.status, 'connecting');
  source.handlers.onStatus('live', 'stub');
  assert.equal(link.status, 'live');
  source.handlers.onFrame(frame(45, 10));
  assert.equal(handwheel(runtime).jointValue, 45);

  link.stop();
  assert.equal(link.status, 'closed');
  assert.equal(source.stopped, true);
  assert.deepEqual(statuses, ['connecting', 'live', 'closed']);
});

test('poseNode is idempotent and rejects what it cannot solve', () => {
  const runtime = newRuntime();

  const first = runtime.poseNode('valve_handwheel_01', 45);
  const second = runtime.poseNode('valve_handwheel_01', 45);
  assert.deepEqual(first.rotation, second.rotation);
  assert.deepEqual(first.localMatrix, second.localMatrix);
  assert.equal(first.posed, true);
  assert.deepEqual(runtime.authoredRotationOf('valve_handwheel_01'), identity);

  assert.throws(() => runtime.poseNode('missing', 0), /Unknown node/);

  const slider = new TwinRuntime({
    definition: {
      ...definition,
      nodes: [
        definition.nodes[0],
        {
          ...definition.nodes[1],
          constraints: [{ type: 'prismatic', axis: [0, 1, 0], limits: [0, 0.2] }],
        },
      ],
    },
    assets: [manifest],
  });
  const slid = slider.poseNode('valve_handwheel_01', 0.1);
  assert.equal(slid.motion, 'prismatic');
  assert.ok(close(slid.position[1], 0.5));
  assert.deepEqual(slid.rotation, identity);
  assert.deepEqual(slider.authoredPoseOf('valve_handwheel_01').position, [0, 0.4, 0]);

  // Replaying a prismatic value must not walk the part down the axis.
  const replayed = slider.poseNode('valve_handwheel_01', 0.1);
  assert.deepEqual(replayed.localMatrix, slid.localMatrix);
});

test('backoff doubles and stops at the ceiling', () => {
  assert.deepEqual([0, 1, 2, 3].map((attempt) => backoffDelay(attempt)), [500, 1000, 2000, 4000]);
  assert.equal(backoffDelay(20), 8000);
  assert.equal(backoffDelay(0, { minDelayMs: 100, maxDelayMs: 250 }), 100);
  assert.equal(backoffDelay(9, { minDelayMs: 100, maxDelayMs: 250 }), 250);
  // The exponent is capped before exponentiation: no Infinity is ever formed,
  // so an unbounded retry count still returns a finite, capped delay.
  assert.equal(backoffDelay(1e6), 8000);
  assert.equal(backoffDelay(Number.MAX_SAFE_INTEGER, { minDelayMs: 1, maxDelayMs: 60000 }), 60000);
});

test('a dropped socket is retried and the link returns to live', () => {
  const sockets = [];
  const statuses = [];
  const link = new TelemetryLink(newRuntime(), { onStatus: (status) => statuses.push(status) });

  const source = new WebSocketTelemetrySource({
    url: 'ws://example.invalid/telemetry',
    factory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      queueMicrotask(() => socket.open());
      return socket;
    },
    // Immediate retries keep the test free of real waiting.
    timers: { setTimeout: (callback) => { queueMicrotask(callback); return 0; }, clearTimeout: () => {} },
    maxRetries: 2,
  });

  link.connect(source);
  assert.equal(sockets.length, 1);

  return waitFor(() => link.status === 'live', { label: 'first connection' })
    .then(() => {
      sockets[0].deliver(frame(12, 1_000));
      assert.equal(link.stats.applied, 1);
      sockets[0].drop();
      return waitFor(() => sockets.length === 2, { label: 'retry socket' });
    })
    .then(() => waitFor(() => link.status === 'live', { label: 'reconnected' }))
    .then(() => {
      assert.deepEqual(statuses, ['connecting', 'live', 'retrying', 'live']);
      link.stop();
    });
});

test('a source with reconnect disabled closes instead of looping', () => {
  const statuses = [];
  const socket = new FakeSocket();
  const source = new WebSocketTelemetrySource({
    url: 'ws://example.invalid/telemetry',
    factory: () => socket,
    reconnect: false,
  });
  source.start({ onFrame: () => {}, onStatus: (status) => statuses.push(status) });
  socket.drop(1011);
  assert.deepEqual(statuses, ['connecting', 'closed']);
});

test('the WebSocket transport exposes no way to send', () => {
  const source = createWebSocketSource('ws://example.invalid/telemetry');
  assert.equal(typeof source.send, 'undefined');
  assert.equal(source.kind, 'websocket');
});

test('a real gateway feeds a real socket end to end', async (t) => {
  const gateway = await createMockGateway({ port: 0, hz: 25, scenario: 'sweep', periodMs: 500 });
  t.after(() => gateway.close());

  const runtime = newRuntime();
  const frames = [];
  const link = new TelemetryLink(runtime, {
    onFrame: (value) => frames.push(value),
    // The gateway timestamps with Date.now(), which is also the default clock.
    staleAfterMs: 2000,
  });
  link.connect(createWebSocketSource({ url: gateway.url, maxRetries: 1 }));
  t.after(() => link.stop());

  await waitFor(() => link.stats.applied >= 3, { label: 'three applied frames' });

  const node = handwheel(runtime);
  assert.equal(link.status, 'live');
  assert.ok(gateway.stats.framesSent >= 1);
  assert.equal(link.stats.rejected, 0);
  assert.equal(link.stats.stale, 0);
  assert.deepEqual(frames.at(-1).nodeIds, ['valve_handwheel_01']);
  assert.ok(node.jointValue >= 0 && node.jointValue <= 90);
  assert.equal(node.localMatrix?.length, 16);
  assert.equal(link.isStale(), false);

  const firstAngle = node.jointValue;
  await waitFor(() => handwheel(runtime).jointValue !== firstAngle, { label: 'a new angle' });
  assert.ok(link.stats.applied >= 4);
});

test('an unbound signal cannot make a dead link look fresh', () => {
  let now = 1_000;
  const link = new TelemetryLink(newRuntime(), { now: () => now, staleAfterMs: 500 });

  link.ingest(frame(10, 1_000));
  assert.equal(link.isStale(), false);

  // Well-formed, accepted, and bound to nothing: it must not stamp lastFrameAt.
  // `apps/twin` already documents this rule for its own status; the link is the
  // other implementation of the same contract.
  assert.equal(link.ingest(frame(11, 1_400, 'PLC.nothing_binds_this')), undefined);
  assert.equal(link.stats.unmatched, 1);

  now = 1_600;
  assert.equal(link.isStale(), true, 'the applied frame is now 600 ms old');
});

test('two frames stamped the same instant cannot both apply', () => {
  const runtime = newRuntime();
  const link = new TelemetryLink(runtime);

  link.ingest(frame(10, 1_000));
  assert.equal(link.ingest(frame(20, 1_000)), undefined, 'equal timestamps are unorderable');

  assert.equal(link.stats.duplicate, 1);
  assert.equal(link.stats.stale, 0);
  assert.equal(handwheel(runtime).jointValue, 10, 'the frame already on screen wins');
});

test('a closed link refuses frames from a source it no longer owns', () => {
  const runtime = newRuntime();
  const link = new TelemetryLink(runtime);

  link.ingest(frame(10, 1_000));
  link.stop();
  assert.equal(link.ingest(frame(20, 2_000)), undefined);

  assert.equal(link.stats.applied, 1);
  assert.equal(link.stats.received, 1, 'a closed link does not even count the frame');
  assert.equal(link.isStale(), true, 'a closed link is never fresh');
});

test('a producer clock reset re-establishes the baseline instead of blocking forever', () => {
  const runtime = newRuntime();
  const link = new TelemetryLink(runtime, { staleAfterMs: 500 });

  link.ingest(frame(10, 1_000_000));

  // A genuinely late packet is still dropped: 100 ms behind, inside the window.
  assert.equal(link.ingest(frame(20, 999_900)), undefined);
  assert.equal(link.stats.stale, 1);
  assert.equal(link.stats.clockResets, 0);

  // A jump far past the window is a restarted clock, not a late frame. Keeping
  // the high-water mark would reject this signal for the life of the process.
  assert.ok(link.ingest(frame(30, 100)));
  assert.equal(link.stats.clockResets, 1);
  assert.equal(handwheel(runtime).jointValue, 30);

  // And the reset baseline is in force: the next frame orders against 100.
  assert.equal(link.ingest(frame(40, 90)), undefined);
  assert.equal(link.stats.stale, 2);
});
