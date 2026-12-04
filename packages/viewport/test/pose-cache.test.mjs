import assert from 'node:assert/strict';
import test from 'node:test';

import { Matrix4 } from '@math.gl/core';

import { PoseCache } from '../dist/pose-cache.js';
import { rayBox } from '../dist/picking.js';

/** A tree described only by local matrices, parents and local boxes. */
function scene(entries) {
  const locals = new Map();
  const parents = new Map();
  const bounds = new Map();
  for (const [id, { at = [0, 0, 0], parent, box }] of Object.entries(entries)) {
    const matrix = new Matrix4().translate(at);
    locals.set(id, matrix);
    if (parent !== undefined) parents.set(id, parent);
    if (box) bounds.set(id, box);
  }
  return {
    local: (id) => locals.get(id),
    parent: (id) => parents.get(id),
    bounds: (id) => bounds.get(id),
  };
}

const unitBox = { min: [-0.5, -0.5, -0.5], max: [0.5, 0.5, 0.5] };

test('世界矩阵沿父链累加，且只算一次', () => {
  const source = scene({
    root: { at: [10, 0, 0], box: unitBox },
    child: { at: [0, 2, 0], parent: 'root', box: unitBox },
  });
  const cache = new PoseCache();
  cache.reset(source, ['root', 'child']);

  const child = cache.worldMatrix('child', source);
  assert.deepEqual(Array.from(child.getTranslation()), [10, 2, 0]);

  assert.equal(cache.worldMatrix('child', source), child, '第二次是同一个对象');
});

test('世界盒按节点自身几何变换，不含子节点', () => {
  const source = scene({
    root: { at: [5, 0, 0], box: { min: [-1, -1, -1], max: [1, 1, 1] } },
    child: { at: [0, 10, 0], parent: 'root', box: unitBox },
  });
  const cache = new PoseCache();
  cache.reset(source, ['root', 'child']);

  const box = cache.worldBox('root', source);
  assert.deepEqual(box.min, [4, -1, -1]);
  assert.deepEqual(box.max, [6, 1, 1]);

  const childBox = cache.worldBox('child', source);
  assert.deepEqual(childBox.min, [4.5, 9.5, -0.5]);
});

test('子树并集盒包含每个后代，可以作为射线剪枝的依据', () => {
  const source = scene({
    module: { at: [0, 0, 0], box: unitBox },
    a: { at: [3, 0, 0], parent: 'module', box: unitBox },
    b: { at: [-3, 0, 0], parent: 'module', box: unitBox },
    deep: { at: [0, 4, 0], parent: 'b', box: unitBox },
  });
  const cache = new PoseCache();
  cache.reset(source, ['module', 'a', 'b', 'deep']);

  const union = cache.hierarchyBox('module', source);
  for (const id of ['module', 'a', 'b', 'deep']) {
    const box = cache.worldBox(id, source);
    for (let axis = 0; axis < 3; axis += 1) {
      assert.ok(union.min[axis] <= box.min[axis] + 1e-9, `${id} 的下界在并集内`);
      assert.ok(union.max[axis] >= box.max[axis] - 1e-9, `${id} 的上界在并集内`);
    }
  }
});

test('并集盒可以剪掉整棵子树，射线命中才下探', () => {
  const entries = { module: { at: [0, 0, 0], box: unitBox } };
  for (let index = 0; index < 20; index += 1) {
    entries[`p${index}`] = { at: [index * 2, 0, 0], parent: 'module', box: unitBox };
  }
  const source = scene(entries);
  const cache = new PoseCache();
  cache.reset(source, Object.keys(entries));

  // A ray far above the module: the union misses, so no part is tested at all.
  const miss = { origin: [0, 100, 0], direction: [1, 0, 0] };
  const union = cache.hierarchyBox('module', source);
  assert.equal(rayBox(miss.origin, miss.direction, union.min, union.max), undefined);
  let tested = 0;
  for (const id of Object.keys(entries)) {
    const box = cache.worldBox(id, source);
    if (rayBox(miss.origin, miss.direction, box.min, box.max) !== undefined) tested += 1;
  }
  assert.equal(tested, 0, '并集盒未命中时，逐个测试也不可能命中');
});

test('失效后重算，缓存不会返回上一帧的盒子', () => {
  const source = scene({ only: { at: [0, 0, 0], box: unitBox } });
  const cache = new PoseCache();
  cache.reset(source, ['only']);
  const before = cache.worldBox('only', source);
  const epoch = cache.changes;

  // Stand-in for a node that moved: `local()` is the only thing consulted.
  const moved = {
    ...source,
    local: () => new Matrix4().translate([1, 0, 0]),
  };
  cache.invalidate();
  const after = cache.worldBox('only', moved);

  assert.notEqual(after, before, '失效之后是新对象');
  assert.deepEqual(after.min, [0.5, -0.5, -0.5]);
  assert.ok(cache.changes > epoch, 'epoch 单调递增');
});

test('reset 重建层级，旧节点不会留在缓存里', () => {
  const first = scene({ a: { at: [0, 0, 0], box: unitBox } });
  const cache = new PoseCache();
  cache.reset(first, ['a']);
  assert.equal(cache.size, 0, '没有查询之前不分配');

  cache.worldBox('a', first);
  assert.equal(cache.size, 1);

  const second = scene({ b: { at: [0, 0, 0], box: unitBox } });
  cache.reset(second, ['b']);
  assert.equal(cache.size, 0, 'reset 之后旧条目全部丢弃');
  assert.equal(cache.worldBox('a', second), undefined, '旧 id 不再有盒子');
  assert.deepEqual(cache.roots(), ['b']);
});

test('父链成环时不会挂死', () => {
  const locals = new Map([
    ['x', new Matrix4()],
    ['y', new Matrix4()],
  ]);
  const parents = new Map([
    ['x', 'y'],
    ['y', 'x'],
  ]);
  const source = {
    local: (id) => locals.get(id),
    parent: (id) => parents.get(id),
    bounds: () => unitBox,
  };
  const cache = new PoseCache();
  cache.reset(source, ['x', 'y']);

  assert.doesNotThrow(() => cache.worldMatrix('x', source));
  assert.doesNotThrow(() => cache.worldBox('x', source));
  // Neither node has a root parent, so both would be unreachable from the
  // hierarchy walk if `reset` trusted the input.
  assert.equal(cache.roots().length, 1, '环里的节点被提升为根，仍然可拾取');
});

test('父节点没有包装组时，子节点仍然可达', () => {
  const source = scene({
    orphan: { at: [0, 0, 0], parent: 'missing', box: unitBox },
  });
  const cache = new PoseCache();
  cache.reset(source, ['orphan']);
  assert.deepEqual(cache.roots(), ['orphan']);
  assert.ok(cache.worldBox('orphan', source), '没有父组也必须有盒子，否则永远选不中');
});
