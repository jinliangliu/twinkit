import assert from 'node:assert/strict';
import test from 'node:test';

import { applyPivots } from '../backfill-pivots.js';
import { centerOfBounds } from '../lib/glb.js';

const node = (id, extra = {}) => ({
  id,
  name: id,
  kind: 'part',
  meshIndex: 0,
  transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
  ...extra,
});

test('a geometry centre is the middle of its box, rounded to six decimals', () => {
  assert.deepEqual(centerOfBounds({ min: [0, 0, 3.6], max: [0.7, 0.4, 3.9] }), [0.35, 0.2, 3.75]);
  assert.deepEqual(centerOfBounds({ min: [-0.1000000001, 0, 0], max: [0.1, 1, 2] }), [0, 0.5, 1]);
  assert.equal(centerOfBounds(undefined), undefined);
});

test('pivots are written after transform, the order the pipeline uses', () => {
  const manifest = { nodes: [node('occ_a')] };
  assert.equal(applyPivots(manifest, new Map([['occ_a', [1, 2, 3]]])), 1);
  assert.deepEqual(Object.keys(manifest.nodes[0]), ['id', 'name', 'kind', 'meshIndex', 'transform', 'pivot']);
  assert.deepEqual(manifest.nodes[0].pivot, [1, 2, 3]);
});

test('a second pass changes nothing and reports no drift', () => {
  const manifest = { nodes: [node('occ_a'), node('occ_b')] };
  const pivots = new Map([
    ['occ_a', [1, 2, 3]],
    ['occ_b', [4, 5, 6]],
  ]);

  assert.equal(applyPivots(manifest, pivots), 2);
  const before = JSON.stringify(manifest);
  assert.equal(applyPivots(manifest, pivots), 0, 'idempotent: already-correct pivots are left alone');
  assert.equal(JSON.stringify(manifest), before, 'and byte-identical');
});

test('assembly nodes and parts without geometry are skipped', () => {
  const manifest = {
    nodes: [node('occ_asm', { kind: 'assembly', meshIndex: null }), node('occ_part')],
  };
  const pivots = new Map([['occ_part', [0, 0.5, 1]]]);
  assert.equal(applyPivots(manifest, pivots), 1);
  assert.equal(manifest.nodes[0].pivot, undefined);
});

test('a stale pivot is corrected, not appended twice', () => {
  const manifest = { nodes: [node('occ_a', { pivot: [9, 9, 9] })] };
  applyPivots(manifest, new Map([['occ_a', [1, 2, 3]]]));

  assert.deepEqual(manifest.nodes[0].pivot, [1, 2, 3]);
  assert.equal(Object.keys(manifest.nodes[0]).filter((key) => key === 'pivot').length, 1);
});
