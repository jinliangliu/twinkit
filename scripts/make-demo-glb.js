#!/usr/bin/env node
/**
 * Generates a tiny, dependency-free valve GLB for the joint animation example.
 * This is NOT a CAD asset: it only provides named nodes so the renderer path
 * (GLTFLoader -> scenegraph -> JointController) can be tested without a STEP file.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Document, NodeIO } from '@gltf-transform/core';

const OUTPUT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../examples/joint-animation/valve.glb',
);

const FACES = [
  { normal: [1, 0, 0], corners: [[1, -1, -1], [1, 1, -1], [1, 1, 1], [1, -1, 1]] },
  { normal: [-1, 0, 0], corners: [[-1, -1, 1], [-1, 1, 1], [-1, 1, -1], [-1, -1, -1]] },
  { normal: [0, 1, 0], corners: [[-1, 1, -1], [-1, 1, 1], [1, 1, 1], [1, 1, -1]] },
  { normal: [0, -1, 0], corners: [[-1, -1, 1], [-1, -1, -1], [1, -1, -1], [1, -1, 1]] },
  { normal: [0, 0, 1], corners: [[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]] },
  { normal: [0, 0, -1], corners: [[1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1]] },
];

function createBox(doc, buffer, material, name, size, translation, parent) {
  const positions = [];
  const normals = [];
  const indices = [];

  for (const face of FACES) {
    const base = positions.length / 3;
    for (const corner of face.corners) {
      positions.push(corner[0] * size[0], corner[1] * size[1], corner[2] * size[2]);
      normals.push(...face.normal);
    }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }

  const position = doc.createAccessor(`${name}-positions`)
    .setType('VEC3').setArray(new Float32Array(positions)).setBuffer(buffer);
  const normal = doc.createAccessor(`${name}-normals`)
    .setType('VEC3').setArray(new Float32Array(normals)).setBuffer(buffer);
  const index = doc.createAccessor(`${name}-indices`)
    .setType('SCALAR').setArray(new Uint16Array(indices)).setBuffer(buffer);

  const primitive = doc.createPrimitive()
    .setAttribute('POSITION', position)
    .setAttribute('NORMAL', normal)
    .setIndices(index)
    .setMaterial(material);

  const mesh = doc.createMesh(`${name}-mesh`).addPrimitive(primitive);
  const node = doc.createNode(name).setMesh(mesh).setTranslation(translation);
  if (parent) parent.addChild(node);
  return node;
}

function main() {
  const doc = new Document();
  const buffer = doc.createBuffer('demo-buffer');
  const material = doc.createMaterial('demo-metal')
    .setBaseColorFactor([0.62, 0.68, 0.74, 1])
    .setMetallicFactor(0.2)
    .setRoughnessFactor(0.55)
    .setDoubleSided(true);

  const body = createBox(doc, buffer, material, 'valve_body_01', [0.5, 0.1, 0.5], [0, 0, 0]);
  const stem = createBox(doc, buffer, material, 'valve_stem_01', [0.06, 0.4, 0.06], [0, 0.5, 0], body);
  createBox(doc, buffer, material, 'valve_handwheel_01', [0.35, 0.04, 0.35], [0, 0.4, 0], stem);
  createBox(doc, buffer, material, 'pressure_sensor_01', [0.12, 0.12, 0.12], [0.6, 0.4, 0], body);

  doc.createScene('TwinKitValveDemo').addChild(body);
  new NodeIO().write(OUTPUT, doc);
  process.stdout.write(`Wrote ${OUTPUT}\n`);
}

main();
