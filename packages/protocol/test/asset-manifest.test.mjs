import assert from 'node:assert/strict';
import test from 'node:test';

import { isAssemblyDefinition, isAssetManifest, parseAssetManifest } from '../dist/index.js';

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

const manifest = {
  schemaVersion: 1,
  assetId: 'lib_valve_demo_v1',
  version: '1.0.0',
  displayName: 'Valve demo',
  units: 'm',
  rootId: 'root',
  triangleCount: 48,
  glb: { uri: 'valve.glb', bytes: 2048, sha256: 'a'.repeat(64) },
  source: { type: 'gltf', name: 'valve.glb' },
  bounds: { min: [-0.5, -0.1, -0.5], max: [0.5, 1.5, 0.5] },
  nodes: [
    { id: 'root', name: 'valve_body_01', kind: 'assembly', meshIndex: null, transform: identity },
    { id: 'occ_hw', name: 'valve_handwheel_01', parentId: 'root', kind: 'part', meshIndex: 2, transform: identity },
  ],
  compression: { preset: 'web', glbBytes: 2048, baselineBytes: 8192, reductionPercent: 75 },
};

const clone = (value) => JSON.parse(JSON.stringify(value));

test('parseAssetManifest accepts a manifest produced by the pipeline', () => {
  const parsed = parseAssetManifest(clone(manifest));
  assert.equal(parsed.assetId, manifest.assetId);
  assert.equal(parsed.nodes.length, 2);
});

test('parseAssetManifest rejects manifests that would crash the runtime', () => {
  const wrongUnits = clone(manifest);
  wrongUnits.units = 'mm';
  assert.throws(() => parseAssetManifest(wrongUnits), TypeError);

  const noGlb = clone(manifest);
  delete noGlb.glb;
  assert.equal(isAssetManifest(noGlb), false);

  const badTransform = clone(manifest);
  badTransform.nodes[0].transform = [1, 0, 0, 0];
  assert.equal(isAssetManifest(badTransform), false);

  const danglingParent = clone(manifest);
  danglingParent.nodes[1].parentId = 'occ_missing';
  assert.equal(isAssetManifest(danglingParent), false);

  const duplicateNode = clone(manifest);
  duplicateNode.nodes[1].id = 'root';
  assert.equal(isAssetManifest(duplicateNode), false);

  const emptyNodes = clone(manifest);
  emptyNodes.nodes = [];
  assert.equal(isAssetManifest(emptyNodes), false);
});

const assembly = {
  assemblyId: 'demo',
  version: '1.0.0',
  nodes: [
    { id: 'a', assetId: 'lib_a', transform: { position: [0, 0, 0], rotation: [0, 0, 0, 1] } },
    { id: 'b', assetId: 'lib_a', parentId: 'a', assetNodeId: 'occ_b', transform: { position: [0, 1, 0], rotation: [0, 0, 0, 1] } },
  ],
};

test('assembly definitions reject dangling parents and cycles', () => {
  assert.equal(isAssemblyDefinition(clone(assembly)), true);

  const dangling = clone(assembly);
  dangling.nodes[1].parentId = 'missing';
  assert.equal(isAssemblyDefinition(dangling), false);

  const cycle = clone(assembly);
  cycle.nodes[0].parentId = 'b';
  assert.equal(isAssemblyDefinition(cycle), false);

  const selfParent = clone(assembly);
  selfParent.nodes[0].parentId = 'a';
  assert.equal(isAssemblyDefinition(selfParent), false);

  const badAssetNodeId = clone(assembly);
  badAssetNodeId.nodes[1].assetNodeId = '';
  assert.equal(isAssemblyDefinition(badAssetNodeId), false);
});

test('anchors are optional and validated when present', () => {
  const withAnchors = clone(manifest);
  withAnchors.anchors = [
    { id: 'root/center', nodeId: 'root', kind: 'center', position: [0, 0.7, 0], axis: [0, 1, 0] },
    { id: 'root/face_+y', nodeId: 'root', name: 'Top face', kind: 'mount', position: [0, 1.5, 0], axis: [0, 1, 0], derived: true },
  ];
  const parsed = parseAssetManifest(withAnchors);
  assert.equal(parsed.anchors.length, 2);
  assert.equal(parsed.anchors[1].derived, true);

  const withSocket = clone(withAnchors);
  withSocket.anchors[1].socket = { radius: 0.025, role: 'port' };
  assert.deepEqual(parseAssetManifest(withSocket).anchors[1].socket, { radius: 0.025, role: 'port' });

  const badSocketRadius = clone(withSocket);
  badSocketRadius.anchors[1].socket.radius = 0;
  assert.throws(() => parseAssetManifest(badSocketRadius), /radius/);

  const badSocketRole = clone(withSocket);
  badSocketRole.anchors[1].socket.role = 'both';
  assert.throws(() => parseAssetManifest(badSocketRole), /role/);

  const zeroAxis = clone(withAnchors);
  zeroAxis.anchors[0].axis = [0, 0, 0];
  assert.throws(() => parseAssetManifest(zeroAxis), /zero vector/);

  const orphan = clone(withAnchors);
  orphan.anchors[0].nodeId = 'ghost';
  assert.throws(() => parseAssetManifest(orphan), /does not match any node id/);

  const duplicate = clone(withAnchors);
  duplicate.anchors[1].id = 'root/center';
  assert.throws(() => parseAssetManifest(duplicate), /more than once/);

  const badKind = clone(withAnchors);
  badKind.anchors[0].kind = 'socket';
  assert.throws(() => parseAssetManifest(badKind), /mount.*center/);

  const badPosition = clone(withAnchors);
  badPosition.anchors[0].position = [0, 'up', 0];
  assert.throws(() => parseAssetManifest(badPosition), TypeError);
});
