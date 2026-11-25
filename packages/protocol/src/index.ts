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

export interface AssemblyDefinition {
  assemblyId: string;
  version: string;
  nodes: AssemblyNode[];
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
