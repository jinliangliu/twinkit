/**
 * Deterministic joint posing.
 *
 * `JointController` is stateful and built for animation loops: it accumulates
 * from wherever it was last told to be. A renderer fed by telemetry cannot
 * work that way, because a dropped frame would leave the joint permanently
 * offset. `poseJoint` always derives the pose from the *authored* rotation, so
 * the same frame applied twice produces the same pose, and an out-of-order
 * frame cannot drag the part into a wrong position.
 *
 * Nothing here renders or talks to equipment: it mutates scene state only.
 */
import type { Constraint, Quat, Vec3 } from '@twinkit/protocol';

import {
  axisAngleToQuaternion,
  composeLocalMatrix,
  multiplyQuaternion,
  normalizeAxis,
} from './joint-controller.js';

/**
 * The minimum a pose needs. `SceneNode` satisfies it structurally, so callers
 * do not have to import the scene type to reuse this math.
 */
export interface JointTarget {
  position: Vec3;
  rotation: Quat;
  jointValue: number;
  localMatrix?: number[];
  constraints: Constraint[];
}

/**
 * The constraint that drives motion. `fixed` constraints are skipped so a node
 * that merely records a mounting axis is never rotated by telemetry.
 */
export function findJointConstraint(target: { constraints: Constraint[] }): Constraint | undefined {
  return target.constraints.find((constraint) => constraint.type !== 'fixed');
}

/** Clamp a joint value to the constraint's declared range. */
export function clampJointValue(constraint: Constraint, value: number): number {
  if (!constraint.limits) return value;
  const min = constraint.limits[0];
  const max = constraint.limits[1];
  if (min === undefined || max === undefined) return value;
  return Math.min(max, Math.max(min, value));
}

/** Clamp against the first constraint on the node that declares limits. */
function clampToLimits(target: JointTarget, value: number): { value: number; limits?: [number, number] } {
  const constrained = target.constraints.find((constraint) => constraint.limits !== undefined);
  if (!constrained) return { value };
  return { value: clampJointValue(constrained, value), limits: constrained.limits };
}

export interface JointPose {
  /** Local rotation after applying the joint angle. */
  rotation: Quat;
  /** Column-major local transform, ready for a renderer. */
  localMatrix: number[];
  jointValue: number;
  /** True when the declared limits changed the requested value. */
  clamped: boolean;
  /** False when the node had no axis to rotate about; the pose is the authored one. */
  posed: boolean;
  axis?: Vec3;
  limits?: [number, number];
}

/**
 * Rotate `target` to an absolute joint angle, measured in degrees around
 * `axis` in the target's local frame. Pass `axis` as `undefined` for a node
 * that only carries a value (a sensor) and the authored rotation is kept.
 *
 * The target is mutated in place so a renderer can read `localMatrix`
 * directly; the same numbers are returned for callers that prefer a value.
 */
export function poseJoint(
  target: JointTarget,
  authored: Quat,
  axis: Vec3 | undefined,
  degrees: number,
): JointPose {
  if (!Number.isFinite(degrees)) {
    throw new TypeError('Joint value must be a finite number of degrees.');
  }

  const effectiveAxis = axis ? normalizeAxis(axis) : undefined;
  const { value: jointValue, limits } = clampToLimits(target, degrees);

  const rotation: Quat = effectiveAxis
    ? multiplyQuaternion(authored, axisAngleToQuaternion(effectiveAxis, jointValue))
    : ([...authored] as Quat);
  const localMatrix = composeLocalMatrix(target.position, rotation);

  target.rotation = rotation;
  target.jointValue = jointValue;
  target.localMatrix = localMatrix;

  return {
    rotation,
    localMatrix,
    jointValue,
    clamped: jointValue !== degrees,
    posed: effectiveAxis !== undefined,
    ...(effectiveAxis ? { axis: effectiveAxis } : {}),
    ...(limits ? { limits } : {}),
  };
}
