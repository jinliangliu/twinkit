/**
 * Design-time assembly draft.
 *
 * The protocol document (`Assembly_Definition.json`) is the thing that ships;
 * an editor cannot work on it directly, because a UI needs one joint per node,
 * an optional parent, and transforms it can rewrite on every keystroke. This
 * module is the editable shape plus the operations that keep it honest:
 *
 * - **Reparenting preserves world placement.** Moving a node in the tree moves
 *   it in the tree, not across the scene. The math is derived from the authored
 *   rotations, so a child of a rotated parent lands where it visually was.
 * - **Deleting a node keeps its children.** They are adopted by the grandparent
 *   at their existing world pose, so a mis-click cannot silently rearrange an
 *   assembly.
 * - **Nothing here renders, validates against the network, or commands
 *   equipment.** `publish.ts` turns a draft into a validated document.
 */
import {
  axisAngleToQuaternion,
  checkSite,
  composeLocalMatrix,
  conjugateQuaternion,
  findAssetNode,
  multiplyQuaternion,
  normalizeAxis,
  quaternionToAxisAngle,
  rotateVectorByQuaternion,
} from '@twinkit/core';
import type { AssemblyDefinition, Constraint, ConstraintType, MotionClip, Quat, Site, Vec3 } from '@twinkit/protocol';

import type { CatalogEntry, CatalogPart } from './catalog.js';

export type ConstraintKind = ConstraintType;

/** One editable node. Mirrors `AssemblyNode`, but flattens the joint. */
export interface DraftNode {
  id: string;
  assetId: string;
  /** Part inside the asset document. Omitted only for single-part assets. */
  assetNodeId?: string;
  parentId?: string;
  position: Vec3;
  rotation: Quat;
  constraint: ConstraintKind;
  axis: Vec3;
  /**
   * Rotation centre for a revolute joint, in the part's own geometry frame.
   * Absent means "about the node origin", which is the machine base for a baked
   * STEP export — the joint would swing the part across the whole skid.
   */
  pivot?: Vec3;
  limits?: [number, number];
  dataBinding?: string;
}

export interface AssemblyDraft {
  assemblyId: string;
  version: string;
  nodes: DraftNode[];
  /**
   * Where the assembly stands, once someone has surveyed it. Absent for a model
   * that is still on the workbench: every document authored before the plant
   * was located has no site, and none of them becomes invalid because this
   * field exists.
   */
  site?: Site;
  /**
   * Preset action sequence. Absent for a static assembly; the editor creates it
   * on the first keyframe so an empty document never claims to be animated.
   */
  motion?: MotionClip;
}

export interface Pose {
  position: Vec3;
  rotation: Quat;
}

const IDENTITY_ROTATION: Quat = [0, 0, 0, 1];
const DEFAULT_AXIS: Vec3 = [0, 1, 0];

/** Six decimals is below any real tolerance and keeps exported JSON readable. */
const PRECISION = 6;

export function roundNumber(value: number): number {
  const factor = 10 ** PRECISION;
  const rounded = Math.round(value * factor) / factor;
  // `-0` is noise in a diff and in a JSON file.
  return Object.is(rounded, -0) ? 0 : rounded;
}

function roundVec(vector: Vec3): Vec3 {
  return [roundNumber(vector[0]), roundNumber(vector[1]), roundNumber(vector[2])];
}

function roundQuat(quaternion: Quat): Quat {
  return [
    roundNumber(quaternion[0]),
    roundNumber(quaternion[1]),
    roundNumber(quaternion[2]),
    roundNumber(quaternion[3]),
  ];
}

function asQuat(value: readonly number[] | undefined, fallback: Quat): Quat {
  if (!value || value.length < 4) return [...fallback] as Quat;
  const [x, y, z, w] = value;
  return [
    Number.isFinite(x) ? (x as number) : fallback[0],
    Number.isFinite(y) ? (y as number) : fallback[1],
    Number.isFinite(z) ? (z as number) : fallback[2],
    Number.isFinite(w) ? (w as number) : fallback[3],
  ];
}

/** `normalizeAxis` throws on a zero vector; a draft must never fail to open. */
function safeAxis(value: readonly number[] | undefined): Vec3 {
  try {
    return normalizeAxis(asVec3(value, DEFAULT_AXIS));
  } catch {
    return [...DEFAULT_AXIS] as Vec3;
  }
}

function asVec3(value: readonly number[] | undefined, fallback: Vec3): Vec3 {
  if (!value || value.length < 3) return [...fallback] as Vec3;
  return [
    Number.isFinite(value[0]) ? (value[0] as number) : fallback[0],
    Number.isFinite(value[1]) ? (value[1] as number) : fallback[1],
    Number.isFinite(value[2]) ? (value[2] as number) : fallback[2],
  ];
}

export function createDraft(init: { assemblyId: string; version?: string } = { assemblyId: 'untitled_assembly' }): AssemblyDraft {
  return {
    assemblyId: init.assemblyId,
    version: init.version ?? '0.1.0',
    nodes: [],
  };
}

export function nodeById(draft: AssemblyDraft, nodeId: string): DraftNode | undefined {
  return draft.nodes.find((node) => node.id === nodeId);
}

export function requireNode(draft: AssemblyDraft, nodeId: string): DraftNode {
  const node = nodeById(draft, nodeId);
  if (!node) throw new Error(`Unknown draft node "${nodeId}".`);
  return node;
}

/** Direct children, in declaration order. */
export function childrenOf(draft: AssemblyDraft, parentId: string | undefined): DraftNode[] {
  return draft.nodes.filter((node) => node.parentId === parentId);
}

/** Root-to-node chain. Throws on an unknown id or a parent cycle. */
export function ancestorChain(draft: AssemblyDraft, nodeId: string): DraftNode[] {
  const chain: DraftNode[] = [];
  const seen = new Set<string>();
  let current: DraftNode | undefined = requireNode(draft, nodeId);
  while (current) {
    if (seen.has(current.id)) {
      throw new Error(`Draft contains a parent cycle at "${current.id}".`);
    }
    seen.add(current.id);
    chain.unshift(current);
    current = current.parentId ? requireNode(draft, current.parentId) : undefined;
  }
  return chain;
}

export function isDescendant(draft: AssemblyDraft, candidateId: string, ofId: string): boolean {
  let current: DraftNode | undefined = nodeById(draft, candidateId);
  const seen = new Set<string>();
  while (current?.parentId) {
    if (seen.has(current.id)) return false;
    seen.add(current.id);
    if (current.parentId === ofId) return true;
    current = nodeById(draft, current.parentId);
  }
  return false;
}

/** World pose derived from the authored transforms, root first. */
export function worldPose(draft: AssemblyDraft, nodeId: string): Pose {
  let position: Vec3 = [0, 0, 0];
  let rotation: Quat = [...IDENTITY_ROTATION] as Quat;
  for (const node of ancestorChain(draft, nodeId)) {
    const offset = rotateVectorByQuaternion(rotation, node.position);
    position = [position[0] + offset[0], position[1] + offset[1], position[2] + offset[2]];
    rotation = multiplyQuaternion(rotation, node.rotation);
  }
  return { position: roundVec(position), rotation: roundQuat(rotation) };
}

/** Column-major world matrix, ready to hand to a renderer. */
export function worldMatrix(draft: AssemblyDraft, nodeId: string): number[] {
  const pose = worldPose(draft, nodeId);
  return composeLocalMatrix(pose.position, pose.rotation);
}

/** Rewrite a node's local transform so its world pose becomes `pose`. */
function placeAtWorld(draft: AssemblyDraft, nodeId: string, pose: Pose): void {
  const node = requireNode(draft, nodeId);
  const parent = node.parentId ? worldPose(draft, node.parentId) : { position: [0, 0, 0] as Vec3, rotation: IDENTITY_ROTATION };
  const inverseParent = conjugateQuaternion(parent.rotation);
  const offset: Vec3 = [
    pose.position[0] - parent.position[0],
    pose.position[1] - parent.position[1],
    pose.position[2] - parent.position[2],
  ];
  node.position = roundVec(rotateVectorByQuaternion(inverseParent, offset));
  node.rotation = roundQuat(multiplyQuaternion(inverseParent, pose.rotation));
}

/** Lowercase, ASCII-safe fragment. CAD labels are not ids: `DN80 VANA FLANܭ2` breaks selectors. */
function slugOf(value: string): string {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return /^[a-z]/.test(slug) ? slug : `n_${slug || 'node'}`;
}

/** Make `base` unique inside the draft, e.g. `valve_body_01-2`. */
export function uniqueNodeId(draft: AssemblyDraft, base: string): string {
  const safe = slugOf(base);
  if (!draft.nodes.some((node) => node.id === safe)) return safe;
  let suffix = 2;
  while (draft.nodes.some((node) => node.id === `${safe}-${suffix}`)) suffix += 1;
  return `${safe}-${suffix}`;
}

/**
 * `occ_8d530e54038e…` → `8d530e54`.
 *
 * Enough to tell two `DN50 FLAN` apart in a tree, short enough to read, and
 * stable across imports because it is the identity, not a sequence number.
 */
export function occurrenceCode(assetNodeId: string): string {
  return assetNodeId
    .replace(/^occ_/i, '')
    .replace(/[^a-z0-9]/gi, '')
    .toLowerCase()
    .slice(0, 8);
}

/** `unnamed` is what a CAD export writes when it has no name to write. */
function isUninformativeLabel(label: string): boolean {
  const text = label.trim().toLowerCase();
  return text === '' || text === 'unnamed' || text.startsWith('unnamed ') || text.startsWith('unnamed_');
}

function partLabel(part: CatalogPart): string {
  return part.name ?? part.id;
}

/**
 * What to call a part in the UI.
 *
 * A STEP root is often named `unnamed`, which makes the first row of a 95-node
 * tree the least informative one. For an unnamed root, the asset's own name is
 * the honest label: it is what the catalog card, the manifest and the operator
 * all call it. Every other part keeps its CAD label and is disambiguated by the
 * occurrence code instead.
 */
export function partDisplayName(entry: CatalogEntry, part: CatalogPart): string {
  const label = partLabel(part);
  if (part.id === entry.manifest.rootId && isUninformativeLabel(label)) {
    const named = entry.displayName?.trim();
    // An all-CJK display name slugs to nothing; the asset id is at least
    // typeable, and this only happens for a nameless root.
    if (named && /[a-z0-9]/i.test(named)) return named;
    return entry.assetId;
  }
  return label;
}

/**
 * Instantiate one part of a catalog asset into the draft.
 *
 * The part's authored offset becomes the node's local position, so a freshly
 * added part lands exactly where the source CAD put it relative to its parent.
 */
export function addAssetInstance(
  draft: AssemblyDraft,
  entry: CatalogEntry,
  options: { partId?: string; parentId?: string; constraint?: ConstraintKind } = {},
): DraftNode {
  const parts = entry.parts;
  if (parts.length === 0) throw new Error(`Asset "${entry.assetId}" has no parts to instantiate.`);

  let part: CatalogPart | undefined;
  if (options.partId) {
    const match = findAssetNode(entry.manifest, options.partId);
    part = match && parts.find((item) => item.id === match.id);
    if (!part) throw new Error(`Asset "${entry.assetId}" has no part "${options.partId}".`);
  } else {
    part = parts.find((item) => item.meshIndex !== null) ?? parts[0];
  }
  if (!part) throw new Error(`Asset "${entry.assetId}" has no parts to instantiate.`);

  if (options.parentId) requireNode(draft, options.parentId);

  // Bind by occurrence, label by name — and only fall back to the occurrence
  // code when the label cannot carry the disambiguation. A CAD export repeats
  // names (`DN50 FLAN` ×7 here) and writes `unnamed` when it has none, so a
  // label is not an identity. Counting inside the asset, not the draft, keeps
  // ids independent of import order: deleting a part and adding it back must
  // never renumber the rest, which would silently retarget motion tracks.
  const assetNodeId = part.id;
  const label = partDisplayName(entry, part);
  const labelCounts = new Map<string, number>();
  for (const item of parts) {
    const key = slugOf(partDisplayName(entry, item));
    labelCounts.set(key, (labelCounts.get(key) ?? 0) + 1);
  }
  const ambiguous = (labelCounts.get(slugOf(label)) ?? 0) > 1 || isUninformativeLabel(label);
  const base = ambiguous ? `${label}_${occurrenceCode(assetNodeId)}` : label;

  const node: DraftNode = {
    id: uniqueNodeId(draft, base),
    assetId: entry.assetId,
    assetNodeId,
    ...(options.parentId ? { parentId: options.parentId } : {}),
    position: roundVec(asVec3(part.offset, [0, 0, 0])),
    rotation: [...IDENTITY_ROTATION] as Quat,
    constraint: options.constraint ?? 'fixed',
    axis: [...DEFAULT_AXIS] as Vec3,
    // Seeded from the asset, so the first revolute joint a designer makes
    // turns the part in place instead of orbiting the machine.
    ...(part.pivot ? { pivot: roundVec(part.pivot) } : {}),
  };

  // An asset with a single part needs no `assetNodeId`; keeping it out of the
  // definition is what `resolveAssets` expects for whole-document references.
  const singlePart = parts.length === 1;
  if (singlePart) delete node.assetNodeId;

  draft.nodes.push(node);
  return node;
}

/**
 * Remove a node and adopt its children at the grandparent, keeping every
 * surviving part exactly where the operator sees it.
 */
export function removeNode(draft: AssemblyDraft, nodeId: string): { removed: DraftNode; adopted: string[] } {
  const node = requireNode(draft, nodeId);
  const children = childrenOf(draft, nodeId);
  const worldPoses = new Map(children.map((child) => [child.id, worldPose(draft, child.id)]));

  draft.nodes = draft.nodes.filter((item) => item.id !== nodeId);
  // A clip that still drives a removed node would fail protocol validation on
  // publish. The node is gone; its track goes with it.
  if (draft.motion) {
    draft.motion.tracks = draft.motion.tracks.filter((track) => track.nodeId !== nodeId);
  }

  for (const child of children) {
    if (node.parentId) child.parentId = node.parentId;
    else delete child.parentId;
    const pose = worldPoses.get(child.id);
    if (pose) placeAtWorld(draft, child.id, pose);
  }

  return { removed: node, adopted: children.map((child) => child.id) };
}

/**
 * Remove every node, and keep the document.
 *
 * `removeNode` is the wrong tool for this: it adopts children at the
 * grandparent — which is what makes deleting a valve leave its flanges where
 * they were — so deleting the root of an imported assembly flattens it into
 * five hundred rows instead of emptying it. Clearing is a document-level
 * operation: every node, every track that drives one, and one undo step rather
 * than five hundred.
 *
 * The assembly id, the version and the clip itself stay. They describe the
 * document, not the parts that just left it, and `toDefinition` already drops a
 * clip whose tracks are all gone.
 */
export function clearNodes(draft: AssemblyDraft): number {
  const removed = draft.nodes.length;
  if (removed === 0) return 0;
  draft.nodes = [];
  if (draft.motion) draft.motion.tracks = [];
  return removed;
}

/**
 * Turn an operator-typed name into a contract id, or explain why it cannot be one.
 *
 * `slugOf` is deliberately forgiving because it runs on CAD labels nobody chose,
 * and a silently mangled label is the only option there. A rename is different:
 * the operator typed a name and expects to find it back. Quietly slugging `球阀`
 * to `n_node` would hand back an id they cannot search for, so anything that has
 * to be discarded is reported instead.
 */
export function nodeIdFromName(value: string): string {
  const typed = value.trim();
  if (!typed) throw new Error('A node name cannot be empty.');
  const dropped = typed.replace(/[A-Za-z0-9_\s-]/g, '');
  if (dropped) {
    // Short on purpose: this line renders under the field, in a 240 px panel.
    throw new Error(`"${dropped}" is not allowed — ASCII letters, digits, spaces and underscores only.`);
  }
  const slug = typed.toLowerCase().replace(/[\s-]+/g, '_').replace(/^_+|_+$/g, '');
  if (!slug) throw new Error('A node name needs at least one letter or digit.');
  if (!/^[a-z]/.test(slug)) throw new Error('A node id must start with a letter.');
  return slug;
}

/**
 * Rename a node, keeping every reference in step.
 *
 * The id is the contract's only handle on a node: parent links, the action
 * sequence's tracks, signal bindings and the selection all point at it, so a
 * rename is a document-wide edit rather than a label change. A half-applied one
 * would leave a track driving a node that no longer exists — valid JSON that
 * silently stops moving on site. `assetNodeId` is left alone on purpose: it is
 * the occurrence in the CAD asset, and the way back to the source part.
 */
export function renameNode(draft: AssemblyDraft, nodeId: string, next: string): DraftNode {
  const node = requireNode(draft, nodeId);
  const id = nodeIdFromName(next);
  if (id === node.id) return node;
  const taken = draft.nodes.find((item) => item.id === id);
  if (taken) {
    // Adding a part may append `-2` without asking; a rename may not. The
    // operator chose this word, and `valve-2` is not what they typed — so offer
    // the free name instead of taking it. The suffix is `_2` rather than
    // `uniqueNodeId`'s `-2` because a rename normalises `-` to `_`; suggesting a
    // name that would come back changed is a worse answer than no suggestion.
    let suffix = 2;
    while (draft.nodes.some((item) => item.id === `${id}_${suffix}`)) suffix += 1;
    throw new Error(`"${id}" is already used by another node. Try "${id}_${suffix}".`);
  }

  node.id = id;
  for (const child of draft.nodes) {
    if (child.parentId === nodeId) child.parentId = id;
  }
  for (const track of draft.motion?.tracks ?? []) {
    if (track.nodeId === nodeId) track.nodeId = id;
  }
  return node;
}

/** Reparent a node without moving it in the world. */
export function moveNode(draft: AssemblyDraft, nodeId: string, parentId: string | undefined): DraftNode {
  const node = requireNode(draft, nodeId);
  if (parentId === node.id) throw new Error('A node cannot be its own parent.');
  if (parentId) {
    requireNode(draft, parentId);
    if (isDescendant(draft, parentId, nodeId)) {
      throw new Error(`Cannot parent "${nodeId}" under its own descendant "${parentId}".`);
    }
  }

  const pose = worldPose(draft, nodeId);
  if (parentId) node.parentId = parentId;
  else delete node.parentId;
  placeAtWorld(draft, nodeId, pose);
  return node;
}

export function setPosition(draft: AssemblyDraft, nodeId: string, position: Vec3): DraftNode {
  const node = requireNode(draft, nodeId);
  node.position = roundVec(asVec3(position, node.position));
  return node;
}

/**
 * Place the assembly on the Earth, or take it back off the map.
 *
 * A value outside the planet is refused rather than clamped. Clamping 91° to
 * 90° would put the plant on the pole, which reads as a successful edit and is
 * a continent away from where the operator meant to put it.
 *
 * The numbers are stored as typed. The rest of the draft rounds to six decimals
 * to keep exported JSON readable, but six decimals of latitude is 11 cm — an
 * order of magnitude coarser than a survey, and this is the one field where the
 * value *is* the measurement rather than a design intent.
 */
export function setSite(draft: AssemblyDraft, site: Site | undefined): AssemblyDraft {
  if (!site) {
    delete draft.site;
    return draft;
  }
  const problem = checkSite(site)[0];
  if (problem) throw new Error(problem.message);
  draft.site = {
    latitude: site.latitude,
    longitude: site.longitude,
    height: site.height,
    heading: site.heading,
  };
  return draft;
}

/** Apply an absolute authored rotation as axis + degrees. */
export function setRotation(draft: AssemblyDraft, nodeId: string, axis: Vec3, degrees: number): DraftNode {
  const node = requireNode(draft, nodeId);
  if (!Number.isFinite(degrees)) throw new TypeError('Rotation must be a finite number of degrees.');
  const unit = normalizeAxis(asVec3(axis, DEFAULT_AXIS));
  node.rotation = roundQuat(degrees === 0 ? [...IDENTITY_ROTATION] as Quat : axisAngleToQuaternion(unit, degrees));
  return node;
}

/** Current authored rotation as axis + degrees, for the inspector. */
export function authoredAxisAngle(draft: AssemblyDraft, nodeId: string): { axis: Vec3; degrees: number } {
  const node = requireNode(draft, nodeId);
  const result = quaternionToAxisAngle(node.rotation);
  return { axis: roundVec(result.axis), degrees: roundNumber(result.degrees) };
}

export function setConstraint(
  draft: AssemblyDraft,
  nodeId: string,
  patch: Partial<Pick<DraftNode, 'constraint' | 'axis' | 'limits' | 'pivot' | 'dataBinding'>>,
): DraftNode {
  const node = requireNode(draft, nodeId);
  const previousType = node.constraint;

  if (patch.constraint) node.constraint = patch.constraint;
  if (patch.axis) node.axis = normalizeAxis(asVec3(patch.axis, node.axis));

  if ('pivot' in patch) {
    if (patch.pivot) {
      const [x, y, z] = patch.pivot;
      if (![x, y, z].every((value) => Number.isFinite(value))) {
        throw new TypeError('Pivot must be three finite numbers.');
      }
      const rounded = roundVec([x, y, z]);
      // The origin is the default; writing three zeros into every published
      // document would add noise to a diff and say nothing.
      if (rounded[0] !== 0 || rounded[1] !== 0 || rounded[2] !== 0) node.pivot = rounded;
      else delete node.pivot;
    } else {
      delete node.pivot;
    }
  }

  if ('limits' in patch) {
    if (patch.limits) {
      const [min, max] = patch.limits;
      if (!Number.isFinite(min) || !Number.isFinite(max)) {
        throw new TypeError('Joint limits must be finite numbers.');
      }
      if (min > max) throw new RangeError('Joint limit min must not exceed max.');
      node.limits = [roundNumber(min), roundNumber(max)];
    } else {
      delete node.limits;
    }
  }

  if ('dataBinding' in patch) {
    const binding = patch.dataBinding?.trim();
    if (binding) node.dataBinding = binding;
    else delete node.dataBinding;
  }

  // A fixed joint has no travel and no telemetry to follow: keeping either
  // would publish a document that claims a movable joint that never moves.
  if (node.constraint === 'fixed') {
    delete node.limits;
    delete node.dataBinding;
  }
  if (node.constraint === 'prismatic' && !node.limits) {
    node.limits = [0, 0.1];
  }

  // Degrees and metres are not interchangeable: carrying the angular range
  // [0, 90] into a prismatic joint would read as ninety metres of travel. When
  // the unit system changes, start from that joint type's default range unless
  // the caller supplied one in the same patch.
  if (
    patch.constraint &&
    patch.constraint !== previousType &&
    patch.constraint !== 'fixed' &&
    !('limits' in patch)
  ) {
    node.limits = node.constraint === 'prismatic' ? [0, 0.1] : [0, 90];
  }

  return node;
}

/**
 * Copy a clip key by key. Published documents must not share arrays with a
 * draft that keeps mutating: an undo after export would otherwise rewrite the
 * document the caller already received.
 */
function cloneClip(clip: MotionClip): MotionClip {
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

export function toDefinition(draft: AssemblyDraft): AssemblyDefinition {
  return {
    assemblyId: draft.assemblyId,
    version: draft.version,
    nodes: draft.nodes.map((node) => {
      const constraint: Constraint = {
        type: node.constraint,
        axis: [...node.axis] as Vec3,
        // Whatever the draft holds is published: silently dropping a binding
        // because the joint type changed would lose an operator's work.
        ...(node.pivot ? { pivot: [...node.pivot] as Vec3 } : {}),
        ...(node.limits ? { limits: [...node.limits] as [number, number] } : {}),
        ...(node.dataBinding ? { dataBinding: node.dataBinding } : {}),
      };
      return {
        id: node.id,
        assetId: node.assetId,
        ...(node.assetNodeId ? { assetNodeId: node.assetNodeId } : {}),
        ...(node.parentId ? { parentId: node.parentId } : {}),
        transform: {
          position: roundVec(node.position),
          rotation: roundQuat(node.rotation),
        },
        constraints: [constraint],
      };
    }),
    // A clip without keys is a draft intention, not a published action. Emitting
    // it would give every viewer a timeline that can only move nothing.
    ...(draft.motion?.tracks.some((track) => track.keys.length > 0)
      ? { motion: cloneClip(draft.motion) }
      : {}),
    ...(draft.site ? { site: { ...draft.site } } : {}),
  };
}

/** Open an existing document for editing. */
export function fromDefinition(definition: AssemblyDefinition): AssemblyDraft {
  return {
    assemblyId: definition.assemblyId,
    version: definition.version,
    ...(definition.site ? { site: { ...definition.site } } : {}),
    ...(definition.motion ? { motion: cloneClip(definition.motion) } : {}),
    nodes: definition.nodes.map((node) => {
      const constraint = node.constraints?.find((item) => item.type !== 'fixed') ?? node.constraints?.[0];
      return {
        id: node.id,
        assetId: node.assetId,
        ...(node.assetNodeId ? { assetNodeId: node.assetNodeId } : {}),
        ...(node.parentId ? { parentId: node.parentId } : {}),
        position: roundVec(asVec3(node.transform.position, [0, 0, 0])),
        rotation: roundQuat(asQuat(node.transform.rotation, IDENTITY_ROTATION)),
        constraint: constraint?.type ?? 'fixed',
        axis: safeAxis(constraint?.axis),
        ...(constraint?.pivot ? { pivot: roundVec(asVec3(constraint.pivot, [0, 0, 0])) } : {}),
        ...(constraint?.limits ? { limits: [...constraint.limits] as [number, number] } : {}),
        ...(constraint?.dataBinding ? { dataBinding: constraint.dataBinding } : {}),
      };
    }),
  };
}

export interface DraftStats {
  nodes: number;
  joints: number;
  bindings: number;
  signals: string[];
}

export function draftStats(draft: AssemblyDraft): DraftStats {
  const signals = [...new Set(draft.nodes.map((node) => node.dataBinding).filter((value): value is string => Boolean(value)))];
  return {
    nodes: draft.nodes.length,
    joints: draft.nodes.filter((node) => node.constraint !== 'fixed').length,
    bindings: draft.nodes.filter((node) => Boolean(node.dataBinding)).length,
    signals,
  };
}
