import assert from 'node:assert/strict';
import test from 'node:test';

import { buildCatalog, createDraft, instantiatePart, preflight, resolvePart, worldPose } from '../dist/index.js';

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const manifest = {
  schemaVersion: 1,
  assetId: 'valve_geometry',
  version: '2.0.0',
  units: 'm',
  rootId: 'body_mesh',
  triangleCount: 24,
  glb: { uri: './valve.glb', bytes: 100 },
  source: { type: 'gltf', name: 'valve.gltf' },
  nodes: [
    { id: 'body_mesh', name: 'Body', kind: 'part', meshIndex: 0, transform: identity },
    { id: 'wheel_mesh', kind: 'part', meshIndex: 1, transform: identity },
  ],
  anchors: [{
    id: 'inlet', nodeId: 'body_mesh', kind: 'mount', position: [0, 0, 0], axis: [1, 0, 0],
    socket: { radius: 0.1, role: 'port' },
  }],
};

const catalog = buildCatalog([manifest]);
assert.deepEqual(catalog.issues, []);

function template() {
  return {
    schemaVersion: 1,
    partId: 'valve',
    version: '1.0.0',
    assets: [{ assetId: 'valve_geometry', version: '2.0.0' }],
    nodes: [
      {
        id: 'body', assetId: 'valve_geometry', assetNodeId: 'body_mesh',
        position: [1, 0, 0], rotation: [0, 0, 0, 1], constraint: 'fixed', axis: [0, 1, 0],
      },
      {
        id: 'wheel', parentId: 'body', assetId: 'valve_geometry', assetNodeId: 'wheel_mesh',
        position: [0, 2, 0], rotation: [0, 0, 0, 1], constraint: 'revolute', axis: [0, 1, 0],
        pivot: [0, 0.5, 0], limits: [0, 90], dataBinding: 'PLC.default',
      },
    ],
    interfaces: { inlet: { nodeId: 'body', anchorId: 'inlet' } },
    parameters: [{ nodeId: 'wheel', fields: ['limits', 'dataBinding'] }],
    motion: {
      id: 'open', name: '打开', duration: 2, loop: 'once',
      tracks: [{ nodeId: 'wheel', keys: [{ time: 0, value: 20, ease: 'step' }, { time: 2, value: 60 }] }],
    },
  };
}

function instance(id = 'left') {
  return {
    id, template: { partId: 'valve', version: '1.0.0' },
    pose: { position: [10, 0, 0], rotation: [0, 0, 0, 1] },
  };
}

function freeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

test('两实例独立展开，节点、parent、安装接口与运动引用同步映射并通过发布校验', () => {
  const source = freeze(template());
  const snapshot = structuredClone(source);
  const first = freeze({ ...instance(), overrides: { wheel: { limits: [10, 70], dataBinding: 'PLC.left' } } });
  const second = { ...instance('right'), pose: { position: [-10, 0, 0], rotation: [0, 0, 0, 1] } };
  const draft = createDraft({ assemblyId: 'station' });
  const left = instantiatePart(draft, source, first, freeze(structuredClone(catalog)));
  const right = instantiatePart(draft, source, second, catalog);
  assert.equal(new Set(draft.nodes.map((node) => node.id)).size, 4);
  assert.deepEqual(left.nodeIds, new Map([['body', 'part_4_left_body'], ['wheel', 'part_4_left_wheel']]));
  assert.equal(left.nodes[1].parentId, left.nodeIds.get('body'));
  assert.equal(right.nodes[1].parentId, right.nodeIds.get('body'));
  assert.deepEqual(left.interfaces.inlet, { nodeId: left.nodeIds.get('body'), anchorId: 'inlet' });
  assert.equal(left.motion.id, 'part_4_left_open');
  assert.deepEqual(draft.motion.tracks.map((track) => track.nodeId), [left.nodeIds.get('wheel'), right.nodeIds.get('wheel')]);
  assert.deepEqual(worldPose(draft, left.nodeIds.get('wheel')).position, [11, 2, 0]);
  assert.deepEqual(worldPose(draft, right.nodeIds.get('wheel')).position, [-9, 2, 0]);
  assert.deepEqual(left.nodes[1].limits, [10, 70]);
  assert.deepEqual(right.nodes[1].limits, [0, 90]);
  assert.equal(left.nodes[1].dataBinding, 'PLC.left');
  assert.equal(right.nodes[1].dataBinding, 'PLC.default');
  assert.deepEqual(left.template, first.template);
  assert.deepEqual(left.assets, source.assets);
  const result = preflight(draft, [manifest]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.validation.issues, []);
  assert.equal(result.stats.motionKeys, 4);
  assert.deepEqual(result.unresolved, []);
  assert.deepEqual(result.warnings, []);
  left.nodes[1].limits[0] = 30;
  left.nodes[1].pivot[0] = 99;
  left.motion.tracks[0].keys[0].value = 40;
  left.assets[0].version = '9.0.0';
  left.interfaces.inlet.nodeId = 'changed';
  assert.equal(draft.nodes[1].limits[0], 10);
  assert.equal(draft.motion.tracks[0].keys[0].value, 20);
  draft.nodes[1].axis[0] = 1;
  draft.motion.tracks[0].keys[0].value = 25;
  assert.deepEqual(right.nodes[1].axis, [0, 1, 0]);
  assert.equal(draft.motion.tracks[1].keys[0].value, 20);
  assert.deepEqual(source, snapshot);
});

test('移除 override 恢复继承，解析不缓存旧值且不修改实例', () => {
  const source = template();
  const placed = { ...instance(), overrides: { wheel: { limits: [20, 60], dataBinding: 'PLC.custom' } } };
  const before = structuredClone(placed);
  assert.deepEqual(resolvePart(source, placed, catalog).nodes[1].limits, [20, 60]);
  assert.deepEqual(placed, before);
  delete placed.overrides.wheel.limits;
  const restored = resolvePart(source, placed, catalog);
  assert.deepEqual(restored.nodes[1].limits, [0, 90]);
  assert.equal(restored.nodes[1].dataBinding, 'PLC.custom');
  delete placed.overrides.wheel;
  assert.equal(resolvePart(source, placed, catalog).nodes[1].dataBinding, 'PLC.default');
});

test('命名空间稳定、与插入顺序无关且避免分隔符碰撞', () => {
  const source = template();
  const a = resolvePart(source, instance('a'), catalog);
  const b = resolvePart(source, instance('a_body'), catalog);
  assert.deepEqual(a, resolvePart(source, instance('a'), catalog));
  assert.ok(a.nodes.every((node) => !b.nodes.some((other) => other.id === node.id)));
  const draft = createDraft();
  instantiatePart(draft, source, instance('right'), catalog);
  const left = instantiatePart(draft, source, instance(), catalog);
  assert.deepEqual(left, resolvePart(source, instance(), catalog));
  const ambiguous = template();
  ambiguous.nodes[0].id = 'body_body';
  ambiguous.nodes[1].parentId = 'body_body';
  ambiguous.interfaces.inlet.nodeId = 'body_body';
  const c = resolvePart(ambiguous, instance('a'), catalog);
  assert.notEqual(c.nodes[0].id, b.nodes[0].id);
});

test('初始姿态组合到根节点，保留内部局部姿态、轴和 pivot', () => {
  const placed = instance();
  placed.pose.rotation = [0, 0, Math.SQRT1_2, Math.SQRT1_2];
  const result = resolvePart(template(), placed, catalog);
  assert.deepEqual(result.nodes[1].position, [0, 2, 0]);
  assert.deepEqual(result.nodes[1].rotation, [0, 0, 0, 1]);
  assert.deepEqual(result.nodes[1].axis, [0, 1, 0]);
  assert.deepEqual(result.nodes[1].pivot, [0, 0.5, 0]);
  const pose = worldPose({ ...createDraft(), nodes: result.nodes }, result.nodes[1].id);
  assert.deepEqual(pose.position, [8, 1, 0]);
});

test('拒绝缺失、范围版本、模板版本不匹配与 asset 版本不匹配', () => {
  for (const bad of [undefined, '', 'latest', '^1.0.0', '1.0', '1.0.0-beta']) {
    assert.throws(() => resolvePart({ ...template(), version: bad }, instance(), catalog), /精确版本/);
    const placed = instance();
    placed.template.version = bad;
    assert.throws(() => resolvePart(template(), placed, catalog), /精确版本/);
    const source = template();
    source.assets[0].version = bad;
    assert.throws(() => resolvePart(source, instance(), catalog), /精确版本/);
  }
  for (const ref of [{ partId: 'other', version: '1.0.0' }, { partId: 'valve', version: '2.0.0' }]) {
    assert.throws(() => resolvePart(template(), { ...instance(), template: ref }, catalog), /不匹配/);
  }
  assert.throws(() => resolvePart(template(), instance(), buildCatalog([{ ...manifest, version: '2.0.1' }])), /asset 精确版本/);
  assert.throws(() => resolvePart(template(), instance(), { entries: [], issues: [] }), /asset 精确版本/);
  assert.throws(() => resolvePart(template(), instance(), { ...catalog, entries: [...catalog.entries, ...catalog.entries] }), /asset 精确版本/);
});

test('只允许显式开放的覆盖，拒绝扩宽、非有限值、空值、结构及轴/pivot 覆盖', () => {
  for (const limits of [[-1, 90], [0, 91], [70, 20], [NaN, 90], [0, Infinity], [0], null, undefined]) {
    assert.throws(() => resolvePart(template(), { ...instance(), overrides: { wheel: { limits } } }, catalog));
  }
  for (const field of ['id', 'assetId', 'assetNodeId', 'parentId', 'position', 'rotation', 'constraint', 'axis', 'pivot', 'motion']) {
    assert.throws(() => resolvePart(template(), { ...instance(), overrides: { wheel: { [field]: null } } }, catalog), /不允许字段/);
  }
  for (const dataBinding of ['', '  ', null, undefined, 123]) {
    assert.throws(() => resolvePart(template(), { ...instance(), overrides: { wheel: { dataBinding } } }, catalog), /非空字符串/);
  }
  assert.throws(() => resolvePart(template(), { ...instance(), overrides: { body: { dataBinding: 'PLC.x' } } }, catalog), /不允许字段/);
  assert.throws(() => resolvePart(template(), { ...instance(), overrides: { missing: {} } }, catalog), /不存在的节点/);
  assert.throws(() => resolvePart(template(), { ...instance(), nodes: [] }, catalog), /不允许字段/);
  const closed = template();
  delete closed.parameters;
  assert.throws(() => resolvePart(closed, { ...instance(), overrides: { wheel: { limits: [0, 90] } } }, catalog), /不允许字段/);
});

test('收窄后仍校验运动范围，不静默 clamp 继承的关键帧', () => {
  assert.throws(() => resolvePart(template(), { ...instance(), overrides: { wheel: { limits: [30, 60] } } }, catalog), /运动超出/);
  for (const limits of [[0, 90], [20, 60]]) {
    const result = resolvePart(template(), { ...instance(), overrides: { wheel: { limits } } }, catalog);
    assert.deepEqual(result.nodes[1].limits, limits);
  }
});

test('拒绝模板非法内部 parent、运动、几何、安装接口与参数引用', () => {
  const mutations = [
    (source) => { source.nodes[1].parentId = 'missing'; },
    (source) => { source.nodes[0].parentId = 'wheel'; },
    (source) => { source.nodes[1].id = 'body'; },
    (source) => { delete source.nodes[1].parentId; },
    (source) => { source.motion.tracks[0].nodeId = 'missing'; },
    (source) => { source.motion.tracks[0].nodeId = 'body'; },
    (source) => { source.motion.tracks[0].keys[1].value = 91; },
    (source) => { source.motion.tracks[0].keys[1].time = 0; },
    (source) => { source.nodes[0].assetId = 'missing'; },
    (source) => { source.nodes[0].assetNodeId = 'missing'; },
    (source) => { source.nodes[0].assetNodeId = 'Body'; },
    (source) => { delete source.nodes[0].assetNodeId; },
    (source) => { source.interfaces.inlet.nodeId = 'wheel'; },
    (source) => { source.interfaces.inlet.nodeId = 'missing'; },
    (source) => { source.interfaces.inlet.anchorId = 'missing'; },
    (source) => { source.assets.push(source.assets[0]); },
    (source) => { source.parameters[0].nodeId = 'missing'; },
    (source) => { source.parameters[0].fields = ['axis']; },
    (source) => { source.parameters[0].fields = ['limits', 'limits']; },
    (source) => { source.parameters.push(source.parameters[0]); },
    (source) => { delete source.nodes[1].limits; },
    (source) => { source.schemaVersion = 2; },
    (source) => { source.nodes[1].axis = [0, 0, 0]; },
    (source) => { source.nodes[0].rotation = [0, 0, 0, 2]; },
    (source) => { source.nodes[0].position = [0, NaN, 0]; },
    (source) => { source.nodes[0].pivot = [0, 0, Infinity]; },
  ];
  for (const mutate of mutations) {
    const source = template();
    mutate(source);
    assert.throws(() => resolvePart(source, instance(), catalog), String(mutate));
  }
});

test('基本输入与 pose 校验拒绝坏值', () => {
  for (const id of ['', '   ', undefined]) assert.throws(() => resolvePart(template(), { ...instance(), id }, catalog));
  for (const pose of [null, {}, { position: [0, 0], rotation: [0, 0, 0, 1] },
    { position: [0, 0, 0], rotation: [0, 0, 0, 0] }, { position: [Infinity, 0, 0], rotation: [0, 0, 0, 1] }]) {
    assert.throws(() => resolvePart(template(), { ...instance(), pose }, catalog));
  }
  assert.throws(() => resolvePart(template(), { ...instance(), overrides: null }, catalog));
  assert.throws(() => resolvePart(template(), { ...instance(), overrides: { wheel: null } }, catalog));
});

test('重复实例、目标冲突、非法输入与不兼容 motion 均原子失败', () => {
  const source = template();
  const draft = createDraft();
  instantiatePart(draft, source, instance(), catalog);
  const originalNodes = draft.nodes;
  const originalMotion = draft.motion;
  const before = structuredClone(draft);
  assert.throws(() => instantiatePart(draft, source, instance(), catalog), /命名空间/);
  const conflict = template();
  conflict.motion.duration = 3;
  assert.throws(() => instantiatePart(draft, conflict, instance('right'), catalog), /duration 与 loop/);
  conflict.motion.duration = 2;
  conflict.motion.loop = 'loop';
  assert.throws(() => instantiatePart(draft, conflict, instance('right'), catalog), /duration 与 loop/);
  assert.throws(() => instantiatePart(draft, source, { ...instance('right'), overrides: { wheel: { limits: [0, 91] } } }, catalog));
  assert.deepEqual(draft, before);
  assert.equal(draft.nodes, originalNodes);
  assert.equal(draft.motion, originalMotion);
});

test('同实例 ID 即使使用不同内部节点也被拒绝，不影响已有 draft', () => {
  const draft = createDraft();
  instantiatePart(draft, template(), instance(), catalog);
  const before = structuredClone(draft);
  const renamed = template();
  renamed.nodes[0].id = 'other_body';
  renamed.nodes[1].id = 'other_wheel';
  renamed.nodes[1].parentId = 'other_body';
  renamed.interfaces.inlet.nodeId = 'other_body';
  renamed.parameters[0].nodeId = 'other_wheel';
  renamed.motion.tracks[0].nodeId = 'other_wheel';
  assert.throws(() => instantiatePart(draft, renamed, instance(), catalog), /命名空间/);
  assert.deepEqual(draft, before);
});

test('prismatic 参数同样只能收窄，静态实例追加不丢失已有 motion', () => {
  const source = template();
  delete source.motion;
  source.nodes[1].constraint = 'prismatic';
  source.nodes[1].limits = [0, 0.2];
  const draft = createDraft();
  instantiatePart(draft, template(), instance(), catalog);
  const motion = structuredClone(draft.motion);
  const placed = { ...instance('slide'), overrides: { wheel: { limits: [0.05, 0.1] } } };
  const resolved = instantiatePart(draft, source, placed, catalog);
  assert.deepEqual(resolved.nodes[1].limits, [0.05, 0.1]);
  assert.deepEqual(draft.motion, motion);
  placed.overrides.wheel.limits = [0, 0.21];
  assert.throws(() => resolvePart(source, placed, catalog), /不能扩宽/);
  placed.overrides.wheel.limits = [0.1, 0.1];
  assert.deepEqual(resolvePart(source, placed, catalog).nodes[1].limits, [0.1, 0.1]);
});

test('已有 motion 的省略 loop 与显式 once 等价，元数据保持不变', () => {
  const draft = createDraft();
  const first = template();
  delete first.motion.loop;
  instantiatePart(draft, first, instance(), catalog);
  draft.motion.id = 'station_action';
  draft.motion.name = '整站动作';
  instantiatePart(draft, template(), instance('right'), catalog);
  assert.equal(draft.motion.id, 'station_action');
  assert.equal(draft.motion.name, '整站动作');
  assert.equal(draft.motion.loop, undefined);
  assert.equal(draft.motion.tracks.length, 2);
});

test('静态模板不创建 motion，单节点 asset 可省略 assetNodeId', () => {
  const source = template();
  source.nodes = [source.nodes[0]];
  delete source.nodes[0].assetNodeId;
  delete source.parameters;
  delete source.motion;
  const single = { ...manifest, nodes: [manifest.nodes[0]] };
  const draft = createDraft();
  const resolved = instantiatePart(draft, source, instance(), buildCatalog([single]));
  assert.equal(draft.motion, undefined);
  assert.equal(resolved.motion, undefined);
  assert.equal(draft.nodes[0].assetNodeId, undefined);
  assert.equal(preflight(draft, [single]).ok, true);
});
