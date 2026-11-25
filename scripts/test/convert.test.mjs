import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { defaultAssetId, toAssetManifest } from '../convert.js';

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

const bounds = { min: [-0.5, -0.1, -0.5], max: [0.66, 1.54, 0.5] };

test('toAssetManifest produces a bindable asset sidecar', () => {
  const doc = toAssetManifest({
    manifest,
    assetId: 'lib_gate_valve_v1',
    version: '1.2.0',
    displayName: 'Gate valve',
    sourceName: 'gate-valve.stp',
    glbName: 'model.glb',
    glbBytes: 300,
    glbSha256: 'b'.repeat(64),
    baselineBytes: 1000,
    bounds,
  });

  assert.equal(doc.assetId, 'lib_gate_valve_v1');
  assert.equal(doc.version, '1.2.0');
  assert.equal(doc.units, 'm');
  assert.equal(doc.nodes.length, 2);
  assert.equal(doc.nodes[0].parentId, undefined);
  assert.equal(doc.nodes[1].name, 'Handwheel');
  assert.equal(doc.nodes[1].parentId, 'occ_root');
  assert.equal(doc.nodes[1].meshIndex, 0);
  assert.equal(doc.source.sha256, 'a'.repeat(64));
  assert.equal(doc.glb.bytes, 300);
  assert.equal(doc.compression.reductionPercent, 70);
  assert.deepEqual(doc.bounds, bounds);
});

test('toAssetManifest rejects non-metre manifests and missing sizes', () => {
  assert.throws(
    () => toAssetManifest({ manifest: { ...manifest, units: 'mm' }, glbBytes: 1 }),
    /requires metres/,
  );
  assert.throws(() => toAssetManifest({ manifest, glbBytes: 0 }), TypeError);
});

test('defaultAssetId derives a stable library id from the source name', () => {
  assert.equal(defaultAssetId('s1-c5-214.stp'), 'lib_s1_c5_214_v1');
  assert.equal(defaultAssetId('Gate Valve.STEP'), 'lib_gate_valve_v1');
});

test('convert CLI exposes help without a STEP source', () => {
  const output = execFileSync(process.execPath, [path.join(root, 'convert.js'), '--help'], {
    encoding: 'utf8',
  });
  assert.match(output, /Usage: node scripts\/convert\.js/);
  assert.match(output, /--asset-id/);
});
