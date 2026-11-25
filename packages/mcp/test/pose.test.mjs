import assert from 'node:assert/strict';
import test from 'node:test';

import { poseJoint } from '../dist/index.js';

const node = (overrides = {}) => ({
  id: 'valve_handwheel_01',
  assetId: 'lib_valve_demo_v1',
  position: [0, 0.4, 0],
  rotation: [0, 0, 0, 1],
  constraints: [{ type: 'revolute', axis: [0, 1, 0], limits: [0, 90] }],
  jointValue: 0,
  ...overrides,
});

const close = (a, b) => Math.abs(a - b) < 1e-9;

test('90 degrees around Y is a canonical half-turn quaternion', () => {
  const pose = poseJoint(node(), [0, 0, 0, 1], [0, 1, 0], 90);
  assert.ok(close(pose.rotation[0], 0));
  assert.ok(close(pose.rotation[1], Math.SQRT1_2));
  assert.ok(close(pose.rotation[2], 0));
  assert.ok(close(pose.rotation[3], Math.SQRT1_2));
  assert.equal(pose.clamped, false);
});

test('the local matrix keeps translation and rotates the basis', () => {
  const pose = poseJoint(node(), [0, 0, 0, 1], [0, 1, 0], 90);
  assert.deepEqual(pose.localMatrix.slice(12, 15), [0, 0.4, 0]);
  // X axis rotated 90 degrees around Y points at -Z.
  assert.ok(close(pose.localMatrix[0], 0));
  assert.ok(close(pose.localMatrix[2], -1));
});

test('limits clamp the value and are reported', () => {
  const pose = poseJoint(node(), [0, 0, 0, 1], [0, 1, 0], 180);
  assert.equal(pose.jointValue, 90);
  assert.equal(pose.clamped, true);
  assert.deepEqual(pose.limits, [0, 90]);
});

test('posing is idempotent, unlike an accumulating controller', () => {
  const target = node();
  const first = poseJoint(target, [0, 0, 0, 1], [0, 1, 0], 45);
  const second = poseJoint(target, [0, 0, 0, 1], [0, 1, 0], 45);
  assert.deepEqual(first.rotation, second.rotation);
});

test('rejects non-finite angles', () => {
  assert.throws(() => poseJoint(node(), [0, 0, 0, 1], [0, 1, 0], Number.NaN), /finite/);
});
