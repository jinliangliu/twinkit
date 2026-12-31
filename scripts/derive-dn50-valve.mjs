#!/usr/bin/env node
/**
 * Derive an articulable DN50 butterfly-valve asset from the skid that carries it.
 *
 * The skid models its DN50 butterfly valve (`V-DN50 - 2''''`, one STEP part) as
 * one fused mesh: body, both end flanges, tie rods, stem plate and the lever
 * share a single connected triangle set. A revolute constraint bound to that
 * part therefore turns the whole valve about its bounding-box centre — the
 * body spins inside the pipe run while the lever barely moves relative to it.
 *
 * A lever-operated butterfly valve only turns its lever and stem; the body
 * stays bolted between the flanges. This script splits the fused mesh on the
 * geometry into a fixed body and the rotating lever assembly, and writes a
 * two-part asset:
 *
 *   assets/dn50-butterfly-valve/model.glb
 *   assets/dn50-butterfly-valve/asset.manifest.json
 *
 * The lever rotates about the vertical stem axis measured from the valve:
 * x = 0.3562 m, z = 2.8127 m (the pipe centre line), which is the pivot a
 * revolute constraint on the lever node should carry. Travel is a quarter
 * turn, 0-90°.
 *
 *   node scripts/derive-dn50-valve.mjs           write the derived asset
 *   node scripts/derive-dn50-valve.mjs --check   report drift, exit 1
 *
 * The split drops no triangle and gives each one to exactly one side; vertex
 * positions and normals are carried over as decoded, the material is copied
 * from the source primitive, and the three expected triangle counts below
 * turn a reshaped source mesh into a failed run instead of a silent misfit.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Document, NodeIO } from '@gltf-transform/core';
import { compressGLB } from 'step2glb';

import {
  centerOfBounds,
  computeGlbBounds,
  computeNodeBounds,
  countGlbTriangles,
  readGlbJson,
  roundBounds,
} from './lib/glb.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');

export const SOURCE_DIR = 'assets/pressure-regulation-skid-montajassem1';
export const OUT_DIR = 'assets/dn50-butterfly-valve';
export const ASSET_ID = 'lib_dn50_butterfly_valve_v1';

/** Occurrence id of `V-DN50 - 2''''` inside the skid manifest. */
const SOURCE_NODE_ID = 'occ_f7296828b56b069c3ed5e19af89994ac';

/** Counts measured on the source valve; a different mesh means re-measure the split. */
export const EXPECTED_TRIANGLES = Object.freeze({ source: 3184, body: 2922, lever: 262 });

/**
 * Vertical stem axis in the valve's own frame (x, z); Y is the axis direction.
 * Measured from the stem collar, the square stem plate and the stem nut, all
 * centred on the pipe centre line.
 */
export const STEM_AXIS = Object.freeze({ x: 0.3562, z: 2.8127 });

/**
 * Lever geometry, in metres, as modelled:
 * - the lever is a bent 15 mm strip in z ∈ [2.8052, 2.8202]; it starts at
 *   x = 0.3804 and reaches the grip tip at x = 0.5135. Nothing else of the
 *   valve lies in that z band beyond x = 0.3765 (the stem plate ends at
 *   0.3756), so the strip is the handle and its trigger hook;
 * - the stem nut + stud + the faces bridging the hook to the nut sit on the
 *   stem plate (its top face is y = 0.8096) within 30 mm of the stem axis.
 */
const LEVER_STRIP = Object.freeze({ zMin: 2.8045, zMax: 2.8208, xMin: 0.3765 });
const STEM_TOP = Object.freeze({ radius: 0.03, yMin: 0.80955, yAbovePlate: 0.80965 });

export const NODES = Object.freeze({
  root: 'dn50_valve',
  body: 'dn50_valve_body',
  lever: 'dn50_valve_lever',
});

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

let decoderModule;
function dracoDecoder() {
  // step2glb ships the Draco codec, so resolve it from there: the repository
  // does not depend on draco3d directly.
  if (!decoderModule) {
    decoderModule = (async () => {
      const require = createRequire(import.meta.url);
      const fromStep2glb = createRequire(require.resolve('step2glb'));
      const draco3d = fromStep2glb('draco3d');
      return draco3d.createDecoderModule({});
    })();
  }
  return decoderModule;
}

/** Decode one Draco-compressed primitive to plain arrays. */
export async function decodePrimitive(glb, meshIndex) {
  const json = readGlbJson(glb);
  const mesh = json.meshes?.[meshIndex];
  if (!mesh) throw new Error(`No mesh ${meshIndex} in the source GLB.`);
  if (mesh.primitives.length !== 1) throw new Error(`Mesh ${meshIndex} has ${mesh.primitives.length} primitives; expected one.`);
  const primitive = mesh.primitives[0];
  const compression = primitive.extensions?.KHR_draco_mesh_compression;
  if (!compression) throw new Error(`Mesh ${meshIndex} is not Draco-compressed.`);

  const jsonChunkLength = glb.readUInt32LE(12);
  const binStart = 20 + jsonChunkLength + 8;
  const view = json.bufferViews[compression.bufferView];
  const start = binStart + (view.byteOffset ?? 0);
  const bitstream = new Int8Array(glb.subarray(start, start + view.byteLength));

  const module = await dracoDecoder();
  const decoder = new module.Decoder();
  const buffer = new module.DecoderBuffer();
  buffer.Init(bitstream, bitstream.byteLength);
  const dracoMesh = new module.Mesh();
  const status = decoder.DecodeBufferToMesh(buffer, dracoMesh);
  if (!status.ok()) throw new Error(`Draco decode failed: ${status.error_msg()}`);

  try {
    const points = dracoMesh.num_points();
    const triangles = dracoMesh.num_faces();
    const readAttribute = (uniqueId) => {
      const attribute = decoder.GetAttributeByUniqueId(dracoMesh, uniqueId);
      if (attribute.ptr === 0) throw new Error(`Draco attribute ${uniqueId} is missing.`);
      const values = new module.DracoFloat32Array();
      decoder.GetAttributeFloatForAllPoints(dracoMesh, attribute, values);
      const out = new Float32Array(points * 3);
      for (let index = 0; index < out.length; index += 1) out[index] = values.GetValue(index);
      module.destroy(values);
      return out;
    };
    const positions = readAttribute(compression.attributes.POSITION);
    const normals = readAttribute(compression.attributes.NORMAL);
    const face = new module.DracoInt32Array();
    const indices = new Uint32Array(triangles * 3);
    for (let triangle = 0; triangle < triangles; triangle += 1) {
      decoder.GetFaceFromMesh(dracoMesh, triangle, face);
      indices[triangle * 3] = face.GetValue(0);
      indices[triangle * 3 + 1] = face.GetValue(1);
      indices[triangle * 3 + 2] = face.GetValue(2);
    }
    module.destroy(face);

    const source = json.materials?.[primitive.material]?.pbrMetallicRoughness ?? {};
    const material = {
      baseColor: source.baseColorFactor ?? [1, 1, 1, 1],
      metallic: source.metallicFactor ?? 1,
      roughness: source.roughnessFactor ?? 1,
    };
    return { positions, normals, indices, triangles, material };
  } finally {
    module.destroy(dracoMesh);
    module.destroy(buffer);
    module.destroy(decoder);
  }
}

const inLeverStrip = (x, y, z) =>
  x >= LEVER_STRIP.xMin && z >= LEVER_STRIP.zMin && z <= LEVER_STRIP.zMax;

const inStemTop = (x, y, z) =>
  Math.hypot(x - STEM_AXIS.x, z - STEM_AXIS.z) <= STEM_TOP.radius && y >= STEM_TOP.yMin;

/**
 * Which side of the split a source triangle belongs to.
 *
 * Returns one boolean per triangle: `true` = rotating lever assembly (the bent
 * lever strip, the stem nut/stud and the faces joining them), `false` = fixed
 * body. The two rules are the only geometry in the mesh that matches them:
 * the strip lives alone in its z band beyond the stem plate, and nothing but
 * the stem top sits on the stem plate within 30 mm of the stem axis.
 */
export function leverTriangles(positions, indices) {
  const count = indices.length / 3;
  const lever = new Uint8Array(count);
  for (let triangle = 0; triangle < count; triangle += 1) {
    let strip = true;
    let stemTop = true;
    let maxY = -Infinity;
    for (let corner = 0; corner < 3; corner += 1) {
      const vertex = indices[triangle * 3 + corner];
      const x = positions[vertex * 3];
      const y = positions[vertex * 3 + 1];
      const z = positions[vertex * 3 + 2];
      if (!inLeverStrip(x, y, z)) strip = false;
      if (!inStemTop(x, y, z)) stemTop = false;
      if (y > maxY) maxY = y;
    }
    // `yAbovePlate` keeps the stem plate's own top face on the body side:
    // its triangles are flat at y = 0.8096 and must not leave with the lever.
    if (strip || (stemTop && maxY > STEM_TOP.yAbovePlate)) lever[triangle] = 1;
  }
  return lever;
}

/** Compact one side of the split into standalone vertex/index arrays. */
function extractSide(part, lever, wantLever) {
  const remap = new Map();
  const positions = [];
  const normals = [];
  const indices = [];
  const count = lever.length;
  for (let triangle = 0; triangle < count; triangle += 1) {
    if (Boolean(lever[triangle]) !== wantLever) continue;
    for (let corner = 0; corner < 3; corner += 1) {
      const vertex = part.indices[triangle * 3 + corner];
      let mapped = remap.get(vertex);
      if (mapped === undefined) {
        mapped = remap.size;
        remap.set(vertex, mapped);
        positions.push(part.positions[vertex * 3], part.positions[vertex * 3 + 1], part.positions[vertex * 3 + 2]);
        normals.push(part.normals[vertex * 3], part.normals[vertex * 3 + 1], part.normals[vertex * 3 + 2]);
      }
      indices.push(mapped);
    }
  }
  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    indices: new Uint32Array(indices),
    triangles: indices.length / 3,
  };
}

function addPart(doc, buffer, material, name, id, side) {
  const position = doc.createAccessor(`${id}-positions`).setType('VEC3').setArray(side.positions).setBuffer(buffer);
  const normal = doc.createAccessor(`${id}-normals`).setType('VEC3').setArray(side.normals).setBuffer(buffer);
  const index = doc.createAccessor(`${id}-indices`).setType('SCALAR').setArray(side.indices).setBuffer(buffer);
  const primitive = doc
    .createPrimitive()
    .setAttribute('POSITION', position)
    .setAttribute('NORMAL', normal)
    .setIndices(index)
    .setMaterial(material);
  const mesh = doc.createMesh(`${id}-mesh`).addPrimitive(primitive);
  return doc.createNode(name).setMesh(mesh).setExtras({ step2glb_occurrence_id: id });
}

function buildManifest(glb, sourceGlb) {
  const json = readGlbJson(glb);
  const bounds = computeGlbBounds(json);
  if (!bounds) throw new Error('Derived GLB has no POSITION bounds.');
  const nodeBounds = computeNodeBounds(json);
  const node = (id, name, meshIndex, extra = {}) => ({
    id,
    name,
    ...extra,
    kind: meshIndex === null ? 'assembly' : 'part',
    meshIndex,
    transform: [...IDENTITY],
    ...(meshIndex === null ? {} : { pivot: centerOfBounds(nodeBounds.get(id)) }),
  });
  const bytes = glb.length;
  return {
    schemaVersion: 1,
    assetId: ASSET_ID,
    version: '1.0.0',
    displayName: 'DN50 Butterfly Valve',
    units: 'm',
    rootId: NODES.root,
    triangleCount: countGlbTriangles(json),
    glb: { uri: 'model.glb', bytes, sha256: sha256(glb) },
    source: {
      type: 'gltf',
      name: 'pressure-regulation-skid-montajassem1/model.glb (mesh 14, V-DN50 - 2\'\')',
      sha256: sha256(sourceGlb),
    },
    bounds: roundBounds(bounds),
    nodes: [
      node(NODES.root, 'DN50 Butterfly Valve', null),
      node(NODES.body, 'Valve body', 0, { parentId: NODES.root }),
      node(NODES.lever, 'Lever handle', 1, { parentId: NODES.root }),
    ],
    compression: { preset: 'web', glbBytes: bytes },
  };
}

/** Run the derivation in memory: returns the GLB bytes and manifest text. */
export async function deriveValveAsset(root = repo) {
  const sourceGlb = await readFile(path.join(root, SOURCE_DIR, 'model.glb'));
  const sourceManifest = JSON.parse(await readFile(path.join(root, SOURCE_DIR, 'asset.manifest.json'), 'utf8'));
  const sourceNode = sourceManifest.nodes.find((item) => item.id === SOURCE_NODE_ID);
  if (!sourceNode || !Number.isInteger(sourceNode.meshIndex)) {
    throw new Error(`Source manifest has no node ${SOURCE_NODE_ID} with a mesh.`);
  }
  if (sourceManifest.glb?.sha256 && sha256(sourceGlb) !== sourceManifest.glb.sha256) {
    throw new Error(`${SOURCE_DIR}/model.glb does not match the sha256 in its manifest; reconvert the source.`);
  }

  const part = await decodePrimitive(sourceGlb, sourceNode.meshIndex);
  if (part.triangles !== EXPECTED_TRIANGLES.source) {
    throw new Error(
      `Source mesh has ${part.triangles} triangles, expected ${EXPECTED_TRIANGLES.source}; ` +
        're-measure the lever split rules before deriving again.',
    );
  }
  const lever = leverTriangles(part.positions, part.indices);
  const bodySide = extractSide(part, lever, false);
  const leverSide = extractSide(part, lever, true);
  if (bodySide.triangles !== EXPECTED_TRIANGLES.body || leverSide.triangles !== EXPECTED_TRIANGLES.lever) {
    throw new Error(
      `Split produced body ${bodySide.triangles} / lever ${leverSide.triangles} triangles, ` +
        `expected ${EXPECTED_TRIANGLES.body} / ${EXPECTED_TRIANGLES.lever}; ` +
        'the source mesh changed shape, re-measure the split rules.',
    );
  }

  const doc = new Document();
  const buffer = doc.createBuffer('dn50-valve-buffer');
  const material = doc
    .createMaterial('dn50-valve-steel')
    .setBaseColorFactor(part.material.baseColor)
    .setRoughnessFactor(part.material.roughness)
    .setMetallicFactor(part.material.metallic);
  const rootNode = doc
    .createNode('DN50 Butterfly Valve')
    .setExtras({ step2glb_occurrence_id: NODES.root });
  rootNode.addChild(addPart(doc, buffer, material, 'Valve body', NODES.body, bodySide));
  rootNode.addChild(addPart(doc, buffer, material, 'Lever handle', NODES.lever, leverSide));
  doc.createScene('DN50 Butterfly Valve').addChild(rootNode);

  const plain = Buffer.from(await new NodeIO().writeBinary(doc));
  const glb = Buffer.from(await compressGLB(plain));
  const manifest = buildManifest(glb, sourceGlb);
  return {
    glb,
    manifest,
    manifestJson: `${JSON.stringify(manifest, null, 2)}\n`,
    body: bodySide,
    lever: leverSide,
  };
}

async function main() {
  const check = process.argv.includes('--check');
  const outDir = path.join(repo, OUT_DIR);
  let derived;
  try {
    derived = await deriveValveAsset(repo);
  } catch (error) {
    // The source lives under assets/, which is local CAD data (gitignored):
    // say what is missing instead of printing a Node stack for an ENOENT.
    console.error(`Cannot derive ${OUT_DIR}: ${error.message}`);
    console.error(`Needs ${SOURCE_DIR}/{model.glb,asset.manifest.json} (run pnpm asset / copy the skid asset first).`);
    process.exitCode = 1;
    return;
  }
  const { glb, manifest, manifestJson, body, lever } = derived;
  const summary =
    `${ASSET_ID}: ${manifest.triangleCount} triangles (body ${body.triangles} + lever ${lever.triangles}), ` +
    `glb ${manifest.glb.bytes} bytes, sha256 ${manifest.glb.sha256.slice(0, 12)}…`;

  if (check) {
    const drift = [];
    const readExisting = async (name) => {
      try {
        return await readFile(path.join(outDir, name));
      } catch {
        return undefined;
      }
    };
    const existingGlb = await readExisting('model.glb');
    const existingManifest = await readExisting('asset.manifest.json');
    if (!existingGlb?.equals(glb)) drift.push('model.glb');
    if (existingManifest?.toString('utf8') !== manifestJson) drift.push('asset.manifest.json');
    if (drift.length > 0) {
      console.error(`${OUT_DIR} is out of date (${drift.join(', ')}). Run: pnpm derive:valve`);
      process.exitCode = 1;
      return;
    }
    console.log(`${OUT_DIR} is up to date — ${summary}`);
    return;
  }

  await mkdir(outDir, { recursive: true });
  await writeFile(path.join(outDir, 'model.glb'), glb);
  await writeFile(path.join(outDir, 'asset.manifest.json'), manifestJson);
  console.log(`Wrote ${OUT_DIR}/ — ${summary}`);
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) await main();
