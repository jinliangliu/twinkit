/**
 * Data-shape helpers for the pressure preview.
 *
 * The executor owns the numbers; this module only decides *where* to ask for
 * them and *how* to colour the answer. Keeping both pure makes it testable
 * without a browser or a GPU.
 */
import { FLOW_FIELD_LIMITS, PRESSURE_FIELD_LIMITS, type FlowPosition, type PressurePosition } from '@twinkit/core';

import type { WorldBox } from './picking.js';

export const PRESSURE_GRID_DEFAULT = 16;
export const PRESSURE_GRID_RESOLUTIONS = [8, 16, 24, 32] as const;
/** Vector arrows stop being readable past this side; the rail disables above it. */
export const FLOW_GRID_MAX = 16;

/** Cubic grid over a world box, in nested z/y/x order. `margin` is relative to each extent. */
function fieldGrid<T extends readonly [number, number, number]>(box: WorldBox, resolution: number, margin: number, limit: number, label: string): T[] {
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
  if (count > limit) throw new RangeError(`${label}查询网格超过上限`);
  const points = new Array<T>(count);
  let index = 0;
  for (let z = 0; z < side; z++) {
    for (let y = 0; y < side; y++) {
      for (let x = 0; x < side; x++) {
        points[index++] = [start[0]! + x * step[0]!, start[1]! + y * step[1]!, start[2]! + z * step[2]!] as unknown as T;
      }
    }
  }
  return points;
}

export function pressureGrid(box: WorldBox, resolution = PRESSURE_GRID_DEFAULT, margin = 0.02): PressurePosition[] {
  return fieldGrid(box, resolution, margin, PRESSURE_FIELD_LIMITS.queries, '压力');
}

export function flowGrid(box: WorldBox, resolution = PRESSURE_GRID_DEFAULT, margin = 0.02): FlowPosition[] {
  return fieldGrid(box, resolution, margin, FLOW_FIELD_LIMITS.queries, '流速');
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

/** vec4 velocity result → per-query speed magnitude, for colour scaling. */
export function flowSpeeds(values: Float32Array): Float32Array {
  const speeds = new Float32Array(values.length / 4);
  for (let i = 0; i < speeds.length; i++) {
    speeds[i] = Math.hypot(values[i * 4]!, values[i * 4 + 1]!, values[i * 4 + 2]!);
  }
  return speeds;
}

/** Blue → cyan → green → yellow → red, clamped outside the sample range. */
export function pressureColor(value: number, min: number, max: number): string {
  const t = max > min ? Math.max(0, Math.min(1, (value - min) / (max - min))) : 0.5;
  return `hsl(${(240 * (1 - t)).toFixed(1)}, 85%, 55%)`;
}
