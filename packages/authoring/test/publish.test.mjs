import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  addAssetInstance,
  buildCatalog,
  bumpVersion,
  countLabel,
  createDraft,
  formatCount,
  describePreflight,
  fromDefinition,
  preflight,
  serializeDefinition,
} from '../dist/index.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (relative) => JSON.parse(readFileSync(path.join(repo, relative), 'utf8'));

const valveManifest = read('examples/joint-animation/valve.asset.json');
const valveDefinition = read('examples/valve-assembly/Assembly_Definition.json');
const valve = buildCatalog([valveManifest]).entries[0];

test('the reference assembly passes preflight', () => {
  const result = preflight(fromDefinition(valveDefinition), [valveManifest]);

  assert.equal(result.ok, true);
  assert.deepEqual(result.validation.issues, []);
  assert.deepEqual(result.unresolved, []);
  assert.deepEqual(result.stats, { nodes: 4, joints: 2, bindings: 2, assets: 1, triangles: 48, motionKeys: 0 });
  assert.equal(describePreflight(result), 'ready: 4 nodes, 2 joints, 2 bindings, 48 triangles');
});

test('an empty draft reports zero geometry and no used assets', () => {
  const result = preflight(createDraft({ assemblyId: 'empty', version: '1.0.0' }), [valveManifest]);

  assert.equal(result.stats.nodes, 0);
  assert.equal(result.stats.assets, 0);
  assert.equal(result.stats.triangles, 0);
  assert.ok(result.warnings.some((warning) => warning.code === 'empty-assembly'));
});

test('a missing asset blocks publishing and names the node', () => {  const result = preflight(fromDefinition(valveDefinition), []);

  assert.equal(result.ok, false);
  assert.equal(result.unresolved.length, 4);
  assert.equal(result.unresolved[0].reason, 'missing-asset');
  assert.equal(result.unresolved[0].nodeId, 'valve_body_01');
  assert.match(describePreflight(result), /^blocked: 4 unresolved assets$/);
});

test('validator issues from a hand-edited draft block publishing', () => {
  const draft = fromDefinition(valveDefinition);
  draft.nodes[0].id = '';
  const result = preflight(draft, [valveManifest]);

  assert.equal(result.ok, false);
  assert.ok(result.validation.issues.some((issue) => issue.code === 'missing-string'));
});

test('editor-only warnings do not block publishing', () => {
  const draft = fromDefinition(valveDefinition);
  const sensor = draft.nodes.find((node) => node.id === 'pressure_sensor_01');
  assert.ok(sensor);
  sensor.constraint = 'revolute';
  delete sensor.dataBinding;

  const result = preflight(draft, [valveManifest]);
  const codes = result.warnings.map((warning) => warning.code);

  assert.equal(result.ok, true);
  assert.ok(codes.includes('unbound-joint'));
});

test('合法同源零件重复实例不产生发布警告', () => {
  const draft = createDraft({ assemblyId: 'repeated-parts' });
  const first = addAssetInstance(draft, valve, { partId: 'valve_body_01' });
  const second = addAssetInstance(draft, valve, { partId: 'valve_body_01' });
  assert.notEqual(first.id, second.id);
  assert.equal(first.assetNodeId, second.assetNodeId);

  const result = preflight(draft, [valveManifest]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.unresolved, []);
  assert.deepEqual(result.warnings, []);
});

test('单节点资产省略 assetNodeId 的重复实例不产生发布警告', () => {
  const manifest = {
    ...valveManifest,
    nodes: [valveManifest.nodes[0]],
    anchors: valveManifest.anchors.filter((anchor) => anchor.nodeId === valveManifest.nodes[0].id),
  };
  const entry = buildCatalog([manifest]).entries[0];
  const draft = createDraft({ assemblyId: 'repeated-assets' });
  const first = addAssetInstance(draft, entry);
  const second = addAssetInstance(draft, entry);
  assert.notEqual(first.id, second.id);
  assert.equal(first.assetNodeId, undefined);
  assert.equal(second.assetNodeId, undefined);

  const result = preflight(draft, [manifest]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.unresolved, []);
  assert.deepEqual(result.warnings, []);
});

test('重复实例仍报告缺失的资产节点并阻止发布', () => {
  const draft = createDraft({ assemblyId: 'missing-parts' });
  const nodes = [
    addAssetInstance(draft, valve, { partId: 'valve_body_01' }),
    addAssetInstance(draft, valve, { partId: 'valve_body_01' }),
  ];
  for (const node of nodes) node.assetNodeId = 'missing';

  const result = preflight(draft, [valveManifest]);
  assert.equal(result.ok, false);
  assert.deepEqual(result.unresolved, nodes.map((node) => ({
    nodeId: node.id, assetId: valveManifest.assetId, assetNodeId: 'missing', reason: 'missing-asset-node',
  })));
});

test('多节点资产省略 assetNodeId 的重复实例仍逐个报告歧义', () => {
  const draft = createDraft({ assemblyId: 'ambiguous-assets' });
  const nodes = [
    addAssetInstance(draft, valve, { partId: 'valve_body_01' }),
    addAssetInstance(draft, valve, { partId: 'valve_body_01' }),
  ];
  for (const node of nodes) delete node.assetNodeId;

  const result = preflight(draft, [valveManifest]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.unresolved, []);
  assert.deepEqual(result.warnings.map(({ code, nodeId }) => ({ code, nodeId })), nodes.map((node) => ({
    code: 'ambiguous-asset', nodeId: node.id,
  })));
});

test('an empty assembly publishes a valid but empty document', () => {
  const result = preflight(createDraft({ assemblyId: 'station' }), [valveManifest]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.definition.nodes, []);
  assert.ok(result.warnings.some((warning) => warning.code === 'empty-assembly'));
});

test('bumpVersion handles semver and rejects nonsense', () => {
  assert.equal(bumpVersion('1.0.0'), '1.1.0');
  assert.equal(bumpVersion('1.0.0', 'patch'), '1.0.1');
  assert.equal(bumpVersion('2.9.9', 'major'), '3.0.0');
  assert.throws(() => bumpVersion('v1'), /semver/);
});

test('serialized output re-parses and keeps a trailing newline', () => {
  const result = preflight(fromDefinition(valveDefinition), [valveManifest]);
  const text = serializeDefinition(result.definition);

  assert.ok(text.endsWith('}\n'));
  assert.deepEqual(JSON.parse(text), result.definition);
  assert.deepEqual(preflight(fromDefinition(JSON.parse(text)), [valveManifest]).validation.issues, []);
});


test('human counts use thousands separators and agree on singular', () => {
  assert.equal(formatCount(100382), '100,382');
  assert.equal(countLabel(1, 'joint'), '1 joint');
  assert.equal(countLabel(2, 'joint'), '2 joints');

  const result = preflight(fromDefinition(valveDefinition), [valveManifest]);
  assert.match(
    describePreflight(result),
    /ready: 4 nodes, 2 joints, 2 bindings, 48 triangles$/,
    'the reference verdict keeps its plural wording',
  );
});
