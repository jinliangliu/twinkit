/**
 * Publishing an assembled module as a reusable component.
 *
 * A module is a subtree of the current draft. Its nested part instances must
 * become `components` (pinned template versions), not flattened nodes: that is
 * what keeps the child's internal motion and future upgrades addressable, and
 * it is why the composite's dependency lock is a real lock rather than a copy.
 *
 * DOM-free, and deliberately conservative: the subtree boundary must be clean.
 * A node whose parent lives outside the module, or a part instance that only
 * partly overlaps it, is rejected instead of being silently repaired.
 */
import { multiplyQuaternion, rotateVectorByQuaternion } from '@twinkit/core';
import type { MotionClip, Quat, Vec3 } from '@twinkit/protocol';

import type { Catalog } from './catalog.js';
import type { AssemblyDraft, DraftNode, Pose } from './draft.js';
import { validatePartShape } from './part-library.js';
import type {
  PartAssetReference,
  PartInstance,
  PartInterfaceTarget,
  PartOverrideField,
  PartTemplate,
} from './parts.js';

export interface ComponentSpec {
  partId: string;
  version: string;
  /** Node that becomes the template's root; it is set to the local origin. */
  rootNodeId: string;
  /** Interfaces exposed by the module, addressed in template-local ids. */
  interfaces?: Record<string, PartInterfaceTarget>;
  parameters?: { nodeId: string; fields: PartOverrideField[] }[];
}

/** `q⁻¹` for a unit quaternion, without pulling in a new math dependency. */
function invertUnit(q: Quat): Quat {
  return [-q[0], -q[1], -q[2], q[3]];
}

/** Express a world pose inside the composite frame, where `root` is the origin. */
function rebase(pose: Pose, root: DraftNode): Pose {
  const inverse = invertUnit(root.rotation);
  const delta: Vec3 = [
    pose.position[0] - root.position[0],
    pose.position[1] - root.position[1],
    pose.position[2] - root.position[2],
  ];
  return {
    position: rotateVectorByQuaternion(inverse, delta) as Pose['position'],
    rotation: multiplyQuaternion(inverse, pose.rotation),
  };
}

/** Resolve the draft nodes that lie in the subtree rooted at `rootId`. */
function subtreeOf(draft: AssemblyDraft, rootId: string): { root: DraftNode; inside: Set<string> } {
  const byId = new Map(draft.nodes.map((node) => [node.id, node]));
  const root = byId.get(rootId);
  if (!root) throw new Error(`找不到子树根节点 ${rootId}。`);
  const inside = new Set<string>();
  for (const node of draft.nodes) {
    let cursor: DraftNode | undefined = node;
    const guard = new Set<string>();
    while (cursor) {
      if (cursor.id === rootId) {
        inside.add(node.id);
        break;
      }
      if (guard.has(cursor.id)) throw new Error(`节点父子关系成环：${node.id}。`);
      guard.add(cursor.id);
      cursor = cursor.parentId === undefined ? undefined : byId.get(cursor.parentId);
    }
  }
  return { root, inside };
}

/**
 * Build a template from the module under `spec.rootNodeId`.
 *
 * The caller publishes it; this function only produces a well-formed template
 * and never mutates the draft.
 */
export function templateFromDraft(draft: AssemblyDraft, spec: ComponentSpec, catalog: Catalog): PartTemplate {
  const { root, inside } = subtreeOf(draft, spec.rootNodeId);

  // Part instances wholly inside the module become components. One that hangs
  // across the boundary cannot be expressed at all: flattening it would drop
  // its template identity, keeping it would leak a foreign parent.
  const components: PartInstance[] = [];
  const consumed = new Set<string>();
  for (const binding of draft.partBindings ?? []) {
    if (binding.nodeIds.length === 0) continue;
    if (!binding.nodeIds.every((id) => inside.has(id))) {
      const crosses = binding.nodeIds.some((id) => inside.has(id));
      if (crosses) throw new Error(`子装配 ${binding.instanceId} 跨越了模块边界，请先分离或整体包含它。`);
      continue;
    }
    if (binding.nodeIds.includes(root.id)) {
      throw new Error('模块根节点不能本身是零件实例；请选择它的父节点作为模块根。');
    }
    const pose = rebase(binding.pose, root);
    components.push({
      id: binding.instanceId,
      template: { ...binding.template },
      pose,
      ...(binding.overrides === undefined ? {} : { overrides: structuredClone(binding.overrides) }),
    });
    for (const id of binding.nodeIds) consumed.add(id);
  }

  const internal = draft.nodes.filter((node) => inside.has(node.id) && !consumed.has(node.id));
  if (internal.length === 0) throw new Error('模块至少要保留一个自身节点。');
  const nodes = structuredClone(internal);
  const rootCopy = nodes.find((node) => node.id === root.id)!;
  // The module's own root sits at the origin of the composite frame, so the
  // component poses computed above mean the same thing after instantiation.
  rootCopy.position = [0, 0, 0];
  rootCopy.rotation = [0, 0, 0, 1];
  delete rootCopy.parentId;
  for (const node of nodes) {
    if (node.parentId !== undefined && consumed.has(node.parentId)) {
      throw new Error(`节点 ${node.id} 的父节点属于零件实例 ${node.parentId}，不能跨边界保留。`);
    }
  }

  const assets: PartAssetReference[] = [];
  const seenAssets = new Set<string>();
  for (const node of nodes) {
    if (seenAssets.has(node.assetId)) continue;
    seenAssets.add(node.assetId);
    const entry = catalog.entries.find((item) => item.assetId === node.assetId);
    if (!entry) throw new Error(`模块节点 ${node.id} 的 asset ${node.assetId} 不在目录中。`);
    assets.push({ assetId: entry.assetId, version: entry.version });
  }

  // Motion that drives a consumed subtree belongs to that child template; a
  // composite must not carry a second copy of the same tracks.
  const nodeIds = new Set(nodes.map((node) => node.id));
  let motion: MotionClip | undefined;
  if (draft.motion) {
    const tracks = draft.motion.tracks.filter((track) => nodeIds.has(track.nodeId));
    if (tracks.length > 0) motion = { ...structuredClone(draft.motion), tracks };
  }

  const template: PartTemplate = {
    schemaVersion: 1,
    partId: spec.partId,
    version: spec.version,
    assets,
    nodes,
    // Provenance only: the Parts list can say `module` without the protocol
    // gaining a category it does not use.
    kind: 'module',
    interfaces: structuredClone(spec.interfaces ?? {}),
    ...(spec.parameters === undefined ? {} : { parameters: structuredClone(spec.parameters) }),
    ...(components.length === 0 ? {} : { components }),
    ...(motion === undefined ? {} : { motion }),
  };
  validatePartShape(template);
  return template;
}
