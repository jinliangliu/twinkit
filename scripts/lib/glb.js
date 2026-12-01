/**
 * Minimal GLB inspection helpers.
 *
 * The pipeline only needs the JSON chunk: glTF stores per-accessor POSITION
 * min/max, so bounds can be computed without decoding Draco meshes. Keeping
 * this dependency-free means the asset sidecar is never blocked on a decoder.
 */

/** Read the JSON chunk of a binary glTF buffer. */
export function readGlbJson(buffer) {
  if (buffer.length < 20) throw new Error('Not a GLB file: buffer is too small.');
  if (buffer.toString('ascii', 0, 4) !== 'glTF') throw new Error('Not a GLB file: missing glTF magic.');
  const version = buffer.readUInt32LE(4);
  if (version !== 2) throw new Error(`Unsupported GLB version: ${version}. TwinKit expects glTF 2.0.`);

  const chunkLength = buffer.readUInt32LE(12);
  const chunkType = buffer.toString('ascii', 16, 20);
  if (chunkType !== 'JSON') throw new Error(`Expected a JSON chunk first, found "${chunkType}".`);
  return JSON.parse(buffer.toString('utf8', 20, 20 + chunkLength));
}

const identity = () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

/** Column-major 4x4 multiply: returns a * b. */
export function multiplyMat4(a, b) {
  const out = new Array(16);
  for (let column = 0; column < 4; column += 1) {
    for (let row = 0; row < 4; row += 1) {
      let sum = 0;
      for (let k = 0; k < 4; k += 1) sum += a[k * 4 + row] * b[column * 4 + k];
      out[column * 4 + row] = sum;
    }
  }
  return out;
}

/** Compose a glTF node's matrix or TRS into a column-major matrix. */
export function nodeMatrix(node) {
  if (Array.isArray(node.matrix) && node.matrix.length === 16) return [...node.matrix];

  const [x, y, z, w] = node.rotation ?? [0, 0, 0, 1];
  const [sx, sy, sz] = node.scale ?? [1, 1, 1];
  const [tx, ty, tz] = node.translation ?? [0, 0, 0];

  const x2 = x + x;
  const y2 = y + y;
  const z2 = z + z;
  const xx = x * x2;
  const xy = x * y2;
  const xz = x * z2;
  const yy = y * y2;
  const yz = y * z2;
  const zz = z * z2;
  const wx = w * x2;
  const wy = w * y2;
  const wz = w * z2;

  return [
    (1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0,
    (xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0,
    (xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0,
    tx, ty, tz, 1,
  ];
}

function transformPoint(matrix, point) {
  const [x, y, z] = point;
  return [
    matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12],
    matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13],
    matrix[2] * x + matrix[6] * y + matrix[10] * z + matrix[14],
  ];
}

/**
 * World-space bounds of every mesh in the default scene.
 * Returns undefined when the asset carries no POSITION accessor.
 */
export function computeGlbBounds(json) {
  const nodes = json.nodes ?? [];
  const accessors = json.accessors ?? [];
  const meshes = json.meshes ?? [];
  const scene = (json.scenes ?? [])[json.scene ?? 0] ?? { nodes: nodes.map((_, index) => index).slice(0, 1) };

  let min = [Infinity, Infinity, Infinity];
  let max = [-Infinity, -Infinity, -Infinity];
  let found = false;

  const includeBox = (accessor, world) => {
    if (!accessor?.min || !accessor?.max) return;
    const [ax, ay, az] = accessor.min;
    const [bx, by, bz] = accessor.max;
    const corners = [
      [ax, ay, az], [bx, ay, az], [ax, by, az], [ax, ay, bz],
      [bx, by, az], [bx, ay, bz], [ax, by, bz], [bx, by, bz],
    ];
    for (const corner of corners) {
      const [x, y, z] = transformPoint(world, corner);
      min = [Math.min(min[0], x), Math.min(min[1], y), Math.min(min[2], z)];
      max = [Math.max(max[0], x), Math.max(max[1], y), Math.max(max[2], z)];
      found = true;
    }
  };

  const walk = (index, parentMatrix) => {
    const node = nodes[index];
    if (!node) return;
    const world = multiplyMat4(parentMatrix, nodeMatrix(node));
    if (Number.isInteger(node.mesh)) {
      for (const primitive of meshes[node.mesh]?.primitives ?? []) {
        const positionIndex = primitive.attributes?.POSITION;
        if (Number.isInteger(positionIndex)) includeBox(accessors[positionIndex], world);
      }
    }
    for (const child of node.children ?? []) walk(child, world);
  };

  for (const root of scene.nodes ?? []) walk(root, identity());

  return found ? { min, max } : undefined;
}

/**
 * Triangle count measured from the GLB, not from the source STEP.
 *
 * `inspect` counts triangles at its own tessellation quality; `build` uses the
 * preset's deflection, so the two numbers can differ. A budget check has to read
 * the mesh that will actually be drawn.
 */
export function countGlbTriangles(json) {
  const accessors = json.accessors ?? [];
  let triangles = 0;

  for (const mesh of json.meshes ?? []) {
    for (const primitive of mesh.primitives ?? []) {
      const mode = primitive.mode ?? 4;
      const source = Number.isInteger(primitive.indices)
        ? accessors[primitive.indices]
        : accessors[primitive.attributes?.POSITION];
      const count = source?.count;
      if (!Number.isFinite(count)) continue;

      if (mode === 4) triangles += Math.floor(count / 3);
      else if (mode === 5 || mode === 6) triangles += Math.max(0, count - 2);
    }
  }

  return triangles;
}

/** Rounded bounds, so manifests do not churn on float noise. */
export function roundBounds(bounds, digits = 4) {
  if (!bounds) return undefined;
  const round = (value) => Number(value.toFixed(digits));
  return { min: bounds.min.map(round), max: bounds.max.map(round) };
}

/** Centre of one box, rounded like the rest of the sidecar. */
export function centerOfBounds(bounds, digits = 6) {
  if (!bounds) return undefined;
  const round = (value) => {
    const rounded = Number(value.toFixed(digits));
    // `-0` is noise in a diff and in a JSON file.
    return Object.is(rounded, -0) ? 0 : rounded;
  };
  return [0, 1, 2].map((axis) => round(((bounds.min[axis] ?? 0) + (bounds.max[axis] ?? 0)) / 2));
}

/**
 * Bounds of every glTF node's **own** mesh, in its local frame. STEP exports
 * carry occurrence IDs; older assets fall back to names or `node_<index>`.
 *
 * Local, not world: a draft node re-roots the part at its own origin (the
 * viewport zeroes the source matrix), so an anchor has to be expressed in the
 * same frame the draft places. Children are separate manifest nodes and are not
 * folded in — a bracket is not made bigger by the bolt that sits on it.
 */
export function computeNodeBounds(json) {
  const nodes = json.nodes ?? [];
  const accessors = json.accessors ?? [];
  const meshes = json.meshes ?? [];
  const result = new Map();

  for (const [index, node] of nodes.entries()) {
    if (!Number.isInteger(node.mesh)) continue;

    let min = [Infinity, Infinity, Infinity];
    let max = [-Infinity, -Infinity, -Infinity];
    let found = false;

    for (const primitive of meshes[node.mesh]?.primitives ?? []) {
      const accessor = accessors[primitive.attributes?.POSITION];
      if (!accessor?.min || !accessor?.max) continue;
      for (let axis = 0; axis < 3; axis += 1) {
        min[axis] = Math.min(min[axis], accessor.min[axis]);
        max[axis] = Math.max(max[axis], accessor.max[axis]);
      }
      found = true;
    }

    if (!found) continue;
    const id = node.extras?.step2glb_occurrence_id;
    const key = typeof id === 'string' && id !== '' ? id : (node.name ?? `node_${index}`);
    if (!result.has(key)) result.set(key, { min, max });
  }

  return result;
}
