/**
 * The look of the stage: lights, part colours and where the ground sits.
 *
 * Plain numbers, no luma.gl. The shader that draws the ground and the code
 * that feeds it live in `stage-ground.ts`; what belongs here is every decision
 * that can be reasoned about without a GPU, and that the test suite can pin
 * down — the light rig, the palette, and the rule that puts the floor under
 * the model.
 *
 * All of it is presentation. Nothing here is ever written to a definition.
 */
import type { Box } from '@twinkit/core';
import type { AssetManifest, Vec3 } from '@twinkit/protocol';

export interface StageLight {
  type: 'ambient' | 'directional';
  /**
   * Unit vector from the surface **towards** the light. This is luma.gl's
   * convention, not the direction the light travels in — a key light "from
   * above" has a positive y, and getting that backwards lights a model from
   * underneath.
   */
  direction?: number[];
  /** 0-255, the form luma.gl's lighting module takes. */
  color: number[];
  intensity: number;
}

/**
 * A three-point rig on a low ambient.
 *
 * The old rig was an 0.8 ambient plus a key pointing *down*: the light was
 * effectively under the floor, so every face was lit about the same and the
 * model read as a flat grey cut-out. Here the ambient only keeps shadows from
 * going black, and three directions do the shaping:
 *
 * - key, warm, from above and slightly right of the front view;
 * - fill, cool, from the left and a little behind, at a third of the key;
 * - rim, from behind, which separates the silhouette from a dark background
 *   without brightening the faces the operator is reading.
 */
export const STAGE_LIGHTING: { lights: StageLight[] } = {
  lights: [
    { type: 'ambient', color: [255, 250, 244], intensity: 0.3 },
    { type: 'directional', direction: [0.55, 0.95, 0.6], color: [255, 247, 235], intensity: 1.45 },
    { type: 'directional', direction: [-0.9, 0.3, -0.5], color: [176, 203, 255], intensity: 0.45 },
    { type: 'directional', direction: [-0.2, 0.6, -1], color: [206, 228, 255], intensity: 0.7 },
  ],
};

/** The colour the stage clears to. The ground dissolves into exactly this. */
export const STAGE_CLEAR_COLOR: readonly [number, number, number, number] = [0.043, 0.055, 0.071, 1];

/** The floor, a step lighter than the background so the model has something to stand on. */
export const STAGE_GROUND_COLOR: readonly [number, number, number] = [0.058, 0.072, 0.09];
/** Grid lines, slightly cool. */
export const STAGE_LINE_COLOR: readonly [number, number, number] = [0.45, 0.58, 0.7];
/** The world axes through the origin, in the CAD convention: X red, Z blue. */
export const STAGE_AXIS_X_COLOR: readonly [number, number, number] = [0.86, 0.47, 0.47];
export const STAGE_AXIS_Z_COLOR: readonly [number, number, number] = [0.45, 0.58, 0.93];
/**
 * The north needle on the floor.
 *
 * Off-white, like chalk on a drawing, and deliberately not one of the scene's
 * semantic colours: amber already means "unsaved", "warning" and "out of the
 * scene" in this tool, and a compass bearing is none of those. It still has to
 * beat the cool grey grid it lies on, which a neutral is enough to do.
 */
export const STAGE_NORTH_COLOR: readonly [number, number, number] = [0.93, 0.91, 0.84];

/**
 * Part colours, in sRGB.
 *
 * STEP carries no colour unless someone painted the CAD file, so every part
 * that comes out of the pipeline is the same grey and an assembly reads as one
 * lump. These are deliberately close in value and low in saturation — different
 * enough to tell neighbours apart, restrained enough that the assembly still
 * reads as one machine. Order matters: the first four are what a body, a
 * shaft, a wheel and a fitting typically get.
 */
export const PART_PALETTE: readonly string[] = [
  '#6f7c8c', // graphite blue-grey: castings, housings
  '#b4bcc6', // machined steel: shafts, stems
  '#a89f93', // warm painted grey: handwheels, guards
  '#86a0a3', // oxidised teal-grey: sensors, gauges
  '#7d8794', // slate
  '#c2c3bd', // aluminium
  '#93988a', // olive-grey
  '#94a3b8', // blue-grey
];

const LINEAR_PALETTE = PART_PALETTE.map(srgbToLinear);

/**
 * The colour of the `index`-th part of an asset, as a linear RGB triple for a
 * glTF `baseColorFactor`. Deterministic: the same part is the same colour in
 * every session and in both front-ends.
 */
export function partColor(index: number): readonly [number, number, number] {
  const count = LINEAR_PALETTE.length;
  return LINEAR_PALETTE[((Math.trunc(index) % count) + count) % count]!;
}

/** `#rrggbb` (sRGB) to linear, which is what a `baseColorFactor` is. */
export function srgbToLinear(hex: string): [number, number, number] {
  const value = Number.parseInt(hex.replace('#', ''), 16);
  if (hex.replace('#', '').length !== 6 || !Number.isFinite(value)) {
    throw new Error(`Not a #rrggbb colour: ${hex}`);
  }
  const channel = (shift: number): number => {
    const srgb = ((value >> shift) & 0xff) / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  };
  return [channel(16), channel(8), channel(0)];
}

/**
 * Which palette entry a part gets: its position among the asset's parts, in
 * the order the CAD file lists them. Two instances of one part are the same
 * colour, and neighbouring parts in the tree are never the same colour. A node
 * the manifest does not list falls back to a hash of its id, so it is still
 * stable across sessions.
 */
export function partIndex(manifest: AssetManifest, nodeId: string): number {
  const parts = manifest.nodes.filter((node) => node.kind === 'part' && node.meshIndex !== null);
  const index = parts.findIndex((node) => node.id === nodeId);
  if (index >= 0) return index;

  // FNV-1a, 32-bit.
  let hash = 0x811c9dc5;
  for (let position = 0; position < nodeId.length; position += 1) {
    hash ^= nodeId.charCodeAt(position);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % 0x7fffffff;
}

/**
 * Round to a 1-2-5 ladder step. Grid cells have to be a number a person can
 * read off the screen ("five centimetres"), not 0.0372.
 */
export function niceNumber(value: number): number {
  if (!(value > 0) || !Number.isFinite(value)) return 1;
  const exponent = Math.floor(Math.log10(value));
  const fraction = value / 10 ** exponent;
  const nice = fraction < 1.5 ? 1 : fraction < 3.5 ? 2 : fraction < 7.5 ? 5 : 10;
  return nice * 10 ** exponent;
}

export interface StageLayout {
  /** Centre of the floor patch; `y` is the floor height. */
  center: Vec3;
  /** Half-width of the floor patch. The grid dissolves before its edge. */
  radius: number;
  /** Minor grid spacing, a round number of metres. */
  cell: number;
  /** Every major line is this far apart. */
  major: number;
  /** Half-extents of the model's footprint, for the contact pool under it. */
  footprint: [number, number];
}

/** The floor patch is this many times the model's reach, so it outlasts a zoom. */
const FLOOR_REACH = 3.2;
/** About sixteen minor cells between the model and the edge of the patch. */
const CELLS_TO_EDGE = 16;
/** The floor sits this far under the lowest point, as a fraction of the model's height. */
const FLOOR_CLEARANCE = 0.03;

/**
 * Where the stage goes for a model with these bounds.
 *
 * The floor is just below the lowest point rather than at the origin: a
 * definition can place its assembly anywhere, and a part that hangs below
 * `y = 0` should still stand on something.
 */
export function stageLayout(bounds: Box): StageLayout {
  const size: Vec3 = [
    Math.max(1e-6, bounds.max[0] - bounds.min[0]),
    Math.max(1e-6, bounds.max[1] - bounds.min[1]),
    Math.max(1e-6, bounds.max[2] - bounds.min[2]),
  ];
  const center: Vec3 = [
    (bounds.min[0] + bounds.max[0]) / 2,
    (bounds.min[1] + bounds.max[1]) / 2,
    (bounds.min[2] + bounds.max[2]) / 2,
  ];

  const radius = FLOOR_REACH * Math.max(size[0] / 2, size[2] / 2, size[1] / 2);
  const cell = niceNumber(radius / CELLS_TO_EDGE);

  return {
    center: [center[0], bounds.min[1] - Math.max(FLOOR_CLEARANCE * size[1], 0.002), center[2]],
    radius,
    cell,
    major: cell * 10,
    footprint: [size[0] / 2, size[2] / 2],
  };
}

/** World units covered by one CSS pixel at distance 1 from the eye. */
export function pixelScale(fovy: number, cssHeight: number): number {
  return (2 * Math.tan(fovy / 2)) / Math.max(1, cssHeight);
}
