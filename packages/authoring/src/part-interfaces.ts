/**
 * Authoring rules for a Part's mounting interfaces.
 *
 * A template declares interfaces by name and points each at either an anchor
 * on one of its own nodes or an interface re-exported from a sub-assembly.
 * The name is the assembly-facing contract; the anchor id is an asset detail
 * that may change when a manifest is regenerated. Keeping the mapping in one
 * DOM-free module lets Studio and an agent apply exactly the same validation.
 */
import type { AssetManifest, AssetManifestAnchor } from '@twinkit/protocol';

import {
  findAnchor,
  findAssetNode,
} from '@twinkit/core';
import type { Catalog } from './catalog.js';
import type { AssemblyDraft } from './draft.js';
import { resolvePart, type PartInterfaceTarget, type PartTemplate, type TemplateSource } from './parts.js';
import type { AnchorTarget } from './snap.js';

/** A manifest anchor offered to the author as an interface target. */
export interface InterfaceCandidate {
  nodeId: string;
  anchorId: string;
  label: string;
  kind: AssetManifestAnchor['kind'];
  derived?: boolean;
  socket?: AssetManifestAnchor['socket'];
}

const INTERFACE_NAME = /^[a-z][a-z0-9_-]{0,39}$/;

/** Assembly-facing names stay short enough for the narrow inspector label. */
export function validateInterfaceName(name: string): void {
  if (typeof name !== 'string' || !INTERFACE_NAME.test(name)) {
    throw new Error(`Interface name "${String(name)}" must start with a lowercase letter and contain only lowercase letters, digits, "-" or "_" (max 40 characters).`);
  }
}

/** List anchors an author may bind. `manifestNodeId` narrows to one CAD part. */
export function interfaceCandidates(
  manifest: AssetManifest,
  manifestNodeId?: string,
): InterfaceCandidate[] {
  const allowed = manifestNodeId ? new Set([manifestNodeId]) : undefined;
  return (manifest.anchors ?? []).flatMap((anchor) => {
    if (allowed && !allowed.has(anchor.nodeId)) return [];
    if (manifestNodeId && !findAssetNode(manifest, anchor.nodeId)) return [];
    const socket = anchor.socket;
    return [{
      nodeId: anchor.nodeId,
      anchorId: anchor.id,
      kind: anchor.kind,
      ...(anchor.derived ? { derived: true } : {}),
      ...(socket ? { socket } : {}),
      label: `${anchor.derived ? '≈ ' : ''}${anchor.name ?? anchor.id}`
        + (socket ? ` · socket ${socket.role} r=${socket.radius} m` : ''),
    }];
  });
}

/**
 * Check a target against the template and the manifests it declares. Every
 * failure is raised before a caller builds a new template, so a rejected edit
 * leaves the published definition untouched.
 */
export function validateInterfaceTarget(
  template: PartTemplate,
  name: string,
  target: PartInterfaceTarget,
  manifests: readonly AssetManifest[],
): void {
  validateInterfaceName(name);
  if (!target || typeof target !== 'object' || Array.isArray(target)) {
    throw new TypeError(`Interface ${name} must be an object.`);
  }
  if ('componentId' in target) {
    if (typeof target.componentId !== 'string' || !target.componentId.trim()) {
      throw new TypeError(`Interface ${name} needs a non-empty componentId.`);
    }
    if (typeof target.interface !== 'string' || !target.interface.trim()) {
      throw new TypeError(`Interface ${name} needs a non-empty interface name.`);
    }
    const component = template.components?.find((item) => item.id === target.componentId);
    if (!component) throw new Error(`Interface ${name} points at unknown component ${target.componentId}.`);
    return;
  }
  if (typeof target.nodeId !== 'string' || !target.nodeId.trim()) {
    throw new TypeError(`Interface ${name} needs a non-empty nodeId.`);
  }
  if (typeof target.anchorId !== 'string' || !target.anchorId.trim()) {
    throw new TypeError(`Interface ${name} needs a non-empty anchorId.`);
  }
  const node = template.nodes.find((item) => item.id === target.nodeId);
  if (!node) throw new Error(`Interface ${name} points at unknown node ${target.nodeId}.`);
  // An anchor may only be bound when the asset is actually pinned by the
  // template. Otherwise a renamed asset would silently leave a dead interface.
  // An empty manifest set means an agent is authoring offline; publish-time
  // validation still checks the asset. A non-empty set must contain every asset
  // the template pins, otherwise a stale asset id would slip through unchecked.
  if (manifests.length === 0) return;
  const manifest = manifests.find((item) => item.assetId === node.assetId);
  if (!manifest) {
    throw new Error(`Interface ${name} references asset ${node.assetId}, which is not in the current catalog.`);
  }
  // A template node has its own id; the anchor belongs to the manifest node it
  // was instantiated from. Comparing against `target.nodeId` would reject every
  // interface on a renamed template root.
  const manifestNodeId = node.assetNodeId ?? node.id;
  if (!findAnchor(manifest, manifestNodeId, target.anchorId)) {
    throw new Error(`Interface ${name} points at anchor ${target.anchorId}, which asset ${node.assetId} does not declare.`);
  }
}

function cloneTarget(target: PartInterfaceTarget): PartInterfaceTarget {
  return 'componentId' in target
    ? { componentId: target.componentId, interface: target.interface }
    : { nodeId: target.nodeId, anchorId: target.anchorId };
}

/** Add or replace one interface. Returns a new template; inputs are untouched. */
export function setInterface(
  template: PartTemplate,
  name: string,
  target: PartInterfaceTarget,
  manifests: readonly AssetManifest[] = [],
): PartTemplate {
  validateInterfaceTarget(template, name, target, manifests);
  return {
    ...template,
    interfaces: { ...template.interfaces, [name]: cloneTarget(target) },
  };
}

/** Remove one interface. A missing name is a no-op, not an error. */
export function removeInterface(template: PartTemplate, name: string): PartTemplate {
  if (!(name in template.interfaces)) return template;
  const interfaces = { ...template.interfaces };
  delete interfaces[name];
  return { ...template, interfaces };
}

/** Rename without changing the target. Refuses to overwrite an existing name. */
export function renameInterface(
  template: PartTemplate,
  from: string,
  to: string,
  manifests: readonly AssetManifest[] = [],
): PartTemplate {
  validateInterfaceName(to);
  const target = template.interfaces[from];
  if (!target) throw new Error(`Interface ${from} does not exist.`);
  if (from === to) return template;
  if (to in template.interfaces) throw new Error(`Interface ${to} already exists.`);
  let next = setInterface(template, to, target, manifests);
  next = removeInterface(next, from);
  return next;
}

/** A template interface as seen on a concrete instance in the draft. */
export interface InstanceInterface {
  name: string;
  target: AnchorTarget;
}

/**
 * Resolve the declared interfaces of the instance that owns `nodeId`.
 *
 * The returned targets already point at expanded draft node ids, so the
 * inspector can hand them straight to `snapAnchor` / `connectPart`. A node that
 * is not part of a template instance has no declared interfaces and returns
 * an empty list — that is the ordinary assembly part case, not an error.
 */
export function instanceInterfaces(
  draft: AssemblyDraft,
  nodeId: string,
  catalog: Catalog,
  source: TemplateSource,
): InstanceInterface[] {
  const binding = draft.partBindings?.find((item) => item.nodeIds.includes(nodeId));
  if (!binding) return [];
  const template = source.require(binding.template.partId, binding.template.version);
  const resolved = resolvePart(template, {
    id: binding.instanceId,
    template: binding.template,
    pose: binding.pose,
    ...(binding.overrides ? { overrides: binding.overrides } : {}),
  }, catalog, source);
  return Object.entries(resolved.interfaces).map(([name, target]) => ({ name, target }));
}
