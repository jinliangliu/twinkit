/**
 * Anchors for a converted asset.
 *
 * The pipeline cannot see CAD mating faces: step2glb hands back a node tree,
 * transforms and triangles, not datum features. So it does the honest thing —
 * it derives the seven points a bounding box *can* justify (six face centres
 * plus the centre) and marks them `derived`. An operator can supply real
 * anchors instead; those win on a collision with the same id.
 *
 * Derived anchors are useful for box-like parts and wrong for castings. The
 * `derived` flag travels into the manifest and into Studio, so the difference
 * survives the whole way to the person clicking.
 */

const AXES = [
  { id: 'x_min', name: 'Left (-X)', axis: [-1, 0, 0], pick: (min, max) => [min[0], mid(min[1], max[1]), mid(min[2], max[2])] },
  { id: 'x_max', name: 'Right (+X)', axis: [1, 0, 0], pick: (min, max) => [max[0], mid(min[1], max[1]), mid(min[2], max[2])] },
  { id: 'y_min', name: 'Bottom (-Y)', axis: [0, -1, 0], pick: (min, max) => [mid(min[0], max[0]), min[1], mid(min[2], max[2])] },
  { id: 'y_max', name: 'Top (+Y)', axis: [0, 1, 0], pick: (min, max) => [mid(min[0], max[0]), max[1], mid(min[2], max[2])] },
  { id: 'z_min', name: 'Back (-Z)', axis: [0, 0, -1], pick: (min, max) => [mid(min[0], max[0]), mid(min[1], max[1]), min[2]] },
  { id: 'z_max', name: 'Front (+Z)', axis: [0, 0, 1], pick: (min, max) => [mid(min[0], max[0]), mid(min[1], max[1]), max[2]] },
];

const round = (value) => Number(value.toFixed(6));
const mid = (a, b) => round((a + b) / 2);

/** Six face centres plus the centre, all marked `derived`. */
export function deriveAnchors(bounds) {
  if (!bounds || !Array.isArray(bounds.min) || !Array.isArray(bounds.max)) return [];

  const anchors = AXES.map(({ id, name, axis, pick }) => ({
    id: `face_${id}`,
    name,
    kind: 'mount',
    position: pick(bounds.min, bounds.max).map(round),
    axis,
    derived: true,
  }));

  anchors.push({
    id: 'center',
    name: 'Centre',
    kind: 'center',
    position: [mid(bounds.min[0], bounds.max[0]), mid(bounds.min[1], bounds.max[1]), mid(bounds.min[2], bounds.max[2])],
    axis: [0, 1, 0],
    derived: true,
  });

  return anchors;
}

/**
 * Anchors for one manifest node, with ids scoped to that node. Positions come
 * from the node's own local bounds — the frame a draft node places the part in.
 */
export function deriveNodeAnchors(nodeId, name, bounds) {
  return deriveAnchors(bounds).map((anchor) => ({
    ...anchor,
    id: `${nodeId}/${anchor.id}`,
    nodeId,

  }));
}

/**
 * Anchors for every part in a manifest. Assembly nodes hold no geometry of
 * their own. Use the occurrence ID first, and a GLB name only for legacy assets.
 */
export function deriveAnchorsForNodes(nodeBounds, manifestNodes) {
  const anchors = [];
  for (const node of manifestNodes) {
    if (node.kind !== 'part') continue;
    const bounds = nodeBounds.get(node.id) ?? nodeBounds.get(node.name);
    if (!bounds) continue;
    anchors.push(...deriveNodeAnchors(node.id, node.name, bounds));
  }
  return anchors;
}

const VEC3 = (value) => Array.isArray(value) && value.length === 3 && value.every((item) => Number.isFinite(item));

/** Validate an authored anchor file before it reaches a manifest. */
export function normalizeAnchors(input, sourceName = 'anchors') {
  if (!Array.isArray(input)) {
    throw new Error(`${sourceName} must be a JSON array of anchors.`);
  }

  const seen = new Set();
  return input.map((anchor, index) => {
    const where = `${sourceName}[${index}]`;
    if (!anchor || typeof anchor !== 'object') throw new Error(`${where} must be an object.`);
    if (typeof anchor.id !== 'string' || anchor.id.length === 0) {
      throw new Error(`${where}.id must be a non-empty string.`);
    }
    if (typeof anchor.nodeId !== 'string' || anchor.nodeId.length === 0) {
      throw new Error(`${where}.nodeId must name the manifest node the anchor belongs to.`);
    }
    if (seen.has(anchor.id)) throw new Error(`${where}.id "${anchor.id}" is declared twice.`);
    seen.add(anchor.id);

    if (anchor.kind !== 'mount' && anchor.kind !== 'center') {
      throw new Error(`${where}.kind must be "mount" or "center".`);
    }
    if (!VEC3(anchor.position)) throw new Error(`${where}.position must be three finite numbers.`);
    if (!VEC3(anchor.axis)) throw new Error(`${where}.axis must be three finite numbers.`);
    if (Math.hypot(...anchor.axis) < 1e-6) throw new Error(`${where}.axis must not be zero.`);
    const socket = anchor.socket === undefined
      ? undefined
      : normalizeSocket(anchor.socket, `${where}.socket`);

    return {
      id: anchor.id,
      nodeId: anchor.nodeId,
      ...(typeof anchor.name === 'string' ? { name: anchor.name } : {}),
      kind: anchor.kind,
      position: anchor.position,
      axis: anchor.axis,
      ...(socket ? { socket } : {}),
      // Authored anchors are not derived, whatever the file says.
      derived: false,
    };
  });
}

function normalizeSocket(value, where) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${where} must be an object.`);
  }
  if (typeof value.radius !== 'number' || !Number.isFinite(value.radius) || value.radius <= 0) {
    throw new Error(`${where}.radius must be a positive finite number of metres.`);
  }
  if (value.role !== 'port' && value.role !== 'plug') {
    throw new Error(`${where}.role must be "port" or "plug".`);
  }
  if (value.depth !== undefined
    && (typeof value.depth !== 'number' || !Number.isFinite(value.depth) || value.depth <= 0)) {
    throw new Error(`${where}.depth must be a positive finite number of metres when present.`);
  }
  return {
    radius: value.radius,
    role: value.role,
    ...(value.depth !== undefined ? { depth: value.depth } : {}),
  };
}

/**
 * Authored anchors win over a derived one with the same id: an exporter that
 * knows where the mating face really is must be able to correct the guess.
 */
export function mergeAnchors(derived, authored) {
  const byId = new Map(derived.map((anchor) => [anchor.id, anchor]));
  for (const anchor of authored) byId.set(anchor.id, anchor);
  return [...byId.values()];
}
