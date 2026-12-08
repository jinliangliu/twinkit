import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PartLibrary, Workspace, bindInstance, buildCatalog, createDraft,
  instantiatePart, toDefinition,
} from '../dist/index.js';

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const manifest = {
  schemaVersion: 1, assetId: 'valve_geometry', version: '2.0.0', units: 'm',
  rootId: 'body_mesh', triangleCount: 24, glb: { uri: './valve.glb', bytes: 100 },
  source: { type: 'gltf', name: 'valve.gltf' },
  nodes: [
    { id: 'body_mesh', kind: 'part', meshIndex: 0, transform: identity },
    { id: 'wheel_mesh', kind: 'part', meshIndex: 1, transform: identity },
  ],
  anchors: [{ id: 'inlet', nodeId: 'body_mesh', kind: 'mount', position: [0, 0, 0], axis: [1, 0, 0],
    socket: { radius: 0.1, role: 'port' } }],
};
const catalog = buildCatalog([manifest]);

function template(version = '1.0.0') {
  return {
    schemaVersion: 1, partId: 'valve', version,
    assets: [{ assetId: 'valve_geometry', version: '2.0.0' }],
    nodes: [
      { id: 'body', assetId: 'valve_geometry', assetNodeId: 'body_mesh',
        position: [0, 0, 0], rotation: [0, 0, 0, 1], constraint: 'fixed', axis: [0, 1, 0] },
      { id: 'wheel', parentId: 'body', assetId: 'valve_geometry', assetNodeId: 'wheel_mesh',
        position: [0, 2, 0], rotation: [0, 0, 0, 1], constraint: 'revolute', axis: [0, 1, 0],
        pivot: [0, 0.5, 0], limits: [0, 90], dataBinding: 'PLC.default' },
    ],
    interfaces: { inlet: { nodeId: 'body', anchorId: 'inlet' } },
    parameters: [{ nodeId: 'wheel', fields: ['limits', 'dataBinding'] }],
  };
}

function workspaceWithPart() {
  const library = new PartLibrary();
  library.publish(template('1.0.0'));
  library.publish(template('2.0.0'));
  const draft = createDraft({ assemblyId: 'station' });
  const instance = {
    id: 'left', template: { partId: 'valve', version: '1.0.0' },
    pose: { position: [10, 0, 0], rotation: [0, 0, 0, 1] },
    overrides: { wheel: { limits: [10, 70] } },
  };
  const resolved = instantiatePart(draft, library.require('valve', '1.0.0'), instance, catalog);
  bindInstance(draft, {
    instanceId: 'left',
    template: instance.template,
    pose: instance.pose,
    overrides: instance.overrides,
    nodeIds: [...resolved.nodeIds.values()],
  });
  const workspace = new Workspace({ documents: [{ draft }], library });
  workspace.markExported();
  return { workspace, draft, library };
}

test('工作区往返保留模板仓库与实例绑定，且不改变文档基线', () => {
  const { workspace } = workspaceWithPart();
  const json = workspace.toJSON();
  assert.equal(json.parts.templates.length, 2);
  assert.equal(json.documents[0].bindings.length, 1);
  assert.equal(json.documents[0].baseline, workspace.active.baseline);
  const restored = Workspace.fromJSON(JSON.parse(JSON.stringify(json)));
  assert.ok(restored);
  assert.equal(restored.library.size, 2);
  assert.deepEqual(restored.library.versionsOf('valve').map((item) => item.version), ['1.0.0', '2.0.0']);
  assert.equal(restored.active.draft.partBindings.length, 1);
  assert.deepEqual(restored.active.draft.partBindings[0].overrides, { wheel: { limits: [10, 70] } });
  assert.equal(restored.isDirty(), false, '绑定是编辑会话元数据，不影响发布基线');
});

test('旧工作区 JSON（无 parts / bindings）仍可加载', () => {
  const legacy = {
    schemaVersion: 1,
    activeId: 'doc_1',
    documents: [{
      id: 'doc_1', baseline: '',
      draft: toDefinition(createDraft({ assemblyId: 'legacy' })),
    }],
  };
  const workspace = Workspace.fromJSON(legacy);
  assert.ok(workspace);
  assert.equal(workspace.library.size, 0);
  assert.equal(workspace.active.draft.partBindings, undefined);
  assert.equal(workspace.active.draft.assemblyId, 'legacy');
});

test('损坏的 bindings 不会丢弃文档；模板损坏则退化为空库', () => {
  const { workspace } = workspaceWithPart();
  const json = workspace.toJSON();
  json.parts = { schemaVersion: 99, templates: [] };
  json.documents[0].bindings = 'not-an-array';
  const restored = Workspace.fromJSON(json);
  assert.ok(restored);
  assert.equal(restored.library.size, 0);
  assert.equal(restored.active.draft.nodes.length, 2);
  assert.equal(restored.active.draft.partBindings, undefined);
});

test('发布契约里没有模板或绑定字段', () => {
  const { workspace } = workspaceWithPart();
  const json = workspace.toJSON();
  const definition = json.documents[0].draft;
  assert.equal('partBindings' in definition, false);
  assert.equal('parts' in definition, false);
  assert.equal('template' in definition.nodes[0], false);
  assert.equal(JSON.stringify(definition).includes('valve@'), false);
});
