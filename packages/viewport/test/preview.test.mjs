/**
 * Framing maths for a framed view and for the hover thumbnail.
 *
 * Both answer the same question — how far back to stand so the geometry fits —
 * and both get it wrong in the same silent way: the picture still appears, it
 * is just cropped, or lost in air. That is why the numbers are pinned here
 * rather than judged from a screenshot.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { FIT_MARGIN, fitDistance, FOV, thumbnailOrbit, VIEW_ANGLES } from '../dist/camera.js';

const close = (actual, expected, epsilon = 1e-9) => {
  assert.ok(Math.abs(actual - expected) <= epsilon, `expected ${actual} to be within ${epsilon} of ${expected}`);
};

const box = (min, max) => ({ min, max });

test('a fitted sphere touches neither edge, and the margin is the only slack', () => {
  const radius = 0.5;
  const aspect = 1.5;
  const distance = fitDistance(radius, aspect);

  const halfHeight = distance * Math.tan(FOV / 2);
  close(halfHeight / radius, FIT_MARGIN, 1e-9);
  assert.ok(halfHeight * aspect > radius);
});

test('a portrait frame fits the width, which is the narrower field there', () => {
  const radius = 1;
  const distance = fitDistance(radius, 0.5);
  const halfHeight = distance * Math.tan(FOV / 2);
  close(halfHeight * 0.5, radius * FIT_MARGIN, 1e-9);
});

test('the thumbnail looks at the middle of the box, from the isometric angle', () => {
  const orbit = thumbnailOrbit(box([0, 0, 0], [2, 1, 4]), 1);
  assert.deepEqual(orbit.target, [1, 0.5, 2]);
  assert.equal(orbit.yaw, VIEW_ANGLES.iso.yaw);
  assert.equal(orbit.pitch, VIEW_ANGLES.iso.pitch);
});

/**
 * Put the camera where the orbit says and project a corner through the same
 * matrices the renderer builds; the answer has to land inside the frame.
 */
function projectCorner(orbit, corner, aspect) {
  const rad = Math.PI / 180;
  const cosYaw = Math.cos(orbit.yaw * rad);
  const sinYaw = Math.sin(orbit.yaw * rad);
  const cosPitch = Math.cos(orbit.pitch * rad);
  const sinPitch = Math.sin(orbit.pitch * rad);
  const target = orbit.target;
  const eye = [
    target[0] + sinYaw * cosPitch * orbit.distance,
    target[1] + sinPitch * orbit.distance,
    target[2] + cosYaw * cosPitch * orbit.distance,
  ];
  const forward = [target[0] - eye[0], target[1] - eye[1], target[2] - eye[2]];
  const length = Math.hypot(...forward);
  const f = forward.map((value) => value / length);
  const right = [cosYaw, 0, -sinYaw];
  const up = [
    right[1] * f[2] - right[2] * f[1],
    right[2] * f[0] - right[0] * f[2],
    right[0] * f[1] - right[1] * f[0],
  ];
  const rel = [corner[0] - eye[0], corner[1] - eye[1], corner[2] - eye[2]];
  const depth = rel[0] * f[0] + rel[1] * f[1] + rel[2] * f[2];
  const x = (rel[0] * right[0] + rel[1] * right[1] + rel[2] * right[2]) / depth;
  const y = (rel[0] * up[0] + rel[1] * up[1] + rel[2] * up[2]) / depth;
  const tanHalf = Math.tan(FOV / 2);
  return { x: x / (tanHalf * aspect), y: y / tanHalf };
}

test('every corner of the box lands inside the frame, at every aspect', () => {
  for (const aspect of [0.75, 1, 1.6]) {
    const b = box([-1.4, -0.2, 0.3], [1.1, 0.9, 2.2]);
    const orbit = thumbnailOrbit(b, aspect);
    const corners = [];
    for (const x of [b.min[0], b.max[0]]) {
      for (const y of [b.min[1], b.max[1]]) {
        for (const z of [b.min[2], b.max[2]]) corners.push([x, y, z]);
      }
    }
    for (const corner of corners) {
      const p = projectCorner(orbit, corner, aspect);
      assert.ok(Math.abs(p.y) <= 1, `corner ${corner} is off the top/bottom at aspect ${aspect}`);
      assert.ok(Math.abs(p.x) <= 1, `corner ${corner} is off the sides at aspect ${aspect}`);
    }
  }
});

test('a flat part is framed tighter than its bounding sphere would allow', () => {
  // A 200 mm gasket, 3 mm thick: the sphere is set by the diagonal, and fitting
  // it leaves the part in a third of the card.
  const gasket = box([-0.1, -0.0015, -0.1], [0.1, 0.0015, 0.1]);
  const orbit = thumbnailOrbit(gasket, 1);
  const radius = Math.hypot(0.2, 0.003, 0.2) / 2;
  assert.ok(orbit.distance < fitDistance(radius, 1), 'the box fit must be tighter than the sphere fit');
});

test('a degenerate part does not produce a camera inside itself', () => {
  const point = thumbnailOrbit(box([1, 2, 3], [1, 2, 3]), 1);
  assert.ok(point.distance > 0 && Number.isFinite(point.distance));
  const broken = thumbnailOrbit(box([Number.NaN, 0, 0], [1, 1, 1]), 1);
  assert.ok(broken.distance > 0 && Number.isFinite(broken.distance));
});
