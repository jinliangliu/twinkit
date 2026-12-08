/**
 * Orbit camera.
 *
 * The camera orbits a target: yaw and pitch place it on a sphere, the wheel
 * changes the radius. It has no dependency on luma.gl, so the rules below —
 * the pitch clamp, the shortest way round on yaw, the eased camera move — are
 * plain maths that the test suite can check without a GPU.
 *
 * Angles are degrees. Yaw 0 puts the camera on +Z looking back at the origin,
 * which is the "front" of a model authored the usual way.
 */
import type { Box } from '@twinkit/core';
import type { Vec3 } from '@twinkit/protocol';

/** Named camera directions. `iso` is the true isometric angle (35.264° / 45°). */
export type StandardView = 'iso' | 'front' | 'back' | 'left' | 'right' | 'top' | 'bottom';

export const VIEW_ANGLES: Readonly<Record<StandardView, { yaw: number; pitch: number }>> = {
  iso: { yaw: 45, pitch: 35.264 },
  front: { yaw: 0, pitch: 0 },
  back: { yaw: 180, pitch: 0 },
  right: { yaw: 90, pitch: 0 },
  left: { yaw: -90, pitch: 0 },
  // Straight down/up makes the up vector degenerate, so stop a tenth of a degree short.
  top: { yaw: 0, pitch: 89.9 },
  bottom: { yaw: 0, pitch: -89.9 },
};

/** Vertical field of view. Half a right angle reads as "neutral" for machinery. */
export const FOV = Math.PI / 4;

/** How much air a framed fit leaves around the model, in bounding radii. */
export const FIT_MARGIN = 1.3;

/**
 * Distance from which a sphere of `radius` fits the view.
 *
 * The vertical field of view is fixed, so on a portrait viewport the horizontal
 * one is the narrower: fitting the height alone would crop the model's sides in
 * a tall, narrow panel.
 */
export function fitDistance(radius: number, aspect: number, margin = FIT_MARGIN): number {
  const tanHalf = Math.tan(FOV / 2);
  return (radius / Math.min(tanHalf, tanHalf * Math.max(0.05, aspect))) * margin;
}

/**
 * The orbit a thumbnail is taken from: the box's own centre, isometric, and
 * framed on the box rather than on its bounding sphere.
 *
 * A sphere fit is what a full-screen viewport wants, but it is wrong for a
 * thumbnail of a long part: a 100 x 100 x 3 gasket has a sphere radius set by
 * its diagonal, so it fills a third of the card while the card is mostly empty.
 * Here the eight corners are placed in the camera's own basis and the distance
 * is solved so that the outermost one sits exactly at the edge of the frustum —
 * exact for a perspective camera, and tight for any proportion of part.
 */
export function thumbnailOrbit(box: Box, aspect: number, view: StandardView = 'iso'): OrbitState {
  const { yaw, pitch } = VIEW_ANGLES[view];
  return orbitForBox(box, aspect, yaw, pitch);
}

/**
 * The orbit that frames `box` from a given direction.
 *
 * Same solve as `thumbnailOrbit`, exposed so a second viewport can frame a
 * part tightly without forcing the camera back to isometric: a window is small
 * and a sphere fit wastes a third of it, but the operator's chosen angle is
 * still theirs.
 */
export function orbitForBox(box: Box, aspect: number, yaw: number, pitch: number, slack = 1.1): OrbitState {
  const centre: Vec3 = [
    (box.min[0] + box.max[0]) / 2,
    (box.min[1] + box.max[1]) / 2,
    (box.min[2] + box.max[2]) / 2,
  ];
  const half: Vec3 = [
    Math.abs(box.max[0] - box.min[0]) / 2,
    Math.abs(box.max[1] - box.min[1]) / 2,
    Math.abs(box.max[2] - box.min[2]) / 2,
  ];
  // The corners are the extremes for an axis-aligned box under a linear map, so
  // the eight of them cover every silhouette this fit has to clear.
  const finite = [...half].every((value) => Number.isFinite(value) && value >= 0);
  const span = finite ? Math.max(half[0], half[1], half[2]) : Number.NaN;
  if (!(span > 0)) {
    // A degenerate part — one millimetre across, or a box never measured — must
    // not put the camera at its own surface.
    return { target: centre, yaw, pitch, distance: 1 };
  }

  const rad = Math.PI / 180;
  const cosYaw = Math.cos(yaw * rad);
  const sinYaw = Math.sin(yaw * rad);
  const cosPitch = Math.cos(pitch * rad);
  const sinPitch = Math.sin(pitch * rad);
  // The basis `eye()` implies: camera on +yaw/+pitch looking back at the target.
  const forward: Vec3 = [-sinYaw * cosPitch, -sinPitch, -cosYaw * cosPitch];
  const right: Vec3 = [cosYaw, 0, -sinYaw];
  const up: Vec3 = [
    right[1] * forward[2] - right[2] * forward[1],
    right[2] * forward[0] - right[0] * forward[2],
    right[0] * forward[1] - right[1] * forward[0],
  ];

  const tanHalf = Math.tan(FOV / 2);
  const tanWidth = tanHalf * Math.max(0.05, aspect);
  // Breathing room, applied to the box: a corner exactly on the frame edge
  // reads as cropped.
  let distance = 0;
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const offset: Vec3 = [sx * half[0] * slack, sy * half[1] * slack, sz * half[2] * slack];
        // Depth is negative towards the camera: a corner nearer than the target
        // is bigger on screen and pushes the camera further back.
        const depth = offset[0] * forward[0] + offset[1] * forward[1] + offset[2] * forward[2];
        const across = Math.abs(offset[0] * right[0] + offset[1] * right[1] + offset[2] * right[2]);
        const above = Math.abs(offset[0] * up[0] + offset[1] * up[1] + offset[2] * up[2]);
        // A point at distance d along the axis is on screen when across <= (d + depth) * tan.
        distance = Math.max(distance, across / tanWidth - depth, above / tanHalf - depth);
      }
    }
  }

  return { target: centre, yaw, pitch, distance: Math.max(1e-3, distance) };
}

/** Orthographic half-height fitted to all eight box corners in the frozen camera basis. */
export function orthographicHalfHeight(box: Box, aspect: number, yaw: number, pitch: number, slack = 1.16): number {
  const r = Math.PI / 180;
  const cy = Math.cos(yaw * r), sy = Math.sin(yaw * r), cp = Math.cos(pitch * r), sp = Math.sin(pitch * r);
  const half = box.max.map((value, i) => Math.abs(value - box.min[i]!) / 2);
  const across = Math.abs(cy) * half[0]! + Math.abs(sy) * half[2]!;
  const above = Math.abs(sy * sp) * half[0]! + Math.abs(cp) * half[1]! + Math.abs(cy * sp) * half[2]!;
  return Math.max(0.001, across / Math.max(0.05, aspect), above) * slack;
}

export interface OrbitState {
  target: Vec3;
  yaw: number;
  pitch: number;
  distance: number;
}

/** A look-at pose: where the camera stands and what it looks at. */
export interface CameraPose {
  /** Read-only so a pose from the georeference contract can be handed over directly. */
  position: readonly [number, number, number];
  target: readonly [number, number, number];
}

/** A partial orbit: only the parts named change. */
export type OrbitGoal = Partial<Omit<OrbitState, 'target'>> & { target?: Vec3 };

/**
 * Convert a world-space eye/target pair into the orbit `eye()` reproduces.
 *
 * This is the inverse of `poseFromOrbit`, using the same yaw/pitch convention:
 * yaw 0 looks from +Z, pitch is measured up from the horizon. The distance is
 * deliberately *not* clamped — a macro camera can be kilometres away, and a
 * clamp here would silently move the handoff target rather than report it.
 */
export function orbitFromPose(pose: CameraPose): OrbitState {
  const [px, py, pz] = pose.position;
  const [tx, ty, tz] = pose.target;
  const delta: Vec3 = [px - tx, py - ty, pz - tz];
  const distance = Math.hypot(...delta);
  if (![...delta].every(Number.isFinite)) {
    throw new RangeError('Camera pose must contain finite coordinates.');
  }
  if (distance < 1e-9) {
    throw new RangeError('Camera position and target must differ; there is no view direction.');
  }
  return {
    target: [...pose.target] as Vec3,
    yaw: (Math.atan2(delta[0], delta[2]) * 180) / Math.PI,
    pitch: (Math.asin(delta[1] / distance) * 180) / Math.PI,
    distance,
  };
}

/** The eye/target pair an orbit draws, for handing a view to another engine. */
export function poseFromOrbit(orbit: OrbitState): CameraPose {
  const yaw = (orbit.yaw * Math.PI) / 180;
  const pitch = (orbit.pitch * Math.PI) / 180;
  const horizontal = Math.cos(pitch) * orbit.distance;
  return {
    position: [
      orbit.target[0] + Math.sin(yaw) * horizontal,
      orbit.target[1] + Math.sin(pitch) * orbit.distance,
      orbit.target[2] + Math.cos(yaw) * horizontal,
    ],
    target: [...orbit.target] as Vec3,
  };
}

/** The camera never goes under the floor far enough to see the stage edge-on. */
export const PITCH_RANGE = { min: -15, max: 85 } as const;
/** In and out are clamped in world units, not percentages, so they are stable while zooming. */
export const DISTANCE_RANGE = { min: 0.25, max: 80 } as const;
/**
 * How far a pan may carry the look-at point, in metres.
 *
 * A pan is unbounded by nature, which means one long drag can put the assembly
 * out of reach with no landmark left to steer by. ±200 m covers a large skid or
 * a hall, and stays far enough out that nobody reaches it by accident.
 */
export const TARGET_RANGE = { min: -200, max: 200 } as const;
/** Degrees per pixel of drag. */
export const ORBIT_SENSITIVITY = { yaw: 0.35, pitch: 0.3 } as const;
/** Wheel exponent: one notch is about 10% of the distance. */
export const ZOOM_SENSITIVITY = 0.0015;
const TRANSITION_MS = 320;

export const HOME_ORBIT: Readonly<OrbitState> = { target: [0, 0.4, 0], yaw: 45, pitch: 35.264, distance: 3.4 };

interface Transition {
  from: OrbitState;
  to: OrbitState;
  startedAt: number;
  duration: number;
}

export function clampPitch(pitch: number): number {
  return Math.min(PITCH_RANGE.max, Math.max(PITCH_RANGE.min, pitch));
}

export function clampDistance(distance: number): number {
  return Math.min(DISTANCE_RANGE.max, Math.max(DISTANCE_RANGE.min, distance));
}

export function clampTarget(value: number): number {
  return Math.min(TARGET_RANGE.max, Math.max(TARGET_RANGE.min, value));
}

/**
 * Shortest signed angular difference, so 350° -> 10° turns 20° instead of -340°.
 * The result is in (-180, 180].
 */
export function shortestAngleDelta(from: number, to: number): number {
  return ((to - from + 540) % 360) - 180;
}

/** Ease-in-out cubic, the default for a camera move. */
export function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2;
}

function prefersReducedMotion(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export class OrbitCamera {
  private state: OrbitState = { ...HOME_ORBIT, target: [...HOME_ORBIT.target] };
  private transition: Transition | undefined;
  private namedView: StandardView | undefined;

  /** A copy; callers cannot move the camera by editing the result. */
  get current(): OrbitState {
    return { ...this.state, target: [...this.state.target] as Vec3 };
  }

  /** The named view still in effect, or `undefined` once the camera was moved by hand. */
  get view(): StandardView | undefined {
    return this.namedView;
  }

  /** True while an eased camera move is in flight. */
  get moving(): boolean {
    return this.transition !== undefined;
  }

  /** Replace the state outright. Ends any move in flight and leaves the named view. */
  set(next: OrbitState): void {
    this.transition = undefined;
    this.namedView = undefined;
    this.state = { ...next, target: [...next.target] as Vec3 };
  }

  /** Jump to a named direction, keeping the framing distance and target. */
  moveView(view: StandardView, animate: boolean): void {
    this.namedView = view;
    this.moveTo(VIEW_ANGLES[view], animate);
  }

  /**
   * Animate to an orbit. Only the parts named in `goal` change; yaw takes the
   * short way round. A reduced-motion preference, or `animate: false`, snaps.
   *
   * The goal is taken as given: the named top and bottom views sit outside the
   * drag clamp on purpose, and a framed distance depends on the model's size.
   * Only hand input is clamped.
   */
  moveTo(goal: OrbitGoal, animate: boolean): void {
    const from = this.current;
    const to: OrbitState = {
      target: goal.target ? ([...goal.target] as Vec3) : from.target,
      yaw: goal.yaw ?? from.yaw,
      pitch: goal.pitch ?? from.pitch,
      distance: goal.distance ?? from.distance,
    };
    to.yaw = from.yaw + shortestAngleDelta(from.yaw, to.yaw);

    if (!animate || prefersReducedMotion()) {
      this.transition = undefined;
      this.state = to;
      return;
    }
    this.transition = { from, to, startedAt: performance.now(), duration: TRANSITION_MS };
  }

  /** The operator took the camera: a move in flight must not fight the pointer. */
  interrupt(): void {
    this.transition = undefined;
    this.namedView = undefined;
  }

  /** Drag to orbit, in CSS pixels. Taking over ends a move and leaves the named view. */
  orbitBy(dx: number, dy: number): void {
    this.interrupt();
    this.state.yaw -= dx * ORBIT_SENSITIVITY.yaw;
    this.state.pitch = clampPitch(this.state.pitch + dy * ORBIT_SENSITIVITY.pitch);
  }

  /**
   * Drag to pan, in CSS pixels.
   *
   * The orbit camera has no free position: it always looks at `target`, so a pan
   * moves the target across the view plane and the eye with it. That is also why
   * a pan cannot be mistaken for a rotation — the view direction is untouched,
   * which is what makes it usable for following a pipe run along the screen.
   *
   * `worldPerPixel` comes from the caller because it depends on the viewport
   * height and the current distance: at 4 m away a pixel is worth far more than
   * at 0.5 m, and a fixed factor would make panning lurch when zoomed in.
   */
  panBy(dx: number, dy: number, worldPerPixel: number): void {
    this.interrupt();
    const yaw = (this.state.yaw * Math.PI) / 180;
    const pitch = (this.state.pitch * Math.PI) / 180;
    // Right and up of the view plane, derived from the same angles `eye()` uses.
    const right: Vec3 = [Math.cos(yaw), 0, -Math.sin(yaw)];
    const up: Vec3 = [-Math.sin(yaw) * Math.sin(pitch), Math.cos(pitch), -Math.cos(yaw) * Math.sin(pitch)];
    // The part follows the pointer: dragging right moves the target left.
    const tx = -right[0] * dx + up[0] * dy;
    const ty = -right[1] * dx + up[1] * dy;
    const tz = -right[2] * dx + up[2] * dy;
    const target = this.state.target;
    this.state.target = [
      clampTarget(target[0] + tx * worldPerPixel),
      clampTarget(target[1] + ty * worldPerPixel),
      clampTarget(target[2] + tz * worldPerPixel),
    ];
  }

  /** Wheel to zoom. Multiplicative, so each notch is the same fraction of the distance. */
  zoomBy(deltaY: number): void {
    this.interrupt();
    this.state.distance = clampDistance(this.state.distance * Math.exp(deltaY * ZOOM_SENSITIVITY));
  }

  /** Advance a move in flight. Called once per frame. */
  step(now: number): void {
    const transition = this.transition;
    if (!transition) return;

    const t = Math.min(1, (now - transition.startedAt) / transition.duration);
    const eased = easeInOutCubic(t);
    const { from, to } = transition;

    this.state = {
      yaw: from.yaw + (to.yaw - from.yaw) * eased,
      pitch: from.pitch + (to.pitch - from.pitch) * eased,
      distance: from.distance + (to.distance - from.distance) * eased,
      target: [
        from.target[0] + (to.target[0] - from.target[0]) * eased,
        from.target[1] + (to.target[1] - from.target[1]) * eased,
        from.target[2] + (to.target[2] - from.target[2]) * eased,
      ],
    };

    if (t >= 1) this.transition = undefined;
  }

  /** Camera position and the point it looks at. */
  eye(): { eye: Vec3; target: Vec3 } {
    return eyeFromOrbit(this.state);
  }
}

/**
 * The eye position an orbit implies.
 *
 * Pulled out of `OrbitCamera` because a fixed-view card has no camera object:
 * it holds an `OrbitState` and needs the same eye, or the two would drift the
 * moment one of them changes the convention.
 */
export function eyeFromOrbit(state: OrbitState): { eye: Vec3; target: Vec3 } {
  const yaw = (state.yaw * Math.PI) / 180;
  const pitch = (state.pitch * Math.PI) / 180;
  const horizontal = Math.cos(pitch);
  const target = state.target;
  return {
    target,
    eye: [
      target[0] + Math.sin(yaw) * horizontal * state.distance,
      target[1] + Math.sin(pitch) * state.distance,
      target[2] + Math.cos(yaw) * horizontal * state.distance,
    ],
  };
}
