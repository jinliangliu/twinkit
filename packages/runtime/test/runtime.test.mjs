import assert from 'node:assert/strict';
import test from 'node:test';

import { TwinRuntime } from '../dist/index.js';

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

const definition = {
  assemblyId: 'runtime_demo',
  version: '1.0.0',
  nodes: [
    {
      id: 'body',
      assetId: 'lib_valve_demo_v1',
      assetNodeId: 'valve_body_01',
      transform: { position: [0, 0, 0], rotation: [0, 0, 0, 1] },
      constraints: [{ type: 'fixed', axis: [0, 1, 0] }],
    },
    {
      id: 'handwheel',
      assetId: 'lib_valve_demo_v1',
      assetNodeId: 'occ_hw',
      parentId: 'body',
      transform: { position: [0, 1, 0], rotation: [0, 0, 0, 1] },
      constraints: [
        { type: 'revolute', axis: [0, 1, 0], limits: [0, 90], dataBinding: 'PLC.valve_01_status' },
      ],
    },
  ],
};

const assetManifest = {
  schemaVersion: 1,
  assetId: 'lib_valve_demo_v1',
  version: '1.0.0',
  units: 'm',
  rootId: 'root',
  triangleCount: 48,
  glb: { uri: 'valve.glb', bytes: 2048 },
  source: { type: 'gltf', name: 'valve.glb' },
  bounds: { min: [-0.5, -0.1, -0.5], max: [0.5, 1.5, 0.5] },
  nodes: [
    { id: 'root', name: 'valve_body_01', kind: 'assembly', meshIndex: null, transform: identity },
    { id: 'occ_hw', name: 'valve_handwheel_01', kind: 'part', meshIndex: 1, transform: identity },
  ],
};

test('TwinRuntime resolves asset node names and bounds', () => {
  const runtime = new TwinRuntime({ definition, assets: [assetManifest] });
  assert.equal(runtime.assetNodeName('handwheel'), 'valve_handwheel_01');
  assert.equal(runtime.assetIdOf('handwheel'), 'lib_valve_demo_v1');
  assert.equal(runtime.bounds?.max[1], 1.5);
  assert.doesNotThrow(() => runtime.assertAssetsResolved());
});

test('TwinRuntime refuses definitions or manifests that break the contract', () => {
  assert.throws(() => new TwinRuntime({ definition: { nodes: [] } }), TypeError);
  assert.throws(
    () => new TwinRuntime({ definition, assets: [{ ...assetManifest, units: 'mm' }] }),
    TypeError,
  );
});

test('TwinRuntime fails loudly when a definition references a missing asset', () => {
  const broken = {
    ...definition,
    nodes: definition.nodes.map((node) => ({ ...node, assetId: 'lib_missing_v1' })),
  };
  const runtime = new TwinRuntime({ definition: broken, assets: [assetManifest] });
  assert.deepEqual(runtime.assetResolution.missingAssetIds, ['lib_missing_v1']);
  assert.throws(() => runtime.assertAssetsResolved(), /Unresolved asset bindings/);
});

test('telemetry only moves nodes bound to the signal', () => {
  const runtime = new TwinRuntime({ definition, assets: [assetManifest] });
  const moved = runtime.applyTelemetry({ type: 'telemetry', signal: 'PLC.valve_01_status', value: 120, ts: Date.now() });
  assert.equal(moved.length, 1);
  assert.equal(moved[0].id, 'handwheel');
  // Limits from the constraint still apply to the scene graph.
  assert.equal(moved[0].jointValue, 90);
  assert.throws(() => runtime.applyTelemetry({ type: 'telemetry', signal: 'x' }), TypeError);
});

test('control requests require a transport and a known node', () => {
  const runtime = new TwinRuntime({ definition, assets: [assetManifest] });
  assert.throws(
    () => runtime.requestControl({ type: 'control.request', nodeId: 'handwheel', command: 'setAngle', value: 30, nonce: 'n1' }),
    /No control transport/,
  );
  assert.throws(
    () => runtime.requestControl({ type: 'control.request', nodeId: 'ghost', command: 'setAngle', value: 30, nonce: 'n1' }),
    /Unknown node/,
  );
});
