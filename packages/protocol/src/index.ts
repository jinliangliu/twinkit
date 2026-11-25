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
