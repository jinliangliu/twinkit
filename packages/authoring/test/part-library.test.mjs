import assert from 'node:assert/strict';
import test from 'node:test';

import { PartLibrary, partKey, validatePartShape } from '../dist/index.js';

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function template(version = '1.0.0', partId = 'valve') {
  return {
    schemaVersion: 1, partId, version,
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

test('partKey 用长度前缀避免分隔符碰撞', () => {
  assert.notEqual(partKey('a:b', '1.0.0'), partKey('a', 'b:1.0.0'));
  assert.equal(partKey('valve', '1.0.0'), partKey('valve', '1.0.0'));
});

test('发布与取回：同 id 不同版本共存，按 semver 排序，latest 取最高', () => {
  const library = new PartLibrary();
  library.publish(template('1.0.0'));
  library.publish(template('2.0.0'));
  library.publish(template('1.10.0'));
  assert.equal(library.size, 3);
  assert.deepEqual(library.partIds, ['valve']);
  assert.deepEqual(library.versionsOf('valve').map((item) => item.version), ['1.0.0', '1.10.0', '2.0.0']);
  assert.equal(library.latest('valve').version, '2.0.0');
  assert.equal(library.get('valve', '1.0.0').version, '1.0.0');
  assert.equal(library.get('missing', '1.0.0'), undefined);
  assert.throws(() => library.require('missing', '1.0.0'), /未找到/);
});

test('同 id+version 不可覆盖，发布是原子且不可变的', () => {
  const library = new PartLibrary();
  library.publish(template());
  const changed = template();
  changed.nodes[1].limits = [0, 180];
  assert.throws(() => library.publish(changed), /immutable/);
  assert.deepEqual(library.require('valve', '1.0.0').nodes[1].limits, [0, 90]);
});

test('发布与取回都做边界克隆；外部改对象不改已发布版本', () => {
  const library = new PartLibrary();
  const source = template();
  library.publish(source);
  source.nodes[1].limits = [0, 180];
  source.nodes[1].dataBinding = 'PLC.hacked';
  assert.deepEqual(library.require('valve', '1.0.0').nodes[1].limits, [0, 90]);
  const fetched = library.get('valve', '1.0.0');
  fetched.nodes[1].limits = [10, 20];
  assert.deepEqual(library.require('valve', '1.0.0').nodes[1].limits, [0, 90]);
});

test('JSON 往返保留模板全集与精确版本', () => {
  const library = new PartLibrary();
  library.publish(template('1.0.0'));
  library.publish(template('2.0.0', 'pump'));
  const json = library.toJSON();
  assert.equal(json.schemaVersion, 1);
  assert.equal(json.templates.length, 2);
  const restored = PartLibrary.fromJSON(JSON.parse(JSON.stringify(json)));
  assert.ok(restored);
  assert.deepEqual(restored.partIds, ['pump', 'valve']);
  assert.equal(restored.require('valve', '1.0.0').nodes.length, 2);
  assert.equal(restored.require('pump', '2.0.0').version, '2.0.0');
});

test('损坏的 JSON 返回 undefined，不抛出也不产生半个库', () => {
  assert.equal(PartLibrary.fromJSON(null), undefined);
  assert.equal(PartLibrary.fromJSON({ schemaVersion: 2, templates: [] }), undefined);
  assert.equal(PartLibrary.fromJSON({ schemaVersion: 1, templates: 'x' }), undefined);
  const broken = template();
  delete broken.nodes[0].assetId;
  assert.equal(PartLibrary.fromJSON({ schemaVersion: 1, templates: [template(), broken] }), undefined);
});

test('结构校验拒绝无根、多根、重复节点、非法字段与非法接口', () => {
  assert.doesNotThrow(() => validatePartShape(template()));
  const noRoot = template();
  noRoot.nodes[0].parentId = 'wheel';
  assert.throws(() => validatePartShape(noRoot), /cycle|根节点/);
  const duplicate = template();
  duplicate.nodes[1].id = 'body';
  assert.throws(() => validatePartShape(duplicate), /parent|父节点/);
  const badVersion = template('1.0');
  assert.throws(() => validatePartShape(badVersion), /精确版本/);
  const badAnchor = template();
  badAnchor.interfaces = { inlet: { nodeId: 'nope', anchorId: 'inlet' } };
  assert.throws(() => validatePartShape(badAnchor), /不存在的节点/);
  const badParam = template();
  badParam.parameters = [{ nodeId: 'wheel', fields: ['pivot'] }];
  assert.throws(() => validatePartShape(badParam), /不允许覆盖字段/);
});
