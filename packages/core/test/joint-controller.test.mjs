import assert from 'node:assert/strict';
import test from 'node:test';

import {
  JointController,
  axisAngleToQuaternion,
  composeLocalMatrix,
  conjugateQuaternion,
  multiplyQuaternion,
  quaternionToAxisAngle,
  rotateVectorByQuaternion,
  transformPoint,
} from '../src/joint-controller.ts';

const node = (overrides = {}) => ({
  id: 'valve_handwheel_01',
  assetId: 'lib_handwheel_standard_v1',
  parentId: 'valve_stem_01',
  position: [0, 0, 0],
  rotation: [0, 0, 0, 1],
  constraints: [],
  jointValue: 0,
  ...overrides,
});

const close = (actual, expected, tolerance = 1e-9) =>
  assert.ok(Math.abs(actual - expected) < tolerance, `${actual} is not close to ${expected}`);

test('axisAngleToQuaternion converts degrees to a unit quaternion', () => {
  const q = axisAngleToQuaternion([0, 1, 0], 90);
  close(q[0], 0);
  close(q[1], Math.SQRT1_2);
  close(q[2], 0);
  close(q[3], Math.SQRT1_2);
  close(Math.hypot(...q), 1);
});

test('JointController clamps the angle and updates the local matrix', () => {
  const parent = node({ id: 'valve_stem_01', parentId: undefined });
  const child = node({ constraints: [{ type: 'revolute', axis: [0, 1, 0], limits: [0, 90] }] });
  const controller = new JointController({ parent, child, axis: [0, 1, 0] });

  controller.updateAngle(137);
  assert.equal(controller.angleDegrees, 90);
  assert.equal(child.jointValue, 90);
  assert.ok(child.localMatrix, 'localMatrix must be populated');

  const rotated = transformPoint(child.localMatrix, [1, 0, 0]);
  close(rotated[0], 0);
  close(rotated[1], 0);
  close(rotated[2], -1);
});

test('JointController rejects a mismatched parent and a zero axis', () => {
  const parent = node({ id: 'valve_body_01', parentId: undefined });
  const child = node();
  assert.throws(() => new JointController({ parent, child, axis: [0, 1, 0] }), /not a child/);
  assert.throws(() => new JointController({ parent: node({ parentId: undefined }), child, axis: [0, 0, 0] }), TypeError);
});

test('reset restores the authored rotation', () => {
  const parent = node({ id: 'valve_stem_01', parentId: undefined });
  const child = node({ parentId: 'valve_stem_01' });
  const controller = new JointController({ parent, child, axis: [1, 0, 0] });
  controller.updateAngle(45);
  controller.reset();

  assert.equal(controller.angleDegrees, 0);
  assert.deepEqual(child.rotation, [0, 0, 0, 1]);
  assert.deepEqual(composeLocalMatrix(child.position, child.rotation), child.localMatrix);
});

test('conjugate inverts a rotation and rotates vectors back', () => {
  const rotation = axisAngleToQuaternion([0, 0, 1], 90);
  const rotated = rotateVectorByQuaternion(rotation, [1, 0, 0]);
  close(rotated[0], 0);
  close(rotated[1], 1);
  close(rotated[2], 0);

  const restored = rotateVectorByQuaternion(conjugateQuaternion(rotation), rotated);
  close(restored[0], 1);
  close(restored[1], 0);
  close(restored[2], 0);

  const identity = multiplyQuaternion(rotation, conjugateQuaternion(rotation));
  close(identity[0], 0);
  close(identity[1], 0);
  close(identity[2], 0);
  close(identity[3], 1);
});

test('axis/angle decomposition round-trips an authored rotation', () => {
  const rotation = axisAngleToQuaternion([1, 1, 0], 37);
  const { axis, degrees } = quaternionToAxisAngle(rotation);
  close(degrees, 37, 1e-6);
  close(axis[0], Math.SQRT1_2, 1e-6);
  close(axis[1], Math.SQRT1_2, 1e-6);
  close(axis[2], 0, 1e-6);

  const identity = quaternionToAxisAngle([0, 0, 0, 1]);
  assert.equal(identity.degrees, 0);
  assert.deepEqual(identity.axis, [0, 1, 0]);
});

test('quaternion helpers reject malformed input', () => {
  assert.throws(() => conjugateQuaternion([0, 0, 1]), TypeError);
  assert.throws(() => rotateVectorByQuaternion([0, 0, 0, 1], [1, 0]), TypeError);
  assert.throws(() => quaternionToAxisAngle([0, 0, 0, 0]), TypeError);
});
