/**
 * Connecting two parts: snap, then make the child a child of the target.
 *
 * Aligning is a placement decision; connecting is a structural one. They stay
 * separate operations because a snapped part that silently became a child of
 * whatever it touched is a draft nobody can reason about. `connectPart` is the
 * explicit second step: it snaps, reparents at the snapped world pose, and
 * gives the new child its mounting joint.
 *
 * DOM-free: the editor renders the consequence, this module decides it.
 */
import type { AssetManifest, Vec3 } from '@twinkit/protocol';

import {
  isDescendant,
  moveNode,
  nodeById,
  setConstraint,
  type AssemblyDraft,
  type ConstraintKind,
} from './draft.js';
import { snapAnchor, type AnchorTarget, type SnapResult } from './snap.js';

export interface ConnectOptions {
  childId: string;
  /** Anchor on the child that mates with the parent. */
  childAnchorId: string;
  /** Parent node and the anchor on it. */
  target: AnchorTarget;
  /** Mounting joint for the new child. Defaults to `fixed`. */
  constraint?: ConstraintKind;
  axis?: Vec3;
  limits?: [number, number];
  dataBinding?: string;
}

export interface ConnectResult {
  childId: string;
  parentId: string;
  snap: SnapResult;
  constraint: ConstraintKind;
}

/**
 * Snap the child to the target anchor, then reparent it under the target while
 * preserving that snapped world pose, and set its mounting joint.
 *
 * Every fallible check runs before any mutation, and a snapshot restores the
 * node table if a later step still throws — a half-connected draft would move
 * a part in the world while claiming it is not a child yet.
 */
export function connectPart(
  draft: AssemblyDraft,
  manifests: readonly AssetManifest[],
  options: ConnectOptions,
): ConnectResult {
  const { childId, childAnchorId } = options;
  const parentId = options.target.nodeId;
  if (childId === parentId) throw new Error('A part cannot connect to itself.');
  if (!nodeById(draft, childId)) throw new Error(`Unknown child "${childId}".`);
  if (!nodeById(draft, parentId)) throw new Error(`Unknown parent "${parentId}".`);
  if (isDescendant(draft, parentId, childId)) {
    throw new Error(`Cannot connect "${childId}" under its own descendant "${parentId}".`);
  }
  const constraint: ConstraintKind = options.constraint ?? 'fixed';

  const snapshot = draft.nodes.map((node) => ({ ...node }));
  try {
    // 1. Place: translation, plus axis alignment when both sides are sockets.
    const snap = snapAnchor(
      draft,
      manifests,
      { nodeId: childId, anchorId: childAnchorId },
      options.target,
    );
    // 2. Structure: the snapped world pose survives the reparent.
    moveNode(draft, childId, parentId);
    // 3. Mounting joint, with whatever the operator chose for the connection.
    // A fixed mount has no travel; carrying the template's joint limits over
    // would show "limits 0–90" on a joint that cannot move.
    if (constraint === 'fixed') {
      const node = draft.nodes.find((item) => item.id === childId);
      if (node) {
        delete node.limits;
        delete node.pivot;
      }
      setConstraint(draft, childId, { constraint });
    } else {
      setConstraint(draft, childId, {
        constraint,
        ...(options.axis ? { axis: options.axis } : {}),
        ...(options.limits ? { limits: options.limits } : {}),
        ...(options.dataBinding ? { dataBinding: options.dataBinding } : {}),
      });
    }
    return { childId, parentId, snap, constraint };
  } catch (error) {
    draft.nodes = snapshot;
    throw error;
  }
}

/** Whether a node may be connected as a child of another without a cycle. */
export function canConnect(draft: AssemblyDraft, childId: string, parentId: string): boolean {
  if (childId === parentId) return false;
  if (!nodeById(draft, childId) || !nodeById(draft, parentId)) return false;
  return !isDescendant(draft, parentId, childId);
}
