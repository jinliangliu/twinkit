import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PartLibrary, bindInstance, buildCatalog, canConnect, clearOverride, connectPart,
  createDraft, instantiatePart, overrideSlots, setOverride, worldPose,
} from '../dist/index.js';

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const manifest = {
  schemaVersion: 1, assetId: 'pipe_geometry', version: '1.0.0', units: 'm',
  rootId: 'pipe', triangleCount: 12, glb: { uri: './pipe.glb', bytes: 10 },
  source: { type: 'gltf', name: 'pipe.gltf' },
  nodes: [
    { id: 'pipe', name: 'Pipe', kind: 'part', meshIndex: 0, transform: identity },
  ],
  anchors: [
    { id: 'left', nodeId: 'pipe', kind: 'mount', position: [-1, 0, 0], axis: [1, 0, 0], socket: { radius: 0.1, role: 'port' } },
    { id: 'right', nodeId: 'pipe', kind: 'mount', position: [1, 0, 0], axis: [-1, 0, 0], socket: { radius: 0.1, role: 'plug' } },
  ],
};
const valveManifest = {
  ...manifest, assetId: 'valve_geometry', version: '1.0.0', rootId: 'valve',
  nodes: [{ id: 'valve', name: 'Valve', kind: 'part', meshIndex: 0, transform: identity }],
  anchors: [{ id: 'inlet', nodeId: 'valve', kind: 'mount', position: [0, 0, 0], axis: [1, 0, 0], socket: { radius: 0.1, role: 'plug' } }],
};
const catalog = buildCatalog([manifest, valveManifest]);

function baseDraft() {
  const draft = createDraft({ assemblyId: 'station' });
  draft.nodes.push(
    { id: 'pipe_a', assetId: 'pipe_geometry', assetNodeId: 'pipe', position: [0, 0, 0], rotation: [0, 0, 0, 1], constraint: 'fixed', axis: [0, 1, 0] },
    { id: 'valve_b', assetId: 'valve_geometry', assetNodeId: 'valve', position: [5, 2, 0], rotation: [0, 0, 0, 1], constraint: 'fixed', axis: [0, 1, 0] },
  );
  return draft;
}

test('connectPart 吸附后建立父子并设置安装关节，世界位姿不变', () => {
  const draft = baseDraft();
  const before = worldPose(draft, 'valve_b');
  const result = connectPart(draft, [manifest, valveManifest], {
    childId: 'valve_b', childAnchorId: 'inlet',
    target: { nodeId: 'pipe_a', anchorId: 'left' },
    constraint: 'revolute', axis: [0, 1, 0], limits: [0, 90],
  });
  assert.equal(result.parentId, 'pipe_a');
  assert.equal(draft.nodes.find((node) => node.id === 'valve_b').parentId, 'pipe_a');
  assert.equal(draft.nodes.find((node) => node.id === 'valve_b').constraint, 'revolute');
  assert.deepEqual(draft.nodes.find((node) => node.id === 'valve_b').limits, [0, 90]);
  // The child moved to the anchor, so its world pose is not the pre-connect one;
  // but after reparenting it must equal the pose it had right after snapping.
  const after = worldPose(draft, 'valve_b');
  assert.ok(Math.hypot(...after.position.map((v, i) => v - result.snap.to[i])) < 1e-6);
  assert.ok(Math.hypot(...before.position.map((v, i) => v - after.position[i])) > 1);
});

test('connectPart 固定连接清除行程与 pivot，避免固定关节仍显示限位', () => {
  const draft = baseDraft();
  const child = draft.nodes.find((node) => node.id === 'valve_b');
  child.limits = [0, 90];
  child.pivot = [0, 0, 0];
  connectPart(draft, [manifest, valveManifest], {
    childId: 'valve_b', childAnchorId: 'inlet',
    target: { nodeId: 'pipe_a', anchorId: 'left' },
    constraint: 'fixed',
  });
  const after = draft.nodes.find((node) => node.id === 'valve_b');
  assert.equal(after.constraint, 'fixed');
  assert.equal(after.limits, undefined);
  assert.equal(after.pivot, undefined);
});

test('connectPart 拒绝自连与环，且失败后草稿完全不变', () => {
  const draft = baseDraft();
  assert.throws(() => connectPart(draft, [manifest, valveManifest], {
    childId: 'pipe_a', childAnchorId: 'left', target: { nodeId: 'pipe_a', anchorId: 'right' },
  }), /itself/);
  // Make valve_b a parent of pipe_a, then try to connect pipe_a under valve_b.
  draft.nodes.find((node) => node.id === 'valve_b').parentId = undefined;
  draft.nodes.find((node) => node.id === 'pipe_a').parentId = 'valve_b';
  const snapshot = structuredClone(draft.nodes);
  assert.equal(canConnect(draft, 'valve_b', 'pipe_a'), false);
  assert.throws(() => connectPart(draft, [manifest, valveManifest], {
    childId: 'valve_b', childAnchorId: 'inlet', target: { nodeId: 'pipe_a', anchorId: 'left' },
  }), /descendant/);
  assert.deepEqual(draft.nodes, snapshot);
});

test('connectPart 在吸附后失败会整体回滚，不留半连接状态', () => {
  const draft = baseDraft();
  const snapshot = structuredClone(draft.nodes);
  // A missing anchor resolves before moving; a validation failure of the joint
  // happens after snapping, which is the case this test isolates.
  assert.throws(() => connectPart(draft, [manifest, valveManifest], {
    childId: 'valve_b', childAnchorId: 'inlet',
    target: { nodeId: 'pipe_a', anchorId: 'left' },
    constraint: 'revolute',
    limits: [90, 0],
  }));
  assert.deepEqual(draft.nodes, snapshot);
});

test('overrideSlots 报告开放字段、继承值与当前覆盖', () => {
  const library = new PartLibrary();
  library.publish({
    schemaVersion: 1, partId: 'valve', version: '1.0.0',
    assets: [{ assetId: 'valve_geometry', version: '1.0.0' }],
    nodes: [{ id: 'v', assetId: 'valve_geometry', assetNodeId: 'valve', position: [0, 0, 0], rotation: [0, 0, 0, 1],
      constraint: 'revolute', axis: [0, 1, 0], pivot: [0, 0, 0], limits: [0, 90], dataBinding: 'PLC.default' }],
    interfaces: {},
    parameters: [{ nodeId: 'v', fields: ['limits', 'dataBinding'] }],
  });
  const draft = createDraft({ assemblyId: 'x' });
  const instance = { id: 'valve1', template: { partId: 'valve', version: '1.0.0' }, pose: { position: [0, 0, 0], rotation: [0, 0, 0, 1] } };
  const resolved = instantiatePart(draft, library.require('valve', '1.0.0'), instance, catalog);
  bindInstance(draft, {
    instanceId: 'valve1', template: instance.template, pose: instance.pose,
    nodeIds: [...resolved.nodeIds.values()],
  });
  const slots = overrideSlots(draft, 'valve1', library);
  assert.equal(slots.length, 1);
  assert.deepEqual(slots[0].fields, ['limits', 'dataBinding']);
  assert.deepEqual(slots[0].inherited, { limits: [0, 90], dataBinding: 'PLC.default' });
  assert.deepEqual(slots[0].overriding, {});
});

test('setOverride 只改参数与绑定，不重建节点、不丢摆放', () => {
  const library = new PartLibrary();
  library.publish({
    schemaVersion: 1, partId: 'valve', version: '1.0.0',
    assets: [{ assetId: 'valve_geometry', version: '1.0.0' }],
    nodes: [{ id: 'v', assetId: 'valve_geometry', assetNodeId: 'valve', position: [0, 0, 0], rotation: [0, 0, 0, 1],
      constraint: 'revolute', axis: [0, 1, 0], pivot: [0, 0, 0], limits: [0, 90], dataBinding: 'PLC.default' }],
    interfaces: {}, parameters: [{ nodeId: 'v', fields: ['limits', 'dataBinding'] }],
  });
  const draft = createDraft({ assemblyId: 'x' });
  const instance = { id: 'v1', template: { partId: 'valve', version: '1.0.0' }, pose: { position: [3, 0, 0], rotation: [0, 0, 0, 1] } };
  const resolved = instantiatePart(draft, library.require('valve', '1.0.0'), instance, catalog);
  bindInstance(draft, { instanceId: 'v1', template: instance.template, pose: instance.pose, nodeIds: [...resolved.nodeIds.values()] });
  const draftNodeId = [...resolved.nodeIds.values()][0];
  const nodeBefore = draft.nodes.find((node) => node.id === draftNodeId);
  const identity = nodeBefore;

  setOverride(draft, 'v1', 'v', { limits: [10, 60], dataBinding: 'PLC.left' }, library);
  assert.equal(draft.nodes.find((node) => node.id === draftNodeId), identity, '节点对象不得被替换');
  assert.deepEqual(draft.nodes.find((node) => node.id === draftNodeId).limits, [10, 60]);
  assert.equal(draft.nodes.find((node) => node.id === draftNodeId).dataBinding, 'PLC.left');
  assert.deepEqual(draft.partBindings[0].overrides, { v: { limits: [10, 60], dataBinding: 'PLC.left' } });

  assert.throws(() => setOverride(draft, 'v1', 'v', { limits: [0, 180] }, library), /不能扩宽/);
  assert.deepEqual(draft.nodes.find((node) => node.id === draftNodeId).limits, [10, 60]);

  clearOverride(draft, 'v1', 'v', 'limits', library);
  assert.deepEqual(draft.nodes.find((node) => node.id === draftNodeId).limits, [0, 90], '恢复模板继承值');
  assert.equal(draft.partBindings[0].overrides.v.limits, undefined);
  assert.equal(draft.partBindings[0].overrides.v.dataBinding, 'PLC.left');
});
