import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PartLibrary, bindInstance, bindingOf, buildCatalog, createDraft,
  instantiatePart, preflight, previewRebind, rebindInstance, setBindingPose, toDefinition, unbindInstance,
} from '../dist/index.js';

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const manifestA = {
  schemaVersion: 1, assetId: 'valve_geometry', version: '2.0.0', units: 'm',
  rootId: 'body_mesh', triangleCount: 24, glb: { uri: './valve.glb', bytes: 100 },
  source: { type: 'gltf', name: 'valve.gltf' },
  nodes: [
    { id: 'body_mesh', name: 'Body', kind: 'part', meshIndex: 0, transform: identity },
    { id: 'wheel_mesh', kind: 'part', meshIndex: 1, transform: identity },
  ],
  anchors: [{ id: 'inlet', nodeId: 'body_mesh', kind: 'mount', position: [0, 0, 0], axis: [1, 0, 0],
    socket: { radius: 0.1, role: 'port' } }],
};
const catalog = buildCatalog([manifestA]);

function template(version = '1.0.0', limit = 90) {
  return {
    schemaVersion: 1, partId: 'valve', version,
    assets: [{ assetId: 'valve_geometry', version: '2.0.0' }],
    nodes: [
      { id: 'body', assetId: 'valve_geometry', assetNodeId: 'body_mesh',
        position: [0, 0, 0], rotation: [0, 0, 0, 1], constraint: 'fixed', axis: [0, 1, 0] },
      { id: 'wheel', parentId: 'body', assetId: 'valve_geometry', assetNodeId: 'wheel_mesh',
        position: [0, 2, 0], rotation: [0, 0, 0, 1], constraint: 'revolute', axis: [0, 1, 0],
        pivot: [0, 0.5, 0], limits: [0, limit], dataBinding: 'PLC.default' },
    ],
    interfaces: { inlet: { nodeId: 'body', anchorId: 'inlet' } },
    parameters: [{ nodeId: 'wheel', fields: ['limits', 'dataBinding'] }],
    motion: {
      id: 'open', name: '打开', duration: 2, loop: 'once',
      tracks: [{ nodeId: 'wheel', keys: [{ time: 0, value: 20 }, { time: 2, value: 60 }] }],
    },
  };
}

function setup() {
  const library = new PartLibrary();
  library.publish(template('1.0.0', 90));
  library.publish(template('2.0.0', 120));
  const draft = createDraft({ assemblyId: 'station' });
  const instance = {
    id: 'left', template: { partId: 'valve', version: '1.0.0' },
    pose: { position: [10, 0, 0], rotation: [0, 0, 0, 1] },
    overrides: { wheel: { limits: [10, 70], dataBinding: 'PLC.left' } },
  };
  const resolved = instantiatePart(draft, library.require('valve', '1.0.0'), instance, catalog);
  bindInstance(draft, {
    instanceId: 'left',
    template: { partId: 'valve', version: '1.0.0' },
    pose: instance.pose,
    overrides: instance.overrides,
    nodeIds: [...resolved.nodeIds.values()],
    trackIds: resolved.motion?.tracks.map((track) => track.nodeId),
  });
  return { library, draft, resolved };
}

test('绑定不进入发布契约；发布预检仍通过', () => {
  const { draft } = setup();
  assert.equal(draft.partBindings.length, 1);
  const definition = toDefinition(draft);
  assert.equal('partBindings' in definition, false);
  assert.equal(JSON.stringify(definition).includes('valve@'), false);
  const report = preflight(draft, [manifestA]);
  assert.equal(report.ok, true);
});

test('bindingOf / unbindInstance 按实例 id 查找且可移除', () => {
  const { draft } = setup();
  assert.equal(bindingOf(draft, 'left').template.version, '1.0.0');
  assert.equal(bindingOf(draft, 'missing'), undefined);
  const removed = unbindInstance(draft, 'left');
  assert.equal(removed.instanceId, 'left');
  assert.equal(draft.partBindings.length, 0);
  assert.equal(unbindInstance(draft, 'left'), undefined);
});

test('预览不修改草稿，报告节点/轨道/覆盖差异', () => {
  const { library, draft } = setup();
  const snapshot = structuredClone(draft);
  const preview = previewRebind(draft, bindingOf(draft, 'left'), library, catalog, '2.0.0');
  assert.deepEqual(preview.to, { partId: 'valve', version: '2.0.0' });
  assert.equal(preview.nodeCountBefore, 2);
  assert.equal(preview.nodeCountAfter, 2);
  assert.equal(preview.addedNodeIds.length, 2);
  assert.equal(preview.removedNodeIds.length, 2);
  assert.equal(preview.replacedTrackIds.length, 1);
  assert.deepEqual(preview.droppedOverrides, []);
  assert.deepEqual(draft, snapshot, '预览不得修改草稿');
});

test('重新解析保留实例摆放，替换节点与运动轨道，升级模板限位', () => {
  const { library, draft } = setup();
  // 编辑器移动实例时用 setBindingPose 记录新摆放；升级后应复现它。
  setBindingPose(draft, 'left', { position: [12, 3, -1], rotation: [0, 0, 0, 1] });
  const preview = rebindInstance(draft, 'left', library, catalog, '2.0.0');
  assert.equal(preview.from.version, '1.0.0');
  assert.equal(preview.to.version, '2.0.0');
  const binding = bindingOf(draft, 'left');
  assert.equal(binding.template.version, '2.0.0');
  assert.equal(draft.nodes.length, 2);
  const newRoot = draft.nodes.find((node) => node.id === binding.nodeIds[0]);
  assert.deepEqual(newRoot.position, [12, 3, -1], '重新解析使用记录的实例位姿');
  assert.deepEqual(newRoot.rotation, [0, 0, 0, 1]);
  const wheel = draft.nodes.find((node) => node.id === binding.nodeIds[1]);
  assert.deepEqual(wheel.limits, [10, 70], '覆盖在模板升级后仍生效');
  assert.equal(draft.motion.tracks.length, 1);
  assert.equal(draft.motion.tracks[0].nodeId === wheel.id, true);
  assert.equal(preflight(draft, [manifestA]).ok, true);
});

test('重新解析失败（模板版本不存在）时草稿完全不变', () => {
  const { library, draft } = setup();
  const snapshot = structuredClone(draft);
  assert.throws(() => rebindInstance(draft, 'left', library, catalog, '9.9.9'), /未找到/);
  assert.deepEqual(draft, snapshot);
});

test('裁剪掉覆盖字段的新模板会在预览中列出被丢弃的覆盖', () => {
  const { library, draft } = setup();
  const narrowed = template('3.0.0', 120);
  narrowed.parameters = [{ nodeId: 'wheel', fields: ['limits'] }];
  library.publish(narrowed);
  const preview = previewRebind(draft, bindingOf(draft, 'left'), library, catalog, '3.0.0');
  assert.deepEqual(preview.droppedOverrides, ['wheel.dataBinding']);
});

test('外部节点以旧实例节点为父时拒绝升级，草稿不变', () => {
  const { library, draft } = setup();
  const oldRoot = draft.nodes[0].id;
  draft.nodes.push({
    id: 'external', assetId: 'valve_geometry', assetNodeId: 'body_mesh', parentId: oldRoot,
    position: [0, 0, 0], rotation: [0, 0, 0, 1], constraint: 'fixed', axis: [0, 1, 0],
  });
  const snapshot = structuredClone(draft);
  assert.throws(() => rebindInstance(draft, 'left', library, catalog, '2.0.0'), /仍被外部节点/);
  assert.deepEqual(draft, snapshot);
});

test('重复绑定同一实例被拒绝，且不污染绑定表', () => {
  const { draft, resolved } = setup();
  assert.throws(() => bindInstance(draft, {
    instanceId: 'left', template: { partId: 'valve', version: '1.0.0' },
    pose: { position: [0, 0, 0], rotation: [0, 0, 0, 1] },
    nodeIds: [...resolved.nodeIds.values()],
  }), /已经绑定/);
  assert.equal(draft.partBindings.length, 1);
});
