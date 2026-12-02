import assert from 'node:assert/strict';
import test from 'node:test';
import { PRESSURE_GRID_DEFAULT, pressureColor, pressureGrid, pressureRange } from '../../packages/viewport/dist/index.js';

test('压力网格按 z/y/x 填满包围盒且遵守分辨率边界', () => {
  const box = { min: [1, 2, 3], max: [5, 6, 7] };
  const points = pressureGrid(box, 3, 0);
  assert.equal(points.length, 27);
  assert.deepEqual(points[0], [1, 2, 3]);
  assert.deepEqual(points.at(-1), [5, 6, 7]);
  assert.equal(PRESSURE_GRID_DEFAULT, 16);
  assert.equal(pressureGrid(box, 1, 0).length, 8);
  assert.equal(pressureGrid(box, 999, 0).length, 40 * 40 * 40);
});

test('压力范围忽略非有限值，配色端点可区分', () => {
  assert.deepEqual(pressureRange([-10, 5, 100, NaN]), [-10, 100]);
  assert.deepEqual(pressureRange([]), [0, 1]);
  assert.deepEqual(pressureRange([7, 7]), [7, 7]);
  assert.match(pressureColor(-10, -10, 100), /hsl\(240/);
  assert.match(pressureColor(100, -10, 100), /hsl\(0/);
  assert.match(pressureColor(7, 7, 7), /hsl\(120/);
  assert.match(pressureColor(1e6, -10, 100), /hsl\(0/);
});
