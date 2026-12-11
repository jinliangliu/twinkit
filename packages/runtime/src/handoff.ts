/**
 * When the macro view hands over to the micro view.
 *
 * The handoff is two problems. Where the equipment sits is
 * `georeference.ts`; *when* to stop drawing a globe and start drawing parts is
 * this module. It is deliberately free of any engine type: a Cesium camera and
 * a TwinKit camera only have to agree on a distance in metres.
 *
 * Two rules keep the switch from looking broken:
 *
 * - **Hysteresis.** Entering the micro view at 2× the scene radius and leaving
 *   it at 4× means a camera hovering at the boundary cannot flip engines on
 *   every frame. `classifyView` takes the current mode for exactly this reason.
 * - **A blend, not a cut.** `handoffBlend` reports how far through the
 *   transition the camera is, so a host can cross-fade, fade a globe out, or
 *   scale a proxy instead of swapping one frame to the next.
 *
 * The thresholds are multiples of the scene radius, not absolute metres: a
 * 0.4 m valve and a 40 m skid should hand over at the same *visual* distance,
 * and a fixed metre value would make one of them switch inside the model.
 *
 * The pose conversion sits here too. A distance alone is enough to decide, but
 * not enough to draw: the micro camera needs the global camera's eye, target
 * and up in scene metres, and computing that in two hosts is how the two
 * views end up pointing at slightly different places.
 */
import {
  ecefToLocal,
  ecefToSceneMatrix,
  localToEcef,
  sceneToEcefMatrix,
  type GeodeticOrigin,
  type Vec3,
} from './georeference.js';

export type ViewMode = 'macro' | 'micro';

export interface SceneBounds {
  min: Vec3;
  max: Vec3;
}

/** Thresholds as multiples of the scene radius. Exported so a host can show them. */
export const HANDOFF = Object.freeze({
  /** At or below this many radii, the micro view owns the frame. */
  microRadiusFactor: 2,
  /** At or above this many radii, the macro view owns the frame. */
  macroRadiusFactor: 4,
});

/** Half the diagonal of the bounding box: the sphere a camera has to clear. */
export function boundsRadius(bounds: SceneBounds): number {
  const dx = bounds.max[0] - bounds.min[0];
  const dy = bounds.max[1] - bounds.min[1];
  const dz = bounds.max[2] - bounds.min[2];
  return Math.max(Math.hypot(dx, dy, dz) / 2, 1e-6);
}

/** Middle of the bounding box, in scene local metres. */
export function boundsCenter(bounds: SceneBounds): Vec3 {
  return [
    (bounds.min[0] + bounds.max[0]) / 2,
    (bounds.min[1] + bounds.max[1]) / 2,
    (bounds.min[2] + bounds.max[2]) / 2,
  ];
}

/**
 * Distance from an ECEF camera to the scene centre, in metres.
 *
 * Computed in scene local rather than by subtracting ECEF metres from the
 * origin: the camera is often far enough away that the difference between the
 * two is visible, and the local conversion is the same one the micro camera
 * uses, so both engines measure the same thing.
 */
export function cameraDistance(
  origin: GeodeticOrigin,
  cameraEcef: Vec3,
  centerLocal: Vec3 = [0, 0, 0],
): number {
  for (const value of cameraEcef) {
    if (!Number.isFinite(value)) throw new RangeError('Camera ECEF position must be finite metres.');
  }
  const local = ecefToLocal(origin, cameraEcef);
  return Math.hypot(
    local[0] - centerLocal[0],
    local[1] - centerLocal[1],
    local[2] - centerLocal[2],
  );
}

/**
 * Scale shared by both thresholds.
 *
 * A radius that is zero or negative describes a scene with no extent, and
 * `Math.max(radius, 1e-6)` turned that into a micron-scale handoff: a camera
 * 30 m away classified as `micro`, which is the opposite of what a degenerate
 * scene should do. NaN went further — every comparison against NaN is false,
 * so `classifyView` returned `'micro'` and `handoffBlend` returned whatever
 * the arithmetic produced. Both callers (`apps/viewer`) read the radius from
 * `boundsRadius` over a live scene box, so refusing here surfaces a real bug
 * instead of hiding it behind a plausible-looking number.
 */
function scaleOf(radius: number, fn: string): number {
  if (!Number.isFinite(radius) || radius <= 0) {
    throw new RangeError(`${fn}: scene radius must be a finite, positive number of metres, received ${radius}.`);
  }
  return radius;
}

/**
 * Which engine draws this frame.
 *
 * Pass `current` to get hysteresis: a camera that is already micro stays micro
 * until it clears the macro threshold, and vice versa. Without it the decision
 * is made at the midpoint between the two thresholds, which is the right answer
 * for a first frame and the wrong one for every frame after it.
 */
export function classifyView(
  distance: number,
  radius: number,
  current?: ViewMode,
): ViewMode {
  if (!Number.isFinite(distance) || distance < 0) {
    throw new RangeError('Camera distance must be a finite, non-negative number of metres.');
  }
  const scale = scaleOf(radius, 'classifyView');
  const microBelow = scale * HANDOFF.microRadiusFactor;
  const macroAbove = scale * HANDOFF.macroRadiusFactor;

  if (current === 'micro') return distance > macroAbove ? 'macro' : 'micro';
  if (current === 'macro') return distance < microBelow ? 'micro' : 'macro';
  return distance <= (microBelow + macroAbove) / 2 ? 'micro' : 'macro';
}

/**
 * How far through the handoff the camera is: 0 at the macro threshold, 1 at
 * the micro threshold, smooth in between.
 *
 * Smoothstep rather than linear so the cross-fade has no velocity discontinuity
 * at either end; the curve is the one used for easing, not a physical model.
 */
export function handoffBlend(distance: number, radius: number): number {
  if (!Number.isFinite(distance) || distance < 0) {
    throw new RangeError('Camera distance must be a finite, non-negative number of metres.');
  }
  const scale = scaleOf(radius, 'handoffBlend');
  const microBelow = scale * HANDOFF.microRadiusFactor;
  const macroAbove = scale * HANDOFF.macroRadiusFactor;
  const t = Math.min(1, Math.max(0, (macroAbove - distance) / (macroAbove - microBelow)));
  return t * t * (3 - 2 * t);
}

/** Camera position in scene local metres, ready for the micro camera. */
export function localCamera(origin: GeodeticOrigin, cameraEcef: Vec3): Vec3 {
  return ecefToLocal(origin, cameraEcef);
}

/** A look-at pose in whichever frame the caller is working in. */
export interface CameraPose {
  /** Eye position, metres. */
  position: Vec3;
  /** Point the camera looks at, metres. */
  target: Vec3;
  /** Normalised up vector. */
  up: Vec3;
}

/** What a global engine provides; `up` may be omitted when the scene's +Y is meant. */
export interface EcefCamera {
  position: Vec3;
  target: Vec3;
  up?: Vec3;
}

/**
 * ECEF camera → scene-local look-at pose.
 *
 * `up` is optional because a host usually has one (Cesium's `upWC`) and a
 * headless caller does not; without it the scene's own +Y is used, which is
 * what the viewport already assumes. Looking straight down with no up is
 * refused rather than given an arbitrary roll.
 */
export function cameraEcefToScene(origin: GeodeticOrigin, camera: EcefCamera): CameraPose {
  const position = ecefToLocal(origin, camera.position);
  const target = ecefToLocal(origin, camera.target);
  assertLookAt(position, target);
  const up = camera.up ? rotate(ecefToSceneMatrix(origin), camera.up) : ([0, 1, 0] as Vec3);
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
  for (const value of [...position, ...target]) {
    if (!Number.isFinite(value)) throw new RangeError('Camera position and target must be finite metres.');
  }
  if (Math.hypot(...direction(position, target)) < 1e-9) {
    throw new RangeError('Camera position and target must differ; there is no view direction.');
  }
}

/**
 * Normalise `up` and refuse one parallel to the view direction.
 *
 * A camera looking straight along its up vector has no orientation, and a
 * renderer would produce an arbitrary roll rather than an error — the kind of
 * bug that only appears at one camera angle.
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
