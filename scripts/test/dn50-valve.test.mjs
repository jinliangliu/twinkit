import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { validateAssetManifest, validateAssemblyDefinition } from '../../packages/protocol/dist/index.js';
import { DOCUMENTS } from '../build-studio-library.js';
import { readGlbJson } from '../lib/glb.js';
import { pivotsForAsset } from '../backfill-pivots.js';
import {
  ASSET_ID,
  NODES,
  OUT_DIR,
  STEM_AXIS,
  deriveValveAsset,
  leverTriangles,
} from '../derive-dn50-valve.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// `assets/` is local CAD data, not tracked: on a fresh clone the skid GLB the
// valve is split from is absent, so only the geometry rules can run.
const localAssets = existsSync(path.join(repo, 'assets/pressure-regulation-skid-montajassem1/model.glb'));

test('the split moves the lever strip and stem top, and leaves the stem plate', () => {
  const positions = new Float32Array([
    // Lever strip: inside the 15 mm handle band beyond the stem plate.
    0.45, 0.846, 2.8052, 0.50, 0.846, 2.8052, 0.50, 0.8496, 2.8202,
    // Stem nut top: on the stem axis, above the stem plate.
    STEM_AXIS.x - 0.01, 0.8146, STEM_AXIS.z, STEM_AXIS.x + 0.01, 0.8146, STEM_AXIS.z,
    STEM_AXIS.x, 0.8146, STEM_AXIS.z + 0.005,
    // Stem plate top face: flat at the plate height, must stay with the body.
    STEM_AXIS.x, 0.8096, STEM_AXIS.z, STEM_AXIS.x + 0.02, 0.8096, STEM_AXIS.z,
    STEM_AXIS.x + 0.02, 0.8096, STEM_AXIS.z + 0.01,
    // Body wall: far from the stem, must stay with the body.
    0.28, 0.70, 2.70, 0.30, 0.70, 2.70, 0.30, 0.72, 2.70,
    // Strip crossed by the plate edge: one vertex short of xMin, body.
    0.37, 0.846, 2.805, 0.45, 0.846, 2.805, 0.45, 0.846, 2.82,
    // Stem-top rule crossed by the radius limit: one vertex at r = 35 mm, body.
    STEM_AXIS.x - 0.01, 0.82, STEM_AXIS.z, STEM_AXIS.x + 0.01, 0.82, STEM_AXIS.z,
    STEM_AXIS.x + 0.035, 0.82, STEM_AXIS.z,
  ]);
  const indices = new Uint32Array(positions.length / 3);
  for (let index = 0; index < indices.length; index += 1) indices[index] = index;
  assert.deepEqual([...leverTriangles(positions, indices)], [1, 1, 0, 0, 0, 0]);
});

test('the tracked lever example puts the revolute pivot on the stem axis', async () => {
  const definition = JSON.parse(
    await readFile(path.join(repo, 'examples/dn50-valve-lever/Assembly_Definition.json'), 'utf8'),
  );
  assert.deepEqual(validateAssemblyDefinition(definition), { ok: true, issues: [] });
  const body = definition.nodes.find((node) => node.id === 'valve_body');
  const lever = definition.nodes.find((node) => node.id === 'lever_handle');
  assert.equal(body.constraints[0].type, 'fixed');
  const joint = lever.constraints.find((constraint) => constraint.type === 'revolute');
  assert.deepEqual(joint.axis, [0, 1, 0]);
  assert.deepEqual(joint.limits, [0, 90]);
  assert.equal(joint.pivot[0], STEM_AXIS.x, 'pivot X sits on the stem axis');
  assert.equal(joint.pivot[2], STEM_AXIS.z, 'pivot Z sits on the stem axis');
  assert.equal(joint.dataBinding, 'PLC.dn50_lever_angle');
  assert.equal(definition.views?.[0]?.target, 'lever_handle');
  assert.equal(definition.motion.loop, 'pingpong');
  assert.deepEqual(
    definition.motion.tracks.map((track) => [track.nodeId, track.keys.map((key) => [key.time, key.value])]),
    [['lever_handle', [[0, 0], [4, 90]]]],
  );
});

test('Studio stages the valve lever as its reference example', () => {
  assert.ok(
    DOCUMENTS.includes('examples/dn50-valve-lever/Assembly_Definition.json'),
    'Load example / first run must stage the DN50 valve lever case',
  );
});

test(
  'the derived DN50 valve asset matches the script and splits 3184 triangles 2922/262',
  { skip: localAssets ? false : 'assets/ is not tracked; skid GLB not present' },
  async () => {
  const derived = await deriveValveAsset(repo);
  assert.deepEqual(validateAssetManifest(derived.manifest), { ok: true, issues: [] });
  assert.equal(derived.manifest.assetId, ASSET_ID);
  assert.equal(derived.manifest.rootId, NODES.root);
  assert.equal(derived.body.triangles, 2922);
  assert.equal(derived.lever.triangles, 262);
  assert.equal(derived.body.triangles + derived.lever.triangles, derived.manifest.triangleCount);

  // The committed asset is the script's output, byte for byte.
  const [diskGlb, diskManifest] = await Promise.all([
    readFile(path.join(repo, OUT_DIR, 'model.glb')),
    readFile(path.join(repo, OUT_DIR, 'asset.manifest.json'), 'utf8'),
  ]);
  assert.ok(diskGlb.equals(derived.glb), 'assets/dn50-butterfly-valve/model.glb drifted; run pnpm derive:valve');
  assert.equal(diskManifest, derived.manifestJson, 'assets/dn50-butterfly-valve/asset.manifest.json drifted');

  // The lever part holds the grip (x up to 0.5135) and the stem top; the body keeps the flanges.
  const lever = derived.lever;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let index = 0; index < lever.positions.length; index += 3) {
    maxX = Math.max(maxX, lever.positions[index]);
    maxY = Math.max(maxY, lever.positions[index + 1]);
  }
  assert.ok(Math.abs(maxX - 0.5135) < 1e-4, `lever grip tip at x ${maxX}`);
  assert.ok(Math.abs(maxY - 0.8496) < 1e-4, `lever top at y ${maxY}`);

  const json = readGlbJson(derived.glb);
  assert.deepEqual(json.nodes.map((node) => node.extras?.step2glb_occurrence_id).sort(), [
    NODES.root,
    NODES.body,
    NODES.lever,
  ]);
  assert.equal(derived.manifest.nodes.find((node) => node.id === NODES.lever).meshIndex, 1);
  assert.equal(derived.manifest.nodes.find((node) => node.id === NODES.body).meshIndex, 0);

  // Manifest pivots are the geometry centres the backfill expects.
  const { manifest, pivots } = await pivotsForAsset(path.join(repo, OUT_DIR));
  for (const node of manifest.nodes) {
    if (node.meshIndex === null) continue;
    assert.deepEqual(node.pivot, pivots.get(node.id), `${node.id} pivot drifted`);
  }
  },
);
