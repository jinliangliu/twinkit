/**
 * Orbit camera: the hand-driven moves.
 *
 * `panBy` is the one that needs a test rather than a screenshot. It moves the
 * look-at point along a basis derived from yaw and pitch, and a sign error there
 * is invisible until someone drags the wrong way at a plant — the view still
 * moves, just against the pointer.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { clampTarget, FOV, orbitFromPose, OrbitCamera, poseFromOrbit, TARGET_RANGE } from '../dist/camera.js';

const close = (actual, expected, epsilon = 1e-9) => {
  assert.ok(Math.abs(actual - expected) <= epsilon, `expected ${actual} to be within ${epsilon} of ${expected}`);
};

/** A camera at a known orbit, so the basis vectors are easy to write down. */
function cameraAt(yaw, pitch) {
  const camera = new OrbitCamera();
  camera.set({ target: [0, 0, 0], yaw, pitch, distance: 4 });
  return camera;
}

test('a pan moves the look-at point and leaves the orbit alone', () => {
  const camera = cameraAt(0, 0);
  camera.panBy(10, 0, 0.01);
  const state = camera.current;
  assert.equal(state.yaw, 0);
  assert.equal(state.pitch, 0);
  assert.equal(state.distance, 4);
  // yaw 0 looks down -Z, so screen-right is +X and a right-drag moves the target
  // to -X: the part follows the pointer.
  close(state.target[0], -0.1);
  close(state.target[1], 0);
  close(state.target[2], 0);
});

test('a vertical pan follows the pointer, not the screen axis', () => {
  const camera = cameraAt(0, 0);
  camera.panBy(0, 10, 0.01);
  // Dragging down pulls the part down, which means the target goes up.
  close(camera.current.target[1], 0.1, 1e-9);
  close(camera.current.target[0], 0, 1e-9);
});

test('the pan basis turns with the camera', () => {
  // Yaw 90 looks down -X, so screen-right is -Z.
  const camera = cameraAt(90, 0);
  camera.panBy(10, 0, 0.01);
  close(camera.current.target[2], 0.1, 1e-9);
  close(camera.current.target[0], 0, 1e-9);
});

test('a pan ends a camera move in flight and the named view with it', () => {
  const camera = new OrbitCamera();
  camera.moveView('front', false);
  assert.equal(camera.view, 'front');
  camera.panBy(4, 0, 0.01);
  assert.equal(camera.view, undefined);
  assert.equal(camera.moving, false);
});

test('the look-at point is bounded, so the assembly cannot be dragged away', () => {
  const camera = cameraAt(0, 0);
  for (let step = 0; step < 200; step += 1) camera.panBy(40, 0, 0.5);
  close(camera.current.target[0], TARGET_RANGE.min, 1e-6);
  assert.equal(clampTarget(-1e6), TARGET_RANGE.min);
  assert.equal(clampTarget(1e6), TARGET_RANGE.max);
  assert.equal(clampTarget(3.5), 3.5);
});

test('one pixel is worth more the further the camera stands back', () => {
  // The stage multiplies by `distance * pixelScale(FOV, height)`; this pins the
  // relationship the gesture depends on, not the exact number.
  const near = cameraAt(0, 0);
  near.set({ ...near.current, distance: 1 });
  const far = cameraAt(0, 0);
  far.set({ ...far.current, distance: 10 });
  near.panBy(30, 0, 1 * (2 * Math.tan(FOV / 2)) / 800);
  far.panBy(30, 0, 10 * (2 * Math.tan(FOV / 2)) / 800);
  close(far.current.target[0] / near.current.target[0], 10, 1e-6);
});

test('an eye/target pose converts to the orbit that reproduces it', () => {
  const pose = { position: [-2, 3, 4], target: [0.5, 0, -0.5] };
  const back = poseFromOrbit(orbitFromPose(pose));
  for (let axis = 0; axis < 3; axis += 1) {
    close(back.position[axis], pose.position[axis], 1e-9);
    close(back.target[axis], pose.target[axis], 1e-9);
  }
});

test('a pose below the horizon keeps its negative pitch and rejects bad input', () => {
  const orbit = orbitFromPose({ position: [0, -5, 3], target: [0, 0, 0] });
  assert.ok(orbit.pitch < 0);
  close(Math.abs(orbit.yaw), 0, 1e-9);
  close(poseFromOrbit(orbit).position[1], -5, 1e-9);
  assert.throws(() => orbitFromPose({ position: [0, 0, 0], target: [0, 0, 0] }), /must differ/);
  assert.throws(
    () => orbitFromPose({ position: [Number.NaN, 0, 0], target: [0, 0, 0] }),
    /finite/,
  );
});
