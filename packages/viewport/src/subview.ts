/**
 * What the sub view shows, and where its camera starts.
 *
 * Two pure pieces, kept out of `Stage` because both are easy to get subtly
 * wrong and neither needs a GPU: which nodes belong to a subtree, and the
 * orbit that frames their union box in a rectangle that is *not* the main
 * viewport's shape.
 */
import { orbitForBox, type OrbitGoal } from './camera.js';
import type { WorldBox } from './picking.js';
import type { Vec3 } from '@twinkit/protocol';

/**
 * `rootId` plus every descendant that is actually mounted.
 *
 * A cycle in the parent map would otherwise hang the walk; an unknown child is
 * simply absent from `childrenOf` and drops out, which is the right answer for
 * a part whose asset failed to load.
 */
export function subtreeIds(
  rootId: string,
  childrenOf: (nodeId: string) => readonly string[],
): Set<string> {
  const ids = new Set<string>();
  const pending = [rootId];
  while (pending.length > 0) {
    const id = pending.pop()!;
    if (ids.has(id)) continue;
    ids.add(id);
    for (const child of childrenOf(id)) if (!ids.has(child)) pending.push(child);
  }
  return ids;
}

/**
 * Orbit that frames `box` in a window of `aspect`, from `yaw`/`pitch`.
 *
 * A bounding-sphere fit — what `fit()` does for the main viewport — leaves a
 * third of a 320×240 window empty on a flat assembly, so this solves the
 * distance on the box itself. The angle is the caller's: re-targeting the
 * window must not spin it back to isometric every time the operator clicks a
 * different part.
 */
export function subViewOrbit(
  box: WorldBox | undefined,
  aspect: number,
  yaw: number,
  pitch: number,
  slack = 1.16,
): (OrbitGoal & { target: Vec3 }) | undefined {
  if (!box) return undefined;
  if (![...box.min, ...box.max].every((value) => Number.isFinite(value))) return undefined;

  const orbit = orbitForBox(box, aspect, yaw, pitch, slack);
  return {
    target: orbit.target,
    distance: Math.max(0.3, orbit.distance),
  };
}
