/**
 * Motion editing.
 *
 * A clip is a document-level object, so editing it follows the same rule as
 * every other draft operation: mutate the draft, let the caller decide about
 * history, and never let an invalid clip reach `toDefinition` — the protocol
 * validator would reject it, and a rejected publish is a worse experience than
 * a rejected keystroke.
 *
 * The rules that matter here:
 *
 * - **Keys are unique in time.** Adding a key at an instant that already has
 *   one replaces its value instead of producing an ambiguous pair.
 * - **A key may extend the clip.** Dropping a key past the end grows the
 *   duration; shortening the duration below an existing key is refused, because
 *   the alternative is silently deleting someone's work.
 * - **Nothing moves a part.** This module only edits the description of the
 *   motion; `sampleMotionClip` turns it into values and a renderer poses them.
 */
import type { MotionClip, MotionEasing, MotionKeyframe, MotionLoop, MotionTrack } from '@twinkit/protocol';

import { requireNode, roundNumber, type AssemblyDraft, type DraftNode } from './draft.js';

export const DEFAULT_MOTION_DURATION = 4;

/** Keys closer than this are the same instant, not two of them. */
const TIME_EPSILON = 1e-4;

/** The clip this draft carries, if it has one. */
export function motionOf(draft: AssemblyDraft): MotionClip | undefined {
  return draft.motion;
}

/** Create the clip on first use. An existing clip is returned untouched. */
export function ensureMotion(
  draft: AssemblyDraft,
  init: { name?: string; duration?: number; loop?: MotionLoop } = {},
): MotionClip {
  if (!draft.motion) {
    draft.motion = {
      id: 'motion_1',
      name: init.name ?? 'Action 1',
      duration: init.duration ?? DEFAULT_MOTION_DURATION,
      loop: init.loop ?? 'loop',
      tracks: [],
    };
  }
  return draft.motion;
}

export function removeMotion(draft: AssemblyDraft): void {
  delete draft.motion;
}

/** Track a node drives, or undefined when the clip does not move it. */
export function trackOf(draft: AssemblyDraft, nodeId: string): MotionTrack | undefined {
  return draft.motion?.tracks.find((track) => track.nodeId === nodeId);
}

/** Latest key instant in the clip, in seconds. */
export function lastKeyTime(clip: MotionClip): number {
  let latest = 0;
  for (const track of clip.tracks) {
    for (const key of track.keys) latest = Math.max(latest, key.time);
  }
  return latest;
}

/**
 * The joint value a key's unit depends on, clamped to the node's declared
 * travel. Used by the editor to seed a key from the preview slider.
 */
export function clampKeyValue(node: DraftNode, value: number): number {
  if (!node.limits) return roundNumber(value);
  const [min, max] = node.limits;
  return roundNumber(Math.min(max, Math.max(min, value)));
}

/**
 * Add or replace one key. Returns the clip so a view can render it without
 * re-reading the draft.
 */
export function addMotionKey(
  draft: AssemblyDraft,
  nodeId: string,
  key: { time: number; value: number; ease?: MotionEasing },
): MotionClip {
  requireNode(draft, nodeId);
  if (!Number.isFinite(key.time) || key.time < 0) {
    throw new RangeError('A keyframe time must be a finite number of seconds >= 0.');
  }
  if (!Number.isFinite(key.value)) throw new TypeError('A keyframe value must be a finite number.');

  const clip = ensureMotion(draft);
  const time = roundNumber(key.time);
  // Authoring past the end is a request for a longer clip, not an error.
  if (time > clip.duration) clip.duration = time;

  let track = clip.tracks.find((item) => item.nodeId === nodeId);
  if (!track) {
    track = { nodeId, keys: [] };
    clip.tracks.push(track);
  }

  const frame: MotionKeyframe = {
    time,
    value: roundNumber(key.value),
    ...(key.ease ? { ease: key.ease } : {}),
  };
  const existing = track.keys.findIndex((item) => Math.abs(item.time - time) <= TIME_EPSILON);
  if (existing >= 0) track.keys[existing] = frame;
  else track.keys.push(frame);
  track.keys.sort((a, b) => a.time - b.time);
  return clip;
}

/** Remove one key. An empty track is removed with it. Returns true when found. */
export function removeMotionKey(draft: AssemblyDraft, nodeId: string, time: number): boolean {
  const clip = draft.motion;
  if (!clip) return false;
  const track = clip.tracks.find((item) => item.nodeId === nodeId);
  if (!track) return false;
  const index = track.keys.findIndex((item) => Math.abs(item.time - time) <= TIME_EPSILON);
  if (index < 0) return false;
  track.keys.splice(index, 1);
  if (track.keys.length === 0) clip.tracks = clip.tracks.filter((item) => item !== track);
  return true;
}

/** Drop a node's whole track, e.g. when the operator stops animating it. */
export function removeMotionTrack(draft: AssemblyDraft, nodeId: string): boolean {
  const clip = draft.motion;
  if (!clip) return false;
  const before = clip.tracks.length;
  clip.tracks = clip.tracks.filter((track) => track.nodeId !== nodeId);
  return clip.tracks.length !== before;
}

/**
 * Change clip-level settings. Shrinking the duration below a key is refused:
 * the key would fall outside the clip and the document would stop validating.
 */
export function setMotionSettings(
  draft: AssemblyDraft,
  patch: { name?: string; duration?: number; loop?: MotionLoop },
): MotionClip {
  const clip = ensureMotion(draft);
  // Validate the duration before touching anything: a mutator that throws
  // halfway would leave the draft changed and the history untouched.
  if (patch.duration !== undefined) {
    if (!Number.isFinite(patch.duration) || patch.duration <= 0) {
      throw new RangeError('Clip duration must be a positive number of seconds.');
    }
    const latest = lastKeyTime(clip);
    if (patch.duration < latest - TIME_EPSILON) {
      throw new RangeError(
        `A keyframe at ${latest.toFixed(2)}s would fall outside a ${patch.duration.toFixed(2)}s clip. Delete it first.`,
      );
    }
  }

  if ('name' in patch) {
    const name = patch.name?.trim();
    if (name) clip.name = name;
    else delete clip.name;
  }
  if ('loop' in patch && patch.loop) clip.loop = patch.loop;
  if (patch.duration !== undefined) clip.duration = roundNumber(patch.duration);
  return clip;
}

/** Copy a clip so a published document never shares state with the draft. */
export function cloneMotion(clip: MotionClip): MotionClip {
  return {
    id: clip.id,
    ...(clip.name ? { name: clip.name } : {}),
    duration: clip.duration,
    ...(clip.loop ? { loop: clip.loop } : {}),
    tracks: clip.tracks.map((track) => ({
      nodeId: track.nodeId,
      keys: track.keys.map((key) => ({
        time: key.time,
        value: key.value,
        ...(key.ease ? { ease: key.ease } : {}),
      })),
    })),
  };
}
