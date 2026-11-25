import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { toNodesDocument } from '../convert.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const manifest = {
  version: 1,
  operation: 'inspect',
  source_sha256: 'a'.repeat(64),
  units: 'm',
  root_id: 'occ_root',
  triangle_count: 42,
  occurrences: [
    {
      id: 'occ_root',
      parent_id: null,
      definition_id: 'def_root',
      source_name: 'GateValve',
      node_kind: 'assembly',
      mesh_index: null,
      transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    },
    {
      id: 'occ_handwheel',
      parent_id: 'occ_root',
      definition_id: 'def_handwheel',
      source_name: 'Handwheel',
      node_kind: 'part',
      mesh_index: 0,
      transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 1, 0, 1],
    },
  ],
};

test('toNodesDocument exposes the assembly tree and stable IDs', () => {
  const doc = toNodesDocument({
    manifest,
    sourceName: 'gate-valve.stp',
    glbName: 'model.glb',
    preset: 'web',
    glbBytes: 300,
    baselineBytes: 1000,
  });

  assert.equal(doc.nodes.length, 2);
  assert.equal(doc.nodes[0].id, 'occ_root');
  assert.equal(doc.nodes[0].parentId, undefined);
  assert.equal(doc.nodes[1].name, 'Handwheel');
  assert.equal(doc.nodes[1].parentId, 'occ_root');
  assert.equal(doc.compression.reductionPercent, 70);
  assert.equal(doc.units, 'm');
});

test('toNodesDocument rejects non-metre manifests', () => {
  assert.throws(
    () => toNodesDocument({ manifest: { ...manifest, units: 'mm' }, glbBytes: 1 }),
    /requires metres/,
  );
});

test('convert CLI exposes help without a STEP source', () => {
  const output = execFileSync(process.execPath, [path.join(root, 'convert.js'), '--help'], {
    encoding: 'utf8',
  });
  assert.match(output, /Usage: node scripts\/convert\.js/);
});
