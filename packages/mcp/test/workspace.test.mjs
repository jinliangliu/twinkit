import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { TwinWorkspace } from '../dist/index.js';

const examples = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../examples');

test('indexes the example workspace without loading errors', async () => {
  const workspace = await TwinWorkspace.open(examples);
  const summary = workspace.summary();

  assert.deepEqual(summary.loadErrors, []);
  assert.equal(summary.assemblies.length, 1);
  assert.equal(summary.assemblies[0].assemblyId, 'tyz_station_001');
  assert.equal(summary.assemblies[0].nodeCount, 4);
  assert.equal(summary.assemblies[0].jointCount, 2);

  assert.equal(summary.assets.length, 1);
  assert.equal(summary.assets[0].assetId, 'lib_valve_demo_v1');
  assert.equal(summary.assets[0].glb.exists, true);
});

test('opens an assembly and resolves every binding', async () => {
  const workspace = await TwinWorkspace.open(examples);
  const session = await workspace.openAssembly({ assemblyId: 'tyz_station_001' });

  assert.equal(session.runtime.assetResolution.unresolved.length, 0);
  assert.equal(session.runtime.assetResolution.bindings.length, 4);
  assert.equal(session.runtime.bounds.min[1], -0.1);
  assert.equal(workspace.summary().activeAssemblyId, 'tyz_station_001');

  // Every node keeps its authored rotation so joint poses stay idempotent.
  assert.deepEqual(session.runtime.authoredRotationOf('valve_handwheel_01'), [0, 0, 0, 1]);
});

test('refuses paths outside the workspace root', async () => {
  const workspace = await TwinWorkspace.open(examples);
  await assert.rejects(() => workspace.resolveFile('../../../package.json', ['.json']), /outside the workspace root/);
  await assert.rejects(() => workspace.resolveFile('valve-assembly/Assembly_Definition.json', ['.step']), /Unsupported file type/);
});

test('unknown ids fail with the list of known ids', async () => {
  const workspace = await TwinWorkspace.open(examples);
  assert.throws(() => workspace.getAsset('nope'), /Known assets: lib_valve_demo_v1/);
  assert.throws(() => workspace.getAssembly('nope'), /Known assemblies: tyz_station_001/);
});

test('inline definitions are validated with issue paths', async () => {
  const workspace = await TwinWorkspace.open(examples);
  await assert.rejects(
    () =>
      workspace.openAssembly({
        definition: {
          assemblyId: 'broken',
          version: '1.0.0',
          nodes: [{ id: 'a', assetId: 'lib_valve_demo_v1', transform: { position: [0, 0, 0], rotation: [0, 0, 1] } }],
        },
      }),
    /nodes\[0\]\.transform\.rotation/,
  );
});
