import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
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

test('creating an output directory cannot escape through a symlink', async (t) => {
  // The failure this pins: `mkdir(dir, { recursive: true })` follows links, so
  // validating `realpath` afterwards let a link inside the workspace create
  // directories on the far side before the check ran.
  const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), 'twinkit-workspace-'));
  const outside = await mkdtemp(path.join(os.tmpdir(), 'twinkit-outside-'));
  t.after(() => rm(workspaceRoot, { recursive: true, force: true }));
  t.after(() => rm(outside, { recursive: true, force: true }));

  try {
    // A junction needs no privilege on Windows; elsewhere a plain dir symlink.
    await symlink(outside, path.join(workspaceRoot, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    t.skip(`cannot create a directory link here: ${error.code ?? error.message}`);
    return;
  }

  const workspace = await TwinWorkspace.open(workspaceRoot);
  await assert.rejects(() => workspace.resolveOutputDirectory('escape/nested'), /symlink/);
  assert.equal(
    existsSync(path.join(outside, 'nested')),
    false,
    'a rejected output directory must not be created outside the workspace',
  );

  // The legitimate case still works, including creating intermediate levels.
  const created = await workspace.resolveOutputDirectory('uploads/2026/valve');
  assert.equal(existsSync(created), true);
  assert.ok(
    created.startsWith(await realpath(workspaceRoot)),
    `created directory ${created} stays under the real workspace root`,
  );
});
