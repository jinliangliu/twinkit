/**
 * Deterministic joint posing.
 *
 * `JointController` is stateful and built for animation loops: it accumulates
 * from wherever it was last told to be. A renderer fed by telemetry cannot
 * work that way, because a dropped frame would leave the joint permanently
 * offset. The pose functions here always derive the pose from the *authored*
 * transform — `poseJoint` for rotation, `poseJointWithConstraint` for either
 * motion — so the same frame applied twice produces the same pose, and an
 * out-of-order frame cannot drag the part into a wrong position.
 *
 * Nothing here renders or talks to equipment: it mutates scene state only.
 */
import type { Constraint, Quat, Vec3 } from '@twinkit/protocol';

import {
  axisAngleToQuaternion,
  composeLocalMatrix,
  composePivotedMatrix,
  isUsablePivot,
  multiplyQuaternion,
  normalizeAxis,
  rotateVectorByQuaternion,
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
function limitsOf(target: JointTarget): [number, number] | undefined {
  return target.constraints.find((constraint) => constraint.limits !== undefined)?.limits;
}

function clampTo(limits: [number, number] | undefined, value: number): number {
  if (!limits) return value;
  const [min, max] = limits;
  if (min === undefined || max === undefined) return value;
  return Math.min(max, Math.max(min, value));
}

/** How a joint consumes its value: an angle in degrees, or a travel in metres. */
export type JointMotion = 'revolute' | 'prismatic';

/** The design-time placement a pose is always derived from. */
export interface AuthoredPose {
  position: Vec3;
  rotation: Quat;
}

export interface JointPose {
  /** Local position after the joint moved; the authored one for a revolute joint. */
  position: Vec3;
  /** Local rotation after the joint moved; the authored one for a prismatic joint. */
  rotation: Quat;
  /** Column-major local transform, ready for a renderer. */
  localMatrix: number[];
  /** Effective value after clamping: degrees for revolute, metres for prismatic. */
  jointValue: number;
  /** True when the declared limits changed the requested value. */
  clamped: boolean;
  /** False when the node had no axis to move about; the pose is the authored one. */
  posed: boolean;
  /** Which motion was solved; absent when the node only records a value. */
  motion?: JointMotion;
  axis?: Vec3;
  limits?: [number, number];
  /** Rotation centre used, when the constraint declared one. */
  pivot?: Vec3;
}

/**
 * Solve one pose from the authored transform.
 *
 * Revolute joints rotate about `axis` in the node's frame, so the composite is
 * `authored.rotation * axisAngle(axis, value)`. Prismatic joints translate the
 * node origin along that same axis — expressed in the node's own frame, it
 * becomes `rotate(authored.rotation, axis)` in the parent's frame — which
 * keeps "rotate about the axis" and "slide along the axis" describing the same
 * line for the same authored transform.
 *
 * A revolute joint may also declare a `pivot`: the point it turns about, in
 * the node's geometry frame. Without one the origin is the centre, and a part
 * whose origin sits at the machine base — every part of a baked STEP export —
 * swings across the assembly instead of turning in place.
 */
function applyPose(
  target: JointTarget,
  authored: AuthoredPose,
  motion: JointMotion | undefined,
  axis: Vec3 | undefined,
  requested: number,
  limits: [number, number] | undefined,
  pivot?: Vec3,
): JointPose {
  if (!Number.isFinite(requested)) {
    throw new TypeError('Joint value must be a finite number.');
  }

  const effectiveAxis = axis ? normalizeAxis(axis) : undefined;
  const jointValue = clampTo(limits, requested);

  const position: Vec3 = [...authored.position] as Vec3;
  let rotation: Quat = [...authored.rotation] as Quat;
  let localRotation: Quat | undefined;

  if (motion && effectiveAxis) {
    if (motion === 'revolute') {
      localRotation = axisAngleToQuaternion(effectiveAxis, jointValue);
      rotation = multiplyQuaternion(authored.rotation, localRotation);
    } else {
      const direction = rotateVectorByQuaternion(authored.rotation, effectiveAxis);
      position[0] += direction[0] * jointValue;
      position[1] += direction[1] * jointValue;
      position[2] += direction[2] * jointValue;
    }
  }

  // A revolute joint about a declared pivot turns the part in place. The
  // authored placement is unchanged, so `position`/`rotation` still describe
  // where the designer put it; only the render matrix carries the offset. The
  // base is the *authored* rotation: the spin matrix supplies the joint angle,
  // and passing the already-rotated quaternion would apply it twice.
  const localMatrix =
    motion === 'revolute' && localRotation && isUsablePivot(pivot)
      ? composePivotedMatrix(position, authored.rotation, pivot, localRotation)
      : composeLocalMatrix(position, rotation);

  target.position = position;
  target.rotation = rotation;
  target.jointValue = jointValue;
  target.localMatrix = localMatrix;

  return {
    position,
    rotation,
    localMatrix,
    jointValue,
    clamped: jointValue !== requested,
    posed: motion !== undefined && effectiveAxis !== undefined,
    ...(motion && effectiveAxis ? { motion } : {}),
    ...(effectiveAxis ? { axis: effectiveAxis } : {}),
    ...(limits ? { limits } : {}),
    ...(pivot ? { pivot: [...pivot] as Vec3 } : {}),
  };
}

/**
 * Rotate `target` to an absolute joint angle, measured in degrees around
 * `axis` in the target's local frame. Pass `axis` as `undefined` for a node
 * that only carries a value (a sensor) and the authored rotation is kept.
 *
 * This is the rotation-only entry point. Prefer `poseJointWithConstraint` when
 * the constraint is available: it also solves prismatic travel.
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
  return applyPose(
    target,
    { position: target.position, rotation: authored },
    axis ? 'revolute' : undefined,
    axis,
    degrees,
    limitsOf(target),
  );
}

/**
 * Pose a node from its own constraint: revolute constraints rotate, prismatic
 * constraints translate, everything else (including `fixed`) keeps the
 * authored placement while still recording the value — that is how a sensor
 * bound to a signal reports a number without moving.
 */
export function poseJointWithConstraint(
  target: JointTarget,
  authored: AuthoredPose,
  constraint: Constraint | undefined,
  value: number,
): JointPose {
  if (!constraint || constraint.type === 'fixed') {
    return applyPose(target, authored, undefined, undefined, value, undefined);
  }
  return applyPose(
    target,
    authored,
    constraint.type,
    constraint.axis,
    value,
    constraint.limits,
    constraint.pivot,
  );
}
