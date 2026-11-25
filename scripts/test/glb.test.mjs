import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { computeGlbBounds, multiplyMat4, nodeMatrix, readGlbJson, roundBounds } from '../lib/glb.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const glb = readFileSync(path.join(root, 'examples/joint-animation/valve.glb'));

test('readGlbJson returns the JSON chunk of a GLB', () => {
  const json = readGlbJson(glb);
  assert.equal(json.asset.version, '2.0');
  assert.ok(Array.isArray(json.nodes));
});

test('readGlbJson rejects files that are not glTF 2.0 binaries', () => {
  assert.throws(() => readGlbJson(Buffer.alloc(8)), /too small/);
  const notGlb = Buffer.alloc(32);
  notGlb.write('STEP', 0, 'ascii');
  assert.throws(() => readGlbJson(notGlb), /glTF magic/);
});

test('computeGlbBounds composes parent transforms for the demo valve', () => {
  const bounds = roundBounds(computeGlbBounds(readGlbJson(glb)));
  assert.ok(bounds, 'demo GLB should expose POSITION accessors');
  const close = (actual, expected) => Math.abs(actual - expected) < 1e-3;
  assert.ok(close(bounds.min[0], -0.5), `min.x ${bounds.min[0]}`);
  assert.ok(close(bounds.min[1], -0.1), `min.y ${bounds.min[1]}`);
  assert.ok(close(bounds.max[0], 0.72), `max.x ${bounds.max[0]}`);
  // The handwheel is a child of the stem: 0.5 m + 0.4 m + its 0.04 m half height.
  assert.ok(close(bounds.max[1], 0.94), `max.y ${bounds.max[1]}`);
});

test('matrix helpers follow the column-major glTF convention', () => {
  const translation = nodeMatrix({ translation: [1, 2, 3] });
  const scaled = nodeMatrix({ scale: [2, 3, 4] });
  const combined = multiplyMat4(translation, scaled);
  assert.equal(combined[12], 1);
  assert.equal(combined[13], 2);
  assert.equal(combined[14], 3);
  assert.equal(combined[0], 2);
  assert.equal(combined[5], 3);
  assert.equal(combined[10], 4);
});

test('computeGlbBounds returns undefined when there is no geometry', () => {
  assert.equal(computeGlbBounds({ nodes: [{ name: 'empty' }], meshes: [], accessors: [] }), undefined);
});
