/**
 * Motion sampling.
 *
 * A clip is authored data: keys at instants, per node. Playing it must be a
 * pure function of time, for the same reason `pose.ts` derives every pose from
 * the authored transform — a dropped frame or a seek must never accumulate.
 * So there is no state here: `sampleMotionClip(clip, t)` always returns the
 * pose the clip describes at `t`, and the caller owns the clock.
 *
 * Nothing here renders or talks to equipment. The values it returns are joint
 * values, in the joint's own unit, ready for `poseJointWithConstraint`.
 */
import type { MotionClip, MotionEasing, MotionKeyframe, MotionLoop, MotionTrack } from '@twinkit/protocol';

/** Normalised easing, `u` in [0, 1] → [0, 1]. */
export function ease(u: number, easing: MotionEasing = 'linear'): number {
  const clamped = Math.min(1, Math.max(0, u));
  switch (easing) {
    case 'ease-in':
      return clamped * clamped;
    case 'ease-out':
      return 1 - (1 - clamped) * (1 - clamped);
    case 'ease-in-out':
      return clamped < 0.5 ? 2 * clamped * clamped : 1 - 2 * (1 - clamped) * (1 - clamped);
    case 'step':
      // Hold the previous value until the next key is actually reached.
      return clamped >= 1 ? 1 : 0;
    case 'linear':
    default:
      return clamped;
  }
}

/**
 * Value of one track at `time`, clamped to the track's own ends.
 *
 * Keys are assumed sorted and unique in time (the protocol validator enforces
 * it); a caller holding unsorted keys gets an ordered copy rather than a
 * silently wrong interpolation.
 */
export function sampleMotionTrack(track: MotionTrack, time: number): number | undefined {
  const keys = orderedKeys(track.keys);
  const first = keys[0];
  const last = keys[keys.length - 1];
  if (!first || !last) return undefined;
  if (!Number.isFinite(time)) throw new TypeError('Motion time must be finite.');
  if (time <= first.time) return first.value;
  if (time >= last.time) return last.value;

  for (let index = 0; index < keys.length - 1; index += 1) {
    const from = keys[index]!;
    const to = keys[index + 1]!;
    if (time < from.time || time > to.time) continue;
    const span = to.time - from.time;
    // Equal times cannot happen in validated data; treat them as a jump.
    const u = span <= 0 ? 1 : (time - from.time) / span;
    return from.value + (to.value - from.value) * ease(u, from.ease);
  }
  return last.value;
}

/** One sampled instant of a clip. */
export interface MotionFrame {
  /** Time inside the clip after looping, in seconds. */
  time: number;
  /** Position in the clip, 0 at the start and 1 at the end of a pass. */
  phase: number;
  /** Effective joint value per node that has a key at this instant. */
  values: Record<string, number>;
  /** True once a non-looping clip has run out. */
  finished: boolean;
}

/**
 * Map wall-clock elapsed time onto a position in the clip.
 *
 * A looping clip never finishes; a ping-pong clip walks back down instead of
 * jumping to the start, which is what makes it read as a mechanism rather than
 * a GIF.
 */
export function motionPhase(
  duration: number,
  loop: MotionLoop = 'once',
  elapsed: number,
): { time: number; phase: number; finished: boolean } {
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new TypeError('Clip duration must be a positive number of seconds.');
  }
  if (!Number.isFinite(elapsed)) throw new TypeError('Motion time must be finite.');

  const raw = Math.max(0, elapsed);
  if (loop === 'loop') {
    const phase = (raw % duration) / duration;
    return { time: phase * duration, phase, finished: false };
  }
  if (loop === 'pingpong') {
    const cycle = raw % (duration * 2);
    const phase = cycle <= duration ? cycle / duration : 2 - cycle / duration;
    return { time: phase * duration, phase, finished: false };
  }

  const phase = Math.min(1, raw / duration);
  return { time: Math.min(raw, duration), phase, finished: raw >= duration };
}

/**
 * Sample every track at `elapsed` seconds since playback started.
 *
 * A clip with no track and a node with one key are both valid: the first
 * returns no values, the second holds its value for the whole clip.
 */
export function sampleMotionClip(clip: MotionClip, elapsed: number): MotionFrame {
  const { time, phase, finished } = motionPhase(clip.duration, clip.loop ?? 'once', elapsed);
  const values: Record<string, number> = {};
  for (const track of clip.tracks) {
    const value = sampleMotionTrack(track, time);
    if (value !== undefined) values[track.nodeId] = value;
  }
  return { time, phase, values, finished };
}

/** Nodes the clip drives, in track order, without duplicates. */
export function motionNodeIds(clip: MotionClip): string[] {
  return [...new Set(clip.tracks.map((track) => track.nodeId))];
}

/** Track length in seconds: the last key's time, or 0 for an empty track. */
export function trackEnd(track: MotionTrack): number {
  return track.keys.reduce((max, key) => Math.max(max, key.time), 0);
}

function orderedKeys(keys: readonly MotionKeyframe[]): MotionKeyframe[] {
  let sorted = true;
  for (let index = 1; index < keys.length; index += 1) {
    if ((keys[index]!.time) < (keys[index - 1]!.time)) {
      sorted = false;
      break;
    }
  }
  return sorted ? [...keys] : [...keys].sort((a, b) => a.time - b.time);
}
