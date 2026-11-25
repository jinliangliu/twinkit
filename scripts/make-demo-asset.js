#!/usr/bin/env node
/**
 * Builds the asset manifest for the demo valve GLB.
 *
 * The demo asset is generated, not converted from STEP, so it needs the same
 * sidecar the conversion pipeline emits. Keeping it in the repository lets the
 * example exercise the real binding path (assetId -> asset node -> luma node).
 */
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { deriveAnchorsForNodes } from './lib/anchors.js';
import { computeGlbBounds, computeNodeBounds, nodeMatrix, readGlbJson, roundBounds } from './lib/glb.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const glbPath = path.resolve(here, '../examples/joint-animation/valve.glb');
const outputPath = path.resolve(here, '../examples/joint-animation/valve.asset.json');

const ASSET_ID = 'lib_valve_demo_v1';

function collectNodes(json) {
  const nodes = json.nodes ?? [];
  const meshes = json.meshes ?? [];
  const byIndex = new Map();
  const roots = (json.scenes ?? [])[json.scene ?? 0]?.nodes ?? [];

  const visit = (index, parentId) => {
    const node = nodes[index];
    if (!node) return;
    const id = node.name ? `occ_${node.name}` : `occ_node_${index}`;
    const hasMesh = Number.isInteger(node.mesh);
    byIndex.set(index, {
      id,
      ...(node.name ? { name: node.name } : {}),
      ...(parentId ? { parentId } : {}),
      kind: hasMesh ? 'part' : 'assembly',
      meshIndex: hasMesh ? node.mesh : null,
      transform: nodeMatrix(node),
      triangleCount: hasMesh ? countTriangles(json, meshes[node.mesh]) : 0,
    });
    for (const child of node.children ?? []) visit(child, id);
  };

  for (const root of roots) visit(root, undefined);
  return [...byIndex.values()];
}

function countTriangles(json, mesh) {
  const accessors = json.accessors ?? [];
  let triangles = 0;
  for (const primitive of mesh?.primitives ?? []) {
    const count = accessors[primitive.indices]?.count ?? accessors[primitive.attributes?.POSITION]?.count ?? 0;
    const mode = primitive.mode ?? 4;
    if (mode === 4) triangles += Math.floor(count / 3);
    else if (mode === 5 || mode === 6) triangles += Math.max(0, count - 2);
  }
  return triangles;
}

async function main() {
  const buffer = await readFile(glbPath);
  const json = readGlbJson(buffer);
  const nodes = collectNodes(json);
  const bounds = roundBounds(computeGlbBounds(json));

  const manifest = {
    schemaVersion: 1,
    assetId: ASSET_ID,
    version: '1.0.0',
    displayName: 'TwinKit demo valve',
    units: 'm',
    rootId: nodes[0].id,
    triangleCount: nodes.reduce((total, node) => total + node.triangleCount, 0),
    glb: {
      uri: 'valve.glb',
      bytes: buffer.length,
      sha256: createHash('sha256').update(buffer).digest('hex'),
    },
    source: { type: 'gltf', name: 'valve.glb' },
    ...(bounds ? { bounds } : {}),
    // Demo GLB nodes carry their own placement; the definition applies the
    // local transforms, so the manifest only records them for reference.
    nodes: nodes.map(({ triangleCount: _ignored, ...node }) => node),
    compression: { preset: 'none', glbBytes: buffer.length },
  };

  // Per-part anchors, derived from each node's own bounds.
  manifest.anchors = deriveAnchorsForNodes(computeNodeBounds(json), manifest.nodes);
  if (manifest.anchors.length === 0) delete manifest.anchors;

  await writeFile(outputPath, `${JSON.stringify(manifest, null, 2)}\n`);
  process.stdout.write(`Wrote ${outputPath} (${nodes.length} nodes, ${manifest.triangleCount} triangles)\n`);
}

main();
