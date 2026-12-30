import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildLibrary } from '../build-studio-library.js';
import {
  bumpPatch,
  discoverManifestPaths,
  libraryFolderName,
  librarySlug,
  readManifests,
} from '../lib/library.js';

/** Synthetic fixture kept for unit tests, never shipped in the Studio catalog. */
const SHIPPED = ['examples/joint-animation/valve.asset.json'];

/** Minimal but valid manifest body; `glb` is written as a sibling file. */
function manifest(assetId, version = '1.0.0') {
  return {
    schemaVersion: 1,
    assetId,
    version,
    units: 'm',
    rootId: 'occ_root',
    triangleCount: 12,
    glb: { uri: 'model.glb', bytes: 6 },
    source: { type: 'step', name: 'part.stp' },
    nodes: [{ id: 'occ_root', kind: 'assembly', meshIndex: null, transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] }],
  };
}

async function writeAsset(root, relativeDir, document, glb = 'glTF') {
  const dir = path.join(root, relativeDir);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'asset.manifest.json'), `${JSON.stringify(document, null, 2)}\n`);
  if (glb !== null) await writeFile(path.join(dir, 'model.glb'), glb);
  return dir;
}

async function tempRepo(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'twinkit-library-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'examples/joint-animation'), { recursive: true });
  await writeFile(path.join(root, 'examples/joint-animation/valve.asset.json'), JSON.stringify(manifest('lib_valve_demo_v1')));
  await writeFile(path.join(root, 'examples/joint-animation/model.glb'), 'glTF');
  return root;
}

test('folder names are hyphenated, asset ids are underscored', () => {
  assert.equal(libraryFolderName('Gate Valve'), 'gate-valve');
  assert.equal(libraryFolderName('gate-valve'), 'gate-valve');
  assert.equal(libraryFolderName('  pump_2  '), 'pump-2');
  assert.equal(librarySlug('Gate Valve'), 'gate_valve');
  assert.equal(librarySlug('---'), 'asset');
});

test('bumpPatch only accepts a literal major.minor.patch', () => {
  assert.equal(bumpPatch('1.0.0'), '1.0.1');
  assert.equal(bumpPatch('2.9.9'), '2.9.10');
  assert.throws(() => bumpPatch('1.0'), /major\.minor\.patch/);
  assert.throws(() => bumpPatch('v1.0.0'), /major\.minor\.patch/);
});

test('discovery is shipped first, then assets/<name>/ sorted, with duplicates collapsed', async (t) => {
  const root = await tempRepo(t);
  await writeAsset(root, 'assets/zeta', manifest('lib_zeta_v1'));
  await writeAsset(root, 'assets/alpha', manifest('lib_alpha_v1'));
  // A folder without a manifest is not an asset; it must not break discovery.
  await mkdir(path.join(root, 'assets/notes'), { recursive: true });

  const paths = await discoverManifestPaths({ repo: root, shipped: SHIPPED });
  assert.deepEqual(
    paths.map((item) => path.relative(root, item).replaceAll(path.sep, '/')),
    [
      'examples/joint-animation/valve.asset.json',
      'assets/alpha/asset.manifest.json',
      'assets/zeta/asset.manifest.json',
    ],
  );

  // Passing the same file explicitly must not produce a second catalog entry.
  const again = await discoverManifestPaths({ repo: root, shipped: SHIPPED, extra: ['assets/alpha/asset.manifest.json'] });
  assert.equal(again.length, 3);
});

test('a manifest with no assets folder still works', async (t) => {
  const root = await tempRepo(t);
  const paths = await discoverManifestPaths({ repo: root, shipped: SHIPPED });
  assert.deepEqual(paths, [path.join(root, 'examples/joint-animation/valve.asset.json')]);
});

test('two files claiming one assetId is an error naming both', async (t) => {
  const root = await tempRepo(t);
  const first = await writeAsset(root, 'assets/one', manifest('lib_same_v1'));
  const second = await writeAsset(root, 'assets/two', manifest('lib_same_v1'));

  await assert.rejects(
    readManifests([path.join(first, 'asset.manifest.json'), path.join(second, 'asset.manifest.json')]),
    (error) => {
      assert.match(error.message, /lib_same_v1/);
      assert.match(error.message, /assets[/\\]one/);
      assert.match(error.message, /assets[/\\]two/);
      return true;
    },
  );
});

test('readManifests rejects something that is not a manifest', async (t) => {
  const root = await tempRepo(t);
  const dir = path.join(root, 'assets/broken');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'asset.manifest.json'), '{"assetId":"lib_broken_v1"}');

  await assert.rejects(readManifests([path.join(dir, 'asset.manifest.json')]), /not an asset manifest/);
});

test('buildLibrary copies GLBs, rewrites their URIs and sorts the catalog', async (t) => {
  const root = await tempRepo(t);
  await writeAsset(root, 'assets/gate-valve', manifest('lib_gate_valve_v1'), 'first-glb');
  await writeAsset(root, 'assets/pump', manifest('lib_pump_v1', '1.2.3'), 'second-glb');

  const out = path.join(root, 'library');
  const result = await buildLibrary({ root, shipped: SHIPPED, out, documents: [] });

  assert.equal(result.manifests.length, 3);
  assert.equal(result.glbCount, 3);
  assert.deepEqual(
    result.manifests.map((item) => item.assetId),
    ['lib_valve_demo_v1', 'lib_gate_valve_v1', 'lib_pump_v1'],
  );

  const catalog = JSON.parse(await readFile(path.join(out, 'catalog.json'), 'utf8'));
  assert.deepEqual(
    catalog.map((item) => item.glb.uri),
    ['glb/lib_valve_demo_v1.glb', 'glb/lib_gate_valve_v1.glb', 'glb/lib_pump_v1.glb'],
  );
  assert.equal(await readFile(path.join(out, 'glb/lib_gate_valve_v1.glb'), 'utf8'), 'first-glb');
  assert.equal(catalog[2].version, '1.2.3');

  // The source manifest on disk must not be rewritten by staging.
  const source = JSON.parse(await readFile(path.join(root, 'assets/gate-valve/asset.manifest.json'), 'utf8'));
  assert.equal(source.glb.uri, 'model.glb');
});

test('a removed conversion leaves no GLB behind', async (t) => {
  const root = await tempRepo(t);
  await writeAsset(root, 'assets/pump', manifest('lib_pump_v1'));
  const out = path.join(root, 'library');

  assert.equal((await buildLibrary({ root, shipped: SHIPPED, out, documents: [] })).glbCount, 2);

  await rm(path.join(root, 'assets/pump'), { recursive: true, force: true });
  const rebuilt = await buildLibrary({ root, shipped: SHIPPED, out, documents: [] });

  assert.equal(rebuilt.glbCount, 1);
  assert.deepEqual(rebuilt.manifests.map((item) => item.assetId), ['lib_valve_demo_v1']);
  await assert.rejects(readFile(path.join(out, 'glb/lib_pump_v1.glb')), /ENOENT/);
});

test('a manifest whose GLB is gone fails with the command that regenerates it', async (t) => {
  const root = await tempRepo(t);
  await writeAsset(root, 'assets/lost', manifest('lib_lost_v1'), null);

  await assert.rejects(
    buildLibrary({ root, out: path.join(root, 'library'), documents: [] }),
    /Asset "lib_lost_v1" has no GLB[\s\S]*pnpm asset/,
  );
});

test('nothing is written when a duplicate assetId is present', async (t) => {
  const root = await tempRepo(t);
  await writeAsset(root, 'assets/one', manifest('lib_valve_demo_v1'));
  const out = path.join(root, 'library');

  await assert.rejects(buildLibrary({ root, shipped: SHIPPED, out, documents: [] }), /claimed twice/);
  await assert.rejects(readFile(path.join(out, 'catalog.json'), 'utf8'), /ENOENT/);
});
