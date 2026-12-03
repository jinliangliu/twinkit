import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  deriveAnchors,
  deriveAnchorsForNodes,
  deriveNodeAnchors,
  mergeAnchors,
  normalizeAnchors,
} from '../lib/anchors.js';
import { computeNodeBounds, readGlbJson } from '../lib/glb.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const bounds = { min: [-0.5, -0.1, -0.5], max: [0.5, 1.5, 0.5] };

test('a box yields six face centres and a centre, all marked derived', () => {
  const anchors = deriveAnchors(bounds);
  assert.equal(anchors.length, 7);

  const byId = new Map(anchors.map((anchor) => [anchor.id, anchor]));
  assert.deepEqual(byId.get('face_y_max').position, [0, 1.5, 0]);
  assert.deepEqual(byId.get('face_y_max').axis, [0, 1, 0]);
  assert.deepEqual(byId.get('face_x_min').position, [-0.5, 0.7, 0]);
  assert.deepEqual(byId.get('center').position, [0, 0.7, 0]);
  assert.equal(byId.get('center').kind, 'center');
  assert.ok(anchors.every((anchor) => anchor.derived === true));
});

test('anchors are scoped to the node they belong to', () => {
  const anchors = deriveNodeAnchors('occ_wheel', 'wheel', bounds);
  assert.ok(anchors.every((anchor) => anchor.nodeId === 'occ_wheel'));
  assert.ok(anchors.every((anchor) => anchor.id.startsWith('occ_wheel/')));
  assert.deepEqual(
    anchors.map((anchor) => anchor.id),
    [
      'occ_wheel/face_x_min',
      'occ_wheel/face_x_max',
      'occ_wheel/face_y_min',
      'occ_wheel/face_y_max',
      'occ_wheel/face_z_min',
      'occ_wheel/face_z_max',
      'occ_wheel/center',
    ],
  );
});

test('only parts with known geometry get anchors', () => {
  const boxes = new Map([['wheel', bounds]]);
  const anchors = deriveAnchorsForNodes(boxes, [
    { id: 'occ_root', name: 'valve', kind: 'assembly' },
    { id: 'occ_wheel', name: 'wheel', kind: 'part' },
    { id: 'occ_ghost', name: 'ghost', kind: 'part' },
  ]);

  assert.equal(anchors.length, 7);
  assert.ok(anchors.every((anchor) => anchor.nodeId === 'occ_wheel'));
});

test('same-name CAD parts derive anchors from their own occurrence bounds', () => {
  const nodes = [
    { name: 'bearing', mesh: 0, extras: { step2glb_occurrence_id: 'occ_inner' } },
    { name: 'bearing', mesh: 1, extras: { step2glb_occurrence_id: 'occ_outer' } },
  ];
  const boxes = computeNodeBounds({
    nodes,
    meshes: nodes.map(({ mesh }) => ({ primitives: [{ attributes: { POSITION: mesh } }] })),
    accessors: [bounds, { min: [1, 0, 0], max: [2, 1, 0.5] }],
  });
  const anchors = deriveAnchorsForNodes(boxes, [
    { id: 'occ_inner', name: 'bearing', kind: 'part' },
    { id: 'occ_outer', name: 'bearing', kind: 'part' },
  ]);
  assert.deepEqual(anchors.filter(({ kind }) => kind === 'center').map(({ position }) => position), [
    [0, 0.7, 0], [1.5, 0.5, 0.25],
  ]);
});

test('authored anchors override derived ones with the same id and lose the flag', () => {
  const derived = deriveAnchors(bounds);
  const authored = normalizeAnchors([
    {
      id: 'face_y_max',
      nodeId: 'occ_root',
      kind: 'mount',
      position: [0, 1.42, 0],
      axis: [0, 1, 0],
      derived: true,
    },
  ]);

  assert.equal(authored[0].derived, false, 'a hand-written anchor is never "derived"');
  const merged = mergeAnchors(
    derived.map((anchor) => ({ ...anchor, nodeId: 'occ_root' })),
    authored,
  );
  assert.equal(merged.length, 7, 'override replaces, it does not add');
  assert.deepEqual(merged.find((anchor) => anchor.id === 'face_y_max').position, [0, 1.42, 0]);
});

test('an authored file is checked before it can break a manifest', () => {
  const base = { id: 'stem_tip', nodeId: 'occ_stem', kind: 'mount', position: [0, 1, 0], axis: [0, 1, 0] };

  assert.throws(() => normalizeAnchors({}), /must be a JSON array/);
  assert.throws(() => normalizeAnchors([{ ...base, id: '' }]), /non-empty string/);
  assert.throws(() => normalizeAnchors([{ ...base, nodeId: undefined }]), /nodeId/);
  assert.throws(() => normalizeAnchors([{ ...base, kind: 'socket' }]), /"mount" or "center"/);
  assert.throws(() => normalizeAnchors([{ ...base, position: [0, 1] }]), /three finite numbers/);
  assert.throws(() => normalizeAnchors([{ ...base, axis: [0, 0, 0] }]), /must not be zero/);
  assert.throws(() => normalizeAnchors([base, base]), /declared twice/);

  const socket = normalizeAnchors([{
    ...base,
    socket: { role: 'plug', radius: 0.04 },
  }]);
  assert.deepEqual(socket[0].socket, { role: 'plug', radius: 0.04 });
  assert.throws(
    () => normalizeAnchors([{ ...base, socket: { role: 'both', radius: 0.04 } }]),
    /role/,
  );
  assert.throws(
    () => normalizeAnchors([{ ...base, socket: { role: 'port', radius: 0 } }]),
    /radius/,
  );
});

test('the demo GLB produces one anchor set per part', async () => {
  const buffer = await readFile(path.join(repo, 'examples/joint-animation/valve.glb'));
  const json = readGlbJson(buffer);
  const boxes = computeNodeBounds(json);

  for (const name of ['valve_body_01', 'valve_stem_01', 'valve_handwheel_01', 'pressure_sensor_01']) {
    assert.ok(boxes.has(name), `${name} has bounds`);
  }

  const anchors = deriveAnchorsForNodes(boxes, [
    { id: 'occ_valve_body_01', name: 'valve_body_01', kind: 'part' },
    { id: 'occ_valve_handwheel_01', name: 'valve_handwheel_01', kind: 'part' },
  ]);
  assert.equal(anchors.length, 14);
  // Local frame: the handwheel sits 0.9 m up in the asset, but its anchor is
  // expressed where a draft node places the part, around its own origin.
  const wheelTop = anchors.find((anchor) => anchor.id === 'occ_valve_handwheel_01/face_y_max');
  assert.deepEqual(wheelTop.position, [0, 0.04, 0]);
});
