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

test('重复 source 的节点共享同色 Model，retint 写时切换；源/隐藏/选择/姿态身份独立，模板不变', () => {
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
  // 同模板同色共享同一个 Model / material / shaderInputs；逐帧 pbrProjection
  // 在 draw 前即时设置，因此共享不会串扰矩阵。
  assert.equal(am.model, bm.model);
  assert.equal(am.model.material, bm.model.material);
  assert.equal(am.model.shaderInputs, bm.model.shaderInputs);
  const tm = meshes(template)[0].model;
  assert.notEqual(am.model, tm, '模板模型不被实例复用');
  assert.equal(getModelAttributes(am.model).vertices, getModelAttributes(tm).vertices);
  assert.equal(getModelAttributes(bm.model).vertices, getModelAttributes(tm).vertices);
  assert.equal(am.model.indexBuffer, tm.indexBuffer);
  assert.equal(bm.model.indexBuffer, tm.indexBuffer);
  assert.equal(am.model.material.shaderInputs.getModuleBindingValues('pbrMaterial').baseColorTexture, texture);
  assert.equal(am.model._gpuGeometry, null);
  const sharedModel = am.model;
  asset.tint(a, [1, 0, 0]);
  assert.notEqual(am.model, sharedModel, 'retint 切换到新颜色的共享 Model');
  assert.equal(bm.model, sharedModel, '另一实例保持原 Model 不受影响');
  assert.notDeepEqual(am.model.material.color, bm.model.material.color);
  assert.equal(sharedModel.destroyed, 0, '仍被 b 引用，不得销毁');
  assert.equal(stage.ownerOf.get(am), 'a'); assert.equal(stage.ownerOf.get(bm), 'b');
  stage.setNodeVisible('a', false); assert.equal(stage.isHidden(am), true); assert.equal(stage.isHidden(bm), false);
  stage.setSelection('b'); assert.equal(stage.outline.source, b);
  stage.setNodeMatrix('b', Array.from(new Matrix4().translate([20, 0, 0])));
  assert.equal(stage.worldBox('a').min[0], -0.5); assert.equal(stage.worldBox('b').min[0], 19.5);
  assert.deepEqual(Array.from(template.matrix), templateMatrix);
  assert.equal(asset.parentOf.get(template).children.includes(template), true);
  stage.release(); stage.release();
  assert.equal(bundles[0].destroyed, 0);
  for (const model of [sharedModel, am.model]) {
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
  assert.equal(models.length, 1, '同模板同色两节点共享一个 Model');
  const before = new Map(stage.nodeIds.map((id) => [id, stage.mounted.get(id).instance]));
  const beforeSources = new Map(stage.nodeIds.map((id) => [id, stage.mounted.get(id).source]));
  // 只改位姿与移动：身份不变，实例和 source 都必须复用。
  const moved = [node('a', 'leaf', undefined, -3), node('child', 'leaf', 'a', 2)];
  stage.setNodes(moved);
  assert.equal(models.length, 1, '位姿变化不得新建 Model');
  for (const id of stage.nodeIds) {
    assert.equal(stage.mounted.get(id).instance, before.get(id));
    assert.equal(stage.mounted.get(id).source, beforeSources.get(id));
  }
  assert.equal(stage.worldBox('a').min[0], -3.5);
  // 换零件（源身份变化）必须新建实例：branch 子树含两个 mesh，共新增 2 个 Model。
  const oldModels = meshes(before.get('a').source).map((node) => node.model);
  stage.setNodes([node('a', 'branch')]);
  assert.equal(models.length, 2, 'branch 的 leaf-mesh 与 leaf 同模板，命中共享池，仅新增 branch-mesh');
  assert.notEqual(stage.mounted.get('a').instance, before.get('a'));
  for (const model of oldModels) assert.equal(model.destroyed, 0, '模板仍被新实例引用，不得销毁');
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
  assert.equal(models.length, 1, '候选与当前实例同模板同色，命中共享池未新建 Model');
  assert.equal(models[0].destroyed, 0, 'discard 不影响当前实例的共享 Model');
  assert.throws(() => candidate.commit(), /discard|丢弃|失效/i);
  const next = await stage.prepareReplacement([node('a', 'leaf'), node('b', 'leaf')], [descriptor], 'unused');
  next.commit(); next.commit(); next.discard();
  assert.deepEqual(stage.nodeIds, ['a', 'b']);
  assert.equal(oldModel.destroyed, 0, '新实例继续共享同一 Model');
  assert.equal(bundles.length, 1);
  assert.equal(bundles[0].destroyed, 0);
  stage.release(); asset.destroy();
});

test('1000 节点同色装配只构造 1 个 Model，释放后引用计数归零', () => {
  const { asset, models } = assetFixture();
  const stage = stageFixture(asset);
  const many = Array.from({ length: 1000 }, (_, i) => node(`n${i}`, 'leaf', undefined, i * 0.01));
  stage.setNodes(many);
  assert.equal(stage.nodeIds.length, 1000);
  assert.equal(models.length, 1, '1000 个同模板同色零件共享一个 Model');
  const shared = models[0];
  // 逐节点切换一半到红色：红色共享 1 个，另一半继续用原共享 Model。
  for (let i = 0; i < 500; i += 1) asset.tint(stage.mounted.get(`n${i}`).source, [1, 0, 0]);
  assert.equal(models.length, 2);
  assert.equal(shared.destroyed, 0, '未着色的 500 个节点仍引用原 Model');
  assert.notEqual(meshes(stage.mounted.get('n0').source)[0].model, meshes(stage.mounted.get('n999').source)[0].model);
  stage.release(); stage.release();
  assert.equal(models.filter((m) => m.destroyed === 1).length, 2, '两个共享 Model 各销毁一次');
  asset.destroy();
});

test('retint 部分 acquire 后失败回滚；模板着色不进池；销毁后拒绝；多色与不同裁剪集共享', () => {
  let failOnCreate = -1;
  let createCalls = 0;
  const created = [];
  const asset = createViewportAsset(descriptor, gltf, () => bundle(), (device, props) => {
    createCalls += 1;
    if (createCalls === failOnCreate) throw new Error('pipeline unavailable');
    const model = fakeModel(device, props);
    created.push(model);
    return model;
  });
  const stage = stageFixture(asset);

  // root 有 3 个 ModelNode：第 2 次 createModel 失败，验证「部分已 acquire」回滚。
  stage.setNodes([node('root', 'root')]);
  const originals = meshes(stage.mounted.get('root').source).map((item) => item.model);
  const countBefore = created.length;
  failOnCreate = countBefore + 2;
  assert.throws(() => asset.tint(stage.mounted.get('root').source, [1, 0, 0]), /pipeline unavailable/);
  assert.deepEqual(meshes(stage.mounted.get('root').source).map((item) => item.model), originals, '失败后所有节点仍指向原 Model');
  assert.equal(created[countBefore].destroyed, 1, '已 acquire 的候选被回滚释放');
  assert.equal(originals.every((model) => model.destroyed === 0), true, '原 Model 未被失败事务销毁');
  failOnCreate = -1;

  // 模板 source（part-preview 直接挂载）：原地着色，不进共享池、不泄漏 Model，
  // 且实例克隆材质不受影响。
  stage.setNodes([node('inst', 'leaf')]);
  const instColor = [...meshes(stage.mounted.get('inst').source)[0].model.material.color];
  const template = asset.byNodeId.get('leaf');
  const templateModel = meshes(template)[0].model;
  const beforePreview = created.length;
  for (let i = 0; i < 3; i += 1) {
    asset.tint(template, [0.9, 0.1, 0.1]);
    asset.tint(template, undefined);
  }
  assert.equal(created.length, beforePreview, '模板着色不新建 Model');
  assert.equal(meshes(template)[0].model, templateModel, '模板 Model 引用不变');
  assert.deepEqual(meshes(stage.mounted.get('inst').source)[0].model.material.color, instColor, '模板着色不影响实例材质');
  stage.release();

  // 多色与重复恢复默认色。
  stage.setNodes([node('a', 'leaf'), node('b', 'leaf', undefined, 10)]);
  const baseCount = created.length;
  asset.tint(stage.mounted.get('a').source, [1, 0, 0]);
  asset.tint(stage.mounted.get('b').source, [0, 1, 0]);
  assert.equal(created.length, baseCount + 2, '红、绿各建 1 个共享 Model');
  asset.tint(stage.mounted.get('b').source, undefined);
  assert.equal(created.length, baseCount + 3, '恢复默认色命中独立共享 Model');
  asset.tint(stage.mounted.get('b').source, undefined);
  assert.equal(created.length, baseCount + 3, '重复恢复复用同一共享 Model');
  stage.release();

  // 不同裁剪集（root 装配裁剪后代 vs 独立 leaf 副本）同色时共享同一 leaf-mesh 模板。
  stage.setNodes([node('root', 'root'), node('copy', 'leaf')]);
  asset.tint(stage.mounted.get('root').source, [0.2, 0.3, 0.4]);
  asset.tint(stage.mounted.get('copy').source, [0.2, 0.3, 0.4]);
  const rootLeaf = meshes(stage.mounted.get('root').source).find((item) => item.id === 'leaf-mesh');
  assert.equal(rootLeaf.model, meshes(stage.mounted.get('copy').source)[0].model);
  const rootSource = stage.mounted.get('root').source;
  stage.release();
  asset.destroy();
  assert.equal(created.every((model) => model.destroyed === 1), true, '所有 Model 均被销毁，无泄漏');
  assert.throws(() => asset.tint(rootSource, undefined), /destroyed/);
});
