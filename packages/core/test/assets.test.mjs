import assert from 'node:assert/strict';
import test from 'node:test';

import { boundsCenter, boundsRadius, findAssetNode, resolveAssets } from '../src/assets.ts';

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function manifest(overrides = {}) {
  return {
    schemaVersion: 1,
    assetId: 'lib_valve_demo_v1',
    version: '1.0.0',
    units: 'm',
    rootId: 'root',
    triangleCount: 48,
    glb: { uri: 'valve.glb', bytes: 1024 },
    source: { type: 'gltf', name: 'valve.glb' },
    bounds: { min: [-0.5, -0.1, -0.5], max: [0.5, 1.5, 0.5] },
    nodes: [
      { id: 'root', name: 'valve_body_01', kind: 'assembly', meshIndex: null, transform: identity },
      { id: 'occ_hw', name: 'valve_handwheel_01', kind: 'part', meshIndex: 2, transform: identity },
    ],
    ...overrides,
  };
}

const definition = {
  assemblyId: 'demo',
  version: '1.0.0',
  nodes: [
    { id: 'body', assetId: 'lib_valve_demo_v1', assetNodeId: 'valve_body_01', transform: { position: [0, 0, 0], rotation: [0, 0, 0, 1] } },
    { id: 'handwheel', assetId: 'lib_valve_demo_v1', assetNodeId: 'occ_hw', transform: { position: [0, 1, 0], rotation: [0, 0, 0, 1] } },
  ],
};

test('resolveAssets binds definition nodes by asset name or occurrence id', () => {
  const resolution = resolveAssets(definition, [manifest()]);
  assert.deepEqual(resolution.missingAssetIds, []);
  assert.deepEqual(resolution.unresolved, []);
  assert.equal(resolution.bindings.length, 2);
  assert.equal(resolution.bindings[1]?.assetNode?.name, 'valve_handwheel_01');
  // A shared asset must not be counted twice.
  assert.equal(resolution.triangleCount, 48);
  assert.deepEqual(resolution.bounds?.max, [0.5, 1.5, 0.5]);
});

test('an empty definition counts none of the catalogue', () => {
  const resolution = resolveAssets(
    { assemblyId: 'empty', version: '1.0.0', units: 'm', nodes: [] },
    [manifest()],
  );

  assert.equal(resolution.triangleCount, 0);
  assert.equal(resolution.bounds, undefined);
  assert.equal(resolution.bindings.length, 0);
});

test('resolveAssets reports missing assets and missing asset nodes instead of throwing', () => {
  const broken = {
    assemblyId: 'demo',
    version: '1.0.0',
    nodes: [
      { id: 'body', assetId: 'lib_missing_v1', transform: { position: [0, 0, 0], rotation: [0, 0, 0, 1] } },
      { id: 'handwheel', assetId: 'lib_valve_demo_v1', assetNodeId: 'valve_does_not_exist', transform: { position: [0, 1, 0], rotation: [0, 0, 0, 1] } },
    ],
  };
  const resolution = resolveAssets(broken, [manifest()]);
  assert.deepEqual(resolution.missingAssetIds, ['lib_missing_v1']);
  assert.equal(resolution.unresolved.length, 2);
  assert.equal(resolution.unresolved[0]?.reason, 'missing-asset');
  assert.equal(resolution.unresolved[1]?.reason, 'missing-asset-node');
});

test('resolveAssets keeps the first manifest when an asset id is duplicated', () => {
  const second = manifest({ triangleCount: 999, version: '2.0.0' });
  const resolution = resolveAssets(definition, [manifest(), second]);
  assert.deepEqual(resolution.duplicateAssetIds, ['lib_valve_demo_v1']);
  assert.equal(resolution.assets.get('lib_valve_demo_v1')?.version, '1.0.0');
  assert.equal(resolution.triangleCount, 48);
});

test('findAssetNode prefers the stable id over a display name', () => {
  const named = manifest({
    nodes: [
      { id: 'occ_1', name: 'shared_name', kind: 'part', meshIndex: 0, transform: identity },
      { id: 'shared_name', name: 'other', kind: 'part', meshIndex: 1, transform: identity },
    ],
  });
  assert.equal(findAssetNode(named, 'shared_name')?.id, 'shared_name');
});

test('bounds helpers describe the box used for camera framing', () => {
  const bounds = { min: [-1, 0, -2], max: [3, 4, 2] };
  assert.deepEqual(boundsCenter(bounds), [1, 2, 0]);
  assert.equal(Number(boundsRadius(bounds).toFixed(4)), Number((Math.hypot(4, 4, 4) / 2).toFixed(4)));
});
