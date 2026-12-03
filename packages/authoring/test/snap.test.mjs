import assert from 'node:assert/strict';
import test from 'node:test';

import {
  anchorWorldPosition,
  createDraft,
  setWorldPosition,
  snapAnchor,
  worldPose,
} from '../dist/index.js';

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

const manifest = {
  schemaVersion: 1,
  assetId: 'lib_demo_v1',
  version: '1.0.0',
  units: 'm',
  rootId: 'root',
  triangleCount: 12,
  glb: { uri: 'demo.glb', bytes: 1 },
  source: { type: 'gltf', name: 'demo.glb' },
  anchors: [
    { id: 'center', nodeId: 'root', kind: 'center', position: [0, 0, 0], axis: [0, 1, 0] },
    { id: 'face_+y', nodeId: 'root', name: 'Top', kind: 'mount', position: [0, 1, 0], axis: [0, 1, 0], derived: true },
    { id: 'face_-y', nodeId: 'root', name: 'Bottom', kind: 'mount', position: [0, -1, 0], axis: [0, -1, 0], derived: true },
    { id: 'face_+x', nodeId: 'root', name: 'Right', kind: 'mount', position: [1, 0, 0], axis: [1, 0, 0], derived: true },
  ],
  nodes: [{ id: 'root', kind: 'assembly', meshIndex: null, transform: identity }],
};
const manifests = [manifest];

function draftWith(nodes) {
  const draft = createDraft({ assemblyId: 'snap_demo' });
  for (const node of nodes) {
    draft.nodes.push({
      assetId: 'lib_demo_v1',
      rotation: [0, 0, 0, 1],
      constraint: 'fixed',
      axis: [0, 1, 0],
      ...node,
    });
  }
  return draft;
}

const near = (a, b, tolerance = 1e-6) => Math.abs(a - b) <= tolerance;
const assertPoint = (actual, expected, message, tolerance = 1e-6) => {
  assert.ok(
    near(actual[0], expected[0], tolerance) &&
      near(actual[1], expected[1], tolerance) &&
      near(actual[2], expected[2], tolerance),
    `${message}: expected ${expected.join(', ')}, got ${actual.join(', ')}`,
  );
};

test('an anchor is placed through the whole parent chain', () => {
  const draft = draftWith([
    { id: 'stem', position: [0, 0.5, 0], rotation: [0, Math.SQRT1_2, 0, Math.SQRT1_2] },
    { id: 'wheel', parentId: 'stem', position: [0, 0.4, 0] },
  ]);

  // The stem is rotated 90° about Y, so its child's local +X points at world -Z.
  assertPoint(
    anchorWorldPosition(draft, manifests, 'wheel', 'face_+x'),
    [0, 0.9, -1],
    'rotated parent',
  );
  assertPoint(anchorWorldPosition(draft, manifests, 'wheel', 'center'), [0, 0.9, 0], 'center');
});

test('snapping makes the two anchor points coincide without turning the part', () => {
  const draft = draftWith([
    { id: 'body', position: [0, 0, 0] },
    { id: 'wheel', position: [1.2, 0.3, 0.4], rotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2] },
  ]);
  const rotationBefore = [...draft.nodes[1].rotation];

  const result = snapAnchor(
    draft,
    manifests,
    { nodeId: 'wheel', anchorId: 'face_-y' },
    { nodeId: 'body', anchorId: 'face_+y' },
  );

  const landed = anchorWorldPosition(draft, manifests, 'wheel', 'face_-y');
  assertPoint(landed, result.to, 'snapped anchor');
  assertPoint(landed, [0, 1, 0], 'body top');
  assert.deepEqual(draft.nodes[1].rotation, rotationBefore, 'rotation is untouched');
});

test('snapping under a rotated parent writes a local offset, not a world one', () => {
  const draft = draftWith([
    { id: 'body', position: [0, 0, 0] },
    { id: 'arm', position: [0, 1, 0], rotation: [0, Math.SQRT1_2, 0, Math.SQRT1_2] },
    { id: 'wheel', parentId: 'arm', position: [0, 0.2, 0] },
  ]);

  snapAnchor(
    draft,
    manifests,
    { nodeId: 'wheel', anchorId: 'center' },
    { nodeId: 'body', anchorId: 'face_+y' },
  );

  // The body's top is at (0, 1, 0). The arm sits at (0, 1, 0) too, rotated 90°
  // about Y, so a local offset of (0,0,0) already lands there.
  assertPoint(worldPose(draft, 'wheel').position, [0, 1, 0], 'world position');
  assertPoint(draft.nodes[2].position, [0, 0, 0], 'local position');
});

test('setWorldPosition is the inverse of worldPose for any parent rotation', () => {
  const draft = draftWith([
    { id: 'arm', position: [1, 2, 3], rotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2] },
    { id: 'part', parentId: 'arm', position: [0, 0, 0] },
  ]);

  setWorldPosition(draft, 'part', [4, -1, 0.5]);
  // Local writes are rounded to 1e-6, so a round trip lands within a few
  // micrometres — far below any CAD tolerance.
  assertPoint(worldPose(draft, 'part').position, [4, -1, 0.5], 'round trip', 1e-5);
});

test('snapping refuses the cases that would silently do nothing', () => {
  const draft = draftWith([
    { id: 'body', position: [0, 0, 0] },
    { id: 'wheel', position: [1, 0, 0] },
  ]);

  assert.throws(
    () => snapAnchor(draft, manifests, { nodeId: 'wheel', anchorId: 'center' }, { nodeId: 'wheel', anchorId: 'face_+y' }),
    /cannot snap to itself/,
  );
  assert.throws(
    () => snapAnchor(draft, manifests, { nodeId: 'wheel', anchorId: 'nope' }, { nodeId: 'body', anchorId: 'center' }),
    /no anchor "nope"/,
  );
  assert.throws(
    () => snapAnchor(draft, [{ ...manifest, assetId: 'other' }], { nodeId: 'wheel', anchorId: 'center' }, { nodeId: 'body', anchorId: 'center' }),
    /No asset manifest/,
  );
});

test('a manifest without anchors is reported with what it does have', () => {
  const draft = draftWith([{ id: 'wheel' }]);
  const bare = [{ ...manifest, anchors: undefined }];
  assert.throws(
    () => anchorWorldPosition(draft, bare, 'wheel', 'center'),
    /available: none/,
  );
});

test('socket anchors align a plug against the opposite port axis', () => {
  const socketManifest = {
    ...manifest,
    anchors: [
      { id: 'port', nodeId: 'root', name: 'Port', kind: 'mount', position: [0, 1, 0], axis: [0, 1, 0], socket: { role: 'port', radius: 0.05 } },
      { id: 'plug', nodeId: 'root', name: 'Plug', kind: 'mount', position: [0, 1, 0], axis: [0, 1, 0], socket: { role: 'plug', radius: 0.05 } },
    ],
  };
  const draft = draftWith([
    { id: 'body', position: [0, 0, 0] },
    { id: 'wheel', position: [1, 2, 3] },
  ]);
  const result = snapAnchor(
    draft,
    [socketManifest],
    { nodeId: 'wheel', anchorId: 'plug' },
    { nodeId: 'body', anchorId: 'port' },
  );

  assert.ok(result.rotation, 'socket mating reports the new rotation');
  const landed = anchorWorldPosition(draft, [socketManifest], 'wheel', 'plug');
  assertPoint(landed, [0, 1, 0], 'socket centres coincide');
  const axis = (() => {
    const q = worldPose(draft, 'wheel').rotation;
    const [x, y, z, w] = q;
    // q * (0,1,0) * q^-1, written out so the test does not call the code under test.
    return [
      2 * (x * y - w * z),
      2 * (y * y + w * w) - 1,
      2 * (y * z + w * x),
    ];
  })();
  assertPoint(axis, [0, -1, 0], 'plug axis opposes the port axis');
});

test('a plug cannot mate with a plug, and a refused mate moves nothing', () => {
  const plugOnly = {
    ...manifest,
    anchors: [
      { id: 'plug_a', nodeId: 'root', name: 'A', kind: 'mount', position: [0, 1, 0], axis: [0, 1, 0], socket: { role: 'plug', radius: 0.05 } },
      { id: 'plug_b', nodeId: 'root', name: 'B', kind: 'mount', position: [0, 1, 0], axis: [0, 1, 0], socket: { role: 'plug', radius: 0.05 } },
    ],
  };
  const draft = draftWith([
    { id: 'body', position: [0, 0, 0] },
    { id: 'wheel', position: [1, 2, 3] },
  ]);
  const before = worldPose(draft, 'wheel');

  assert.throws(
    () => snapAnchor(draft, [plugOnly], { nodeId: 'wheel', anchorId: 'plug_a' }, { nodeId: 'body', anchorId: 'plug_b' }),
    /one port and one plug/,
  );
  // The editor wraps snap in workspace.edit, so a throw must not leave a
  // half-rotated part behind for the caller to undo.
  assert.deepEqual(worldPose(draft, 'wheel'), before, 'a refused mate leaves the pose alone');
});

test('a socket only mates with a socket; a bare anchor still translates', () => {
  const mixed = {
    ...manifest,
    anchors: [
      { id: 'port', nodeId: 'root', name: 'Port', kind: 'mount', position: [0, 1, 0], axis: [0, 1, 0], socket: { role: 'port', radius: 0.05 } },
      { id: 'bare', nodeId: 'root', name: 'Bare', kind: 'mount', position: [1, 0, 0], axis: [1, 0, 0] },
    ],
  };
  const draft = draftWith([
    { id: 'body', position: [0, 0, 0] },
    { id: 'wheel', position: [1, 2, 3], rotation: [0, 0, 0.3826834, 0.9238795] },
  ]);
  const rotationBefore = worldPose(draft, 'wheel').rotation;
  const result = snapAnchor(
    draft,
    [mixed],
    { nodeId: 'wheel', anchorId: 'port' },
    { nodeId: 'body', anchorId: 'bare' },
  );

  assert.equal(result.rotation, undefined, 'a one-sided socket is translation only');
  assert.deepEqual(worldPose(draft, 'wheel').rotation, rotationBefore, 'the authored rotation survives');
  assertPoint(anchorWorldPosition(draft, [mixed], 'wheel', 'port'), [1, 0, 0], 'centres coincide');
});
