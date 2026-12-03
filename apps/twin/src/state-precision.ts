/**
 * Rounding for the outbound state stream.
 *
 * The stream is a whole assembly at 30 Hz, and the bytes are dominated by
 * numbers that carry more precision than anything downstream can show: a
 * matrix element arrives as 0.7071067811865476 and is applied to a canvas
 * whose pixels are larger than the 16th decimal place.
 *
 * This is deliberately *not* applied by default. It changes what every viewer
 * receives, so it is a deployment decision with a measurement behind it: the
 * twin counts the bytes it actually sends on `/metrics`, and an operator turns
 * this on for their own network rather than for a hypothetical one.
 *
 * The function is a value transform, not an encoder: same shape, same keys,
 * every number rounded. Nothing here decides *which* fields travel — dropping
 * fields would be a contract change, and this is not that.
 */
import type { JointState } from '@twinkit/runtime';

/**
 * `Math.round` turns -1e-9 into -0, which JSON writes as 0 but which compares
 * differently from 0 in tests and in any consumer that branches on the sign.
 */
function round(value: number, factor: number): number {
  if (!Number.isFinite(value)) return value;
  const scaled = Math.round(value * factor) / factor;
  return Object.is(scaled, -0) ? 0 : scaled;
}

/** The joints of a state frame, rounded to `decimals` places. */
export function quantizeJoints(joints: readonly JointState[], decimals: number): JointState[] {
  const factor = 10 ** decimals;
  return joints.map((joint) => ({
    nodeId: joint.nodeId,
    jointValue: round(joint.jointValue, factor),
    position: [
      round(joint.position[0], factor),
      round(joint.position[1], factor),
      round(joint.position[2], factor),
    ],
    rotation: [
      round(joint.rotation[0], factor),
      round(joint.rotation[1], factor),
      round(joint.rotation[2], factor),
      round(joint.rotation[3], factor),
    ],
    localMatrix: joint.localMatrix?.map((value) => round(value, factor)),
  }));
}
