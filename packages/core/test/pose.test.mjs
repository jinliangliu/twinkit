import assert from 'node:assert/strict';
import test from 'node:test';

import { poseJoint, poseJointWithConstraint } from '../dist/index.js';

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

const authored = (position = [0, 0.4, 0], rotation = [0, 0, 0, 1]) => ({ position, rotation });
const prismatic = (overrides = {}) => ({
  type: 'prismatic',
  axis: [0, 1, 0],
  limits: [0, 0.2],
  ...overrides,
});

test('a prismatic constraint slides the node along its axis', () => {
  const target = node({ constraints: [prismatic()] });
  const pose = poseJointWithConstraint(target, authored(), target.constraints[0], 0.15);

  assert.equal(pose.motion, 'prismatic');
  assert.equal(pose.posed, true);
  assert.equal(pose.clamped, false);
  assert.deepEqual(pose.rotation, [0, 0, 0, 1]);
  assert.ok(close(pose.position[1], 0.55));
  assert.deepEqual(pose.localMatrix.slice(12, 15), [0, 0.55, 0]);
});

test('prismatic travel follows the authored rotation, like the revolute axis does', () => {
  // Authored 90 degrees about Z maps the local X axis onto world Y.
  const rotation = [0, 0, Math.SQRT1_2, Math.SQRT1_2];
  const target = node({ position: [0, 0, 0], rotation, constraints: [prismatic({ axis: [1, 0, 0], limits: [0, 1] })] });
  const pose = poseJointWithConstraint(
    target,
    authored([0, 0, 0], rotation),
    target.constraints[0],
    0.25,
  );

  assert.ok(close(pose.position[0], 0));
  assert.ok(close(pose.position[1], 0.25));
  assert.ok(close(pose.position[2], 0));
});

test('prismatic travel clamps to the declared range and does not accumulate', () => {
  const target = node({ constraints: [prismatic()] });
  const first = poseJointWithConstraint(target, authored(), target.constraints[0], 0.5);
  assert.equal(first.jointValue, 0.2);
  assert.equal(first.clamped, true);

  const second = poseJointWithConstraint(target, authored(), target.constraints[0], 0.5);
  assert.deepEqual(second.localMatrix, first.localMatrix);
  assert.ok(close(second.position[1], 0.6));
});

test('a fixed constraint records the value but keeps the authored placement', () => {
  const target = node({ constraints: [{ type: 'fixed', axis: [0, 1, 0] }] });
  const pose = poseJointWithConstraint(target, authored(), target.constraints[0], 42);

  assert.equal(pose.posed, false);
  assert.equal(pose.motion, undefined);
  assert.equal(pose.jointValue, 42);
  assert.deepEqual(pose.position, [0, 0.4, 0]);
});

// ---------------------------------------------------------------- pivot

/** A part 3 m down the skid whose geometry origin is the machine base. */
const farPart = () => ({
  type: 'revolute',
  axis: [0, 1, 0],
  limits: [-180, 180],
  pivot: [0.36, 0.21, 3.76],
});

/** Apply the pose to a point, the way a renderer applies it to a vertex. */
const apply = (matrix, point) => [
  matrix[0] * point[0] + matrix[4] * point[1] + matrix[8] * point[2] + matrix[12],
  matrix[1] * point[0] + matrix[5] * point[1] + matrix[9] * point[2] + matrix[13],
  matrix[2] * point[0] + matrix[6] * point[1] + matrix[10] * point[2] + matrix[14],
];

test('a revolute pivot keeps the part in place while it turns', () => {
  const constraint = farPart();
  const target = node({ position: [0, 0, 0], constraints: [constraint] });
  const pose = poseJointWithConstraint(target, authored([0, 0, 0]), constraint, 90);

  assert.deepEqual(pose.pivot, constraint.pivot);
  // The pivot itself is the fixed point of the rotation.
  const centre = apply(pose.localMatrix, constraint.pivot);
  assert.ok(close(centre[0], 0.36));
  assert.ok(close(centre[1], 0.21));
  assert.ok(close(centre[2], 3.76));

  // A point 0.1 m out along +X from the pivot ends up 0.1 m along -Z from it.
  const edge = apply(pose.localMatrix, [0.46, 0.21, 3.76]);
  assert.ok(close(edge[0], 0.36));
  assert.ok(close(edge[2], 3.66));
});

test('without a pivot the same part orbits the node origin', () => {
  const constraint = { type: 'revolute', axis: [0, 1, 0], limits: [-180, 180] };
  const target = node({ position: [0, 0, 0], constraints: [constraint] });
  const pose = poseJointWithConstraint(target, authored([0, 0, 0]), constraint, 90);

  assert.equal(pose.pivot, undefined);
  // 90 degrees about Y maps +Z onto +X: the part swings 3.76 m to the side.
  const centre = apply(pose.localMatrix, [0.36, 0.21, 3.76]);
  assert.ok(close(centre[0], 3.76));
  assert.ok(close(centre[1], 0.21));
  assert.ok(close(centre[2], -0.36));
});

test('a zero pivot is treated as no pivot, so documents stay byte-identical', () => {
  const plain = { type: 'revolute', axis: [0, 1, 0], limits: [0, 90] };
  const withZero = { ...plain, pivot: [0, 0, 0] };

  const a = poseJointWithConstraint(node({ constraints: [plain] }), authored(), plain, 30);
  const b = poseJointWithConstraint(node({ constraints: [withZero] }), authored(), withZero, 30);
  assert.deepEqual(b.localMatrix, a.localMatrix);
});

test('a prismatic joint ignores the pivot: sliding does not orbit', () => {
  const constraint = prismatic({ pivot: [0.36, 0.21, 3.76] });
  const target = node({ constraints: [constraint] });
  const pose = poseJointWithConstraint(target, authored(), constraint, 0.1);
  assert.deepEqual(pose.localMatrix.slice(12, 15), [0, 0.5, 0]);
});
