/**
 * TwinKit protocol contracts.
 *
 * These types mirror schemas/assembly-definition.schema.json. The runtime must
 * validate untrusted definitions before they reach the scene graph.
 */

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

const isVec3 = (value: unknown): value is Vec3 =>
  Array.isArray(value) && value.length === 3 && value.every(isNumber);

const isQuat = (value: unknown): value is Quat =>
  Array.isArray(value) && value.length === 4 && value.every(isNumber);

const isTransform = (value: unknown): value is Transform =>
  isObject(value) && isVec3(value['position']) && isQuat(value['rotation']);

const isConstraint = (value: unknown): value is Constraint => {
  if (!isObject(value)) return false;
  if (value['type'] !== 'fixed' && value['type'] !== 'revolute' && value['type'] !== 'prismatic') {
    return false;
  }
  if (!isVec3(value['axis'])) return false;

  const limits = value['limits'];
  if (limits !== undefined) {
    if (!Array.isArray(limits) || limits.length !== 2 || !limits.every(isNumber)) return false;
  }

  const binding = value['dataBinding'];
  if (binding !== undefined && (typeof binding !== 'string' || binding.length === 0)) return false;

  return true;
};

const isAssemblyNode = (value: unknown): value is AssemblyNode => {
  if (!isObject(value)) return false;
  if (typeof value['id'] !== 'string' || value['id'].length === 0) return false;
  if (typeof value['assetId'] !== 'string' || value['assetId'].length === 0) return false;
  if (value['assetNodeId'] !== undefined && (typeof value['assetNodeId'] !== 'string' || value['assetNodeId'].length === 0)) {
    return false;
  }
  if (value['parentId'] !== undefined && typeof value['parentId'] !== 'string') return false;
  if (!isTransform(value['transform'])) return false;

  const constraints = value['constraints'];
  if (constraints !== undefined) {
    if (!Array.isArray(constraints) || !constraints.every(isConstraint)) return false;
  }

  return true;
};

export function isAssemblyDefinition(value: unknown): value is AssemblyDefinition {
  if (!isObject(value)) return false;
  if (typeof value['assemblyId'] !== 'string' || value['assemblyId'].length === 0) return false;
  if (typeof value['version'] !== 'string' || !/^[0-9]+[.][0-9]+[.][0-9]+$/.test(value['version'])) {
    return false;
  }
  if (!Array.isArray(value['nodes']) || !value['nodes'].every(isAssemblyNode)) return false;

  const ids = new Set<string>();
  for (const node of value['nodes'] as AssemblyNode[]) {
    if (ids.has(node.id)) return false;
    ids.add(node.id);
  }
  for (const node of value['nodes'] as AssemblyNode[]) {
    if (node.parentId !== undefined && !ids.has(node.parentId)) return false;
  }
  // Reject self-references and cycles: a runtime walk would never terminate.
  for (const node of value['nodes'] as AssemblyNode[]) {
    const seen = new Set<string>([node.id]);
    let parentId = node.parentId;
    while (parentId !== undefined) {
      if (seen.has(parentId)) return false;
      seen.add(parentId);
      const parent = (value['nodes'] as AssemblyNode[]).find((candidate) => candidate.id === parentId);
      parentId = parent?.parentId;
    }
  }
  return true;
}

export function parseAssemblyDefinition(value: unknown): AssemblyDefinition {
  if (!isAssemblyDefinition(value)) {
    throw new TypeError('Invalid Assembly_Definition.json: it does not match the protocol contract.');
  }
  return value;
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

const isAssetManifestNode = (value: unknown): value is AssetManifestNode => {
  if (!isObject(value)) return false;
  if (typeof value['id'] !== 'string' || value['id'].length === 0) return false;
  if (value['name'] !== undefined && typeof value['name'] !== 'string') return false;
  if (value['parentId'] !== undefined && typeof value['parentId'] !== 'string') return false;
  if (value['kind'] !== 'assembly' && value['kind'] !== 'part') return false;
  if (value['meshIndex'] !== null && !Number.isInteger(value['meshIndex'])) return false;
  const transform = value['transform'];
  return Array.isArray(transform) && transform.length === 16 && transform.every(isNumber);
};

const isAssetBounds = (value: unknown): value is AssetBounds =>
  isObject(value) && isVec3(value['min']) && isVec3(value['max']);

/**
 * Asset manifests arrive from the conversion pipeline, not from the CAD file,
 * so they must be validated before the runtime uses node names or bounds.
 */
export function isAssetManifest(value: unknown): value is AssetManifest {
  if (!isObject(value)) return false;
  if (value['schemaVersion'] !== 1) return false;
  if (typeof value['assetId'] !== 'string' || value['assetId'].length === 0) return false;
  if (typeof value['version'] !== 'string' || !/^[0-9]+[.][0-9]+[.][0-9]+$/.test(value['version'])) {
    return false;
  }
  if (value['displayName'] !== undefined && typeof value['displayName'] !== 'string') return false;
  if (value['units'] !== 'm') return false;
  if (typeof value['rootId'] !== 'string' || value['rootId'].length === 0) return false;
  if (!Number.isInteger(value['triangleCount']) || (value['triangleCount'] as number) < 0) return false;

  const glb = value['glb'];
  if (!isObject(glb)) return false;
  if (typeof glb['uri'] !== 'string' || glb['uri'].length === 0) return false;
  if (!Number.isInteger(glb['bytes']) || (glb['bytes'] as number) < 1) return false;

  const source = value['source'];
  if (!isObject(source)) return false;
  if (source['type'] !== 'step' && source['type'] !== 'gltf') return false;
  if (typeof source['name'] !== 'string' || source['name'].length === 0) return false;

  if (value['bounds'] !== undefined && !isAssetBounds(value['bounds'])) return false;

  const nodes = value['nodes'];
  if (!Array.isArray(nodes) || nodes.length === 0 || !nodes.every(isAssetManifestNode)) return false;

  const ids = new Set<string>();
  for (const node of nodes as AssetManifestNode[]) {
    if (ids.has(node.id)) return false;
    ids.add(node.id);
  }
  for (const node of nodes as AssetManifestNode[]) {
    if (node.parentId !== undefined && !ids.has(node.parentId)) return false;
  }
  return true;
}

export function parseAssetManifest(value: unknown): AssetManifest {
  if (!isAssetManifest(value)) {
    throw new TypeError('Invalid asset manifest: it does not match the protocol contract.');
  }
  return value;
}
