import type { Quat, Vec3 } from '@twinkit/protocol';
import type { SceneNode } from './index.js';

const IDENTITY_ROTATION: Quat = [0, 0, 0, 1];

/** Normalize a local joint axis. A zero axis is a programming error. */
export function normalizeAxis(axis: Vec3): Vec3 {
  if (axis.length !== 3) throw new TypeError('Joint axis must have three components.');
  const [x, y, z] = axis;
  if (x === undefined || y === undefined || z === undefined) {
    throw new TypeError('Joint axis must have three finite components.');
  }
  const length = Math.hypot(x, y, z);
  if (!Number.isFinite(length) || length === 0) {
    throw new TypeError('Joint axis must be a non-zero finite vector.');
  }
  return [x / length, y / length, z / length];
}

/** Convert an angle in degrees around a local axis to a quaternion [x, y, z, w]. */
export function axisAngleToQuaternion(axis: Vec3, degrees: number): Quat {
  if (!Number.isFinite(degrees)) throw new TypeError('Joint angle must be finite.');
  const [x, y, z] = normalizeAxis(axis);
  if (x === undefined || y === undefined || z === undefined) throw new TypeError('Invalid axis.');
  const halfRadians = (degrees * Math.PI) / 360;
  const sine = Math.sin(halfRadians);
  return [x * sine, y * sine, z * sine, Math.cos(halfRadians)];
}

/** Hamilton product for quaternions stored as [x, y, z, w]. */
export function multiplyQuaternion(a: Quat, b: Quat): Quat {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  if (
    ax === undefined || ay === undefined || az === undefined || aw === undefined ||
    bx === undefined || by === undefined || bz === undefined || bw === undefined
  ) {
    throw new TypeError('Quaternion must have four components.');
  }
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

/** Inverse of a unit quaternion: the rotation that undoes it. */
export function conjugateQuaternion(quaternion: Quat): Quat {
  const [x, y, z, w] = quaternion;
  if (x === undefined || y === undefined || z === undefined || w === undefined) {
    throw new TypeError('Quaternion must have four components.');
  }
  return [-x, -y, -z, w];
}

/** Rotate a vector by a unit quaternion. */
export function rotateVectorByQuaternion(quaternion: Quat, vector: Vec3): Vec3 {
  const [x, y, z, w] = quaternion;
  const [vx, vy, vz] = vector;
  if (
    x === undefined || y === undefined || z === undefined || w === undefined ||
    vx === undefined || vy === undefined || vz === undefined
  ) {
    throw new TypeError('Expected a quaternion and a three-component vector.');
  }

  // t = 2 * (q.xyz x v); v' = v + q.w * t + q.xyz x t
  const tx = 2 * (y * vz - z * vy);
  const ty = 2 * (z * vx - x * vz);
  const tz = 2 * (x * vy - y * vx);
  return [
    vx + w * tx + (y * tz - z * ty),
    vy + w * ty + (z * tx - x * tz),
    vz + w * tz + (x * ty - y * tx),
  ];
}

/**
 * Decompose a rotation into axis + angle, so an editor can show what the
 * authored quaternion actually means. Identity returns a zero angle.
 */
export function quaternionToAxisAngle(quaternion: Quat): { axis: Vec3; degrees: number } {
  const [x, y, z, w] = quaternion;
  if (x === undefined || y === undefined || z === undefined || w === undefined) {
    throw new TypeError('Quaternion must have four components.');
  }
  const length = Math.hypot(x, y, z, w);
  if (length === 0) throw new TypeError('Quaternion must be non-zero.');
  const normalizedW = Math.min(1, Math.max(-1, w / length));
  const degrees = (2 * Math.acos(normalizedW) * 180) / Math.PI;
  const sine = Math.sqrt(Math.max(0, 1 - normalizedW * normalizedW));
  if (sine < 1e-6) return { axis: [0, 1, 0], degrees: 0 };
  return { axis: [x / length / sine, y / length / sine, z / length / sine], degrees };
}

/** Compose a column-major TRS matrix, matching glTF / WebGPU conventions. */
export function composeLocalMatrix(position: Vec3, rotation: Quat, scale: Vec3 = [1, 1, 1]): number[] {
  const [x, y, z, w] = rotation;
  const [px, py, pz] = position;
  const [sx, sy, sz] = scale;
  if (
    x === undefined || y === undefined || z === undefined || w === undefined ||
    px === undefined || py === undefined || pz === undefined ||
    sx === undefined || sy === undefined || sz === undefined
  ) {
    throw new TypeError('Invalid transform components.');
  }

  const x2 = x + x;
  const y2 = y + y;
  const z2 = z + z;
  const xx = x * x2;
  const xy = x * y2;
  const xz = x * z2;
  const yy = y * y2;
  const yz = y * z2;
  const zz = z * z2;
  const wx = w * x2;
  const wy = w * y2;
  const wz = w * z2;

  return [
    (1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0,
    (xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0,
    (xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0,
    px, py, pz, 1,
  ];
}

/** Transform a point by a column-major matrix. Useful for verifying joint math. */
export function transformPoint(matrix: number[], point: Vec3): Vec3 {
  const [x, y, z] = point;
  if (x === undefined || y === undefined || z === undefined) throw new TypeError('Invalid point.');
  return [
    (matrix[0] ?? 0) * x + (matrix[4] ?? 0) * y + (matrix[8] ?? 0) * z + (matrix[12] ?? 0),
    (matrix[1] ?? 0) * x + (matrix[5] ?? 0) * y + (matrix[9] ?? 0) * z + (matrix[13] ?? 0),
    (matrix[2] ?? 0) * x + (matrix[6] ?? 0) * y + (matrix[10] ?? 0) * z + (matrix[14] ?? 0),
  ];
}

export interface JointControllerOptions {
  parent: SceneNode;
  child: SceneNode;
  axis: Vec3;
  /** Falls back to the child's first constrained limit when omitted. */
  limits?: [number, number];
}

/**
 * Pure-math joint controller: converts an angle to a quaternion and updates
 * the child's local transform. It touches scene state only; it never renders
 * or actuates equipment.
 */
export class JointController {
  readonly parent: SceneNode;
  readonly child: SceneNode;
  readonly axis: Vec3;
  readonly limits?: [number, number];

  private readonly baseRotation: Quat;
  private currentAngle = 0;

  constructor(options: JointControllerOptions) {
    this.parent = options.parent;
    this.child = options.child;
    this.axis = normalizeAxis(options.axis);

    if (options.child.parentId === undefined) {
      options.child.parentId = options.parent.id;
    } else if (options.child.parentId !== options.parent.id) {
      throw new Error(`Node ${options.child.id} is not a child of ${options.parent.id}.`);
    }

    const constrained = options.child.constraints.find((item) => item.limits !== undefined);
    this.limits = options.limits ?? constrained?.limits;
    this.baseRotation = [...options.child.rotation] as Quat;
    this.child.localMatrix = composeLocalMatrix(this.child.position, this.baseRotation);
  }

  get angleDegrees(): number {
    return this.currentAngle;
  }

  /** Apply a degree value, enforcing limits, and return the local rotation quaternion. */
  updateAngle(degrees: number): Quat {
    if (!Number.isFinite(degrees)) throw new TypeError('Joint angle must be finite.');

    let effective = degrees;
    if (this.limits) {
      const [min, max] = this.limits;
      if (min !== undefined && max !== undefined) {
        effective = Math.min(max, Math.max(min, degrees));
      }
    }

    this.currentAngle = effective;
    const localRotation = axisAngleToQuaternion(this.axis, effective);
    this.child.rotation = multiplyQuaternion(this.baseRotation, localRotation);
    this.child.jointValue = effective;
    this.child.localMatrix = composeLocalMatrix(this.child.position, this.child.rotation);
    return localRotation;
  }

  /** Reset to the authored rotation without changing the parent relationship. */
  reset(): void {
    this.currentAngle = 0;
    this.child.rotation = [...this.baseRotation] as Quat;
    this.child.jointValue = 0;
    this.child.localMatrix = composeLocalMatrix(this.child.position, this.child.rotation);
  }
}

export { IDENTITY_ROTATION };
