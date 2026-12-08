import assert from 'node:assert/strict';
import test from 'node:test';

import {
  backendRectTuple,
  cardToDevice,
  toBackendRect,
  yOriginFor,
} from '../dist/view-rect.js';

const canvas = { left: 300, top: 64, width: 1200, height: 760 };

test('a card is measured relative to the canvas, not the viewport', () => {
  const rect = cardToDevice(
    { left: 300 + 12, top: 64 + 500, width: 320, height: 240 },
    canvas,
    1,
    { width: 1200, height: 760 },
  );
  assert.deepEqual(rect, { x: 12, y: 500, width: 320, height: 240 });
});

test('dpr scales size and offset together', () => {
  const rect = cardToDevice(
    { left: 312, top: 564, width: 320, height: 240 },
    canvas,
    2,
    { width: 2400, height: 1520 },
  );
  assert.deepEqual(rect, { x: 24, y: 1000, width: 640, height: 480 });
});

test('a card dragged past the right edge is clamped, not rejected', () => {
  const rect = cardToDevice(
    { left: 300 + 1100, top: 64 + 10, width: 320, height: 240 },
    canvas,
    1,
    { width: 1200, height: 760 },
  );
  assert.equal(rect.x, 1100);
  assert.equal(rect.width, 100);
});

test('a card dragged past the left/top edge loses its off-canvas part', () => {
  const rect = cardToDevice(
    { left: 300 - 40, top: 64 - 30, width: 320, height: 240 },
    canvas,
    1,
    { width: 1200, height: 760 },
  );
  assert.deepEqual(rect, { x: 0, y: 0, width: 280, height: 210 });
});

test('a fully off-canvas card degenerates to zero area so the pass is skipped', () => {
  const rect = cardToDevice(
    { left: 300 - 400, top: 64, width: 320, height: 240 },
    canvas,
    1,
    { width: 1200, height: 760 },
  );
  assert.equal(rect.width, 0);
});

test('NaN geometry does not produce a NaN rect', () => {
  const rect = cardToDevice(
    { left: Number.NaN, top: Number.NaN, width: Number.NaN, height: Number.NaN },
    canvas,
    1,
    { width: 1200, height: 760 },
  );
  for (const value of Object.values(rect)) assert.ok(Number.isFinite(value));
  assert.equal(rect.width, 0);
});

test('webgl measures from the bottom-left, webgpu from the top-left', () => {
  assert.equal(yOriginFor('webgl2'), 'bottom-left');
  assert.equal(yOriginFor('webgpu'), 'top-left');
});

test('the same window lands in the same visual corner on both backends', () => {
  const topLeftRect = { x: 12, y: 500, width: 320, height: 240 };
  const height = 760;
  const gl = toBackendRect(topLeftRect, height, 'bottom-left');
  const gpu = toBackendRect(topLeftRect, height, 'top-left');
  // WebGL's y counts up from the bottom: 760 - (500 + 240) = 20.
  assert.deepEqual(gl, { x: 12, y: 20, width: 320, height: 240 });
  // WebGPU hands the number straight through.
  assert.deepEqual(gpu, topLeftRect);
  // Both rects put the window the same distance from the *visual* bottom edge.
  assert.equal(gl.y, height - (gpu.y + gpu.height));
});

test('a full-canvas rect is identical on both backends', () => {
  const full = { x: 0, y: 0, width: 1200, height: 760 };
  assert.deepEqual(toBackendRect(full, 760, 'bottom-left'), full);
  assert.deepEqual(toBackendRect(full, 760, 'top-left'), full);
});

test('flipping is an involution on the same canvas height', () => {
  const rect = { x: 40, y: 120, width: 300, height: 200 };
  const once = toBackendRect(rect, 800, 'bottom-left');
  const twice = toBackendRect(once, 800, 'bottom-left');
  assert.deepEqual(twice, rect);
});

test('a rect taller than the canvas clamps instead of going negative', () => {
  const rect = toBackendRect({ x: 0, y: 10, width: 100, height: 900 }, 800, 'bottom-left');
  assert.equal(rect.y, 0);
  assert.ok(rect.height <= 800);
});

test('the tuple is [x, y, w, h] in the order luma reads it', () => {
  assert.deepEqual(backendRectTuple({ x: 1, y: 2, width: 3, height: 4 }), [1, 2, 3, 4]);
});
