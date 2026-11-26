/**
 * Picking and projection maths.
 *
 * Selection is a ray against each part's **world bounding box**, not its
 * triangles: this is a selection tool for an assembly, and reading geometry
 * back from the GPU would cost a framebuffer readback and a stall to answer a
 * question the bounds already answer. Nearest hit wins, so a part in front of
 * another is selected rather than the one behind it.
 *
 * Matrices are column-major, the layout `@math.gl/core` uses.
 */
import { GroupNode, ModelNode, type ScenegraphNode } from '@luma.gl/engine';
import { Matrix4 } from '@math.gl/core';
import type { Vec3 } from '@twinkit/protocol';

export interface WorldBox {
  min: Vec3;
  max: Vec3;
}

/** Union of every model bound under `node`, expressed in `node`'s own space. */
export function subtreeBounds(node: ScenegraphNode): WorldBox | undefined {
  let min: Vec3 = [Infinity, Infinity, Infinity];
  let max: Vec3 = [-Infinity, -Infinity, -Infinity];
  let found = false;

  const visit = (current: ScenegraphNode, matrix: Matrix4): void => {
    const world = matrix.clone().multiplyRight(current.matrix);
    if (current instanceof ModelNode) {
      // `getBounds()` is the part itself. The manifest's box covers the whole
      // GLB, so picking with it would select whichever part happens to be
      // nearest, regardless of what the pointer is over.
      const bounds = current.getBounds();
      if (bounds) {
        const box = transformBox(world, { min: bounds[0] as Vec3, max: bounds[1] as Vec3 });
        min = [
          Math.min(min[0], box.min[0]),
          Math.min(min[1], box.min[1]),
          Math.min(min[2], box.min[2]),
        ];
        max = [
          Math.max(max[0], box.max[0]),
          Math.max(max[1], box.max[1]),
          Math.max(max[2], box.max[2]),
        ];
        found = true;
      }
    }
    if (current instanceof GroupNode) {
      for (const child of current.children) visit(child, world);
    }
  };

  visit(node, new Matrix4());
  return found ? { min, max } : undefined;
}

/** The eight corners of an AABB, transformed. */
export function transformBox(matrix: Matrix4, box: WorldBox): WorldBox {
  let min: Vec3 = [Infinity, Infinity, Infinity];
  let max: Vec3 = [-Infinity, -Infinity, -Infinity];

  for (const x of [box.min[0], box.max[0]]) {
    for (const y of [box.min[1], box.max[1]]) {
      for (const z of [box.min[2], box.max[2]]) {
        const [px, py, pz] = matrix.transformAsPoint([x, y, z]) as [number, number, number];
        min = [Math.min(min[0], px), Math.min(min[1], py), Math.min(min[2], pz)];
        max = [Math.max(max[0], px), Math.max(max[1], py), Math.max(max[2], pz)];
      }
    }
  }
  return { min, max };
}

/** Slab test. Returns the entry distance, or `undefined` when the ray misses. */
export function rayBox(
  origin: Vec3,
  direction: Vec3,
  min: Vec3,
  max: Vec3,
): number | undefined {
  let enter = -Infinity;
  let exit = Infinity;

  for (const axis of [0, 1, 2] as const) {
    const d = direction[axis]!;
    const o = origin[axis]!;
    const lo = min[axis]!;
    const hi = max[axis]!;
    if (Math.abs(d) < 1e-9) {
      if (o < lo || o > hi) return undefined;
      continue;
    }
    const t1 = (lo - o) / d;
    const t2 = (hi - o) / d;
    enter = Math.max(enter, Math.min(t1, t2));
    exit = Math.min(exit, Math.max(t1, t2));
    if (enter > exit) return undefined;
  }

  if (exit < 0) return undefined;
  return enter >= 0 ? enter : 0;
}

/**
 * Clip space -> world, or `undefined` when the matrix is degenerate.
 * `Matrix4.transformAsPoint` divides by w without telling the caller it was
 * zero, so the division is done here where it can be checked.
 */
export function unproject(inverse: Matrix4, x: number, y: number, z: number): Vec3 | undefined {
  const m = inverse.toArray();
  const w = m[3]! * x + m[7]! * y + m[11]! * z + m[15]!;
  if (!Number.isFinite(w) || Math.abs(w) < 1e-9) return undefined;
  return [
    (m[0]! * x + m[4]! * y + m[8]! * z + m[12]!) / w,
    (m[1]! * x + m[5]! * y + m[9]! * z + m[13]!) / w,
    (m[2]! * x + m[6]! * y + m[10]! * z + m[14]!) / w,
  ];
}

/**
 * World -> CSS pixels, relative to the canvas, or `undefined` when the point
 * is behind the camera. A point behind the eye would otherwise be mirrored
 * into view by the perspective divide.
 */
export function projectOnScreen(
  viewProjection: Matrix4,
  point: Vec3,
  width: number,
  height: number,
): { x: number; y: number } | undefined {
  const m = viewProjection.toArray();
  const w = m[3]! * point[0] + m[7]! * point[1] + m[11]! * point[2] + m[15]!;
  if (!Number.isFinite(w) || w <= 1e-6) return undefined;
  const x = (m[0]! * point[0] + m[4]! * point[1] + m[8]! * point[2] + m[12]!) / w;
  const y = (m[1]! * point[0] + m[5]! * point[1] + m[9]! * point[2] + m[13]!) / w;
  return { x: (x * 0.5 + 0.5) * width, y: (0.5 - y * 0.5) * height };
}

function normalize(vector: Vec3): Vec3 {
  const length = Math.hypot(vector[0], vector[1], vector[2]) || 1;
  return [vector[0] / length, vector[1] / length, vector[2] / length];
}

export interface ViewRay {
  origin: Vec3;
  direction: Vec3;
}

/**
 * The ray through a point of the canvas, from a near plane of `nearZ` (0 on
 * WebGPU, -1 on WebGL) to the far plane.
 */
export function viewRay(
  viewProjection: Matrix4,
  ndcX: number,
  ndcY: number,
  nearZ: number,
): ViewRay | undefined {
  const inverse = viewProjection.invert();
  const near = unproject(inverse, ndcX, ndcY, nearZ);
  const far = unproject(inverse, ndcX, ndcY, 1);
  if (!near || !far) return undefined;
  return {
    origin: near,
    direction: normalize([far[0] - near[0], far[1] - near[1], far[2] - near[2]]),
  };
}
