/**
 * Anchor snapping.
 *
 * Moves a part so one of its anchors coincides with an anchor on another part.
 * Translation only: lining two axes up is a separate decision — which axes, and
 * flipped or not — and guessing it would silently turn a handwheel upside down.
 *
 * Anchors come from the asset manifest, authored in CAD when the export carries
 * them and derived from bounds otherwise. The manifest says which, and Studio
 * shows it, because a derived face is a good guess for a box and a bad one for
 * a casting.
 */
import { anchorsOfNode, conjugateQuaternion, findAnchor, findAssetNode, rotateVectorByQuaternion } from '@twinkit/core';
import type { AssetManifest, AssetManifestAnchor, Quat, Vec3 } from '@twinkit/protocol';

import { nodeById, roundNumber, worldMatrix, worldPose, type AssemblyDraft, type DraftNode } from './draft.js';

export interface AnchorTarget {
  nodeId: string;
  anchorId: string;
}

export interface SnapResult {
  /** The part that moved. */
  nodeId: string;
  anchorId: string;
  target: AnchorTarget;
  /** World position of the source anchor before the move. */
  from: Vec3;
  /** World position both anchors share afterwards. */
  to: Vec3;
  /** New local position of the moved node. */
  position: Vec3;
}

function manifestOf(node: DraftNode, manifests: readonly AssetManifest[]): AssetManifest {
  const manifest = manifests.find((item) => item.assetId === node.assetId);
  if (!manifest) {
    throw new Error(`No asset manifest for "${node.assetId}" (node "${node.id}").`);
  }
  return manifest;
}

function manifestNodeId(node: DraftNode, manifest: AssetManifest): string {
  const key = node.assetNodeId ?? manifest.rootId;
  return findAssetNode(manifest, key)?.id ?? key;
}

function anchorOf(node: DraftNode, anchorId: string, manifests: readonly AssetManifest[]) {
  const manifest = manifestOf(node, manifests);
  const nodeId = manifestNodeId(node, manifest);
  const anchor = findAnchor(manifest, nodeId, anchorId);
  if (!anchor) {
    const known = anchorsOfNode(manifest, nodeId).map((item) => item.id).join(', ') || 'none';
    throw new Error(`Node "${node.id}" has no anchor "${anchorId}" (available: ${known}).`);
  }
  return anchor;
}

/** Anchors available on a draft node, for pickers. */
export function anchorsOf(
  draft: AssemblyDraft,
  manifests: readonly AssetManifest[],
  nodeId: string,
): AssetManifestAnchor[] {
  const node = nodeById(draft, nodeId);
  if (!node) return [];
  const manifest = manifests.find((item) => item.assetId === node.assetId);
  if (!manifest) return [];
  return anchorsOfNode(manifest, manifestNodeId(node, manifest));
}

/** Column-major transform applied to a point. */
function transformPoint(matrix: readonly number[], point: Vec3): Vec3 {
  return [
    matrix[0]! * point[0] + matrix[4]! * point[1] + matrix[8]! * point[2] + matrix[12]!,
    matrix[1]! * point[0] + matrix[5]! * point[1] + matrix[9]! * point[2] + matrix[13]!,
    matrix[2]! * point[0] + matrix[6]! * point[1] + matrix[10]! * point[2] + matrix[14]!,
  ];
}

/** Where an anchor sits in the world right now. */
export function anchorWorldPosition(
  draft: AssemblyDraft,
  manifests: readonly AssetManifest[],
  nodeId: string,
  anchorId: string,
): Vec3 {
  const node = nodeById(draft, nodeId);
  if (!node) throw new Error(`Unknown node: ${nodeId}`);
  const anchor = anchorOf(node, anchorId, manifests);
  return transformPoint(worldMatrix(draft, nodeId), anchor.position);
}

/**
 * Write a world position into a node's local `position`.
 *
 * A draft has no scale, so the parent's inverse is its conjugate rotation plus
 * a translated origin — no matrix inversion needed.
 */
export function setWorldPosition(draft: AssemblyDraft, nodeId: string, world: Vec3): Vec3 {
  const node = nodeById(draft, nodeId);
  if (!node) throw new Error(`Unknown node: ${nodeId}`);

  const parent = node.parentId
    ? worldPose(draft, node.parentId)
    : { position: [0, 0, 0] as Vec3, rotation: [0, 0, 0, 1] as Quat };

  const delta: Vec3 = [
    world[0] - parent.position[0],
    world[1] - parent.position[1],
    world[2] - parent.position[2],
  ];
  const local = rotateVectorByQuaternion(conjugateQuaternion(parent.rotation), delta);

  node.position = [roundNumber(local[0]), roundNumber(local[1]), roundNumber(local[2])];
  return node.position;
}

/**
 * Move `source.nodeId` so `source.anchorId` lands on `target.anchorId`.
 * Rotations are untouched: the part keeps the orientation it was authored with.
 */
export function snapAnchor(
  draft: AssemblyDraft,
  manifests: readonly AssetManifest[],
  source: AnchorTarget,
  target: AnchorTarget,
): SnapResult {
  if (source.nodeId === target.nodeId) {
    throw new Error('A part cannot snap to itself; pick an anchor on another part.');
  }

  const from = anchorWorldPosition(draft, manifests, source.nodeId, source.anchorId);
  const to = anchorWorldPosition(draft, manifests, target.nodeId, target.anchorId);

  const world = worldPose(draft, source.nodeId).position;
  const next: Vec3 = [
    world[0] + (to[0] - from[0]),
    world[1] + (to[1] - from[1]),
    world[2] + (to[2] - from[2]),
  ];

  const position = setWorldPosition(draft, source.nodeId, next);
  return { nodeId: source.nodeId, anchorId: source.anchorId, target, from, to, position };
}
