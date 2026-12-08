/**
 * Orientation triad: the three axes as the window's camera sees them.
 *
 * The sign conventions are the whole point. A flipped Y makes the triad point
 * down when the camera looks from above, which reads as "this part is upside
 * down" — an expensive lie in a detail view. The expectations below are
 * derived from the same basis `OrbitCamera.eye()` uses.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { axisTriad } from '../dist/axis-triad.js';

const close = (actual, expected, epsilon = 1e-9) => {
  assert.ok(Math.abs(actual - expected) <= epsilon, `expected ${actual} to be within ${epsilon} of ${expected}`);
};

test('looking down -Z from the front: X right, Y up, Z into the screen', () => {
  const triad = axisTriad(0, 0);
  close(triad.x.x, 1);
  close(triad.x.y, 0);
  close(triad.y.x, 0);
  // SVG y grows downwards, so "up" is a negative offset.
  close(triad.y.y, -1);
  // Z points away from the camera: no on-screen length.
  close(triad.z.x, 0);
  close(triad.z.y, 0);
});

test('turning ninety degrees puts Z on the left and X into the screen', () => {
  const triad = axisTriad(90, 0);
  close(triad.x.x, 0);
  close(triad.x.y, 0);
  close(triad.z.x, -1);
  close(triad.z.y, 0);
  close(triad.y.y, -1);
});

test('from above, the vertical axis collapses and Z lies flat', () => {
  const triad = axisTriad(0, 85);
  // Near top-down: Y is almost a point, Z almost full length.
  assert.ok(Math.hypot(triad.y.x, triad.y.y) < 0.12, `Y length ${Math.hypot(triad.y.x, triad.y.y)}`);
  assert.ok(Math.hypot(triad.z.x, triad.z.y) > 0.9, `Z length ${Math.hypot(triad.z.x, triad.z.y)}`);
});

test('every axis stays unit length in the projection', () => {
  for (const yaw of [-120, -45, 0, 37, 90, 180]) {
    for (const pitch of [-15, 0, 20, 60, 85]) {
      const triad = axisTriad(yaw, pitch);
      for (const key of ['x', 'y', 'z']) {
        const length = Math.hypot(triad[key].x, triad[key].y);
        assert.ok(length <= 1 + 1e-9, `${key} at ${yaw}/${pitch}: ${length}`);
      }
    }
  }
});
