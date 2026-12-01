/**
 * Presentation-only scene maths shared by Studio and the viewer.
 *
 * Section planes and exploded views change what an operator *sees*, never what
 * the document says. Keeping the maths here — plain numbers, no luma.gl — means
 * both apps separate and cut a model the same way, and the rules can be tested
 * without a GPU or a browser.
 *
 * The matrices are column-major arrays, the same layout `@math.gl/core` uses,
 * so a renderer can hand its matrices straight in.
 */
import type { AssetBounds, Quat, Vec3 } from '@twinkit/protocol';

import {
  conjugateQuaternion,
  multiplyQuaternion,
  rotateVectorByQuaternion,
} from './joint-controller.js';

export interface Box {
  min: Vec3;
  max: Vec3;
}

export type SectionAxis = 'x' | 'y' | 'z';

/**
 * What the explosion moves.
 *
 * `parts` separates every node individually. `modules` separates at module
 * boundaries — a node with children is a subassembly, and its leaf parts stay
 * bolted to it. The handwheel travels with the stem, the stem lifts off the
 * body, and a one-part module still moves on its own.
 */
export type ExplodeMode = 'parts' | 'modules';
/** The authored placement of a part, flattened for the explode maths. */
export interface ExplodeNode {
  id: string;
  parentId?: string;
  position: Vec3;
  rotation: Quat;
  /** Assembled geometry centre in world space, not the shared CAD origin. */
  worldCenter?: Vec3;
  /** Current inverse parent world matrix (column-major), including live poses. */
  parentWorldInverse?: readonly number[];
}

/** Union of axis-aligned boxes. `undefined` when there is nothing to union. */
export function unionBoxes(boxes: Iterable<Box>): Box | undefined {
  let min: Vec3 = [Infinity, Infinity, Infinity];
  let max: Vec3 = [-Infinity, -Infinity, -Infinity];
  let found = false;

  for (const box of boxes) {
    min = [Math.min(min[0], box.min[0]), Math.min(min[1], box.min[1]), Math.min(min[2], box.min[2])];
    max = [Math.max(max[0], box.max[0]), Math.max(max[1], box.max[1]), Math.max(max[2], box.max[2])];
    found = true;
  }
  return found ? { min, max } : undefined;
}

/**
 * Every id in `ids` plus everything below it.
 *
 * Hiding a module has to take the parts inside it with it: an operator hides a
 * sub-assembly because they want it out of the way, not because they want its
 * flanges left floating in mid-air. The stage keeps the explicit set — what was
 * actually toggled, which is what a tree has to show — and expands it here for
 * the draw loop.
 *
 * `parentOf` may contain cycles only if the document is already broken; the
 * `seen` check makes a broken one come out as a finite set rather than a hang.
 */
export function withDescendants(
  ids: Iterable<string>,
  parentOf: ReadonlyMap<string, string | undefined>,
): Set<string> {
  const children = new Map<string, string[]>();
  for (const [id, parentId] of parentOf) {
    if (!parentId) continue;
    const list = children.get(parentId);
    if (list) list.push(id);
    else children.set(parentId, [id]);
  }

  const hidden = new Set<string>();
  const stack: string[] = [];
  for (const id of ids) {
    if (hidden.has(id)) continue;
    hidden.add(id);
    stack.push(id);
  }
  while (stack.length > 0) {
    const id = stack.pop() as string;
    for (const child of children.get(id) ?? []) {
      if (hidden.has(child)) continue;
      hidden.add(child);
      stack.push(child);
    }
  }
  return hidden;
}

function centerAndRadius(bounds: Box | undefined): { center: Vec3; radius: number } {
  if (!bounds) return { center: [0, 0, 0], radius: 1 };
  return {
    center: [
      (bounds.min[0] + bounds.max[0]) / 2,
      (bounds.min[1] + bounds.max[1]) / 2,
      (bounds.min[2] + bounds.max[2]) / 2,
    ],
    radius:
      0.5 *
      Math.hypot(
        bounds.max[0] - bounds.min[0],
        bounds.max[1] - bounds.min[1],
        bounds.max[2] - bounds.min[2],
      ),
  };
}

/**
 * Per-node explosion offsets, in each node's **parent** frame.
 *
 * A draft is a tree, so a child inherits its parent's motion: the local
 * translation has to be `own - parent`, rotated into the parent's frame. Using
 * the parent's own offset instead would push the child twice as far.
 *
 * `spread` is a fraction of the model radius. A third keeps the parts clearly
 * apart without throwing them out of frame.
 */
export function explodeOffsets(
  nodes: readonly ExplodeNode[],
  bounds: Box | undefined,
  spread = 0.35,
  mode: ExplodeMode = 'parts',
): Map<string, Vec3> {
  const { center, radius } = centerAndRadius(bounds);

  // A module is a node with children: a subassembly. Leaves stay with their
  // nearest module root; a root leaf is a module of one.
  const childCount = new Map<string, number>();
  for (const node of nodes) {
    if (node.parentId) childCount.set(node.parentId, (childCount.get(node.parentId) ?? 0) + 1);
  }
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const isModuleRoot = (node: ExplodeNode): boolean =>
    !node.parentId || (childCount.get(node.id) ?? 0) > 0;

  const moduleRootOf = (node: ExplodeNode): ExplodeNode => {
    let current = node;
    const guard = new Set<string>();
    while (current.parentId && !isModuleRoot(current) && !guard.has(current.id)) {
      guard.add(current.id);
      const parent = byId.get(current.parentId);
      if (!parent) break;
      current = parent;
    }
    return current;
  };

  // Authored world transforms, in declaration order (parents come first).
  const world = new Map<string, { position: Vec3; rotation: Quat }>();
  for (const node of nodes) {
    const parent = node.parentId ? world.get(node.parentId) : undefined;
    const rotation = parent
      ? multiplyQuaternion(parent.rotation, node.rotation)
      : ([...node.rotation] as Quat);
    const moved = rotateVectorByQuaternion(parent?.rotation ?? [0, 0, 0, 1], node.position);
    const position: Vec3 = parent
      ? [parent.position[0] + moved[0], parent.position[1] + moved[1], parent.position[2] + moved[2]]
      : [moved[0], moved[1], moved[2]];
    world.set(node.id, { position, rotation });
  }

  const worldOffset = new Map<string, Vec3>();
  for (const [nodeId, pose] of world) {
    const geometryCenter = byId.get(nodeId)?.worldCenter;
    const point = geometryCenter?.every(Number.isFinite) ? geometryCenter : pose.position;
    const direction: Vec3 = [
      point[0] - center[0],
      point[1] - center[1],
      point[2] - center[2],
    ];
    const length = Math.hypot(direction[0], direction[1], direction[2]);
    // A part sitting exactly at the centre still needs somewhere to go.
    const unit: Vec3 =
      length < 1e-4
        ? [0, 1, 0]
        : [direction[0] / length, direction[1] / length, direction[2] / length];
    worldOffset.set(nodeId, [unit[0] * radius * spread, unit[1] * radius * spread, unit[2] * radius * spread]);
  }

  const offsets = new Map<string, Vec3>();
  for (const node of nodes) {
    if (mode === 'modules' && !isModuleRoot(node)) {
      // Leaf parts inherit the whole module's translation.
      offsets.set(node.id, [0, 0, 0]);
      continue;
    }

    const parentModule = node.parentId ? byId.get(node.parentId) : undefined;
    const parentRoot = parentModule ? moduleRootOf(parentModule) : undefined;
    // Parts mode subtracts the immediate parent so every node separates by its
    // own share. Modules mode subtracts the parent *module*, so a module stays
    // rigid and only its boundary moves.
    const reference = mode === 'parts' ? parentModule : parentRoot;
    const own = worldOffset.get(node.id) ?? ([0, 0, 0] as Vec3);
    const inherited = reference ? (worldOffset.get(reference.id) ?? ([0, 0, 0] as Vec3)) : ([0, 0, 0] as Vec3);
    const delta: Vec3 = [own[0] - inherited[0], own[1] - inherited[1], own[2] - inherited[2]];
    const rotation = reference ? (world.get(reference.id)?.rotation ?? node.rotation) : ([0, 0, 0, 1] as Quat);
    offsets.set(node.id, node.parentWorldInverse
      ? transformDirection(node.parentWorldInverse, delta)
      : rotateVectorByQuaternion(conjugateQuaternion(rotation), delta));
  }
  return offsets;
}

function axisIndex(axis: SectionAxis): 0 | 1 | 2 {
  return axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
}

/**
 * Where the section plane sits along `axis`.
 *
 * -1..1 across the model: -1 leaves it intact, +1 cuts it away. The slider's
 * ends sit 15% outside the bounds, so "off" really is off rather than grazing
 * the outer faces.
 */
export function sectionPlanePosition(
  bounds: Box | AssetBounds | undefined,
  axis: SectionAxis,
  offset: number,
): number | undefined {
  if (!bounds) return undefined;
  const index = axisIndex(axis);
  const center = (bounds.min[index]! + bounds.max[index]!) / 2;
  const half = Math.max(1e-3, (bounds.max[index]! - bounds.min[index]!) / 2);
  return center - offset * half * 1.15;
}

/** Transform a point by a column-major affine matrix (w stays 1). */
function transformPoint(matrix: readonly number[], point: Vec3): Vec3 {
  return [
    matrix[0]! * point[0] + matrix[4]! * point[1] + matrix[8]! * point[2] + matrix[12]!,
    matrix[1]! * point[0] + matrix[5]! * point[1] + matrix[9]! * point[2] + matrix[13]!,
    matrix[2]! * point[0] + matrix[6]! * point[1] + matrix[10]! * point[2] + matrix[14]!,
  ];
}

/** Transform a direction by a column-major affine matrix (translation ignored). */
function transformDirection(matrix: readonly number[], direction: Vec3): Vec3 {
  return [
    matrix[0]! * direction[0] + matrix[4]! * direction[1] + matrix[8]! * direction[2],
    matrix[1]! * direction[0] + matrix[5]! * direction[1] + matrix[9]! * direction[2],
    matrix[2]! * direction[0] + matrix[6]! * direction[1] + matrix[10]! * direction[2],
  ];
}

/**
 * The section plane in view space, as `[nx, ny, nz, d]`.
 *
 * The oblique projection expects the normal to point *away* from the camera,
 * so the kept half-space is `n·p + d > 0`. Passing the other orientation still
 * clips something, but for a plane oblique to the view it collapses the depth
 * range into a slab — the model looks sliced into a thin sheet rather than in
 * half.
 */
export function sectionPlaneInView(
  view: readonly number[],
  bounds: Box | AssetBounds | undefined,
  axis: SectionAxis,
  offset: number,
): [number, number, number, number] | undefined {
  const position = sectionPlanePosition(bounds, axis, offset);
  if (position === undefined) return undefined;

  const index = axisIndex(axis);
  const point: Vec3 = [0, 0, 0];
  point[index] = position;
  const normal: Vec3 = [0, 0, 0];
  normal[index] = 1;

  const pointView = transformPoint(view, point);
  const normalView = transformDirection(view, normal);
  const length = Math.hypot(normalView[0], normalView[1], normalView[2]) || 1;
  const nx = normalView[0] / length;
  const ny = normalView[1] / length;
  const nz = normalView[2] / length;
  const d = -(nx * pointView[0] + ny * pointView[1] + nz * pointView[2]);

  // The camera is at the origin of view space, so a positive d means the
  // normal faces it; flip it.
  if (d > 0) return [-nx, -ny, -nz, -d];
  return [nx, ny, nz, d];
}

/**
 * Convert an OpenGL-style projection (clip z in [-1, 1]) into WebGPU's
 * zero-to-one clip space.
 *
 * `z' = 0.5 z + 0.5 w`, applied to the third row of a column-major matrix.
 * x and y are untouched, and w is unchanged. Needed on WebGPU for *every*
 * projection, not just the oblique one: a normal perspective matrix happens to
 * produce positive z for geometry well in front of the camera, which hides the
 * mismatch until something near the near plane — or a section plane — lands in
 * negative clip space and disappears.
 */
export function toZeroToOneClip(matrix: readonly number[]): number[] {
  const m = [...matrix];
  for (const index of [2, 6, 10, 14]) {
    m[index] = 0.5 * m[index]! + 0.5 * m[index + 1]!;
  }
  return m;
}

/**
 * Replace the near plane of `projection` with `plane` (view space, normal
 * facing the camera), returning a new matrix.
 *
 * Lengyel's oblique frustum: `z_clip + w_clip` becomes proportional to the
 * signed distance to the plane, so the rasteriser clips there instead of at
 * the near plane, with no shader change. The result is OpenGL-style clip
 * space; on WebGPU pass it through `toZeroToOneClip` after this.
 */
export function obliqueNearPlane(
  projection: readonly number[],
  plane: readonly [number, number, number, number],
): number[] {
  const m = [...projection];
  const [a, b, c, d] = plane;

  // Clip-space point that projects to the far plane at the plane's corners.
  const qx = (Math.sign(a) + m[8]!) / m[0]!;
  const qy = (Math.sign(b) + m[9]!) / m[5]!;
  const qz = -1;
  const qw = (1 + m[10]!) / m[14]!;

  const dot = a * qx + b * qy + c * qz + d * qw;
  if (!Number.isFinite(dot) || Math.abs(dot) < 1e-9) return m;
  const scale = 2 / dot;

  // Third row (column-major indices 2, 6, 10, 14) is what produces clip.z.
  m[2] = a * scale;
  m[6] = b * scale;
  m[10] = c * scale + 1;
  m[14] = d * scale;
  return m;
}
