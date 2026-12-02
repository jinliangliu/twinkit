import assert from 'node:assert/strict';
import test from 'node:test';

import {
  formatValidationIssues,
  validateAssemblyDefinition,
  validateAssetManifest,
} from '../dist/index.js';

const clone = (value) => JSON.parse(JSON.stringify(value));

const definition = {
  assemblyId: 'demo',
  version: '1.0.0',
  nodes: [
    {
      id: 'body',
      assetId: 'lib_a',
      transform: { position: [0, 0, 0], rotation: [0, 0, 0, 1] },
      constraints: [{ type: 'fixed', axis: [0, 1, 0] }],
    },
    {
      id: 'wheel',
      assetId: 'lib_a',
      assetNodeId: 'occ_wheel',
      parentId: 'body',
      transform: { position: [0, 0.4, 0], rotation: [0, 0, 0, 1] },
      constraints: [{ type: 'revolute', axis: [0, 1, 0], limits: [0, 90], dataBinding: 'PLC.wheel' }],
    },
  ],
};

test('a conforming definition produces no issues', () => {
  const report = validateAssemblyDefinition(clone(definition));
  assert.deepEqual(report, { ok: true, issues: [] });
});

test('issues carry the exact JSON path', () => {
  const bad = clone(definition);
  bad.nodes[1].transform.rotation = [0, 0, 0];
  const report = validateAssemblyDefinition(bad);

  assert.equal(report.ok, false);
  assert.deepEqual(
    report.issues.map((issue) => [issue.path, issue.code]),
    [['nodes[1].transform.rotation', 'invalid-quaternion']],
  );
  assert.match(formatValidationIssues('Definition', report), /nodes\[1\]\.transform\.rotation/);
});

test('cross-node issues are reported one by one', () => {
  const duplicate = clone(definition);
  duplicate.nodes[1].id = 'body';
  // Renaming also makes the node its own parent, so two issues are correct.
  assert.deepEqual(
    validateAssemblyDefinition(duplicate).issues.map((issue) => issue.code),
    ['duplicate-node-id', 'cyclic-parent'],
  );

  const dangling = clone(definition);
  dangling.nodes[1].parentId = 'ghost';
  assert.deepEqual(
    validateAssemblyDefinition(dangling).issues.map((issue) => issue.code),
    ['unknown-parent'],
  );

  const cyclic = clone(definition);
  cyclic.nodes[0].parentId = 'wheel';
  // Both nodes sit on the cycle, so both are reported.
  const cyclicIssues = validateAssemblyDefinition(cyclic).issues;
  assert.equal(cyclicIssues.length, 2);
  assert.ok(cyclicIssues.every((issue) => issue.code === 'cyclic-parent'));
});

test('inverted joint limits are rejected instead of clamping everything', () => {
  const bad = clone(definition);
  bad.nodes[1].constraints[0].limits = [90, 0];
  const report = validateAssemblyDefinition(bad);
  assert.equal(report.ok, false);
  assert.equal(report.issues[0].code, 'invalid-limits');
});

test('manifest diagnostics point at the failing node and a missing root', () => {
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const manifest = {
    schemaVersion: 1,
    assetId: 'lib_a',
    version: '1.0.0',
    units: 'm',
    rootId: 'root',
    triangleCount: 12,
    glb: { uri: 'model.glb', bytes: 128 },
    source: { type: 'step', name: 'a.step' },
    nodes: [
      { id: 'root', name: 'root', kind: 'assembly', meshIndex: null, transform: identity },
      { id: 'part', kind: 'part', meshIndex: 0, transform: [1, 0, 0] },
    ],
  };

  const badTransform = clone(manifest);
  const report = validateAssetManifest(badTransform);
  assert.equal(report.ok, false);
  assert.equal(report.issues[0].path, 'nodes[1].transform');
  assert.equal(report.issues[0].code, 'invalid-matrix');

  const missingRoot = clone(manifest);
  missingRoot.nodes.pop();
  missingRoot.rootId = 'ghost';
  assert.deepEqual(
    validateAssetManifest(missingRoot).issues.map((issue) => [issue.path, issue.code]),
    [['rootId', 'unknown-root']],
  );
});

test('a site is accepted when it names a place on this planet', () => {
  const placed = clone(definition);
  placed.site = { latitude: 31.2304, longitude: 121.4737, height: 4, heading: 137.5 };
  assert.deepEqual(validateAssemblyDefinition(placed), { ok: true, issues: [] });
});

test('a site outside the planet is refused field by field', () => {
  const placed = clone(definition);
  placed.site = { latitude: 91, longitude: 190, height: 0, heading: 360 };
  const report = validateAssemblyDefinition(placed);
  assert.equal(report.ok, false);
  assert.deepEqual(
    report.issues.map((issue) => issue.path).sort(),
    ['site.heading', 'site.latitude', 'site.longitude'],
  );
});

test('a site with a misspelled field is refused rather than ignored', () => {
  // `additionalProperties: false` on the site object is what keeps a typo from
  // silently becoming "this document is not placed after all".
  const placed = clone(definition);
  placed.site = { latitude: 0, longitude: 0, height: 0, heading: 0, altitute: 12 };
  const report = validateAssemblyDefinition(placed);
  assert.equal(report.ok, false);
  assert.equal(report.issues[0].code, 'unknown-field');
});

test('a document without a site is still valid — most of them are', () => {
  assert.deepEqual(validateAssemblyDefinition(clone(definition)), { ok: true, issues: [] });
});
