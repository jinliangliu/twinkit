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

export interface OrbitState {
  target: Vec3;
  yaw: number;
  pitch: number;
  distance: number;
}

/** A partial orbit: only the parts named change. */
export type OrbitGoal = Partial<Omit<OrbitState, 'target'>> & { target?: Vec3 };

/** The camera never goes under the floor far enough to see the stage edge-on. */
export const PITCH_RANGE = { min: -15, max: 85 } as const;
/** In and out are clamped in world units, not percentages, so they are stable while zooming. */
export const DISTANCE_RANGE = { min: 0.25, max: 80 } as const;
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
    const yaw = (this.state.yaw * Math.PI) / 180;
    const pitch = (this.state.pitch * Math.PI) / 180;
    const horizontal = Math.cos(pitch);
    const target = this.state.target;
    return {
      target,
      eye: [
        target[0] + Math.sin(yaw) * horizontal * this.state.distance,
        target[1] + Math.sin(pitch) * this.state.distance,
        target[2] + Math.cos(yaw) * horizontal * this.state.distance,
      ],
    };
  }
}
