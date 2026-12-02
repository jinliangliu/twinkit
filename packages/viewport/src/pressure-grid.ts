/**
 * Data-shape helpers for the pressure preview.
 *
 * The executor owns the numbers; this module only decides *where* to ask for
 * them and *how* to colour the answer. Keeping both pure makes it testable
 * without a browser or a GPU.
 */
import { PRESSURE_FIELD_LIMITS, type PressurePosition } from '@twinkit/core';

import type { WorldBox } from './picking.js';

export const PRESSURE_GRID_DEFAULT = 16;
export const PRESSURE_GRID_RESOLUTIONS = [8, 16, 24, 32] as const;

/** Cubic grid over a world box, in nested z/y/x order. `margin` is relative to each extent. */
export function pressureGrid(box: WorldBox, resolution = PRESSURE_GRID_DEFAULT, margin = 0.02): PressurePosition[] {
  const side = Math.max(2, Math.min(40, Math.floor(resolution)));
  const pad = Math.max(0, Math.min(0.25, margin));
  const [minX, minY, minZ] = box.min;
  const [maxX, maxY, maxZ] = box.max;
  const extentX = Math.max(maxX - minX, 1e-6);
  const extentY = Math.max(maxY - minY, 1e-6);
  const extentZ = Math.max(maxZ - minZ, 1e-6);
  const start = [minX - extentX * pad, minY - extentY * pad, minZ - extentZ * pad];
  const step = [(extentX * (1 + 2 * pad)) / (side - 1), (extentY * (1 + 2 * pad)) / (side - 1), (extentZ * (1 + 2 * pad)) / (side - 1)];
  const count = side * side * side;
  if (count > PRESSURE_FIELD_LIMITS.queries) throw new RangeError('压力查询网格超过上限');
  const points = new Array<PressurePosition>(count);
  let index = 0;
  for (let z = 0; z < side; z++) {
    for (let y = 0; y < side; y++) {
      for (let x = 0; x < side; x++) {
        points[index++] = [start[0]! + x * step[0]!, start[1]! + y * step[1]!, start[2]! + z * step[2]!];
      }
    }
  }
  return points;
}

/** If every sample has the same pressure, use the middle of the scale rather than divide by zero. */
export function pressureRange(values: Iterable<number>): [number, number] {
  let min = Infinity;
  let max = -Infinity;
  for (const value of values) {
    if (!Number.isFinite(value)) continue;
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
  return min === Infinity ? [0, 1] : [min, max];
}

/** Blue → cyan → green → yellow → red, clamped outside the sample range. */
export function pressureColor(value: number, min: number, max: number): string {
  const t = max > min ? Math.max(0, Math.min(1, (value - min) / (max - min))) : 0.5;
  return `hsl(${(240 * (1 - t)).toFixed(1)}, 85%, 55%)`;
}
