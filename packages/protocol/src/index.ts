/**
 * TwinKit protocol contracts.
 *
 * These types mirror schemas/assembly-definition.schema.json. The runtime must
 * validate untrusted definitions before they reach the scene graph.
 */
import {
  formatValidationIssues,
  validateAssemblyDefinition,
  validateAssetManifest,
} from './validate.js';

export type { ValidationIssue, ValidationReport } from './validate.js';
export { validateAssemblyDefinition, validateAssetManifest, formatValidationIssues };

export type Vec3 = [number, number, number];
export type Quat = [number, number, number, number];

export type ConstraintType = 'fixed' | 'revolute' | 'prismatic';

export interface Transform {
  position: Vec3;
  rotation: Quat;
}

export interface Constraint {
  type: ConstraintType;
  axis: Vec3;
  limits?: [number, number];
  /**
   * Rotation centre, in the node's own geometry frame (the frame its vertices
   * are stored in). Omitted means "about the node origin", which is only right
   * when the origin sits on the part — a baked STEP export puts every part's
   * origin at the machine base, so a valve would orbit the whole skid.
   */
  pivot?: Vec3;
  dataBinding?: string;
}

export interface AssemblyNode {
  id: string;
  assetId: string;
  /**
   * Node inside the referenced asset (glTF / step2glb occurrence name or id).
   * Required when one asset document carries several parts.
   */
  assetNodeId?: string;
  parentId?: string;
  transform: Transform;
  constraints?: Constraint[];
}

/**
 * Where the assembly is, on the Earth.
 *
 * Optional by design: a document without one is a model on a workbench, which
 * is what every document authored before the plant was surveyed is. The moment
 * a site exists, every node's transform is read as *site local* — metres in a
 * frame whose origin is this point and whose -Z axis points along `heading`.
 *
 * `heading` is a bearing: 0 is north, 90 is east, measured clockwise. The
 * geo module in `@twinkit/core` is what turns the four numbers into matrices;
 * nothing in the protocol layer does trigonometry, so the contract stays a
 * contract.
 */
export interface Site {
  /** Degrees, -90 to 90. */
  latitude: number;
  /** Degrees, -180 to 180. */
  longitude: number;
  /** Metres above the WGS84 ellipsoid, which is what a surveyor reports. */
  height: number;
  /** True bearing of the scene's -Z axis, degrees in [0, 360). */
  heading: number;
}

export interface AssemblyDefinition {
  assemblyId: string;
  version: string;
  nodes: AssemblyNode[];
  /** Where the assembly stands. Omitted for a model that is not placed. */
  site?: Site;
  /**
   * Optional motion clip: a timeline that drives joint values. A definition
   * without one is a static assembly, which is why this is optional.
   */
  motion?: MotionClip;
}

/** Interpolation from a key to the next one. */
export type MotionEasing = 'linear' | 'ease-in' | 'ease-out' | 'ease-in-out' | 'step';

/**
 * One authored joint value at one instant.
 *
 * `time` is seconds from the start of the clip, `value` is in the joint's own
 * unit — degrees for a revolute joint, metres for a prismatic one — so the
 * timeline reads the same way the inspector does.
 */
export interface MotionKeyframe {
  time: number;
  value: number;
  ease?: MotionEasing;
}

/** Every keyframe of one node. Keys must be strictly increasing in time. */
export interface MotionTrack {
  nodeId: string;
  keys: MotionKeyframe[];
}

export type MotionLoop = 'once' | 'loop' | 'pingpong';

/**
 * A preset action sequence.
 *
 * Tracks are independent: each node follows its own keys, so one clip can open
 * a valve while a stem slides. Nothing here says when to play — the clip is
 * data, and the caller owns the clock.
 */
export interface MotionClip {
  id: string;
  name?: string;
  /** Clip length in seconds; keys may not fall outside it. */
  duration: number;
  loop?: MotionLoop;
  tracks: MotionTrack[];
}

/** Read-only sensor update emitted by the business backend. */
export interface TelemetryPayload {
  type: 'telemetry';
  signal: string;
  value: number;
  ts: number;
}

/**
 * Control intent emitted by the runtime. The `nonce` is mandatory so the
 * backend can enforce idempotency.
 */
export interface ControlRequestPayload {
  type: 'control.request';
  nodeId: string;
  command: 'setAngle' | 'setPosition';
  value: number;
  nonce: string;
}

export type SocketPayload = TelemetryPayload | ControlRequestPayload;

/**
 * Sidecar produced by the asset pipeline next to every GLB. It is the only
 * thing the runtime may trust when resolving `AssemblyNode.assetNodeId`.
 */
export interface AssetManifestNode {
  id: string;
  name?: string;
  parentId?: string;
  kind: 'assembly' | 'part';
  meshIndex: number | null;
  /** Column-major local transform, 16 numbers. */
  transform: number[];
  /**
   * Centre of this node's own geometry, in the same frame as its vertices.
   * The conversion pipeline derives it so a joint on a baked export has a
   * sensible rotation centre by default; it is a guess, not a datum.
   */
  pivot?: Vec3;
}

/**
 * A point on a part that another part can be placed against.
 *
 * `nodeId` names the manifest node the anchor belongs to: a manifest can hold
 * several parts, and the handwheel's top face is not the valve body's.
 *
 * `derived: true` marks an anchor computed from geometry (the part's bounding
 * box) rather than authored in CAD. The distinction is not cosmetic: a derived
 * face is a good guess for a box-shaped part and a bad one for a casting, and
 * Studio shows it so nobody mistakes a guess for a mating face.
 */
export interface AssetManifestAnchor {
  /** Unique within the asset, e.g. `valve_handwheel_01/face_y_max`. */
  id: string;
  /** Manifest node this anchor belongs to. */
  nodeId: string;
  name?: string;
  kind: 'mount' | 'center';
  /** Position in the part's own frame, metres. */
  position: Vec3;
  /** Outward direction in the part's own frame; unused by position-only snapping. */
  axis: Vec3;
  derived?: boolean;
}

export interface AssetBounds {
  min: Vec3;
  max: Vec3;
}

export interface AssetManifest {
  schemaVersion: 1;
  assetId: string;
  version: string;
  displayName?: string;
  units: 'm';
  rootId: string;
  triangleCount: number;
  glb: { uri: string; bytes: number; sha256?: string };
  source: { type: 'step' | 'gltf'; name: string; sha256?: string };
  bounds?: AssetBounds;
  anchors?: AssetManifestAnchor[];
  nodes: AssetManifestNode[];
  compression?: {
    preset: string;
    glbBytes: number;
    baselineBytes?: number;
    reductionPercent?: number;
  };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

/**
 * Boolean guard used by callers that only need yes/no. The detailed rules live
 * in `validate.ts`; never duplicate them here.
 */
export function isAssemblyDefinition(value: unknown): value is AssemblyDefinition {
  return validateAssemblyDefinition(value).ok;
}

export function parseAssemblyDefinition(value: unknown): AssemblyDefinition {
  const report = validateAssemblyDefinition(value);
  if (!report.ok) {
    throw new TypeError(formatValidationIssues('Invalid Assembly_Definition.json', report));
  }
  return value as AssemblyDefinition;
}

export function isTelemetryPayload(value: unknown): value is TelemetryPayload {
  return (
    isObject(value) &&
    value['type'] === 'telemetry' &&
    typeof value['signal'] === 'string' &&
    value['signal'].length > 0 &&
    isNumber(value['value']) &&
    isNumber(value['ts'])
  );
}

export function isControlRequestPayload(value: unknown): value is ControlRequestPayload {
  return (
    isObject(value) &&
    value['type'] === 'control.request' &&
    typeof value['nodeId'] === 'string' &&
    value['nodeId'].length > 0 &&
    (value['command'] === 'setAngle' || value['command'] === 'setPosition') &&
    isNumber(value['value']) &&
    typeof value['nonce'] === 'string' &&
    value['nonce'].length > 0
  );
}

export function isSocketPayload(value: unknown): value is SocketPayload {
  return isTelemetryPayload(value) || isControlRequestPayload(value);
}

/**
 * Asset manifests arrive from the conversion pipeline, not from the CAD file,
 * so they must be validated before the runtime uses node names or bounds.
 */
export function isAssetManifest(value: unknown): value is AssetManifest {
  return validateAssetManifest(value).ok;
}

export function parseAssetManifest(value: unknown): AssetManifest {
  const report = validateAssetManifest(value);
  if (!report.ok) {
    throw new TypeError(formatValidationIssues('Invalid asset manifest', report));
  }
  return value as AssetManifest;
}
