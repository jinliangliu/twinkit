import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PartLibrary,
  bindInstance,
  buildCatalog,
  createDraft,
  instantiatePart,
  interfaceCandidates,
  instanceInterfaces,
  removeInterface,
  renameInterface,
  setInterface,
  validateInterfaceName,
  validateInterfaceTarget,
} from '../dist/index.js';

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const manifest = {
  schemaVersion: 1, assetId: 'valve_geometry', version: '1.0.0', units: 'm',
  rootId: 'valve', triangleCount: 12, glb: { uri: './valve.glb', bytes: 10 },
  source: { type: 'gltf', name: 'valve.gltf' },
  nodes: [
    { id: 'valve', name: 'Valve', kind: 'part', meshIndex: 0, transform: identity },
    { id: 'stem', name: 'Stem', kind: 'part', meshIndex: 1, transform: identity },
  ],
  anchors: [
    { id: 'inlet', nodeId: 'valve', name: 'Inlet', kind: 'mount', position: [0, 0, 0], axis: [1, 0, 0], socket: { radius: 0.1, role: 'port' } },
    { id: 'outlet', nodeId: 'valve', kind: 'mount', position: [0, 1, 0], axis: [-1, 0, 0], socket: { radius: 0.1, role: 'plug' } },
    { id: 'stem_top', nodeId: 'stem', kind: 'center', position: [0, 2, 0], axis: [0, 1, 0], derived: true },
  ],
};

function template() {
  return {
    schemaVersion: 1,
    partId: 'valve',
    version: '1.0.0',
    assets: [{ assetId: 'valve_geometry', version: '1.0.0' }],
    nodes: [
      { id: 'part_root', assetId: 'valve_geometry', assetNodeId: 'valve', position: [0, 0, 0], rotation: [0, 0, 0, 1], constraint: 'fixed', axis: [0, 1, 0] },
    ],
    interfaces: {},
  };
}

test('interfaceCandidates 只列出指定 CAD 零件的锚点并保留 socket/derived 语义', () => {
  const all = interfaceCandidates(manifest);
  assert.deepEqual(all.map((item) => item.anchorId), ['inlet', 'outlet', 'stem_top']);
  assert.equal(all[0]?.label, 'Inlet · socket port r=0.1 m');
  assert.equal(all[2]?.derived, true);
  assert.equal(all[2]?.label, '≈ stem_top');
  const valveOnly = interfaceCandidates(manifest, 'valve');
  assert.deepEqual(valveOnly.map((item) => item.anchorId), ['inlet', 'outlet']);
  assert.deepEqual(interfaceCandidates(manifest, 'missing'), []);
});

test('接口名是稳定的小写契约，拒绝空格、大写与超长', () => {
  for (const name of ['inlet', 'outlet-a', 'port_2']) assert.doesNotThrow(() => validateInterfaceName(name));
  for (const name of ['Inlet', 'in let', '', 'a'.repeat(41), '2port']) {
    assert.throws(() => validateInterfaceName(name), /Interface name/);
  }
});

test('setInterface 返回新模板，不修改入参，并克隆 target', () => {
  const original = template();
  const target = { nodeId: 'part_root', anchorId: 'inlet' };
  const next = setInterface(original, 'inlet', target, [manifest]);
  assert.deepEqual(original.interfaces, {});
  assert.deepEqual(next.interfaces, { inlet: target });
  assert.notEqual(next.interfaces.inlet, target);
  target.anchorId = 'outlet';
  assert.equal(next.interfaces.inlet.anchorId, 'inlet');
});

test('替换同名接口不留下旧目标', () => {
  const first = setInterface(template(), 'port', { nodeId: 'part_root', anchorId: 'inlet' }, [manifest]);
  const second = setInterface(first, 'port', { nodeId: 'part_root', anchorId: 'outlet' }, [manifest]);
  assert.deepEqual(second.interfaces, { port: { nodeId: 'part_root', anchorId: 'outlet' } });
});

test('拒绝不存在的节点与锚点；无 manifest 时跳过锚点校验供 agent 声明', () => {
  const original = template();
  assert.throws(() => setInterface(original, 'x', { nodeId: 'nope', anchorId: 'inlet' }, [manifest]), /unknown node/);
  assert.throws(() => setInterface(original, 'x', { nodeId: 'part_root', anchorId: 'nope' }, [manifest]), /does not declare/);
  const otherAsset = { ...manifest, assetId: 'other_geometry' };
  assert.throws(() => setInterface(original, 'x', { nodeId: 'part_root', anchorId: 'inlet' }, [otherAsset]), /not in the current catalog/);
  // An agent without manifests may still author an interface; the asset id is
  // checked when the template is published against a real catalog.
  assert.deepEqual(setInterface(original, 'x', { nodeId: 'part_root', anchorId: 'inlet' }, []).interfaces.x,
    { nodeId: 'part_root', anchorId: 'inlet' });
});

test('子装配接口必须指向真实子装配', () => {
  const original = template();
  assert.throws(() => setInterface(original, 'x', { componentId: 'missing', interface: 'inlet' }, [manifest]), /unknown component/);
  const withComponent = {
    ...original,
    components: [{ id: 'child', template: { partId: 'child', version: '1.0.0' }, pose: { position: [0, 0, 0], rotation: [0, 0, 0, 1] } }],
  };
  const next = setInterface(withComponent, 'out', { componentId: 'child', interface: 'inlet' }, [manifest]);
  assert.deepEqual(next.interfaces.out, { componentId: 'child', interface: 'inlet' });
});

test('removeInterface 删除一个并保留其余；缺失名字是空操作', () => {
  let current = setInterface(template(), 'a', { nodeId: 'part_root', anchorId: 'inlet' }, [manifest]);
  current = setInterface(current, 'b', { nodeId: 'part_root', anchorId: 'outlet' }, [manifest]);
  const removed = removeInterface(current, 'a');
  assert.deepEqual(Object.keys(removed.interfaces), ['b']);
  assert.equal(removeInterface(removed, 'a'), removed);
});

test('renameInterface 保留目标，拒绝冲突与非法新名', () => {
  let current = setInterface(template(), 'a', { nodeId: 'part_root', anchorId: 'inlet' }, [manifest]);
  current = setInterface(current, 'b', { nodeId: 'part_root', anchorId: 'outlet' }, [manifest]);
  const renamed = renameInterface(current, 'a', 'c', [manifest]);
  assert.deepEqual(Object.keys(renamed.interfaces).sort(), ['b', 'c']);
  assert.deepEqual(renamed.interfaces.c, { nodeId: 'part_root', anchorId: 'inlet' });
  assert.throws(() => renameInterface(current, 'a', 'b', [manifest]), /already exists/);
  assert.throws(() => renameInterface(current, 'a', 'Bad', [manifest]), /Interface name/);
});

test('instanceInterfaces 把模板接口映射到展开节点，非实例节点返回空', () => {
  const library = new PartLibrary();
  let declared = setInterface(template(), 'inlet', { nodeId: 'part_root', anchorId: 'inlet' }, [manifest]);
  library.publish(declared);
  const catalog = buildCatalog([manifest]);
  const draft = createDraft({ assemblyId: 'station' });
  const instance = { id: 'v1', template: { partId: 'valve', version: '1.0.0' }, pose: { position: [0, 0, 0], rotation: [0, 0, 0, 1] } };
  const resolved = instantiatePart(draft, declared, instance, catalog, library);
  bindInstance(draft, {
    instanceId: 'v1', template: instance.template, pose: instance.pose,
    nodeIds: [...resolved.nodeIds.values()],
  });
  const expandedNodeId = resolved.nodeIds.get('part_root');
  assert.ok(expandedNodeId);
  const found = instanceInterfaces(draft, expandedNodeId, catalog, library);
  assert.deepEqual(found, [{ name: 'inlet', target: { nodeId: expandedNodeId, anchorId: 'inlet' } }]);
  assert.deepEqual(instanceInterfaces(draft, 'unrelated', catalog, library), []);
});

test('validateInterfaceTarget 拒绝 null、数组与缺失字段', () => {
  const original = template();
  assert.throws(() => validateInterfaceTarget(original, 'x', null, [manifest]), /must be an object/);
  assert.throws(() => validateInterfaceTarget(original, 'x', [], [manifest]), /must be an object/);
  assert.throws(() => validateInterfaceTarget(original, 'x', { nodeId: 'part_root' }, [manifest]), /anchorId/);
});
