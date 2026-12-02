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
 */
import { ecefToLocal, type GeodeticOrigin, type Vec3 } from './georeference.js';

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
  const scale = Math.max(radius, 1e-6);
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
  const scale = Math.max(radius, 1e-6);
  const microBelow = scale * HANDOFF.microRadiusFactor;
  const macroAbove = scale * HANDOFF.macroRadiusFactor;
  const t = Math.min(1, Math.max(0, (macroAbove - distance) / (macroAbove - microBelow)));
  return t * t * (3 - 2 * t);
}

/** Camera position in scene local metres, ready for the micro camera. */
export function localCamera(origin: GeodeticOrigin, cameraEcef: Vec3): Vec3 {
  return ecefToLocal(origin, cameraEcef);
}
