import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  addAssetInstance,
  addMotionKey,
  authoredAxisAngle,
  buildCatalog,
  clearNodes,
  createDraft,
  draftStats,
  fromDefinition,
  moveNode,
  nodeIdFromName,
  removeNode,
  renameNode,
  setConstraint,
  setRotation,
  setSite,
  toDefinition,
  worldPose,
} from '../dist/index.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const valveManifest = JSON.parse(
  readFileSync(path.join(repo, 'examples/joint-animation/valve.asset.json'), 'utf8'),
);
const valveDefinition = JSON.parse(
  readFileSync(path.join(repo, 'examples/valve-assembly/Assembly_Definition.json'), 'utf8'),
);

const catalog = buildCatalog([valveManifest]);
const valve = catalog.entries[0];

const close = (actual, expected, epsilon = 1e-6) => {
  assert.ok(Math.abs(actual - expected) <= epsilon, `expected ${actual} to be within ${epsilon} of ${expected}`);
};

/** Build the reference assembly from the real example document. */
function referenceDraft() {
  return fromDefinition(valveDefinition);
}

test('catalog exposes every part with its authored offset', () => {
  assert.equal(catalog.issues.length, 0);
  assert.equal(valve.assetId, 'lib_valve_demo_v1');
  assert.equal(valve.parts.length, 4);

  const handwheel = valve.parts.find((part) => part.name === 'valve_handwheel_01');
  assert.ok(handwheel);
  assert.deepEqual(handwheel.offset, [0, 0.4, 0]);
  assert.equal(handwheel.meshIndex, 2);
});

test('catalog reports a broken manifest instead of throwing', () => {
  const broken = buildCatalog([{ ...valveManifest, units: 'mm' }]);
  assert.equal(broken.entries.length, 0);
  assert.equal(broken.issues[0].code, 'invalid-manifest');

  const duplicate = buildCatalog([valveManifest, valveManifest]);
  assert.equal(duplicate.entries.length, 1);
  assert.equal(duplicate.issues[0].code, 'duplicate-asset');
});

test('adding a part seeds its position from the asset, and ids stay unique', () => {
  const draft = createDraft({ assemblyId: 'station' });
  const body = addAssetInstance(draft, valve, { partId: 'valve_body_01' });
  const wheel = addAssetInstance(draft, valve, { partId: 'valve_handwheel_01', parentId: body.id });

  assert.equal(body.id, 'valve_body_01');
  assert.deepEqual(body.position, [0, 0, 0]);
  assert.deepEqual(wheel.position, [0, 0.4, 0]);
  assert.equal(wheel.parentId, body.id);
  assert.equal(wheel.assetNodeId, 'occ_valve_handwheel_01');
  assert.equal(wheel.constraint, 'fixed');

  const again = addAssetInstance(draft, valve, { partId: 'valve_body_01' });
  assert.equal(again.id, 'valve_body_01-2');
  assert.equal(draft.nodes.length, 3);
});

test('distinct occurrences of same-name parts keep their own bindings and offsets', () => {
  const [left, right] = valveManifest.nodes.slice(0, 2);
  const entry = buildCatalog([{
    ...valveManifest,
    anchors: [],
    nodes: [left, { ...right, name: left.name }],
  }]).entries[0];
  const draft = createDraft();
  const root = addAssetInstance(draft, entry, { partId: left.name });
  const child = addAssetInstance(draft, entry, { partId: right.id, parentId: root.id });
  assert.notEqual(root.id, child.id);
  assert.equal(child.parentId, root.id);
  assert.deepEqual(toDefinition(draft).nodes.map((node) => node.assetNodeId), [left.id, right.id]);
  assert.deepEqual(child.position, [0, 0.5, 0]);
});

test('repeated and unnamed CAD labels carry the occurrence code, not an import counter', () => {
  const [root, a, b] = valveManifest.nodes;
  const entry = buildCatalog([{
    ...valveManifest,
    anchors: [],
    nodes: [root, a, b].map((node) => ({ ...node, name: 'unnamed' })),
  }]).entries[0];
  const draft = createDraft();
  const assetRoot = addAssetInstance(draft, entry, { partId: root.id });
  const first = addAssetInstance(draft, entry, { partId: a.id });
  const second = addAssetInstance(draft, entry, { partId: b.id });

  // An unnamed STEP root is the most visible row of a 95-node tree; the asset
  // name is the only label that means anything there.
  assert.equal(assetRoot.id, 'twinkit_demo_valve');
  assert.match(first.id, /^unnamed_[a-z0-9]{8}$/);
  assert.notEqual(first.id, second.id, 'two `unnamed` parts must stay distinguishable');

  // Stability, not cosmetics: the old `-2` counter shifted every later node
  // when an earlier sibling was deleted, so a motion track could silently end
  // up driving a different valve. An occurrence code cannot shift.
  removeNode(draft, first.id);
  const again = addAssetInstance(draft, entry, { partId: a.id });
  assert.equal(again.id, first.id);
});

test('reparenting keeps the node where it is in the world', () => {
  const draft = createDraft({ assemblyId: 'station' });
  const body = addAssetInstance(draft, valve, { partId: 'valve_body_01' });
  const stem = addAssetInstance(draft, valve, { partId: 'valve_stem_01', parentId: body.id });
  const wheel = addAssetInstance(draft, valve, { partId: 'valve_handwheel_01', parentId: stem.id });

  // Rotate the stem, then move the handwheel up to the body: the visual
  // position must not change even though the local offset must.
  setRotation(draft, stem.id, [0, 1, 0], 90);
  const before = worldPose(draft, wheel.id);
  moveNode(draft, wheel.id, body.id);
  const after = worldPose(draft, wheel.id);

  close(before.position[0], after.position[0]);
  close(before.position[1], after.position[1]);
  close(before.position[2], after.position[2]);
  assert.equal(draft.nodes.find((node) => node.id === wheel.id)?.parentId, body.id);
  // The stem's 90 degrees around Y cannot be folded into a pure translation.
  assert.notDeepEqual(wheel.rotation, [0, 0, 0, 1]);
});

test('reparenting rejects cycles and unknown parents', () => {
  const draft = referenceDraft();
  assert.throws(() => moveNode(draft, 'valve_body_01', 'valve_handwheel_01'), /descendant/);
  assert.throws(() => moveNode(draft, 'valve_body_01', 'valve_body_01'), /own parent/);
  assert.throws(() => moveNode(draft, 'valve_body_01', 'ghost'), /Unknown draft node/);
});

test('deleting a node keeps its children in place', () => {
  const draft = referenceDraft();
  const before = worldPose(draft, 'valve_handwheel_01');

  const result = removeNode(draft, 'valve_stem_01');

  assert.deepEqual(result.adopted, ['valve_handwheel_01']);
  assert.equal(draft.nodes.some((node) => node.id === 'valve_stem_01'), false);
  const wheel = draft.nodes.find((node) => node.id === 'valve_handwheel_01');
  assert.equal(wheel?.parentId, 'valve_body_01');

  const after = worldPose(draft, 'valve_handwheel_01');
  close(before.position[0], after.position[0]);
  close(before.position[1], after.position[1]);
  close(before.position[2], after.position[2]);
});

test('switching a joint to fixed clears travel and binding', () => {
  const draft = referenceDraft();
  const stem = draft.nodes.find((node) => node.id === 'valve_stem_01');
  assert.deepEqual(stem?.limits, [0, 90]);
  assert.equal(stem?.dataBinding, 'PLC.valve_01_status');

  setConstraint(draft, 'valve_stem_01', { constraint: 'fixed' });
  const fixed = draft.nodes.find((node) => node.id === 'valve_stem_01');
  assert.equal(fixed?.limits, undefined);
  assert.equal(fixed?.dataBinding, undefined);

  setConstraint(draft, 'valve_stem_01', { constraint: 'prismatic', dataBinding: 'PLC.stem_pos' });
  const linear = draft.nodes.find((node) => node.id === 'valve_stem_01');
  assert.deepEqual(linear?.limits, [0, 0.1]);
  assert.equal(linear?.dataBinding, 'PLC.stem_pos');
  assert.throws(() => setConstraint(draft, 'valve_stem_01', { limits: [1, 0] }), /must not exceed/);
});

test('switching between angular and linear travel resets the range', () => {
  const draft = referenceDraft();
  const stem = () => draft.nodes.find((node) => node.id === 'valve_stem_01');

  setConstraint(draft, 'valve_stem_01', { constraint: 'prismatic' });
  assert.deepEqual(stem()?.limits, [0, 0.1]);

  setConstraint(draft, 'valve_stem_01', { constraint: 'revolute' });
  assert.deepEqual(stem()?.limits, [0, 90]);

  // An explicit range in the same patch wins over the default.
  setConstraint(draft, 'valve_stem_01', { constraint: 'prismatic', limits: [0, 0.02] });
  assert.deepEqual(stem()?.limits, [0, 0.02]);
});

test('authored rotation round-trips through axis/angle', () => {
  const draft = createDraft({ assemblyId: 'station' });
  const body = addAssetInstance(draft, valve, { partId: 'valve_body_01' });

  setRotation(draft, body.id, [0, 1, 0], 90);
  const decomposed = authoredAxisAngle(draft, body.id);
  close(decomposed.degrees, 90, 1e-6);
  close(decomposed.axis[1], 1, 1e-6);

  setRotation(draft, body.id, [0, 1, 0], 0);
  assert.deepEqual(draft.nodes[0].rotation, [0, 0, 0, 1]);
});

test('publishing a reference assembly is stable and complete', () => {
  const draft = referenceDraft();
  const first = toDefinition(draft);
  const second = toDefinition(fromDefinition(first));

  assert.deepEqual(second, first);
  assert.equal(first.assemblyId, 'tyz_station_001');
  assert.equal(first.nodes.length, 4);
  assert.deepEqual(first.nodes[1].constraints?.[0], {
    type: 'revolute',
    axis: [0, 1, 0],
    limits: [0, 90],
    dataBinding: 'PLC.valve_01_status',
  });

  assert.deepEqual(draftStats(draft), {
    nodes: 4,
    joints: 2,
    bindings: 2,
    signals: ['PLC.valve_01_status'],
  });
});

// ------------------------------------------------------------------- pivot

/** A one-part asset whose geometry centre is far from its origin. */
const bakedPart = {
  schemaVersion: 1,
  assetId: 'lib_baked_part_v1',
  version: '1.0.0',
  displayName: 'Baked part',
  units: 'm',
  rootId: 'occ_baked_root',
  triangleCount: 12,
  glb: { uri: 'model.glb', bytes: 100, sha256: 'a'.repeat(64) },
  source: { type: 'step', name: 'baked.step' },
  bounds: { min: [0, 0, 3.6], max: [0.7, 0.4, 3.9] },
  nodes: [
    {
      id: 'occ_baked_root',
      name: 'filter',
      kind: 'part',
      meshIndex: 0,
      transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      pivot: [0.35, 0.2, 3.75],
    },
  ],
};
const bakedCatalog = buildCatalog([bakedPart]);

test('a part added from the library carries the asset geometry centre', () => {
  const draft = createDraft({ assemblyId: 'station' });
  const node = addAssetInstance(draft, bakedCatalog.entries[0]);

  assert.deepEqual(node.pivot, [0.35, 0.2, 3.75]);
  assert.deepEqual(toDefinition(draft).nodes[0].constraints[0].pivot, [0.35, 0.2, 3.75]);
});

test('the pivot survives publish and re-open', () => {
  const draft = createDraft({ assemblyId: 'station' });
  addAssetInstance(draft, bakedCatalog.entries[0], { constraint: 'revolute' });

  const reopened = fromDefinition(toDefinition(draft));
  assert.deepEqual(reopened.nodes[0].pivot, [0.35, 0.2, 3.75]);
  assert.equal(reopened.nodes[0].constraint, 'revolute');
});

test('a pivot at the origin is dropped instead of published as three zeros', () => {
  const draft = createDraft({ assemblyId: 'station' });
  const node = addAssetInstance(draft, bakedCatalog.entries[0], { constraint: 'revolute' });

  setConstraint(draft, node.id, { pivot: [0, 0, 0] });
  assert.equal(node.pivot, undefined);
  assert.equal(toDefinition(draft).nodes[0].constraints[0].pivot, undefined);

  setConstraint(draft, node.id, { pivot: [0, 0.2, 3.75] });
  assert.deepEqual(node.pivot, [0, 0.2, 3.75]);
});

test('a pivot is local to the part, so reparenting does not invalidate it', () => {
  const draft = createDraft({ assemblyId: 'station' });
  const body = addAssetInstance(draft, valve, { partId: 'valve_body_01' });
  const filter = addAssetInstance(draft, bakedCatalog.entries[0], { constraint: 'revolute' });

  moveNode(draft, filter.id, body.id);
  assert.deepEqual(filter.pivot, [0.35, 0.2, 3.75]);
});

test('clearing empties the document without emptying the document', () => {
  const draft = createDraft({ assemblyId: 'station', version: '2.1.0' });
  const body = addAssetInstance(draft, valve, { partId: 'valve_body_01' });
  const filter = addAssetInstance(draft, bakedCatalog.entries[0], {
    parentId: body.id,
    constraint: 'revolute',
  });
  addMotionKey(draft, filter.id, { time: 0, value: 0 });
  assert.equal(draft.motion.tracks.length, 1, 'the fixture needs a track to prove it goes');

  const removed = clearNodes(draft);
  assert.equal(removed, 2);
  assert.equal(draft.nodes.length, 0);
  // A track on a node that no longer exists fails protocol validation on
  // publish: the clip survives, its tracks cannot.
  assert.equal(draft.motion?.tracks.length, 0);
  assert.equal(toDefinition(draft).motion, undefined, 'an empty clip is not written out');
  // Identity belongs to the document, not to the parts that left it.
  assert.equal(draft.assemblyId, 'station');
  assert.equal(draft.version, '2.1.0');

  // Clearing an empty document is a no-op, not a second undo step.
  assert.equal(clearNodes(draft), 0);
});

test('rejects a pivot that is not a finite point', () => {
  const draft = createDraft({ assemblyId: 'station' });
  const node = addAssetInstance(draft, bakedCatalog.entries[0]);
  assert.throws(() => setConstraint(draft, node.id, { pivot: [0, Number.NaN, 0] }), /finite/);
});

test('renaming carries the children, the track and the link back to CAD', () => {
  const draft = createDraft({ assemblyId: 'station' });
  const body = addAssetInstance(draft, valve, { partId: 'valve_body_01' });
  const filter = addAssetInstance(draft, bakedCatalog.entries[0], {
    parentId: body.id,
    constraint: 'revolute',
  });
  addMotionKey(draft, filter.id, { time: 0, value: 0 });
  const occurrence = filter.assetNodeId;

  renameNode(draft, body.id, 'DN80  Body');
  assert.equal(body.id, 'dn80_body');
  assert.equal(filter.parentId, 'dn80_body', 'the child follows its parent');

  renameNode(draft, filter.id, 'filter_cartridge');
  assert.equal(filter.id, 'filter_cartridge');
  // A track left on the old id is valid JSON that drives nothing: the action
  // sequence would play on site without moving the part.
  assert.equal(draft.motion.tracks[0].nodeId, 'filter_cartridge');
  assert.equal(toDefinition(draft).motion.tracks[0].nodeId, 'filter_cartridge');
  // The occurrence is the part's identity in the asset, not a name.
  assert.equal(filter.assetNodeId, occurrence);
});

test('a rename cannot take an id another node already uses', () => {
  const draft = createDraft({ assemblyId: 'station' });
  const first = addAssetInstance(draft, valve, { partId: 'valve_body_01' });
  // The second instance is `valve_body_01-2`: uniqueNodeId appends a counter
  // rather than asking, which is fine on import and wrong on a rename.
  const second = addAssetInstance(draft, valve, { partId: 'valve_body_01' });

  assert.throws(() => renameNode(draft, second.id, first.id), /already used/);
  // A failed rename must leave the draft exactly as it was, or the operator is
  // left with a node they cannot address.
  assert.equal(first.id, 'valve_body_01');
  assert.equal(draft.nodes.length, 2);
  assert.notEqual(first.id, second.id);
});

test('a name that cannot be an id is refused instead of mangled', () => {
  assert.throws(() => nodeIdFromName('   '), /cannot be empty/);
  assert.throws(() => nodeIdFromName('球阀'), /not allowed/);
  assert.throws(() => nodeIdFromName('80_valve'), /start with a letter/);
  assert.equal(nodeIdFromName('  DN80  Flange-2 '), 'dn80_flange_2');

  const draft = createDraft({ assemblyId: 'station' });
  const node = addAssetInstance(draft, bakedCatalog.entries[0]);
  const before = node.id;
  assert.throws(() => renameNode(draft, before, '阀门'), /not allowed/);
  assert.equal(node.id, before, 'a refused rename leaves the node untouched');
});

test('renaming a node to the name it already has is a no-op', () => {
  const draft = createDraft({ assemblyId: 'station' });
  const node = addAssetInstance(draft, bakedCatalog.entries[0]);
  const before = toDefinition(draft);
  renameNode(draft, node.id, node.id.toUpperCase());
  assert.deepEqual(toDefinition(draft), before);
});

test('a site survives the round trip through the published document', () => {
  const draft = createDraft({ assemblyId: 'skid' });
  setSite(draft, { latitude: 31.2304, longitude: 121.4737, height: 4, heading: 137.5 });

  const definition = toDefinition(draft);
  assert.deepEqual(definition.site, {
    latitude: 31.2304,
    longitude: 121.4737,
    height: 4,
    heading: 137.5,
  });

  // Reopening has to keep it, or publishing a located document and editing it
  // again would silently un-place the plant.
  assert.deepEqual(fromDefinition(definition).site, definition.site);
});

test('a document with no site publishes no site key at all', () => {
  const draft = createDraft({ assemblyId: 'skid' });
  assert.equal('site' in toDefinition(draft), false);
});

test('a site off the planet is refused with the reason, not clamped', () => {
  const draft = createDraft({ assemblyId: 'skid' });
  assert.throws(
    () => setSite(draft, { latitude: 91, longitude: 0, height: 0, heading: 0 }),
    /Latitude must be between -90 and 90/,
  );
  assert.throws(
    () => setSite(draft, { latitude: 0, longitude: 0, height: 0, heading: 360 }),
    /bearing in \[0, 360\)/,
  );
  // And a refused edit leaves the draft alone rather than half-written.
  assert.equal(draft.site, undefined);
});

test('clearing a site takes it back off the map', () => {
  const draft = createDraft({ assemblyId: 'skid' });
  setSite(draft, { latitude: 0, longitude: 0, height: 0, heading: 0 });
  assert.ok(draft.site);
  setSite(draft, undefined);
  assert.equal(draft.site, undefined);
  assert.equal('site' in toDefinition(draft), false);
});
