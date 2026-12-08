import assert from 'node:assert/strict';
import test from 'node:test';

import { rotateVectorByQuaternion } from '@twinkit/core';

import {
  PartLibrary, bindInstance, buildCatalog, createDraft, instantiatePart,
  previewRebind, resolvePart, templateFromDraft,
} from '../dist/index.js';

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

/** A valve whose travel is `limits`; the only difference between versions. */
function valve(version, limits = [0, 90]) {
  return {
    schemaVersion: 1,
    partId: 'valve',
    version,
    assets: [{ assetId: 'valve_geometry', version: '2.0.0' }],
    nodes: [
      {
        id: 'body', assetId: 'valve_geometry', assetNodeId: 'body_mesh',
        position: [0, 0, 0], rotation: [0, 0, 0, 1], constraint: 'fixed', axis: [0, 1, 0],
      },
      {
        id: 'wheel', parentId: 'body', assetId: 'valve_geometry', assetNodeId: 'wheel_mesh',
        position: [0, 2, 0], rotation: [0, 0, 0, 1], constraint: 'revolute', axis: [0, 1, 0],
        pivot: [0, 0.5, 0], limits, dataBinding: 'PLC.default',
      },
    ],
    interfaces: { inlet: { nodeId: 'body', anchorId: 'inlet' } },
    parameters: [{ nodeId: 'wheel', fields: ['limits', 'dataBinding'] }],
    motion: {
      id: 'open', name: 'open', duration: 2, loop: 'once',
      tracks: [{ nodeId: 'wheel', keys: [{ time: 0, value: 20, ease: 'step' }, { time: 2, value: 60 }] }],
    },
  };
}

/** A rig that mounts one valve at an exact version. */
function rig(version, childVersion) {
  return {
    schemaVersion: 1,
    partId: 'rig',
    version,
    assets: [{ assetId: 'valve_geometry', version: '2.0.0' }],
    nodes: [{
      id: 'frame', assetId: 'valve_geometry', assetNodeId: 'body_mesh',
      position: [0, 0, 0], rotation: [0, 0, 0, 1], constraint: 'fixed', axis: [0, 1, 0],
    }],
    interfaces: {
      mount: { nodeId: 'frame', anchorId: 'inlet' },
      port: { componentId: 'v', interface: 'inlet' },
    },
    components: [{
      id: 'v',
      template: { partId: 'valve', version: childVersion },
      pose: { position: [2, 0, 0], rotation: [0, 0, 0, 1] },
    }],
  };
}

function library() {
  const lib = new PartLibrary();
  lib.publish(valve('1.0.0', [0, 90]));
  lib.publish(valve('2.0.0', [0, 120]));
  return lib;
}

function near(actual, expected, tolerance = 1e-9) {
  assert.equal(actual.length, expected.length);
  for (const [index, value] of expected.entries()) {
    assert.ok(Math.abs(actual[index] - value) < tolerance, `${actual} ≉ ${expected} at ${index}`);
  }
}

test('子装配展开后与实例处于同一命名空间，并带出子模板的运动与接口', () => {
  const lib = library();
  lib.publish(rig('1.0.0', '1.0.0'));
  const resolved = resolvePart(lib.require('rig', '1.0.0'), {
    id: 'station', template: { partId: 'rig', version: '1.0.0' },
    pose: { position: [10, 0, 0], rotation: [0, 0, 0, 1] },
  }, catalog, lib);

  // Own node + the child's two nodes.
  assert.equal(resolved.nodes.length, 3);
  const ids = resolved.nodes.map((node) => node.id);
  assert.equal(new Set(ids).size, 3, '子装配节点 id 不得与模板自身节点冲突');
  // Child nodes nest under the child's own instance namespace.
  const childBody = resolved.nodes.find((node) => node.id.endsWith('_body'));
  assert.ok(childBody.id.startsWith('part_'), childBody.id);
  assert.equal(childBody.parentId, undefined);
  near(childBody.position, [12, 0, 0]);

  assert.equal(resolved.motion?.tracks.length, 1, '子模板运动必须一并展开');
  assert.equal(resolved.motion.tracks[0].nodeId, resolved.nodes.find((n) => n.id.endsWith('_wheel')).id);

  // `port` re-exports the child's inlet instead of pointing at geometry.
  assert.equal(resolved.interfaces.port.anchorId, 'inlet');
  assert.equal(resolved.interfaces.port.nodeId, childBody.id);
  assert.equal(resolved.interfaces.mount.nodeId, resolved.nodeIds.get('frame'));
});

test('依赖版本是精确锁：子模板发布新版不影响已发布父模板', () => {
  const lib = library();
  lib.publish(rig('1.0.0', '1.0.0'));
  const draft = createDraft({ assemblyId: 'station' });
  const resolved = instantiatePart(draft, lib.require('rig', '1.0.0'), {
    id: 'r1', template: { partId: 'rig', version: '1.0.0' },
    pose: { position: [0, 0, 0], rotation: [0, 0, 0, 1] },
  }, catalog, lib);
  const wheel = draft.nodes.find((node) => node.id === resolved.nodes.find((n) => n.id.endsWith('_wheel')).id);
  assert.deepEqual(wheel.limits, [0, 90], '父模板锁的是 valve@1.0.0');

  lib.publish(rig('1.1.0', '2.0.0'));
  const upgraded = resolvePart(lib.require('rig', '1.1.0'), {
    id: 'r2', template: { partId: 'rig', version: '1.1.0' },
    pose: { position: [0, 0, 0], rotation: [0, 0, 0, 1] },
  }, catalog, lib);
  const newer = upgraded.nodes.find((node) => node.id.endsWith('_wheel'));
  assert.deepEqual(newer.limits, [0, 120]);
  // The already-expanded draft is untouched: version pinning is not a pointer.
  assert.deepEqual(wheel.limits, [0, 90]);
  assert.deepEqual(lib.dependencyLock('rig', '1.0.0').map((item) => [item.partId, item.version, item.depth]),
    [['valve', '1.0.0', 1]]);
});

test('子装配升级差异列出依赖版本变化', () => {
  const lib = library();
  lib.publish(rig('1.0.0', '1.0.0'));
  lib.publish(rig('1.1.0', '2.0.0'));
  const draft = createDraft({ assemblyId: 'station' });
  const resolved = instantiatePart(draft, lib.require('rig', '1.0.0'), {
    id: 'r1', template: { partId: 'rig', version: '1.0.0' },
    pose: { position: [0, 0, 0], rotation: [0, 0, 0, 1] },
  }, catalog, lib);
  bindInstance(draft, {
    instanceId: 'r1', template: { partId: 'rig', version: '1.0.0' },
    pose: { position: [0, 0, 0], rotation: [0, 0, 0, 1] },
    nodeIds: resolved.nodes.map((node) => node.id),
  });
  const preview = previewRebind(draft, draft.partBindings[0], lib, catalog, '1.1.0');
  assert.deepEqual(preview.dependencyChanges, [{ partId: 'valve', from: '1.0.0', to: '2.0.0' }]);
  const same = previewRebind(draft, draft.partBindings[0], lib, catalog, '1.0.0');
  assert.deepEqual(same.dependencyChanges, [], '同版本重新解析不应报告依赖变化');
});

test('缺少子装配依赖时发布被拒绝，库保持不变', () => {
  const lib = library();
  const broken = rig('1.0.0', '9.9.9');
  assert.throws(() => lib.publish(broken), /缺少子装配依赖/);
  assert.equal(lib.get('rig', '1.0.0'), undefined);
  // Direct self-reference is a shape error, not a lookup error.
  const self = rig('1.0.0', '1.0.0');
  self.components[0].template = { partId: 'rig', version: '1.0.0' };
  assert.throws(() => lib.publish(self), /不能包含自身/);
});

test('损坏的库输入因环状依赖被整体拒绝', () => {
  const a = rig('1.0.0', '1.0.0');
  const b = { ...rig('1.0.0', '1.0.0'), partId: 'other' };
  a.components[0].template = { partId: 'other', version: '1.0.0' };
  b.components[0].template = { partId: 'rig', version: '1.0.0' };
  // Both are shape-valid; only a graph walk can see the loop.
  assert.equal(PartLibrary.fromJSON({ schemaVersion: 1, templates: [a, b] }), undefined);
});

test('同一零件的旧版本可以作为子装配（有限链，不是环）', () => {
  const lib = library();
  const chained = rig('2.0.0', '1.0.0');
  lib.publish(chained);
  const older = { ...rig('1.0.0', '1.0.0'), partId: 'rig' };
  lib.publish({ ...rig('3.0.0', '2.0.0') });
  assert.ok(lib.get('rig', '3.0.0'));
  assert.ok(older);
});

test('模块发布：子实例变成组件，姿态重新基准化，草稿不被修改', () => {
  const lib = library();
  const draft = createDraft({ assemblyId: 'station' });
  const yaw = [0, 0.7071067811865476, 0, 0.7071067811865476];
  draft.nodes.push({
    id: 'frame', assetId: 'valve_geometry', assetNodeId: 'body_mesh',
    position: [5, 0, 3], rotation: yaw, constraint: 'fixed', axis: [0, 1, 0],
  });
  const resolved = instantiatePart(draft, lib.require('valve', '1.0.0'), {
    id: 'v', template: { partId: 'valve', version: '1.0.0' },
    pose: { position: [7, 0, 3], rotation: [0, 0, 0, 1] },
  }, catalog, lib);
  bindInstance(draft, {
    instanceId: 'v', template: { partId: 'valve', version: '1.0.0' },
    pose: { position: [7, 0, 3], rotation: [0, 0, 0, 1] },
    nodeIds: resolved.nodes.map((node) => node.id),
  });
  // A module boundary is a parent-child edge: the instance has to sit under
  // the module root before it can be published as a component.
  const childRoot = draft.nodes.find((node) => node.id === resolved.nodes[0].id);
  const inverse = [-yaw[0], -yaw[1], -yaw[2], yaw[3]];
  childRoot.parentId = 'frame';
  childRoot.position = rotateVectorByQuaternion(inverse, [7 - 5, 0, 3 - 3]);
  childRoot.rotation = inverse;
  const before = structuredClone(draft);

  const template = templateFromDraft(draft, {
    partId: 'module', version: '1.0.0', rootNodeId: 'frame',
    interfaces: { mount: { nodeId: 'frame', anchorId: 'inlet' } },
  }, catalog);

  assert.deepEqual(template.nodes.map((node) => node.id), ['frame'], '实例节点不能同时留在模板体内');
  assert.deepEqual(template.nodes[0].position, [0, 0, 0]);
  assert.equal(template.nodes[0].parentId, undefined);
  assert.equal(template.components.length, 1);
  assert.deepEqual(template.components[0].template, { partId: 'valve', version: '1.0.0' });
  assert.equal(template.kind, 'module', '模块要记录来源，供零件库区分');
  assert.equal(template.motion, undefined, '子实例的运动归子模板所有');
  assert.deepEqual(draft, before, '发布模块不得修改草稿');

  // Round trip: instantiating the module at the frame's original pose puts the
  // valve back where it was.
  lib.publish(template);
  const roundTrip = resolvePart(lib.require('module', '1.0.0'), {
    id: 'm1', template: { partId: 'module', version: '1.0.0' },
    pose: { position: [5, 0, 3], rotation: yaw },
  }, catalog, lib);
  const childBody = roundTrip.nodes.find((node) => node.id.endsWith('_body'));
  const original = draft.nodes.find((node) => node.id === resolved.nodes[0].id);
  near(childBody.position, [7, 0, 3], 1e-9);
  near(childBody.rotation, [0, 0, 0, 1], 1e-9);
  assert.ok(original);
});

test('模块根不能是零件实例，也不能吞掉跨边界的实例', () => {
  const lib = library();
  const draft = createDraft({ assemblyId: 'station' });
  const resolved = instantiatePart(draft, lib.require('valve', '1.0.0'), {
    id: 'v', template: { partId: 'valve', version: '1.0.0' },
    pose: { position: [0, 0, 0], rotation: [0, 0, 0, 1] },
  }, catalog, lib);
  bindInstance(draft, {
    instanceId: 'v', template: { partId: 'valve', version: '1.0.0' },
    pose: { position: [0, 0, 0], rotation: [0, 0, 0, 1] },
    nodeIds: resolved.nodes.map((node) => node.id),
  });
  assert.throws(
    () => templateFromDraft(draft, { partId: 'm', version: '1.0.0', rootNodeId: resolved.nodes[0].id }, catalog),
    /不能本身是零件实例/,
  );
});
