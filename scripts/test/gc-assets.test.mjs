import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  applyAssetGc,
  planAssetGc,
  readCatalog,
  referencedAssetIds,
  resolveInside,
} from '../lib/asset-gc.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const manifest = (assetId, version = '1.0.0') => ({
  schemaVersion: 1,
  assetId,
  version,
  units: 'm',
  rootId: 'root',
  triangleCount: 12,
  glb: { uri: `glb/${assetId}.glb`, bytes: 4 },
  source: { type: 'gltf', name: `${assetId}.glb` },
  nodes: [],
});

const definition = (nodeIds) => ({
  assemblyId: 'tyz_station_001',
  version: '1.0.0',
  nodes: nodeIds.map((assetId, index) => ({
    id: `n${index}`,
    assetId,
    transform: { position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
  })),
});

async function libraryWith(entries, { orphans = [], missingFiles = [] } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'twinkit-gc-'));
  await mkdir(path.join(dir, 'glb'), { recursive: true });
  const absent = new Set(missingFiles);
  for (const entry of entries) {
    const file = path.join(dir, entry.glb.uri);
    if (!absent.has(entry.assetId)) await writeFile(file, 'x'.repeat(entry.glb.bytes));
  }
  for (const name of orphans) {
    await writeFile(path.join(dir, 'glb', name), 'o'.repeat(10));
  }
  await writeFile(path.join(dir, 'catalog.json'), JSON.stringify(entries, null, 2));
  return dir;
}

test('a dormant version still protects its assets', async (t) => {
  const entries = [manifest('lib_valve_v1'), manifest('lib_old_v1')];
  const dir = await libraryWith(entries);
  t.after(() => dir);

  // Only the second definition mentions the "old" asset, and it is not active.
  // A GC that looked at the live version alone would delete what a rollback
  // needs.
  const plan = await planAssetGc({
    libraryDir: dir,
    entries,
    definitions: [definition(['lib_valve_v1']), definition(['lib_old_v1'])],
  });

  assert.deepEqual(plan.remove, []);
  assert.deepEqual(plan.referenced, ['lib_old_v1', 'lib_valve_v1']);
  assert.equal(plan.bytes, 0);
});

test('unreferenced assets, orphans and missing references are separated', async (t) => {
  const entries = [manifest('lib_valve_v1'), manifest('lib_gate_v1')];
  const dir = await libraryWith(entries, { orphans: ['leftover.glb'] });
  t.after(() => dir);

  const plan = await planAssetGc({
    libraryDir: dir,
    entries,
    definitions: [definition(['lib_valve_v1']), definition(['lib_pump_v1'])],
  });

  assert.deepEqual(plan.remove.map((item) => item.assetId), ['lib_gate_v1']);
  assert.deepEqual(plan.orphans.map((item) => path.basename(item.file)), ['leftover.glb']);
  // A definition that points at nothing is a broken library, not garbage.
  assert.deepEqual(plan.missing, ['lib_pump_v1']);
  assert.equal(plan.bytes, 4 + 10);
});

test('no definitions is an error, not a library that looks entirely stale', async (t) => {
  const entries = [manifest('lib_valve_v1')];
  const dir = await libraryWith(entries);
  t.after(() => dir);

  await assert.rejects(
    () => planAssetGc({ libraryDir: dir, entries, definitions: [] }),
    /every asset would look unreferenced/,
  );
});

test('a catalog uri cannot escape the library', () => {
  assert.throws(() => resolveInside('/srv/library', '../../etc/passwd'), /outside/);
  assert.throws(() => resolveInside('/srv/library', '/etc/passwd'), /outside/);
  assert.equal(resolveInside('/srv/library', 'glb/a.glb'), path.resolve('/srv/library/glb/a.glb'));
});

test('apply deletes only the plan and leaves a kept asset that shares a file', async (t) => {
  const shared = manifest('lib_valve_v2');
  shared.glb.uri = 'glb/lib_valve_v1.glb'; // same bytes, different asset id
  const entries = [manifest('lib_valve_v1'), shared, manifest('lib_gate_v1')];
  const dir = await libraryWith(entries, { orphans: ['leftover.glb'] });
  t.after(() => dir);

  const { file: catalogFile } = await readCatalog(dir);
  const plan = await planAssetGc({
    libraryDir: dir,
    entries,
    definitions: [definition(['lib_valve_v1'])],
  });
  // lib_valve_v2 is unreferenced, but its file is the one the survivor uses.
  assert.deepEqual(plan.remove.map((item) => item.assetId), ['lib_gate_v1']);

  const result = await applyAssetGc({ libraryDir: dir, catalogFile, entries, plan });
  assert.deepEqual(result, { removed: 1, orphans: 1, remaining: 2 });

  const files = (await readdir(path.join(dir, 'glb'))).sort();
  assert.deepEqual(files, ['lib_valve_v1.glb']);
  const catalog = JSON.parse(await readFile(catalogFile, 'utf8'));
  assert.deepEqual(catalog.map((entry) => entry.assetId), ['lib_valve_v1', 'lib_valve_v2']);
});

test('referencedAssetIds ignores nodes without an asset', () => {
  const ids = referencedAssetIds([
    { nodes: [{ assetId: 'a' }, { assetId: 'a' }, {}] },
    { nodes: [{ assetId: 'b' }] },
  ]);
  assert.deepEqual([...ids].sort(), ['a', 'b']);
});

test('the CLI reports by default and only deletes with --apply', async (t) => {
  const entries = [manifest('lib_valve_v1'), manifest('lib_gate_v1')];
  const dir = await libraryWith(entries);
  t.after(() => dir);
  const definitions = path.join(dir, 'definition.json');
  await writeFile(definitions, JSON.stringify(definition(['lib_valve_v1'])));

  const cli = path.join(repo, 'scripts/gc-assets.mjs');
  const dry = spawnSync(process.execPath, [
    cli, '--library', dir, '--definitions', definitions,
  ], { encoding: 'utf8' });

  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /drop\s+lib_gate_v1/);
  assert.match(dry.stdout, /dry run/);
  // Nothing was touched.
  assert.deepEqual(
    JSON.parse(await readFile(path.join(dir, 'catalog.json'), 'utf8')).map((e) => e.assetId),
    ['lib_valve_v1', 'lib_gate_v1'],
  );

  const applied = spawnSync(process.execPath, [
    cli, '--library', dir, '--definitions', definitions, '--apply',
  ], { encoding: 'utf8' });

  assert.equal(applied.status, 0, applied.stderr);
  assert.deepEqual(
    JSON.parse(await readFile(path.join(dir, 'catalog.json'), 'utf8')).map((e) => e.assetId),
    ['lib_valve_v1'],
  );
});
