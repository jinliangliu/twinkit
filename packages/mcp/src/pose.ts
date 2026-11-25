/**
 * Deterministic joint posing.
 *
 * Unlike `JointController`, which is stateful and built for animation loops,
 * this function always derives the pose from the authored rotation. Calling it
 * twice with the same degrees produces the same quaternion, which is what an
 * agent (and a test) expects from an idempotent tool.
 */
import {
  axisAngleToQuaternion,
  clampJointValue,
  composeLocalMatrix,
  multiplyQuaternion,
  type SceneNode,
} from '@twinkit/core';
import type { Quat, Vec3 } from '@twinkit/protocol';

export interface JointPose {
  /** Local rotation after applying the joint angle. */
  rotation: Quat;
  /** Column-major local transform, ready for a renderer. */
  localMatrix: number[];
  jointValue: number;
  /** True when the declared limits changed the requested value. */
  clamped: boolean;
  limits?: [number, number];
}

export function poseJoint(node: SceneNode, authored: Quat, axis: Vec3, degrees: number): JointPose {
  if (!Number.isFinite(degrees)) {
    throw new TypeError('Joint value must be a finite number of degrees.');
  }

  const constraint = node.constraints.find((item) => item.limits !== undefined);
  const jointValue = constraint ? clampJointValue(constraint, degrees) : degrees;
  const rotation = multiplyQuaternion(authored, axisAngleToQuaternion(axis, jointValue));
  const localMatrix = composeLocalMatrix(node.position, rotation);

  node.rotation = rotation;
  node.localMatrix = localMatrix;
  node.jointValue = jointValue;

  return {
    rotation,
    localMatrix,
    jointValue,
    clamped: jointValue !== degrees,
    ...(constraint?.limits ? { limits: constraint.limits } : {}),
  };
}
