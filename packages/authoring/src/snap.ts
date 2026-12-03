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
import {
  anchorsOfNode,
  axisAngleToQuaternion,
  conjugateQuaternion,
  findAnchor,
  findAssetNode,
  multiplyQuaternion,
  rotateVectorByQuaternion,
} from '@twinkit/core';
import type { AssetManifest, AssetManifestAnchor, Quat, Vec3 } from '@twinkit/protocol';

import {
  nodeById,
  roundNumber,
  setWorldPose,
  worldMatrix,
  worldPose,
  type AssemblyDraft,
  type DraftNode,
  type Pose,
} from './draft.js';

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
  /** New local rotation, when socket mating aligned the axes. */
  rotation?: Quat;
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

  const sourceNode = nodeById(draft, source.nodeId);
  const targetNode = nodeById(draft, target.nodeId);
  if (!sourceNode || !targetNode) throw new Error('Both socket nodes must exist in the draft.');
  const sourceAnchor = anchorOf(sourceNode, source.anchorId, manifests);
  const targetAnchor = anchorOf(targetNode, target.anchorId, manifests);
  const from = anchorWorldPosition(draft, manifests, source.nodeId, source.anchorId);
  const to = anchorWorldPosition(draft, manifests, target.nodeId, target.anchorId);

  // A bare anchor is position-only by design. Two sockets additionally align
  // their axes, because leaving a plug sideways in a port is not a mating.
  if (sourceAnchor.socket && targetAnchor.socket) {
    if (sourceAnchor.socket.role === targetAnchor.socket.role) {
      throw new Error('Socket mating needs one port and one plug.');
    }
    const sourcePose = worldPose(draft, source.nodeId);
    const targetPose = worldPose(draft, target.nodeId);
    const sourceAxis = unit(rotateVectorByQuaternion(sourcePose.rotation, sourceAnchor.axis), 'source socket axis');
    const targetAxis = unit(rotateVectorByQuaternion(targetPose.rotation, targetAnchor.axis), 'target socket axis');
    const delta = quaternionFromTo(sourceAxis, [-targetAxis[0], -targetAxis[1], -targetAxis[2]]);
    const rotation = multiplyQuaternion(delta, sourcePose.rotation);
    const offset = rotateVectorByQuaternion(rotation, sourceAnchor.position);
    const pose: Pose = {
      position: [to[0] - offset[0], to[1] - offset[1], to[2] - offset[2]],
      rotation,
    };
    const nextPose = setWorldPose(draft, source.nodeId, pose);
    return {
      nodeId: source.nodeId,
      anchorId: source.anchorId,
      target,
      from,
      to,
      position: nextPose.position,
      rotation: nextPose.rotation,
    };
  }

  const world = worldPose(draft, source.nodeId).position;
  const next: Vec3 = [
    world[0] + (to[0] - from[0]),
    world[1] + (to[1] - from[1]),
    world[2] + (to[2] - from[2]),
  ];

  const position = setWorldPosition(draft, source.nodeId, next);
  return { nodeId: source.nodeId, anchorId: source.anchorId, target, from, to, position };
}

function unit(vector: Vec3, label: string): Vec3 {
  const length = Math.hypot(...vector);
  if (length < 1e-9) throw new Error(`${label} is zero.`);
  return [vector[0] / length, vector[1] / length, vector[2] / length];
}

/** Shortest-arc rotation from one unit vector to another, as a quaternion. */
function quaternionFromTo(from: Vec3, to: Vec3): Quat {
  const dot = Math.max(-1, Math.min(1, from[0] * to[0] + from[1] * to[1] + from[2] * to[2]));
  if (dot > 1 - 1e-12) return [0, 0, 0, 1];
  if (dot < -1 + 1e-12) {
    const helper: Vec3 = Math.abs(from[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
    const axis = unit([
      from[1] * helper[2] - from[2] * helper[1],
      from[2] * helper[0] - from[0] * helper[2],
      from[0] * helper[1] - from[1] * helper[0],
    ], 'socket axis');
    return axisAngleToQuaternion(axis, 180);
  }
  const axis = unit([
    from[1] * to[2] - from[2] * to[1],
    from[2] * to[0] - from[0] * to[2],
    from[0] * to[1] - from[1] * to[0],
  ], 'socket axis');
  return axisAngleToQuaternion(axis, (Math.acos(dot) * 180) / Math.PI);
}
