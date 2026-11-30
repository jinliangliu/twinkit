import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTwinState, SceneSync } from '../../apps/viewer/src/scene-sync.ts';

const a = 'a'.repeat(64);
const b = 'b'.repeat(64);
const c = 'c'.repeat(64);
const state = (sceneId, frames = 0) => ({ sceneId, frames, assemblyId: 'test', version: '1.0.0', joints: [] });
const snapshot = (sceneId, frames) => ({ sceneId, state: state(sceneId, frames), definition: {}, catalog: [] });

function fixture(load, prepare) {
  const events = [];
  const controller = new SceneSync({
    load, prepare,
    commit: (candidate, pose) => events.push(['commit', candidate.sceneId, pose.frames]),
    discard: (candidate) => events.push(['discard', candidate.sceneId]),
    apply: (pose) => events.push(['apply', pose.sceneId, pose.frames]),
    onStatus: (status) => events.push([status.kind]),
  });
  return { controller, events };
}

const commits = (events) => events.filter(([kind]) => kind === 'commit' || kind === 'apply' || kind === 'discard');

test('Viewer reads telemetry freshness independently of the accepted frame count', () => {
  for (const status of ['idle', 'fresh', 'stale']) {
    assert.equal(parseTwinState({ ...state(a, 4), telemetryStatus: status }).telemetryStatus, status);
  }
  assert.equal(parseTwinState(state(a, 4)).telemetryStatus, 'unknown', 'older servers cannot prove freshness');
  assert.throws(() => parseTwinState({ ...state(a, 4), telemetryStatus: 'live' }), /telemetry status/);
});

test('loads a candidate off-screen and commits with its newest matching pose', async () => {
  let active = a;
  const candidate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const { controller, events } = fixture(async () => snapshot(active, 1), async (value) => {
    if (value.sceneId === b) { started.resolve(); await candidate.promise; }
    return value;
  });
  await controller.retry();
  active = b;
  const switching = controller.receive(state(b, 2));
  await started.promise;
  void controller.receive(state(b, 8));
  assert.deepEqual(commits(events), [['commit', a, 1]]);
  candidate.resolve();
  await switching;
  assert.deepEqual(commits(events), [['commit', a, 1], ['commit', b, 8]]);
});

test('failed candidates keep old content, do not retry each frame, and can be retried explicitly', async () => {
  let active = a;
  let fail = true;
  let attempts = 0;
  const { controller, events } = fixture(async () => snapshot(active, 1), async (value) => {
    if (value.sceneId === b) {
      attempts++;
      if (fail) throw new Error('GLB unavailable');
    }
    return value;
  });
  await controller.retry();
  active = b;
  await controller.receive(state(b, 1));
  await controller.receive(state(b, 2));
  assert.equal(attempts, 1);
  assert.deepEqual(commits(events), [['commit', a, 1]]);
  assert.equal(events.at(-1)[0], 'failed');
  fail = false;
  await controller.retry();
  assert.deepEqual(commits(events).at(-1), ['commit', b, 2]);
  await controller.receive(state(b, 0)); // SSE ready can reset the counter after a restart.
  assert.deepEqual(commits(events).at(-1), ['apply', b, 0]);
});

test('discards a superseded candidate and commits the newest scene, including rollback', async () => {
  let active = a;
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const { controller, events } = fixture(async () => snapshot(active, 0), async (value) => {
    if (value.sceneId === b) { started.resolve(); await gate.promise; }
    return value;
  });
  await controller.retry();
  active = b;
  const switching = controller.receive(state(b, 1));
  await started.promise;
  active = c;
  void controller.receive(state(c, 2));
  gate.resolve();
  await switching;
  assert.deepEqual(commits(events), [['commit', a, 0], ['discard', b], ['commit', c, 2]]);
  active = a;
  await controller.receive(state(a, 0));
  assert.deepEqual(commits(events).at(-1), ['commit', a, 0]);
});

test('a new snapshot replaces cached freshness at the same frame count', async () => {
  let active = { ...snapshot(a, 1), state: { ...state(a, 1), telemetryStatus: 'fresh' } };
  const applied = [];
  const controller = new SceneSync({
    load: async () => active, prepare: async (value) => value,
    commit: (_, pose) => applied.push(pose.telemetryStatus),
    apply: (pose) => applied.push(pose.telemetryStatus), discard() {}, onStatus() {},
  });
  await controller.receive(active.state);
  active = { ...active, state: { ...active.state, telemetryStatus: 'stale' } };
  await controller.retry();
  assert.deepEqual(applied, ['fresh', 'stale']);
});

test('a rollback to the displayed scene cancels a pending candidate without discarding the displayed pose', async () => {
  let active = a;
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const { controller, events } = fixture(async () => snapshot(active, 0), async (value) => {
    if (value.sceneId === b) { started.resolve(); await gate.promise; }
    return value;
  });
  await controller.retry();
  active = b;
  const switching = controller.receive(state(b, 1));
  await started.promise;
  active = a;
  void controller.receive(state(a, 4));
  gate.resolve();
  await switching;
  assert.deepEqual(commits(events), [['commit', a, 0], ['apply', a, 4], ['discard', b]]);
  assert.equal(events.filter(([kind]) => ['current', 'loading', 'failed'].includes(kind)).at(-1)[0], 'current');
});
