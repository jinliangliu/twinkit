/**
 * The camera half of the macro/micro handoff.
 *
 * `georeference.ts` answers *where the equipment is*; this module answers
 * *where the camera is in the same frame*, which is the other half of the
 * handoff. A global engine keeps its camera in ECEF — CesiumJS exposes
 * `positionWC`, `directionWC` and `upWC` — and the micro viewport wants a
 * look-at pose in scene local metres. Converting the pose is a rotation and a
 * translation, but doing it in two places is how the two engines end up looking
 * at slightly different points.
 *
 * The threshold is here for the same reason: a bare distance comparison flips
 * the view back and forth when the camera hovers exactly at the boundary. The
 * hysteresis is two numbers, not a policy — the host decides what "near" means.
 */

import { ecefToLocal, ecefToSceneMatrix, localToEcef, sceneToEcefMatrix, type GeodeticOrigin, type Vec3 } from './georeference.js';

/** A look-at pose in whichever frame the caller is working in. */
export interface CameraPose {
  /** Eye position, metres. */
  position: Vec3;
  /** Point the camera looks at, metres. */
  target: Vec3;
  /** Normalised up vector. Defaults to scene +Y when converting to local. */
  up: Vec3;
}

/** What the camera needs to provide in ECEF; `up` may be omitted. */
export interface EcefCamera {
  position: Vec3;
  target: Vec3;
  up?: Vec3;
}

export type HandoffMode = 'macro' | 'micro';

/** Distances in metres. `enter` must be strictly below `exit`. */
export interface HandoffThresholds {
  /** At or inside this distance, switch to micro. */
  enter: number;
  /** At or beyond this distance, switch to macro. */
  exit: number;
}

export const HANDOFF_DEFAULT: Readonly<HandoffThresholds> = Object.freeze({ enter: 500, exit: 800 });

/** A view short of "at the boundary" still flips if the two numbers are equal. */
export function evaluateHandoff(
  distance: number,
  mode: HandoffMode,
  thresholds: HandoffThresholds = HANDOFF_DEFAULT,
): HandoffMode {
  if (!Number.isFinite(distance) || distance < 0) {
    throw new RangeError('Handoff distance must be a finite, non-negative number of metres.');
  }
  const { enter, exit } = thresholds;
  if (!(Number.isFinite(enter) && Number.isFinite(exit) && enter > 0 && exit > enter)) {
    throw new RangeError('Handoff thresholds need 0 < enter < exit, in metres.');
  }
  if (mode === 'macro') return distance <= enter ? 'micro' : 'macro';
  return distance >= exit ? 'macro' : 'micro';
}

/** Distance from an ECEF camera position to the scene origin, in metres. */
export function handoffDistance(origin: GeodeticOrigin, positionEcef: Vec3): number {
  const local = ecefToLocal(origin, positionEcef);
  return Math.hypot(local[0], local[1], local[2]);
}

/**
 * ECEF camera → scene-local look-at pose.
 *
 * `up` is optional because a host usually has one (Cesium's `upWC`) and a
 * headless caller does not; without it the scene's own +Y is used, which is
 * what the viewport already assumes.
 */
export function cameraEcefToScene(origin: GeodeticOrigin, camera: EcefCamera): CameraPose {
  const position = ecefToLocal(origin, camera.position);
  const target = ecefToLocal(origin, camera.target);
  assertLookAt(position, target);
  const up = camera.up
    ? rotate(ecefToSceneMatrix(origin), camera.up)
    : ([0, 1, 0] as Vec3);
  return { position, target, up: normalizedUp(up, direction(position, target)) };
}

/** Scene-local look-at pose → ECEF, for handing the view back to the macro layer. */
export function cameraSceneToEcef(origin: GeodeticOrigin, camera: CameraPose): Required<EcefCamera> {
  assertLookAt(camera.position, camera.target);
  const up = rotate(sceneToEcefMatrix(origin), camera.up);
  return {
    position: localToEcef(origin, camera.position),
    target: localToEcef(origin, camera.target),
    up: normalizedUp(up, direction(camera.position, camera.target)),
  };
}

/** Apply the rotation part of a column-major matrix to a direction. */
function rotate(m: readonly number[], v: Vec3): Vec3 {
  const [x, y, z] = v;
  return [
    (m[0] as number) * x + (m[4] as number) * y + (m[8] as number) * z,
    (m[1] as number) * x + (m[5] as number) * y + (m[9] as number) * z,
    (m[2] as number) * x + (m[6] as number) * y + (m[10] as number) * z,
  ];
}

function direction(from: Vec3, to: Vec3): Vec3 {
  return [to[0] - from[0], to[1] - from[1], to[2] - from[2]];
}

function assertLookAt(position: Vec3, target: Vec3): void {
  if (direction(position, target).every((value) => Number.isFinite(value)) === false) {
    throw new RangeError('Camera position and target must be finite metres.');
  }
  const length = Math.hypot(target[0] - position[0], target[1] - position[1], target[2] - position[2]);
  if (length < 1e-9) throw new RangeError('Camera position and target must differ; there is no view direction.');
}

/**
 * Normalise `up` and refuse one parallel to the view direction.
 *
 * A camera looking straight along its up vector has no orientation, and the
 * renderer would produce an arbitrary roll rather than an error — the kind of
 * bug that only shows up at one camera angle.
 */
function normalizedUp(up: Vec3, view: Vec3): Vec3 {
  const length = Math.hypot(up[0], up[1], up[2]);
  if (!Number.isFinite(length) || length < 1e-9) throw new RangeError('Camera up must be a non-zero vector.');
  const unit: Vec3 = [up[0] / length, up[1] / length, up[2] / length];
  const viewLength = Math.hypot(view[0], view[1], view[2]);
  const alignment = Math.abs((unit[0] * view[0] + unit[1] * view[1] + unit[2] * view[2]) / viewLength);
  if (alignment > 1 - 1e-9) throw new RangeError('Camera up is parallel to the view direction; the roll is undefined.');
  return unit;
}
