import type { AssemblyDefinition, Constraint, Quat, Vec3 } from '@twinkit/protocol';

/**
 * Phase 0 scene node. Phase 1 attaches a luma.gl model instance and GPU
 * resources to this record; no rendering API is exposed yet.
 */
export interface SceneNode {
  id: string;
  assetId: string;
  /** Node inside the asset document, when the asset carries several parts. */
  assetNodeId?: string;
  parentId?: string;
  position: Vec3;
  rotation: Quat;
  constraints: Constraint[];
  jointValue: number;
  /** Column-major local transform, maintained by JointController. */
  localMatrix?: number[];
}

export * from './assets.js';
export * from './joint-controller.js';

/** Clamp a joint value to the constraint's declared range. */
export function clampJointValue(constraint: Constraint, value: number): number {
  if (!constraint.limits) return value;
  const min = constraint.limits[0];
  const max = constraint.limits[1];
  if (min === undefined || max === undefined) return value;
  return Math.min(max, Math.max(min, value));
}

/** Build a runtime scene graph from a validated assembly definition. */
export function buildSceneGraph(definition: AssemblyDefinition): SceneNode[] {
  return definition.nodes.map((node) => ({
    id: node.id,
    assetId: node.assetId,
    ...(node.assetNodeId ? { assetNodeId: node.assetNodeId } : {}),
    ...(node.parentId ? { parentId: node.parentId } : {}),
    position: [...node.transform.position] as Vec3,
    rotation: [...node.transform.rotation] as Quat,
    constraints: node.constraints
      ? node.constraints.map((constraint) => ({
          ...constraint,
          axis: [...constraint.axis] as Vec3,
          limits: constraint.limits ? ([...constraint.limits] as [number, number]) : undefined,
        }))
      : [],
    jointValue: 0,
  }));
}

/** Find scene nodes whose constraints subscribe to a telemetry signal. */
export function findNodesByBinding(scene: SceneNode[], signal: string): SceneNode[] {
  return scene.filter((node) => node.constraints.some((constraint) => constraint.dataBinding === signal));
}

/**
 * Apply a joint value with limit enforcement. Returns the effective value.
 * This is a state change in the scene graph only; it never actuates equipment.
 */
export function setJointValue(node: SceneNode, value: number): number {
  const constraint = node.constraints.find((item) => item.limits !== undefined);
  node.jointValue = constraint ? clampJointValue(constraint, value) : value;
  return node.jointValue;
}
