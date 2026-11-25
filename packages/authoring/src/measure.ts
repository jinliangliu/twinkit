/**
 * Anchor-to-anchor measurement.
 *
 * Measuring between anchors — not between arbitrary picked points — is a
 * deliberate limit: a click on a mesh returns a point on an invisible
 * tessellation, and reporting that as an engineering distance would give a
 * number with no tolerance behind it. Anchors come from CAD or from the part's
 * bounds, and the manifest says which, so a measurement always has a known
 * provenance.
 */
import type { AssetManifest, Vec3 } from '@twinkit/protocol';

import type { AssemblyDraft } from './draft.js';
import { anchorWorldPosition, type AnchorTarget } from './snap.js';

export interface Measurement {
  a: AnchorTarget;
  b: AnchorTarget;
  /** World position of each anchor, in the draft's current pose. */
  from: Vec3;
  to: Vec3;
  /** Straight-line distance in metres. */
  distance: number;
  /** `to - from`, so a caller can show the axis breakdown. */
  delta: Vec3;
}

/**
 * Distance between two anchors. Both may sit on the same part — measuring a
 * mounting face against a shaft centre on one casting is a normal check.
 */
export function measureAnchors(
  draft: AssemblyDraft,
  manifests: readonly AssetManifest[],
  a: AnchorTarget,
  b: AnchorTarget,
): Measurement {
  const from = anchorWorldPosition(draft, manifests, a.nodeId, a.anchorId);
  const to = anchorWorldPosition(draft, manifests, b.nodeId, b.anchorId);
  const delta: Vec3 = [to[0] - from[0], to[1] - from[1], to[2] - from[2]];
  return {
    a,
    b,
    from,
    to,
    // Metres, the unit the document uses. Display conversion is the UI's job.
    distance: Math.hypot(delta[0], delta[1], delta[2]),
    delta,
  };
}
