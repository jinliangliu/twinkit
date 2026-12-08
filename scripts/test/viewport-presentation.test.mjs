import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { Stage } from '../../packages/viewport/dist/stage.js';
import { PoseCache } from '../../packages/viewport/dist/pose-cache.js';
import { subtreeBounds } from '../../packages/viewport/dist/picking.js';

// 从 viewport 解析依赖，并加载相同的 ESM 入口，避免 CJS 副本破坏 instanceof。
const require = createRequire(new URL('../../packages/viewport/dist/stage.js', import.meta.url));
const { GroupNode, ModelNode } = await import(new URL('./index.js', pathToFileURL(require.resolve('@luma.gl/engine'))));
const { Matrix4 } = await import(new URL('./index.js', pathToFileURL(require.resolve('@math.gl/core'))));

function assertNear(actual, expected, message) {
  assert.equal(actual.length, expected.length, `${message}：维数`);
  for (let i = 0; i < expected.length; i++) {
    assert.ok(Number.isFinite(actual[i]) && Math.abs(actual[i] - expected[i]) < 1e-9,
      `${message}[${i}]：预期 ${expected[i]}，实际 ${actual[i]}`);
  }
}

function assertBox(actual, expected, message) {
  assert.ok(actual, `${message}：边界存在`);
  assertNear(actual.min, expected.min, `${message} min`);
  assertNear(actual.max, expected.max, `${message} max`);
}

const center = (box) => box.min.map((value, i) => (value + box.max[i]) / 2);
const subtract = (a, b) => a.map((value, i) => value - b[i]);
const scale = (point, amount) => point.map((value) => value * amount);

function geometry(id, point) {
  // ModelNode 只提供 CPU 边界，不创建或调用 GPU Model。
  return new GroupNode({
    id,
    children: [new ModelNode({
      id: `${id}:mesh`,
      model: {},
      bounds: [point.map((value) => value - 0.25), point.map((value) => value + 0.25)],
    })],
  });
}

function stageFixture() {
  // 跳过构造器中的 DOM、Device 和 AnimationLoop；布局方法均使用真实实现。
  const stage = Object.assign(Object.create(Stage.prototype), {
    cardStates: new Map(),
    cardMasks: new Map(),
    cardMaskKey: '',
    visibilityRevision: 0,
    structureVersion: 0,
    root: new GroupNode({ id: 'test-root' }),
    assets: new Map(),
    groups: new Map(),
    mounted: new Map(),
    ownerOf: new Map(),
    parentIdOf: new Map(),
    suppressed: new Set(),
    // 显式隐藏 + 其后代；绘制与取景读的是这一份。
    suppressedTree: new Set(),
    skipped: new Set(),
    baseLocal: new Map(),
    explodeOffset: new Map(),
    nodes: [],
    modelBounds: undefined,
    selection: undefined,
    explodeAmount: 0,
    explodeModeValue: 'parts',
    usePartColors: false,
    ground: { setBounds(bounds) { this.bounds = structuredClone(bounds); } },
    outline: {
      clear() {}, set(id, source) { this.prepare(id, source)(); },
      prepare(id, source) { return () => { this.id = id; this.source = source; }; },
    },
    // 构造器里的字段初始化在 Object.create 下不会执行，缓存与它的数据源
    // 必须显式补上，否则 worldBox 读的是一个不存在的缓存。
    poses: new PoseCache(),
    normalMatrices: new Map(),
  });
  stage.poseSource = {
    local: (nodeId) => stage.groups.get(nodeId)?.matrix,
    parent: (nodeId) => stage.parentIdOf.get(nodeId),
    bounds: (nodeId) => stage.mounted.get(nodeId)?.localBounds,
  };
  return stage;
}

function node(id, matrix = new Matrix4(), parentId) {
  return {
    id, assetId: 'test-asset', assetNodeId: id, parentId,
    position: [0, 0, 0], rotation: [0, 0, 0, 1], localMatrix: Array.from(matrix),
  };
}

function mountedFixture() {
  const stage = stageFixture();
  // 所有 authored pose 共用原点且不旋转，当前矩阵则包含平移、两级旋转和缩放。
  const definitions = [
    [node('body', new Matrix4().translate([5, -3, 2]).rotateZ(Math.PI / 2).scale([2, 2, 2])), [-3, 0, 0]],
    [node('module', new Matrix4().rotateY(Math.PI / 2), 'body'), [0, 0, 2]],
    [node('leaf', new Matrix4().rotateZ(-Math.PI / 2), 'module'), [-2, 0, 0]],
    [node('sensor', new Matrix4(), 'body'), [0, -2, 0]],
  ];
  stage.nodes = definitions.map(([entry]) => entry);
  for (const [entry, point] of definitions) {
    const group = new GroupNode({ id: `node:${entry.id}`, matrix: entry.localMatrix });
    const source = geometry(entry.id, point);
    group.add(source);
    stage.groups.set(entry.id, group);
    stage.baseLocal.set(entry.id, new Matrix4(entry.localMatrix));
    stage.parentIdOf.set(entry.id, entry.parentId);
    stage.mounted.set(entry.id, {
      group, source, asset: { tintable: false }, sourceMatrix: new Matrix4(),
      localBounds: subtreeBounds(source), tint: undefined,
    });
    (stage.groups.get(entry.parentId) ?? stage.root).add(group);
  }
  // build() 的收尾：层级与 group 矩阵都定型之后重建缓存索引。
  stage.poses.reset(stage.poseSource, stage.groups.keys());
  stage.refreshPresentation();
  return stage;
}

test('draw entries reuse static traversal and invalidate pose, masks, visibility and structure', () => {
  const stage = mountedFixture();
  for (const [id, mounted] of stage.mounted) mounted.source.traverse((node) => stage.ownerOf.set(node, id));
  let traversals = 0;
  const traverse = stage.root.traverse.bind(stage.root);
  stage.root.traverse = (...args) => { traversals++; return traverse(...args); };
  const first = stage.collectEntries();
  assert.equal(first.length, 4);
  assert.equal(stage.collectEntries(), first);
  assert.equal(traversals, 1, 'static frame must not traverse again');
  stage.setNodeMatrix('leaf', Array.from(new Matrix4().translate([2, 0, 0])));
  const moved = stage.collectEntries();
  assert.notEqual(moved, first);
  assert.equal(stage.collectEntries(), moved);
  stage.setHidden(['leaf']);
  assert.equal(stage.collectEntries().length, 3);
  stage.showAllNodes();
  assert.equal(stage.collectEntries().length, 4);
  stage.cardStates.set('test', { index: 0, targetId: 'leaf', ids: new Set(['leaf']) });
  const cards = stage.collectEntries();
  assert.equal(cards.find((entry) => stage.ownerOf.get(entry.node) === 'leaf').mask, 3);
  assert.equal(cards.find((entry) => stage.ownerOf.get(entry.node) === 'body').mask, 1);
  assert.equal(stage.collectEntries(), cards);
  stage.cardStates.clear();
  assert.ok(stage.collectEntries().every((entry) => entry.mask === 1));
  const beforeStructure = stage.collectEntries();
  stage.structureVersion++;
  assert.notEqual(stage.collectEntries(), beforeStructure);
});

const assembledBounds = { min: [0.5, -9.5, 1.5], max: [9.5, 1.5, 2.5] };
const assembledCenters = {
  body: [5, -9, 2], module: [5, 1, 2], leaf: [1, -3, 2], sensor: [9, -3, 2],
};
// 独立解析预期值，不调用 explodeOffsets 充当测试 oracle。
const reach = Math.hypot(9, 11, 1) * 0.5 * 0.35;
const partsDelta = {
  body: [0, -reach, 0], module: [0, reach, 0],
  leaf: scale([-4, 1, 0], reach / Math.sqrt(17)),
  sensor: scale([4, 1, 0], reach / Math.sqrt(17)),
};
const moduleDelta = scale([-2, 3, 0], reach / Math.sqrt(13));
const modulesDelta = {
  body: [0, reach, 0], module: moduleDelta, leaf: moduleDelta, sensor: [0, reach, 0],
};

function assertWorldDeltas(stage, deltas, amount) {
  for (const id of stage.nodeIds) {
    assertNear(subtract(center(stage.worldBox(id)), assembledCenters[id]), scale(deltas[id], amount),
      `${stage.explodeMode} ${amount} ${id} 世界位移`);
  }
  assertBox(stage.bounds, assembledBounds, '爆炸不改变装配边界');
  assertBox(stage.ground.bounds, stage.visibleBounds(), '地面使用当前可见边界');
}

test('place 直接叠加 parent-frame offset，不再受自身 rotation/scale 变换', () => {
  const stage = stageFixture();
  const base = new Matrix4().translate([7, -2, 4]).rotateZ(Math.PI / 2).scale([2, 3, 4]);
  const original = Array.from(base);
  const offset = [2, -3, 5];
  stage.groups.set('part', new GroupNode({ id: 'part' }));
  stage.explodeOffset.set('part', offset);

  for (const amount of [1, 0.35, 1, 0, 0.35, 0]) {
    stage.explodeAmount = amount;
    stage.place('part', base);
    const expected = [...original];
    for (let axis = 0; axis < 3; axis++) expected[12 + axis] += offset[axis] * amount;
    assertNear(stage.nodeMatrix('part'), expected, `place ${amount} 完整矩阵`);
    assert.deepEqual(Array.from(base), original, 'base 矩阵不可变');
    assert.deepEqual(offset, [2, -3, 5], 'offset 不可变');
  }
});

test('refreshPresentation 使用当前父矩阵与共享原点几何中心，世界位移正确', () => {
  const stage = mountedFixture();
  const authored = structuredClone(stage.nodes);
  for (const id of stage.nodeIds) {
    assertNear(center(stage.worldBox(id)), assembledCenters[id], `${id} 装配几何中心`);
  }
  assertBox(stage.bounds, assembledBounds, '旋转缩放后的装配边界');
  // body 的实际 Rz(90°)*S(2) 将世界 +Y 变为父坐标 +X，且缩短一半。
  assertNear(stage.explodeOffset.get('module'), [reach, 0, 0], '使用当前父矩阵逆而非 authored rotation');

  for (const amount of [1, 0.4, 0]) {
    stage.setExplode(amount);
    assertWorldDeltas(stage, partsDelta, amount);
  }
  assert.deepEqual(stage.nodes, authored, 'presentation 不改写 authored pose');
});

function snapshot(stage) {
  return structuredClone({
    bounds: stage.bounds,
    ground: stage.ground.bounds,
    nodes: stage.nodeIds.map((id) => ({
      id, matrix: stage.nodeMatrix(id), box: stage.worldBox(id), offset: stage.explodeOffset.get(id),
    })),
  });
}

test('Parts/Modules 在非零爆炸量下重复切换无漂移，并保持模块内部连接', () => {
  const stage = mountedFixture();
  const bases = [...stage.baseLocal].map(([id, matrix]) => [id, Array.from(matrix)]);
  const authored = structuredClone(stage.nodes);
  stage.setExplode(0.6);
  assertWorldDeltas(stage, partsDelta, 0.6);
  const parts = snapshot(stage);
  stage.setExplodeMode('modules');
  assertWorldDeltas(stage, modulesDelta, 0.6);
  assertNear(stage.explodeOffset.get('leaf'), [0, 0, 0], '嵌套模块叶子不单独分离');
  assertNear(stage.explodeOffset.get('sensor'), [0, 0, 0], '根模块叶子不单独分离');
  const modules = snapshot(stage);
  assert.notDeepEqual(parts.nodes, modules.nodes, '两种模式确实产生不同布局');

  for (let cycle = 0; cycle < 25; cycle++) {
    for (const [mode, expected, deltas] of [['parts', parts, partsDelta], ['modules', modules, modulesDelta]]) {
      stage.setExplodeMode(mode);
      assert.deepEqual(snapshot(stage), expected, `${mode} 第 ${cycle} 轮无漂移`);
      // 同值设置和显式刷新也不得把爆炸后的边界反馈到下一次计算。
      stage.setExplodeMode(mode);
      stage.refreshPresentation();
      stage.placeAll();
      assert.deepEqual(snapshot(stage), expected, `${mode} 第 ${cycle} 轮刷新幂等`);
      for (const amount of [0, 0.25, 1, 0.6]) {
        stage.setExplode(amount);
        assertWorldDeltas(stage, deltas, amount);
      }
      assert.deepEqual(snapshot(stage), expected, `${mode} 爆炸量往返无漂移`);
    }
  }
  stage.setExplode(0);
  for (const [id, matrix] of bases) assertNear(stage.nodeMatrix(id), matrix, `${id} 恢复装配矩阵`);
  assert.deepEqual([...stage.baseLocal].map(([id, matrix]) => [id, Array.from(matrix)]), bases, 'baseLocal 未被污染');
  assert.deepEqual(stage.nodes, authored, '反复切换不改写文档');
});

test('build 拆出子 source 后重新测量 localBounds，不残留原子树几何', async (t) => {
  for (const ownGeometry of [true, false]) {
    await t.test(ownGeometry ? '父 source 保留自身几何' : '父 source 只剩空容器', () => {
      const stage = stageFixture();
      const child = geometry('child', [0, 0, 0]);
      const sourceMatrix = new Matrix4().translate([20, 0, 0]);
      child.setMatrix(sourceMatrix);
      const parent = new GroupNode({
        id: 'parent', children: ownGeometry ? [geometry('own', [0, 0, 0]), child] : [child],
      });
      const fileRoot = new GroupNode({ id: 'file-root', children: [parent] });
      const template = new Map([['parent', parent], ['child', child]]);
      // 最小实例工厂：按裁剪集过滤装配后代，返回独立子树；不触碰模板。
      const cloneTree = (source, excluded) => {
        if (source instanceof ModelNode) {
          return new ModelNode({ id: source.id, matrix: source.matrix.clone(), model: {}, bounds: source.bounds });
        }
        const copy = new GroupNode({ id: source.id, matrix: source.matrix.clone() });
        for (const item of source.children ?? []) {
          if (!excluded.has(item)) copy.add(cloneTree(item, excluded));
        }
        return copy;
      };
      stage.assets.set('test-asset', {
        assetId: 'test-asset', tintable: false,
        manifest: { rootId: 'parent', nodes: [{ id: 'parent' }, { id: 'child', parentId: 'parent' }] },
        byNodeId: template,
        parentOf: new Map([[parent, fileRoot], [child, parent]]),
        tint() {},
        instantiate(source, excluded) {
          const root = cloneTree(source, excluded);
          root.setMatrix(new Matrix4());
          return { source: root, tint() {}, destroy() {} };
        },
      });
      const before = subtreeBounds(parent);
      assertNear(before.max, [20.25, 0.25, 0.25], '拆分前父 source 包含远端子几何');
      const nodes = [node('parent'), node('child', sourceMatrix, 'parent')];
      const ownBounds = { min: [-0.25, -0.25, -0.25], max: [0.25, 0.25, 0.25] };
      const parentTemplateChildren = [...parent.children];

      // setNodes 执行真实 release/build/refreshPresentation/placeAll，连续重建验证恢复流程。
      for (let rebuild = 0; rebuild < 3; rebuild++) {
        stage.setNodes(nodes);
        stage.setExplode(0);
        assert.deepEqual(stage.skippedNodes, [], '两个 source 均挂载成功');
        const parentSource = stage.mounted.get('parent').source;
        const childSource = stage.mounted.get('child').source;
        assert.notEqual(parentSource, parent, '父使用独立实例，模板不变');
        assert.notEqual(childSource, child, '子使用独立实例，模板不变');
        assert.deepEqual([...parent.children], parentTemplateChildren, '装配不拆改模板子树');
        assert.equal(parentSource.children.some((item) => item.id === 'child'), false, '父实例裁掉装配子零件');
        assert.ok(stage.groups.get('parent').children.includes(stage.groups.get('child')), '文档父子 wrapper 已挂接');
        const parentBounds = stage.mounted.get('parent').localBounds;
        if (ownGeometry) {
          assertBox(parentBounds, ownBounds, '父 localBounds 只保留自身几何');
          assertBox(stage.worldBox('parent'), ownBounds, '父 worldBox 不包含子零件');
        } else {
          assert.equal(parentBounds, undefined, '空父 source 不残留旧 localBounds');
          assert.equal(stage.worldBox('parent'), undefined, '空父 source 无自身 worldBox');
        }
        assertBox(stage.mounted.get('child').localBounds, ownBounds, '子 localBounds 不包含原 source 平移');
        assertBox(stage.worldBox('child'), { min: [19.75, -0.25, -0.25], max: [20.25, 0.25, 0.25] }, '子世界边界只平移一次');
        stage.setExplode(1);
        stage.setExplodeMode('modules');
        stage.setExplodeMode('parts');
      }
    });
  }
});
