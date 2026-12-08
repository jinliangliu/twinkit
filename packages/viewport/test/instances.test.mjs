import assert from 'node:assert/strict';
import test from 'node:test';
import { GroupNode, ModelNode, ShaderInputs } from '@luma.gl/engine';
import { Matrix4 } from '@math.gl/core';
import { Stage } from '../dist/stage.js';
import { PoseCache } from '../dist/pose-cache.js';
import { createViewportAsset, getModelAttributes } from '../dist/assets.js';
import { HighlightSet, SelectionOutline } from '../dist/outline.js';

test('highlight group replacement is atomic and cleans every candidate on failure', () => {
  const originalSet = SelectionOutline.prototype.set;
  const originalClear = SelectionOutline.prototype.clear;
  const originalDraw = SelectionOutline.prototype.draw;
  const allocated = [];
  try {
    SelectionOutline.prototype.set = function (id) {
      this.testId = id; this.testReleased = 0; allocated.push(this);
      if (id === 'broken') throw new Error('pipeline unavailable');
    };
    SelectionOutline.prototype.clear = function () { this.testReleased++; };
    SelectionOutline.prototype.draw = function () { this.testDraws = (this.testDraws ?? 0) + 1; };
    const group = new HighlightSet({});
    group.set(new Map([['a', {}], ['b', {}], ['c', {}]]));
    const visible = allocated.slice();
    assert.throws(() => group.set(new Map([['candidate', {}], ['broken', {}]])), /pipeline unavailable/);
    assert.deepEqual(visible.map(outline => outline.testReleased), [0, 0, 0]);
    assert.deepEqual(allocated.slice(3).map(outline => outline.testReleased), [1, 1]);
    group.draw({}, id => id !== 'b');
    assert.deepEqual(visible.map(outline => outline.testDraws ?? 0), [1, 0, 1]);
    group.set(new Map([['replacement', {}]]));
    assert.deepEqual(visible.map(outline => outline.testReleased), [1, 1, 1]);
    group.clear(); group.clear();
    assert.equal(allocated.at(-1).testReleased, 1);
  } finally {
    SelectionOutline.prototype.set = originalSet;
    SelectionOutline.prototype.clear = originalClear;
    SelectionOutline.prototype.draw = originalDraw;
  }
});

const pbr = { name: 'pbrMaterial', uniformTypes: { baseColorFactor: 'vec4<f32>' }, defaultUniforms: { baseColorFactor: [0.5, 0.5, 0.5, 1] } };
const texture = { destroyed: 0, destroy() { this.destroyed++; } };
function material(id) {
  const shaderInputs = new ShaderInputs({ pbrMaterial: pbr });
  shaderInputs.setProps({ pbrMaterial: { baseColorTexture: texture } });
  return {
    id, shaderInputs, destroyed: 0,
    clone() { const copy = material(`${id}:copy`); copy.setProps(structuredClone(shaderInputs.getUniformValues())); return copy; },
    setProps(props) { shaderInputs.setProps(props); this.color = [...props.pbrMaterial.baseColorFactor]; },
    destroy() { this.destroyed++; },
  };
}
function buffer() { return { destroyed: 0, destroy() { this.destroyed++; } }; }
function fakeModel(device, props) {
  assert.equal(props.geometry, null);
  assert.equal(props.vs, 'raw vertex shader');
  assert.equal(props.fs, 'raw fragment shader');
  return {
    ...props, device, props, destroyed: 0, _gpuGeometry: null,
    vertexArray: buffer(),
    destroy() { this.destroyed++; },
  };
}

function bundle() {
  const materials = [];
  const model = (id) => {
    const surface = material(id);
    const attributes = { vertices: buffer() };
    const props = { geometry: null, material: surface, vs: 'raw vertex shader', fs: 'raw fragment shader',
      shaderInputs: new ShaderInputs({ pose: { name: 'pose', uniformTypes: { matrix: 'mat4x4<f32>' }, defaultUniforms: { matrix: Array.from(new Matrix4()) } } }),
      indexBuffer: buffer(), bufferLayout: [{ name: 'vertices', byteStride: 24, attributes: [{ attribute: 'positions', format: 'float32x3', byteOffset: 0 }] }],
      topology: 'triangle-list', vertexCount: 3, parameters: {}, constantAttributes: {}, userData: {} };
    const model = fakeModel({}, props);
    model._gpuGeometry = { attributes };
    model.vs = 'assembled vertex shader'; model.fs = 'assembled fragment shader';
    model.destroy = function () { this.destroyed++; for (const value of Object.values(attributes)) value.destroy(); this.indexBuffer.destroy(); };
    materials.push(surface);
    return new ModelNode({ id, model, bounds: [[-0.5, -0.5, -0.5], [0.5, 0.5, 0.5]] });
  };
  const leaf = new GroupNode({ id: 'leaf', matrix: new Matrix4().translate([4, 0, 0]), children: [model('leaf-mesh')] });
  const branch = new GroupNode({ id: 'branch', children: [model('branch-mesh'), leaf] });
  const root = new GroupNode({ id: 'root', children: [model('root-mesh'), branch] });
  const scene = new GroupNode({ children: [root] });
  return {
    scenes: [scene], gltfNodeIndexToNodeMap: new Map([[0, root], [1, branch], [2, leaf]]), materials,
    destroyed: 0,
    destroy() { this.destroyed++; scene.destroy(); for (const material of materials) material.destroy(); },
  };
}
const gltf = { nodes: ['root', 'branch', 'leaf'].map((id) => ({ id, extras: { step2glb_occurrence_id: id } })) };
const descriptor = { assetId: 'asset', glbUrl: 'fixture.glb', manifest: { rootId: 'root', nodes: [{ id: 'root' }, { id: 'branch', parentId: 'root' }, { id: 'leaf', parentId: 'branch' }] } };
function assetFixture() {
  const bundles = [];
  const models = [];
  const asset = createViewportAsset(descriptor, gltf, () => { const result = bundle(); bundles.push(result); return result; }, (device, props) => {
    const model = fakeModel(device, props); models.push(model); return model;
  });
  return { asset, bundles, models };
}
function stageFixture(asset) {
  const stage = Object.assign(Object.create(Stage.prototype), {
    cardStates: new Map(), structureVersion: 0, root: new GroupNode(), assets: new Map([['asset', asset]]), assetKeys: new Map([[ 'asset', JSON.stringify([descriptor.glbUrl, descriptor.manifest]) ]]),
    groups: new Map(), mounted: new Map(), ownerOf: new Map(), parentIdOf: new Map(), suppressed: new Set(), suppressedTree: new Set(), skipped: new Set(),
    baseLocal: new Map(), explodeOffset: new Map(), nodes: [], usePartColors: true, explodeAmount: 0, explodeModeValue: 'parts',
    poses: new PoseCache(), normalMatrices: new Map(), ground: { setBounds() {} },
    outline: {
      clear() {}, set(id, source) { this.prepare(id, source)(); },
      prepare(id, source) { return () => { this.id = id; this.source = source; }; },
      count: 1,
    },
  });
  stage.poseSource = { local: (id) => stage.groups.get(id)?.matrix, parent: (id) => stage.parentIdOf.get(id), bounds: (id) => stage.mounted.get(id)?.localBounds };
  return stage;
}
function node(id, assetNodeId, parentId, x = 0) {
  return { id, assetId: 'asset', assetNodeId, parentId, position: [x, 0, 0], rotation: [0, 0, 0, 1], localMatrix: Array.from(new Matrix4().translate([x, 0, 0])) };
}
function meshes(source) {
  const result = [];
  const visit = (item) => { if (item instanceof ModelNode) result.push(item); if (item instanceof GroupNode) item.children.forEach(visit); };
  visit(source); return result;
}

test('重复 source 的节点、模型、材质、颜色、隐藏、选择与姿态身份独立，模板不变', () => {
  const { asset, bundles } = assetFixture();
  const stage = stageFixture(asset);
  const template = asset.byNodeId.get('leaf');
  const templateMatrix = Array.from(template.matrix);
  stage.setNodes([node('a', 'leaf'), node('b', 'leaf', undefined, 10)]);
  assert.deepEqual(stage.skippedNodes, []);
  const a = stage.mounted.get('a').source, b = stage.mounted.get('b').source;
  assert.notEqual(a, b); assert.notEqual(a, template);
  const am = meshes(a)[0], bm = meshes(b)[0];
  assert.equal(bundles.length, 1, '整份资产 GPU 上传仅一次');
  assert.notEqual(am.model, bm.model); assert.notEqual(am.model.material, bm.model.material);
  const tm = meshes(template)[0].model;
  assert.notEqual(am.model.shaderInputs, bm.model.shaderInputs);
  assert.notEqual(am.model.shaderInputs.getUniformValues().pose.matrix, bm.model.shaderInputs.getUniformValues().pose.matrix);
  assert.equal(getModelAttributes(am.model).vertices, getModelAttributes(tm).vertices);
  assert.equal(getModelAttributes(bm.model).vertices, getModelAttributes(tm).vertices);
  assert.equal(am.model.indexBuffer, tm.indexBuffer);
  assert.equal(bm.model.indexBuffer, tm.indexBuffer);
  assert.equal(am.model.material.shaderInputs.getModuleBindingValues('pbrMaterial').baseColorTexture, texture);
  assert.equal(am.model._gpuGeometry, null);
  const aModel = am.model, bModel = bm.model;
  asset.tint(a, [1, 0, 0]); assert.notDeepEqual(am.model.material.color, bm.model.material.color);
  assert.equal(stage.ownerOf.get(am), 'a'); assert.equal(stage.ownerOf.get(bm), 'b');
  stage.setNodeVisible('a', false); assert.equal(stage.isHidden(am), true); assert.equal(stage.isHidden(bm), false);
  stage.setSelection('b'); assert.equal(stage.outline.source, b);
  stage.setNodeMatrix('b', Array.from(new Matrix4().translate([20, 0, 0])));
  assert.equal(stage.worldBox('a').min[0], -0.5); assert.equal(stage.worldBox('b').min[0], 19.5);
  assert.deepEqual(Array.from(template.matrix), templateMatrix);
  assert.equal(asset.parentOf.get(template).children.includes(template), true);
  stage.release(); stage.release();
  assert.equal(bundles[0].destroyed, 0);
  for (const model of [aModel, bModel]) {
    assert.equal(model.destroyed, 1);
    assert.equal(model.vertexArray.destroyed, 1);
    assert.equal(model.material.destroyed, 1);
  }
  assert.equal(tm.indexBuffer.destroyed, 0);
  assert.equal(getModelAttributes(tm).vertices.destroyed, 0);
  assert.equal(texture.destroyed, 0);
  asset.destroy(); asset.destroy(); assert.equal(bundles[0].destroyed, 1);
  assert.equal(tm.indexBuffer.destroyed, 1);
  assert.equal(tm.vertexArray.destroyed, 1);
});

test('位姿编辑复用实例，不改变资产/源/裁剪集则不再建 Model', () => {
  const { asset, models } = assetFixture(); const stage = stageFixture(asset);
  stage.setNodes([node('a', 'leaf'), node('child', 'leaf', 'a')]);
  assert.equal(models.length, 2);
  const before = new Map(stage.nodeIds.map((id) => [id, stage.mounted.get(id).instance]));
  const beforeSources = new Map(stage.nodeIds.map((id) => [id, stage.mounted.get(id).source]));
  // 只改位姿与移动：身份不变，实例和 source 都必须复用。
  const moved = [node('a', 'leaf', undefined, -3), node('child', 'leaf', 'a', 2)];
  stage.setNodes(moved);
  assert.equal(models.length, 2, '位姿变化不得新建 Model');
  for (const id of stage.nodeIds) {
    assert.equal(stage.mounted.get(id).instance, before.get(id));
    assert.equal(stage.mounted.get(id).source, beforeSources.get(id));
  }
  assert.equal(stage.worldBox('a').min[0], -3.5);
  // 换零件（源身份变化）必须新建实例：branch 子树含两个 mesh，共新增 2 个 Model。
  const oldModels = meshes(before.get('a').source).map((node) => node.model);
  stage.setNodes([node('a', 'branch')]);
  assert.equal(models.length, 4);
  assert.notEqual(stage.mounted.get('a').instance, before.get('a'));
  for (const model of oldModels) assert.equal(model.destroyed, 1, '旧实例随身份变化被释放');
  assert.equal(meshes(stage.mounted.get('a').source).length, 2);
  stage.release(); asset.destroy();
});

test('outline 准备失败时保留可见场景，不销毁旧实例', () => {
  const { asset, models } = assetFixture(); const stage = stageFixture(asset);
  stage.setNodes([node('old', 'leaf')]);
  const oldInstance = stage.mounted.get('old').instance;
  stage.setSelection('old');
  let attempts = 0;
  stage.outline.prepare = () => {
    attempts += 1;
    if (attempts === 1) throw new Error('simulated pipeline failure');
    return () => {};
  };
  assert.throws(() => stage.setNodes([node('new', 'leaf')]), /simulated pipeline failure/);
  assert.deepEqual(stage.nodeIds, ['old']);
  assert.equal(stage.mounted.get('old').instance, oldInstance);
  assert.equal(models[0].destroyed, 0, '旧实例不得被失败的事务销毁');
  stage.outline.prepare = (id, source) => () => { stage.outline.id = id; stage.outline.source = source; };
  stage.setNodes([node('new', 'leaf')]);
  assert.deepEqual(stage.nodeIds, ['new']);
  stage.release(); asset.destroy();
});

test('裁剪只作用于装配后代，不裁剪独立副本；乱序与多级父链无关', () => {
  const { asset } = assetFixture(); const stage = stageFixture(asset);
  const nodes = [node('leaf', 'leaf', 'branch', 4), node('copy', 'leaf'), node('branch', 'branch', 'root'), node('root', 'root')];
  for (const order of [nodes, [...nodes].reverse()]) {
    stage.setNodes(order);
    assert.equal(meshes(stage.mounted.get('root').source).length, 1);
    assert.equal(meshes(stage.mounted.get('branch').source).length, 1);
    assert.equal(meshes(stage.mounted.get('leaf').source).length, 1);
    assert.equal(meshes(stage.mounted.get('copy').source).length, 1);
    assert.equal(meshes(asset.byNodeId.get('root')).length, 3);
  }
  stage.setNodes([node('root', 'root'), node('copy', 'leaf')]);
  assert.equal(meshes(stage.mounted.get('root').source).length, 3, '无装配祖先关系不裁剪');
  stage.release(); asset.destroy();
});

test('replacement 可重复引用 source；discard 不影响当前实例且不能再 commit', async () => {
  const { asset, bundles, models } = assetFixture(); const stage = stageFixture(asset);
  stage.setNodes([node('old', 'leaf')]);
  const old = stage.mounted.get('old').source;
  const oldModel = meshes(old)[0].model;
  const candidate = await stage.prepareReplacement([node('a', 'leaf'), node('b', 'leaf')], [descriptor], 'unused');
  assert.equal(stage.mounted.get('old').source, old);
  candidate.discard(); candidate.discard();
  assert.equal(oldModel.destroyed, 0);
  assert.equal(models[1].destroyed, 1); assert.equal(models[2].destroyed, 1);
  assert.throws(() => candidate.commit(), /discard|丢弃|失效/i);
  const next = await stage.prepareReplacement([node('a', 'leaf'), node('b', 'leaf')], [descriptor], 'unused');
  next.commit(); next.commit(); next.discard();
  assert.deepEqual(stage.nodeIds, ['a', 'b']);
  assert.equal(oldModel.destroyed, 1);
  assert.equal(bundles.length, 1);
  assert.equal(bundles[0].destroyed, 0);
  stage.release(); asset.destroy();
});
