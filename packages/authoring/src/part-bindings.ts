/**
 * Authoring-only link between an assembly instance and the part template it
 * came from. This never enters `AssemblyDefinition`: the published contract is
 * fully expanded and does not know about templates. The binding survives in
 * the editable draft so a document can be reopened with its inheritance intact
 * and be explicitly re-resolved when a template is upgraded.
 *
 * Re-resolution is deliberately explicit. Reopening a document must never
 * silently pull in a newer template version — that would make an assembly
 * change without an edit, which is exactly what version pinning prevents.
 */
import type { MotionClip, Vec3, Quat } from '@twinkit/protocol';

import type { Catalog } from './catalog.js';
import type { AssemblyDraft, DraftNode } from './draft.js';
import type { PartNodeOverride, PartOverrideField } from './parts.js';
import type { PartLibrary } from './part-library.js';
import { resolvePart, type PartTemplate } from './parts.js';
import { cloneMotion } from './motion-edit.js';

/** Why a binding is kept, and what it is pinned to. */
export interface PartBinding {
  instanceId: string;
  template: { partId: string; version: string };
  /** Instance placement in the assembly, not the template's internal pose. */
  pose: { position: Vec3; rotation: Quat };
  /** Per-node overrides relative to the pinned template. */
  overrides?: Record<string, PartNodeOverride>;
  /** Expanded draft node ids, in template declaration order. */
  nodeIds: string[];
  /** Expanded motion track ids this instance owns, if any. */
  trackIds?: string[];
}

/** A non-destructive summary of what a re-resolution would change. */
export interface RebindPreview {
  instanceId: string;
  from: { partId: string; version: string };
  to: { partId: string; version: string };
  nodeCountBefore: number;
  nodeCountAfter: number;
  removedNodeIds: string[];
  addedNodeIds: string[];
  /** Overrides dropped because the new template no longer exposes the field. */
  droppedOverrides: string[];
  /** Draft motion tracks that would be replaced; empty for a static template. */
  replacedTrackIds: string[];
  /** Exact child versions the target version pins, nearest first. */
  dependencies: { partId: string; version: string }[];
  /** Child versions that differ from the current pin (empty when unchanged). */
  dependencyChanges: { partId: string; from: string; to: string }[];
}

function bindingNodes(draft: AssemblyDraft, binding: PartBinding): DraftNode[] {
  const wanted = new Set(binding.nodeIds);
  return draft.nodes.filter((node) => wanted.has(node.id));
}

/**
 * Record a binding after `instantiatePart` appended its nodes. The caller
 * supplies the same instance descriptor it used, so the binding stores exactly
 * the inputs that produced the nodes.
 */
export function bindInstance(
  draft: AssemblyDraft,
  binding: PartBinding,
): void {
  if (binding.nodeIds.length === 0) throw new Error('PartBinding 必须包含展开后的节点。');
  const ids = new Set(draft.nodes.map((node) => node.id));
  for (const id of binding.nodeIds) {
    if (!ids.has(id)) throw new Error(`PartBinding 引用了未展开的节点 ${id}。`);
  }
  draft.partBindings ??= [];
  if (draft.partBindings.some((item) => item.instanceId === binding.instanceId)) {
    throw new Error(`实例 ${binding.instanceId} 已经绑定模板。`);
  }
  draft.partBindings.push(structuredClone(binding));
}

export function bindingOf(draft: AssemblyDraft, instanceId: string): PartBinding | undefined {
  return draft.partBindings?.find((binding) => binding.instanceId === instanceId);
}

/** One template node an instance may override, with its current values. */
export interface OverrideSlot {
  templateNodeId: string;
  draftNodeId: string;
  /** Fields the template explicitly exposes on this node. */
  fields: PartOverrideField[];
  /** Values inherited from the template (the fallback when no override). */
  inherited: PartNodeOverride;
  /** Values this instance currently overrides. */
  overriding: PartNodeOverride;
}

/**
 * What an instance may override, without changing anything. Draft node ids are
 * taken positionally from the binding: `resolvePart` expands template nodes in
 * declaration order, so index i of `nodeIds` is index i of `template.nodes`.
 */
export function overrideSlots(
  draft: AssemblyDraft,
  instanceId: string,
  library: PartLibrary,
): OverrideSlot[] {
  const binding = bindingOf(draft, instanceId);
  if (!binding) throw new Error(`实例 ${instanceId} 没有模板绑定。`);
  const template = library.require(binding.template.partId, binding.template.version);
  const slots: OverrideSlot[] = [];
  for (const [index, parameter] of (template.parameters ?? []).entries()) {
    const templateNode = template.nodes.find((node) => node.id === parameter.nodeId);
    const draftNodeId = binding.nodeIds[template.nodes.findIndex((node) => node.id === parameter.nodeId)] ?? binding.nodeIds[index];
    if (!templateNode || !draftNodeId) continue;
    const inherited: PartNodeOverride = {};
    if (parameter.fields.includes('limits') && templateNode.limits) inherited.limits = [...templateNode.limits];
    if (parameter.fields.includes('dataBinding') && templateNode.dataBinding) inherited.dataBinding = templateNode.dataBinding;
    const overriding: PartNodeOverride = {};
    const current = binding.overrides?.[parameter.nodeId];
    if (current?.limits) overriding.limits = [...current.limits];
    if (current?.dataBinding) overriding.dataBinding = current.dataBinding;
    slots.push({
      templateNodeId: parameter.nodeId,
      draftNodeId,
      fields: [...parameter.fields],
      inherited,
      overriding,
    });
  }
  return slots;
}

function applyOverrideToNode(node: DraftNode, patch: PartNodeOverride): void {
  if ('limits' in patch) {
    if (patch.limits) node.limits = [...patch.limits];
    else delete node.limits;
  }
  if ('dataBinding' in patch) {
    if (patch.dataBinding !== undefined) node.dataBinding = patch.dataBinding;
    else delete node.dataBinding;
  }
}

function validateOverride(slot: OverrideSlot, patch: PartNodeOverride, templateLimits: [number, number] | undefined): void {
  for (const key of Object.keys(patch) as (keyof PartNodeOverride)[]) {
    if (!slot.fields.includes(key as PartOverrideField)) {
      throw new Error(`模板未在此节点开放 ${String(key)}。`);
    }
  }
  if (patch.limits) {
    if (!templateLimits) throw new Error('模板未声明物理 limits，不能覆盖。');
    const [low, high] = patch.limits;
    if (!(low <= high)) throw new Error('限位下限不能大于上限。');
    if (low < templateLimits[0] || high > templateLimits[1]) {
      throw new Error('覆盖不能扩宽模板的物理 limits。');
    }
  }
}

/**
 * Override one instance's parameters in place.
 *
 * This deliberately edits the expanded nodes rather than re-resolving the
 * template: re-resolution rebuilds every node and would discard a placement
 * the operator made after insertion. Only the override metadata and the two
 * overridable fields change.
 */
export function setOverride(
  draft: AssemblyDraft,
  instanceId: string,
  templateNodeId: string,
  patch: PartNodeOverride,
  library: PartLibrary,
): void {
  const binding = bindingOf(draft, instanceId);
  if (!binding) throw new Error(`实例 ${instanceId} 没有模板绑定。`);
  const template = library.require(binding.template.partId, binding.template.version);
  const slot = overrideSlots(draft, instanceId, library)
    .find((item) => item.templateNodeId === templateNodeId);
  if (!slot) throw new Error(`模板未在 ${templateNodeId} 开放任何可覆盖参数。`);
  const templateNode = template.nodes.find((node) => node.id === templateNodeId);
  validateOverride(slot, patch, templateNode?.limits);

  const node = draft.nodes.find((item) => item.id === slot.draftNodeId);
  if (!node) throw new Error(`实例 ${instanceId} 的节点 ${slot.draftNodeId} 不存在。`);

  const next: PartNodeOverride = { ...structuredClone(binding.overrides?.[templateNodeId] ?? {}) };
  for (const key of Object.keys(patch) as (keyof PartNodeOverride)[]) {
    const value = patch[key];
    if (value === undefined) delete next[key];
    else (next as Record<string, unknown>)[key] = value;
  }
  binding.overrides = { ...(binding.overrides ?? {}) };
  if (Object.keys(next).length) binding.overrides[templateNodeId] = structuredClone(next);
  else delete binding.overrides[templateNodeId];
  if (Object.keys(binding.overrides).length === 0) delete binding.overrides;

  applyOverrideToNode(node, patch);
}

/** Drop one override field, restoring the template value on the node. */
export function clearOverride(
  draft: AssemblyDraft,
  instanceId: string,
  templateNodeId: string,
  field: PartOverrideField,
  library: PartLibrary,
): void {
  const binding = bindingOf(draft, instanceId);
  if (!binding) throw new Error(`实例 ${instanceId} 没有模板绑定。`);
  const template = library.require(binding.template.partId, binding.template.version);
  const templateNode = template.nodes.find((node) => node.id === templateNodeId);
  const slot = overrideSlots(draft, instanceId, library).find((item) => item.templateNodeId === templateNodeId);
  const node = draft.nodes.find((item) => item.id === slot?.draftNodeId);
  if (!templateNode || !slot || !node) throw new Error(`无法恢复 ${templateNodeId} 的继承值。`);

  const restored: PartNodeOverride =
    field === 'limits'
      ? { limits: templateNode.limits ? [...templateNode.limits] : undefined }
      : { dataBinding: templateNode.dataBinding };
  applyOverrideToNode(node, restored);

  const next = structuredClone(binding.overrides?.[templateNodeId] ?? {}) as Record<string, unknown>;
  delete next[field];
  binding.overrides = { ...(binding.overrides ?? {}) };
  if (Object.keys(next).length) binding.overrides[templateNodeId] = next as PartNodeOverride;
  else delete binding.overrides[templateNodeId];
  if (Object.keys(binding.overrides).length === 0) delete binding.overrides;
}

/**
 * Record an instance's current placement in the binding. The expanded root's
 * own transform is a combination of the instance pose and the template's
 * internal root pose, so it cannot be read back unambiguously. The editor
 * supplies the pose it applied; a later re-resolution then reproduces it.
 */
export function setBindingPose(
  draft: AssemblyDraft,
  instanceId: string,
  pose: { position: Vec3; rotation: Quat },
): PartBinding {
  const binding = bindingOf(draft, instanceId);
  if (!binding) throw new Error(`实例 ${instanceId} 没有模板绑定。`);
  if (!Array.isArray(pose.position) || pose.position.length !== 3 ||
    !pose.position.every((value) => typeof value === 'number' && Number.isFinite(value))) {
    throw new TypeError('实例位置必须是三个有限数值。');
  }
  if (!Array.isArray(pose.rotation) || pose.rotation.length !== 4 ||
    !pose.rotation.every((value) => typeof value === 'number' && Number.isFinite(value))) {
    throw new TypeError('实例旋转必须是四元数 [x,y,z,w]。');
  }
  binding.pose = { position: [...pose.position] as Vec3, rotation: [...pose.rotation] as Quat };
  return binding;
}

export function unbindInstance(draft: AssemblyDraft, instanceId: string): PartBinding | undefined {
  const list = draft.partBindings;
  if (!list) return undefined;
  const index = list.findIndex((binding) => binding.instanceId === instanceId);
  if (index < 0) return undefined;
  return list.splice(index, 1)[0];
}

/**
 * Drop overrides the target template no longer exposes. A parameter that was
 * allowed in v1 but removed in v2 cannot be applied during upgrade; reporting
 * it in the preview is more useful than failing the whole re-resolution.
 */
export function effectiveOverrides(
  binding: PartBinding,
  template: PartTemplate,
): { overrides?: Record<string, PartNodeOverride>; dropped: string[] } {
  const raw = binding.overrides ?? {};
  const exposed = new Map((template.parameters ?? []).map((parameter) => [parameter.nodeId, new Set(parameter.fields)]));
  const kept: Record<string, PartNodeOverride> = {};
  const dropped: string[] = [];
  for (const [nodeId, override] of Object.entries(raw)) {
    const fields = exposed.get(nodeId);
    if (!fields) {
      dropped.push(nodeId);
      continue;
    }
    const allowed: PartNodeOverride = {};
    for (const key of Object.keys(override) as (keyof PartNodeOverride)[]) {
      if (fields.has(key)) allowed[key] = override[key] as never;
      else dropped.push(`${nodeId}.${key}`);
    }
    if (Object.keys(allowed).length) kept[nodeId] = allowed;
  }
  return { ...(Object.keys(kept).length ? { overrides: kept } : {}), dropped };
}

/**
 * What a re-resolution would do, without touching the draft. The new template
 * is resolved against `catalog` first, so an invalid upgrade is rejected here
 * rather than halfway through a commit.
 */
export function previewRebind(
  draft: AssemblyDraft,
  binding: PartBinding,
  library: PartLibrary,
  catalog: Catalog,
  toVersion = binding.template.version,
): RebindPreview {
  const template = library.require(binding.template.partId, toVersion);
  const filtered = effectiveOverrides(binding, template);
  const resolved = resolvePart(template, {
    id: binding.instanceId,
    template: { partId: binding.template.partId, version: toVersion },
    pose: binding.pose,
    ...(filtered.overrides ? { overrides: filtered.overrides } : {}),
  }, catalog, library);

  // A composite upgrade can move child versions; that is a bigger change than
  // "same part, newer number", so it is reported as its own line item.
  const dependencies = library.dependencyLock(binding.template.partId, toVersion)
    .map(({ partId, version }) => ({ partId, version }));
  const before = new Map(library.dependencyLock(binding.template.partId, binding.template.version)
    .map(({ partId, version }) => [partId, version]));
  const after = new Map(dependencies.map(({ partId, version }) => [partId, version]));
  const dependencyChanges = [...after]
    .filter(([partId, version]) => before.get(partId) !== version)
    .map(([partId, version]) => ({ partId, from: before.get(partId) ?? '', to: version }))
    .concat([...before]
      .filter(([partId]) => !after.has(partId))
      .map(([partId, version]) => ({ partId, from: version, to: '' })));

  const nodesBefore = bindingNodes(draft, binding);
  // resolvePart scopes ids as `part_<len>_<instanceId>_<nodeId>`.
  const prefix = `part_${binding.instanceId.length}_${binding.instanceId}_`;
  const replacedTrackIds = (draft.motion?.tracks ?? [])
    .map((track) => track.nodeId)
    .filter((id) => id.startsWith(prefix));

  return {
    instanceId: binding.instanceId,
    from: { ...binding.template },
    to: { partId: binding.template.partId, version: toVersion },
    nodeCountBefore: nodesBefore.length,
    nodeCountAfter: resolved.nodes.length,
    removedNodeIds: nodesBefore.map((node) => node.id),
    addedNodeIds: resolved.nodes.map((node) => node.id),
    droppedOverrides: filtered.dropped,
    replacedTrackIds,
    dependencies,
    dependencyChanges,
  };
}

/**
 * Explicitly re-resolve one instance to a pinned template version. The old
 * expanded nodes (and their motion tracks) are removed, then the new template
 * is expanded at the instance's recorded placement. The draft is mutated only
 * after every fallible step succeeds, so a failed upgrade leaves it untouched.
 */
export function rebindInstance(
  draft: AssemblyDraft,
  instanceId: string,
  library: PartLibrary,
  catalog: Catalog,
  toVersion?: string,
): RebindPreview {
  const index = draft.partBindings?.findIndex((binding) => binding.instanceId === instanceId) ?? -1;
  if (index < 0 || !draft.partBindings) throw new Error(`实例 ${instanceId} 没有模板绑定。`);
  const binding = draft.partBindings[index]!;
  const preview = previewRebind(draft, binding, library, catalog, toVersion);
  const template = library.require(binding.template.partId, preview.to.version);
  const filtered = effectiveOverrides(binding, template);
  const resolved = resolvePart(template, {
    id: instanceId,
    template: preview.to,
    pose: binding.pose,
    ...(filtered.overrides ? { overrides: filtered.overrides } : {}),
  }, catalog, library);

  // Children whose parent was removed would become orphans. An instance should
  // own all of its nodes; anything else pointing at them is a broken draft.
  const removed = new Set(preview.removedNodeIds);
  for (const node of draft.nodes) {
    if (node.parentId && removed.has(node.parentId) && !removed.has(node.id)) {
      throw new Error(`实例 ${instanceId} 的旧节点 ${node.parentId} 仍被外部节点 ${node.id} 当作父级。`);
    }
  }

  const nextNodes = draft.nodes.filter((node) => !removed.has(node.id)).concat(structuredClone(resolved.nodes));
  let motion: MotionClip | undefined = draft.motion;
  const replaced = new Set(preview.replacedTrackIds);
  if (motion) {
    const kept = motion.tracks.filter((track) => !replaced.has(track.nodeId));
    const added = resolved.motion ? cloneMotion(resolved.motion).tracks : [];
    if (kept.length || added.length) {
      motion = { ...motion, tracks: [...kept, ...added] };
    } else motion = undefined;
  } else if (resolved.motion) {
    motion = cloneMotion(resolved.motion);
  }

  const nextBinding: PartBinding = {
    ...structuredClone(binding),
    template: preview.to,
    ...(filtered.overrides ? { overrides: filtered.overrides } : { overrides: undefined }),
    nodeIds: resolved.nodes.map((node) => node.id),
    ...(resolved.motion ? { trackIds: resolved.motion.tracks.map((track) => track.nodeId) } : {}),
  };
  const nextBindings = draft.partBindings.map((item, at) => at === index ? nextBinding : item);

  // Commit atomically.
  draft.nodes = nextNodes;
  draft.motion = motion;
  draft.partBindings = nextBindings;
  return preview;
}

/** Template helper kept here so callers do not reach into parts.ts internals. */
export function templateFor(binding: PartBinding, library: PartLibrary): PartTemplate {
  return library.require(binding.template.partId, binding.template.version);
}
