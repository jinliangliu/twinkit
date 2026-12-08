/**
 * Review and apply template upgrades across several instances at once.
 *
 * A published assembly can pin many part/module versions. Reviewing them one
 * at a time hides the aggregate cost and produces one undo step per instance,
 * so an operator cannot reason about "what did this upgrade do". The rules
 * here compute every preview from the *same* starting draft, refuse the whole
 * batch if any target is invalid, and commit one atomic draft change.
 *
 * DOM-free: the editor renders the consequence, this module decides it.
 */
import type { MotionClip } from '@twinkit/protocol';

import type { Catalog } from './catalog.js';
import type { AssemblyDraft } from './draft.js';
import { cloneMotion } from './motion-edit.js';
import { effectiveOverrides, previewRebind, type PartBinding, type RebindPreview } from './part-bindings.js';
import { resolvePart, type PartTemplate } from './parts.js';
import type { PartLibrary } from './part-library.js';

/** One target in a batch, with the version it should move to. */
export interface BatchUpgradeTarget {
  instanceId: string;
  toVersion: string;
}

/** Aggregate review for one instance, including a human-readable cost label. */
export interface BatchUpgradeItem extends RebindPreview {
  /** Part id for display; duplicated from `to.partId` for convenience. */
  partId: string;
  /** Whether any sub-assembly version moves with this upgrade. */
  movesDependencies: boolean;
  /**
   * How the template itself changed between the pinned version and the target.
   * Same node count is not the same shape: a pivot or a limit can move while
   * the node list stays identical, and that is exactly what an operator needs
   * to see before approving.
   */
  fieldChanges: {
    pivot: number;
    limits: number;
    dataBinding: number;
    constraint: number;
    addedNodes: number;
    removedNodes: number;
    /** Human-readable diffs, e.g. `limits 90 → 120`. Empty when nothing moved. */
    notes: string[];
  };
}

/** Whole-batch review. Nothing here mutates the draft. */
export interface BatchUpgradePreview {
  items: BatchUpgradeItem[];
  nodeCountBefore: number;
  nodeCountAfter: number;
  droppedOverrides: number;
  dependencyChanges: number;
  replacedTracks: number;
}

/**
 * Compare two template versions node by node. A template whose node list is
 * unchanged can still move a pivot or widen a limit; "same node count" would
 * hide that, and the pivot is exactly what determines how a joint swings.
 */
function templateFieldChanges(from: PartTemplate, to: PartTemplate): BatchUpgradeItem['fieldChanges'] {
  type TemplateNode = PartTemplate['nodes'][number];
  const before = new Map<string, TemplateNode>();
  for (const node of from.nodes) before.set(node.id, node);
  const after = new Map<string, TemplateNode>();
  for (const node of to.nodes) after.set(node.id, node);
  const changes: BatchUpgradeItem['fieldChanges'] = {
    pivot: 0, limits: 0, dataBinding: 0, constraint: 0, addedNodes: 0, removedNodes: 0, notes: [],
  };
  const num = (value: unknown): string => Array.isArray(value) ? `(${value.join(', ')})` : String(value);
  for (const [id, next] of after) {
    const previous = before.get(id);
    if (!previous) { changes.addedNodes += 1; continue; }
    if (JSON.stringify(previous.pivot ?? null) !== JSON.stringify(next.pivot ?? null)) {
      changes.pivot += 1;
      changes.notes.push(`${id} pivot ${num(previous.pivot ?? [0, 0, 0])} → ${num(next.pivot ?? [0, 0, 0])}`);
    }
    if (JSON.stringify(previous.limits ?? null) !== JSON.stringify(next.limits ?? null)) {
      changes.limits += 1;
      changes.notes.push(`${id} limits ${num(previous.limits ?? [])} → ${num(next.limits ?? [])}`);
    }
    if ((previous.dataBinding ?? '') !== (next.dataBinding ?? '')) {
      changes.dataBinding += 1;
      changes.notes.push(`${id} signal ${previous.dataBinding || 'none'} → ${next.dataBinding || 'none'}`);
    }
    if ((previous.constraint ?? 'fixed') !== (next.constraint ?? 'fixed')) {
      changes.constraint += 1;
      changes.notes.push(`${id} joint ${previous.constraint ?? 'fixed'} → ${next.constraint ?? 'fixed'}`);
    }
  }
  for (const id of before.keys()) if (!after.has(id)) changes.removedNodes += 1;
  return changes;
}

/** Resolve the latest version of every binding that has one available. */
export function upgradableTargets(
  draft: AssemblyDraft,
  library: PartLibrary,
): BatchUpgradeTarget[] {
  const targets: BatchUpgradeTarget[] = [];
  for (const binding of draft.partBindings ?? []) {
    const latest = library.latest(binding.template.partId);
    if (latest && latest.version !== binding.template.version) {
      targets.push({ instanceId: binding.instanceId, toVersion: latest.version });
    }
  }
  return targets;
}

/**
 * Preview a batch against one immutable starting draft.
 *
 * Every target is validated before anything is returned: a dangling parent, a
 * missing asset or an invalid override rejects the whole review, so the UI
 * never offers a partially valid upgrade.
 */
export function previewBatchUpgrade(
  draft: AssemblyDraft,
  targets: readonly BatchUpgradeTarget[],
  library: PartLibrary,
  catalog: Catalog,
): BatchUpgradePreview {
  if (targets.length === 0) {
    return { items: [], nodeCountBefore: 0, nodeCountAfter: 0, droppedOverrides: 0, dependencyChanges: 0, replacedTracks: 0 };
  }
  const unique = new Map<string, string>();
  for (const target of targets) {
    if (!target.instanceId || !target.toVersion) throw new Error('批量升级目标缺少实例 id 或目标版本。');
    if (unique.has(target.instanceId)) throw new Error(`批量升级包含重复实例 ${target.instanceId}。`);
    unique.set(target.instanceId, target.toVersion);
  }

  const items: BatchUpgradeItem[] = [];
  for (const [instanceId, toVersion] of unique) {
    const binding = draft.partBindings?.find((item) => item.instanceId === instanceId);
    if (!binding) throw new Error(`实例 ${instanceId} 没有模板绑定。`);
    const preview = previewRebind(draft, binding, library, catalog, toVersion);
    items.push({
      ...preview,
      partId: binding.template.partId,
      movesDependencies: preview.dependencyChanges.length > 0,
      fieldChanges: templateFieldChanges(
        library.require(binding.template.partId, binding.template.version),
        library.require(binding.template.partId, toVersion),
      ),
    });
  }

  // A node removed by one instance must not remain the parent of a node owned
  // by another instance or by the plain assembly. Checking against the original
  // draft (not an intermediate one) is what makes the batch order-independent.
  const removed = new Set(items.flatMap((item) => item.removedNodeIds));
  for (const node of draft.nodes) {
    if (node.parentId && removed.has(node.parentId) && !removed.has(node.id)) {
      throw new Error(`批量升级会移除节点 ${node.parentId}，但 ${node.id} 仍以它为父级。`);
    }
  }
  const added = new Set(items.flatMap((item) => item.addedNodeIds));
  const survivors = new Set(draft.nodes.filter((node) => !removed.has(node.id)).map((node) => node.id));
  for (const id of added) {
    if (survivors.has(id)) throw new Error(`批量升级新增节点 ${id} 与既有节点冲突。`);
  }

  return {
    items,
    nodeCountBefore: draft.nodes.length,
    nodeCountAfter: draft.nodes.length - removed.size + added.size,
    droppedOverrides: items.reduce((sum, item) => sum + item.droppedOverrides.length, 0),
    dependencyChanges: items.reduce((sum, item) => sum + item.dependencyChanges.length, 0),
    replacedTracks: items.reduce((sum, item) => sum + item.replacedTrackIds.length, 0),
  };
}

/**
 * Apply a reviewed batch atomically. All previews are recomputed from the
 * original draft; the draft is mutated only after every fallible step passes.
 */
export function rebindMany(
  draft: AssemblyDraft,
  targets: readonly BatchUpgradeTarget[],
  library: PartLibrary,
  catalog: Catalog,
): BatchUpgradePreview {
  const review = previewBatchUpgrade(draft, targets, library, catalog);
  const changed = new Map(review.items.map((item) => [item.instanceId, item]));
  const removed = new Set(review.items.flatMap((item) => item.removedNodeIds));

  const resolvedByInstance = new Map<string, ReturnType<typeof resolvePart>>();
  const nextBindings: PartBinding[] = [];
  for (const binding of draft.partBindings ?? []) {
    const item = changed.get(binding.instanceId);
    if (!item) {
      nextBindings.push(structuredClone(binding));
      continue;
    }
    const template = library.require(binding.template.partId, item.to.version);
    const filtered = effectiveOverrides(binding, template);
    const resolved = resolvePart(template, {
      id: binding.instanceId,
      template: item.to,
      pose: binding.pose,
      ...(filtered.overrides ? { overrides: filtered.overrides } : {}),
    }, catalog, library);
    resolvedByInstance.set(binding.instanceId, resolved);
    nextBindings.push({
      ...structuredClone(binding),
      template: item.to,
      ...(filtered.overrides ? { overrides: filtered.overrides } : { overrides: undefined }),
      nodeIds: resolved.nodes.map((node) => node.id),
      ...(resolved.motion ? { trackIds: resolved.motion.tracks.map((track) => track.nodeId) } : {}),
    });
  }

  const nextNodes = draft.nodes.filter((node) => !removed.has(node.id));
  for (const item of review.items) {
    const resolved = resolvedByInstance.get(item.instanceId);
    if (resolved) nextNodes.push(...structuredClone(resolved.nodes));
  }

  const replaced = new Set(review.items.flatMap((item) => item.replacedTrackIds));
  const addedTracks = review.items.flatMap((item) => {
    const resolved = resolvedByInstance.get(item.instanceId);
    return resolved?.motion ? cloneMotion(resolved.motion).tracks : [];
  });
  let motion: MotionClip | undefined = draft.motion;
  if (motion) {
    const kept = motion.tracks.filter((track) => !replaced.has(track.nodeId));
    if (kept.length || addedTracks.length) motion = { ...motion, tracks: [...kept, ...addedTracks] };
    else motion = undefined;
  } else if (addedTracks.length) {
    // A resolved template motion carries its own id/duration. Use the first
    // as the clip identity rather than inventing one; the remaining instances
    // contribute only their tracks.
    const base = review.items.find((item) => resolvedByInstance.get(item.instanceId)?.motion);
    const identity = base ? resolvedByInstance.get(base.instanceId)?.motion : undefined;
    motion = identity ? { ...cloneMotion(identity), tracks: addedTracks } : undefined;
  }

  // Commit atomically.
  draft.nodes = nextNodes;
  draft.motion = motion;
  draft.partBindings = nextBindings;
  return review;
}
