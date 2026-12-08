import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PartLibrary, bindInstance, bindingOf, buildCatalog, createDraft,
  instantiatePart, previewBatchUpgrade, rebindMany, upgradableTargets,
} from '../dist/index.js';

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const manifest = {
  schemaVersion: 1, assetId: 'valve_geometry', version: '1.0.0', units: 'm',
  rootId: 'body', triangleCount: 8, glb: { uri: './valve.glb', bytes: 100 },
  source: { type: 'gltf', name: 'valve.gltf' },
  nodes: [
    { id: 'body', kind: 'part', meshIndex: 0, transform: identity },
    { id: 'wheel', kind: 'part', meshIndex: 1, transform: identity },
  ],
  anchors: [{ id: 'inlet', nodeId: 'body', kind: 'mount', position: [0, 0, 0], axis: [1, 0, 0] }],
};
const catalog = buildCatalog([manifest]);

function template(version, limit = 90) {
  return {
    schemaVersion: 1, partId: 'valve', version,
    assets: [{ assetId: 'valve_geometry', version: '1.0.0' }],
    nodes: [
      { id: 'body', assetId: 'valve_geometry', assetNodeId: 'body',
        position: [0, 0, 0], rotation: [0, 0, 0, 1], constraint: 'fixed', axis: [0, 1, 0] },
      { id: 'wheel', parentId: 'body', assetId: 'valve_geometry', assetNodeId: 'wheel',
        position: [0, 2, 0], rotation: [0, 0, 0, 1], constraint: 'revolute', axis: [0, 1, 0],
        pivot: [0, 0.5, 0], limits: [0, limit], dataBinding: 'PLC.default' },
    ],
    interfaces: { inlet: { nodeId: 'body', anchorId: 'inlet' } },
    parameters: [{ nodeId: 'wheel', fields: ['limits', 'dataBinding'] }],
    motion: {
      id: 'open', duration: 2, loop: 'once',
      tracks: [{ nodeId: 'wheel', keys: [{ time: 0, value: 20 }, { time: 2, value: 60 }] }],
    },
  };
}

function place(draft, library, id, version, x, overrides) {
  const instance = {
    id, template: { partId: 'valve', version },
    pose: { position: [x, 0, 0], rotation: [0, 0, 0, 1] },
    ...(overrides ? { overrides } : {}),
  };
  const resolved = instantiatePart(draft, library.require('valve', version), instance, catalog);
  bindInstance(draft, {
    instanceId: id, template: instance.template, pose: instance.pose,
    ...(overrides ? { overrides } : {}),
    nodeIds: [...resolved.nodeIds.values()],
    trackIds: resolved.motion?.tracks.map((track) => track.nodeId),
  });
  return resolved;
}

function setup() {
  const library = new PartLibrary();
  library.publish(template('1.0.0', 90));
  library.publish(template('2.0.0', 120));
  const draft = createDraft({ assemblyId: 'station' });
  place(draft, library, 'left', '1.0.0', 0, { wheel: { limits: [10, 70], dataBinding: 'PLC.left' } });
  place(draft, library, 'right', '1.0.0', 10, { wheel: { limits: [20, 80] } });
  return { library, draft };
}

test('upgradableTargets 只列出存在新版本的绑定', () => {
  const { library, draft } = setup();
  assert.deepEqual(upgradableTargets(draft, library), [
    { instanceId: 'left', toVersion: '2.0.0' },
    { instanceId: 'right', toVersion: '2.0.0' },
  ]);
  rebindMany(draft, upgradableTargets(draft, library), library, catalog);
  assert.deepEqual(upgradableTargets(draft, library), []);
});

test('previewBatchUpgrade 汇总两实例的渲染成本且不修改 draft', () => {
  const { library, draft } = setup();
  const before = JSON.stringify(draft);
  const review = previewBatchUpgrade(draft, upgradableTargets(draft, library), library, catalog);
  assert.equal(review.items.length, 2);
  assert.equal(review.nodeCountBefore, 4);
  assert.equal(review.nodeCountAfter, 4);
  assert.equal(review.replacedTracks, 2);
  assert.equal(review.dependencyChanges, 0);
  assert.equal(JSON.stringify(draft), before);
});

test('previewBatchUpgrade 报告模板字段变化，而非只比节点数', () => {
  const { library, draft } = setup();
  const review = previewBatchUpgrade(draft, upgradableTargets(draft, library), library, catalog);
  // v2 raises the wheel limit from 90 to 120; node list is identical.
  for (const item of review.items) {
    assert.equal(item.fieldChanges.limits, 1, `${item.instanceId} 应报告一个 limits 变化`);
    assert.equal(item.fieldChanges.addedNodes, 0);
    assert.equal(item.fieldChanges.removedNodes, 0);
    // The note carries the actual values, not just a count.
    assert.match(item.fieldChanges.notes.join(' '), /limits \(0, 90\) → \(0, 120\)/,
      `应给出具体前后值，实际 ${item.fieldChanges.notes.join(' ')}`);
  }
});

test('rebindMany 一次提交升级多个实例，版本、覆盖与运动轨道都更新', () => {
  const { library, draft } = setup();
  const review = rebindMany(draft, upgradableTargets(draft, library), library, catalog);
  assert.equal(review.items.length, 2);
  for (const id of ['left', 'right']) {
    const binding = bindingOf(draft, id);
    assert.equal(binding?.template.version, '2.0.0');
    // Overrides survive only where the new template still exposes the field.
    assert.deepEqual(binding?.overrides?.wheel?.limits, id === 'left' ? [10, 70] : [20, 80]);
  }
  assert.equal(draft.nodes.length, 4);
  assert.equal(draft.motion?.tracks.length, 2);
  const leftWheel = draft.nodes.find((node) => node.id.startsWith('part_4_left_') && node.id.endsWith('_wheel'));
  assert.deepEqual(leftWheel?.limits, [10, 70]);
});

test('批量拒绝重复实例、未知实例与无目标', () => {
  const { library, draft } = setup();
  assert.throws(() => previewBatchUpgrade(draft, [
    { instanceId: 'left', toVersion: '2.0.0' }, { instanceId: 'left', toVersion: '2.0.0' },
  ], library, catalog), /重复实例/);
  assert.throws(() => previewBatchUpgrade(draft, [
    { instanceId: 'missing', toVersion: '2.0.0' },
  ], library, catalog), /没有模板绑定/);
  assert.deepEqual(previewBatchUpgrade(draft, [], library, catalog).items, []);
});

test('任一目标失败则整批拒绝，draft 不被部分修改', () => {
  const { library, draft } = setup();
  const before = JSON.stringify(draft);
  assert.throws(() => rebindMany(draft, [
    { instanceId: 'left', toVersion: '2.0.0' },
    { instanceId: 'right', toVersion: '9.9.9' },
  ], library, catalog), /未找到 Part valve@9\.9\.9/);
  assert.equal(JSON.stringify(draft), before);
});

test('外部节点挂到将被移除的实例节点上时拒绝整批', () => {
  const { library, draft } = setup();
  const left = bindingOf(draft, 'left');
  draft.nodes.push({
    id: 'external', assetId: 'valve_geometry', assetNodeId: 'body',
    parentId: left?.nodeIds[0], position: [0, 0, 0], rotation: [0, 0, 0, 1], constraint: 'fixed', axis: [0, 1, 0],
  });
  const before = JSON.stringify(draft);
  assert.throws(() => rebindMany(draft, upgradableTargets(draft, library), library, catalog), /仍以它为父级/);
  assert.equal(JSON.stringify(draft), before);
});
