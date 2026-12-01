import assert from 'node:assert/strict';
import test from 'node:test';

import {
  explodeOffsets,
  obliqueNearPlane,
  sectionPlaneInView,
  sectionPlanePosition,
  summarizeHidden,
  toZeroToOneClip,
  unionBoxes,
  withDescendants,
} from '../dist/index.js';

const near = (a, b, tolerance = 1e-9) => Math.abs(a - b) <= tolerance;
const assertPoint = (actual, expected, message, tolerance = 1e-6) => {
  assert.ok(
    near(actual[0], expected[0], tolerance) &&
      near(actual[1], expected[1], tolerance) &&
      near(actual[2], expected[2], tolerance),
    `${message}: expected ${expected.join(', ')}, got ${actual.join(', ')}`,
  );
};
const magnitude = (v) => Math.hypot(v[0], v[1], v[2]);

const bounds = { min: [-2, -2, -2], max: [2, 2, 2] };
// Half-diagonal of the box: 2 * sqrt(3). The default spread is 0.35 of it.
const reach = 2 * Math.sqrt(3) * 0.35;

const node = (id, position, overrides = {}) => ({
  id,
  position,
  rotation: [0, 0, 0, 1],
  ...overrides,
});

test('explode moves root parts outward along their own direction', () => {
  const offsets = explodeOffsets([node('left', [-1, 0, 0]), node('up', [0, 1, 0])], bounds);

  assertPoint(offsets.get('left'), [-reach, 0, 0], 'left part');
  assertPoint(offsets.get('up'), [0, reach, 0], 'upper part');
});

test('a child inherits its parent motion instead of being pushed twice', () => {
  const offsets = explodeOffsets(
    [
      node('arm', [-1, 0, 0]),
      node('wheel', [2, 0, 0], { parentId: 'arm' }),
    ],
    bounds,
  );

  // The wheel's world offset is +X; the arm already moves -X, so the wheel's
  // local offset has to cover the difference (2 * reach), not its own share.
  assertPoint(offsets.get('arm'), [-reach, 0, 0], 'arm');
  assertPoint(offsets.get('wheel'), [2 * reach, 0, 0], 'wheel');
});

test('module mode separates at subassembly boundaries only', () => {
  const nodes = [
    node('body', [-1, 0, 0]),
    node('stem', [1, 0, 0], { parentId: 'body' }),
    node('handwheel', [0.4, 0.2, 0], { parentId: 'stem' }),
    node('sensor', [0.2, 0, 0], { parentId: 'body' }),
  ];
  const offsets = explodeOffsets(nodes, bounds, 0.35, 'modules');

  assert.ok(magnitude(offsets.get('body')) > 0, 'module root moves');
  assert.ok(magnitude(offsets.get('stem')) > 0, 'nested module separates from its parent');
  assertPoint(offsets.get('handwheel'), [0, 0, 0], 'leaf stays bolted to the stem');
  assertPoint(offsets.get('sensor'), [0, 0, 0], 'leaf stays bolted to the body');

  const parts = explodeOffsets(nodes, bounds, 0.35, 'parts');
  assert.ok(magnitude(parts.get('handwheel')) > 0, 'parts mode still separates the handwheel');
});

test('module mode keeps a top-level subtree together', () => {
  const nodes = [
    node('arm', [-1, 0, 0]),
    node('wheel', [2, 0, 0], { parentId: 'arm' }),
  ];

  const parts = explodeOffsets(nodes, bounds);
  const modules = explodeOffsets(nodes, bounds, 0.35, 'modules');

  assertPoint(modules.get('arm'), [-reach, 0, 0], 'module root still moves');
  assertPoint(modules.get('wheel'), [0, 0, 0], 'leaf child has no local offset');
  assert.notDeepEqual(parts.get('wheel'), modules.get('wheel'), 'parts mode still separates');
});

test('a local offset is expressed in the parent frame', () => {
  const rotation = [0, Math.SQRT1_2, 0, Math.SQRT1_2]; // 90° about Y
  const offsets = explodeOffsets(
    [node('arm', [-1, 0, 0], { rotation }), node('wheel', [2, 0, 0], { parentId: 'arm' })],
    bounds,
  );

  const local = offsets.get('wheel');
  // The wheel's world direction is (-1, 0, -2) / sqrt(5); expressed in the
  // arm's frame (rotated 90° about Y) the delta becomes (2, 0, sqrt(5) - 1).
  const unit = Math.sqrt(5);
  assertPoint(local, [(2 / unit) * reach, 0, (1 - 1 / unit) * reach], 'parent frame');
});

test('a part at the centre still gets somewhere to go', () => {
  const offsets = explodeOffsets([node('hub', [0, 0, 0])], bounds);
  const offset = offsets.get('hub');
  assert.ok(magnitude(offset) > 0);
  assertPoint(offset, [0, reach, 0], 'falls upward');
});

test('explode is a no-op without bounds', () => {
  const offsets = explodeOffsets([node('part', [1, 0, 0])], undefined);
  assert.ok(magnitude(offsets.get('part')) > 0);
});

test('shared CAD origins separate by assembled geometry centres', () => {
  const nodes = [
    node('root', [0, 0, 0], { worldCenter: [0, 0, 0] }),
    node('left', [0, 0, 0], { parentId: 'root', worldCenter: [-1, 0, 0] }),
    node('right', [0, 0, 0], { parentId: 'root', worldCenter: [1, 0, 0] }),
  ];
  const parts = explodeOffsets(nodes, bounds);
  const root = parts.get('root');
  assertPoint(parts.get('left').map((v, i) => v + root[i]), [-reach, 0, 0], 'left world motion');
  assertPoint(parts.get('right').map((v, i) => v + root[i]), [reach, 0, 0], 'right world motion');
  const modules = explodeOffsets(nodes, bounds, 0.35, 'modules');
  assertPoint(modules.get('left'), [0, 0, 0], 'module leaf stays attached');
  assertPoint(modules.get('right'), [0, 0, 0], 'module leaf stays attached');
  assert.deepEqual(explodeOffsets(nodes, bounds), parts, 'no mutation or repeat drift');
});

test('geometry centres respect rotated parent frames and invalid centres fall back', () => {
  const rotation = [0, Math.SQRT1_2, 0, Math.SQRT1_2];
  const offsets = explodeOffsets([
    node('root', [0, 0, 0], { rotation, worldCenter: [-1, 0, 0] }),
    node('part', [0, 0, 0], { parentId: 'root', worldCenter: [1, 0, 0] }),
  ], bounds);
  assertPoint(offsets.get('part'), [0, 0, 2 * reach], 'world +X delta in rotated parent');
  const invalid = explodeOffsets([node('part', [-1, 0, 0], { worldCenter: [NaN, 0, 0] })], bounds);
  assertPoint(invalid.get('part'), [-reach, 0, 0], 'invalid geometry fallback');
});

test('live parent inverse overrides the authored rotation frame', () => {
  const inverse = [0, -0.5, 0, 0, 0.5, 0, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 1];
  const nodes = [
    node('parent', [0, 0, 0], { worldCenter: [0, -1, 0] }),
    node('child', [0, 0, 0], { parentId: 'parent', worldCenter: [0, 1, 0], parentWorldInverse: inverse }),
  ];
  const offsets = explodeOffsets(nodes, bounds);
  assertPoint(offsets.get('child'), [reach, 0, 0], 'live rotated and scaled parent inverse');
});

test('the section plane slides across the model and overshoots both ends', () => {
  const box = { min: [0, 0, 0], max: [0, 2, 0] };
  assert.equal(sectionPlanePosition(box, 'y', 0), 1);
  assert.ok(near(sectionPlanePosition(box, 'y', 1), -0.15));
  assert.ok(near(sectionPlanePosition(box, 'y', -1), 2.15));
  assert.equal(sectionPlanePosition(undefined, 'y', 0), undefined);
});

test('the view-space plane faces away from the camera', () => {
  const box = { min: [0, 0, 0], max: [0, 2, 0] };
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

  assert.deepEqual(sectionPlaneInView(identity, box, 'y', 0), [0, 1, 0, -1]);
  // Past the camera: the normal flips so the kept half stays behind the plane.
  const beyond = sectionPlaneInView(identity, box, 'y', 1);
  assert.ok(beyond[1] < 0 && beyond[3] < 0, `flipped, got ${beyond.join(', ')}`);
});

test('the oblique projection replaces only the depth row', () => {
  const f = 1 / Math.tan(Math.PI / 8);
  const projection = [f, 0, 0, 0, 0, f, 0, 0, 0, 0, -1.001, -1, 0, 0, -0.2002, 0];

  const clipped = obliqueNearPlane(projection, [0, 0, -1, -1]);
  assert.equal(clipped.length, 16);
  for (const index of [0, 1, 4, 5, 12, 13, 15]) {
    assert.equal(clipped[index], projection[index], `row unchanged at ${index}`);
  }
  assert.notEqual(clipped[10], projection[10]);
  assert.ok(clipped.every(Number.isFinite));
  assert.deepEqual(projection, [f, 0, 0, 0, 0, f, 0, 0, 0, 0, -1.001, -1, 0, 0, -0.2002, 0], 'input untouched');
});

test('a degenerate plane leaves the projection alone', () => {
  const projection = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  assert.deepEqual(obliqueNearPlane(projection, [0, 0, 0, 0]), projection);
});

test('the depth range conversion moves z into [0, w] and keeps x/y', () => {
  const gl = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1.001, -1, 0, 0, -0.2002, 0];
  const wg = toZeroToOneClip(gl);

  assert.deepEqual(wg.slice(0, 8), gl.slice(0, 8), 'x/y rows untouched');
  assert.equal(wg[15], gl[15], 'w row untouched');
  assert.ok(near(wg[10], 0.5 * -1.001 + 0.5 * -1));
  assert.ok(near(wg[14], 0.5 * -0.2002));

  // The section plane is the new near plane: after conversion it must sit at
  // z = 0, which is exactly where WebGPU starts clipping.
  const cut = obliqueNearPlane(gl, [0, 0, -1, -2]);
  const converted = toZeroToOneClip(cut);
  const point = [0, 0, -2, 1];
  const clipZ = converted[2] * point[0] + converted[6] * point[1] + converted[10] * point[2] + converted[14];
  const clipW = converted[3] * point[0] + converted[7] * point[1] + converted[11] * point[2] + converted[15];
  assert.ok(near(clipZ, 0), `plane at z=0, got ${clipZ}`);
  assert.ok(clipW > 0);
});

test('unionBoxes is the tight box around its inputs', () => {
  assert.deepEqual(unionBoxes([]), undefined);
  assert.deepEqual(
    unionBoxes([
      { min: [-1, 0, 2], max: [0, 1, 3] },
      { min: [0, -1, 0], max: [1, 0, 1] },
    ]),
    { min: [-1, -1, 0], max: [1, 1, 3] },
  );
});

test('hiding a module hides the parts inside it', () => {
  // root ─┬─ body ─── flange
  //       └─ panel
  const parentOf = new Map([
    ['root', undefined],
    ['body', 'root'],
    ['flange', 'body'],
    ['panel', 'root'],
  ]);

  assert.deepEqual([...withDescendants(['body'], parentOf)].sort(), ['body', 'flange']);
  assert.deepEqual([...withDescendants(['root'], parentOf)].sort(), ['body', 'flange', 'panel', 'root']);
  // A leaf takes nothing with it, and two roots union.
  assert.deepEqual([...withDescendants(['panel'], parentOf)], ['panel']);
  assert.deepEqual([...withDescendants(['panel', 'flange'], parentOf)].sort(), ['flange', 'panel']);
  assert.equal(withDescendants([], parentOf).size, 0);
});

test('a cycle in the parent map cannot hang the expansion', () => {
  // A document this broken fails validation long before it renders, but the
  // draw loop must not be the thing that discovers it.
  const parentOf = new Map([
    ['a', 'b'],
    ['b', 'a'],
  ]);
  assert.deepEqual([...withDescendants(['a'], parentOf)].sort(), ['a', 'b']);
});

test('the summary counts parts, not clicks', () => {
  // root ─┬─ body ─┬─ flange
  //       │        └─ gasket
  //       └─ panel
  const parentOf = new Map([
    ['root', undefined],
    ['body', 'root'],
    ['flange', 'body'],
    ['gasket', 'body'],
    ['panel', 'root'],
  ]);

  // One click on the module: three nodes leave the scene, two of them parts.
  const module = summarizeHidden(['body'], parentOf);
  assert.equal(module.parts, 2);
  assert.equal(module.modules, 1);
  assert.deepEqual([...module.ids].sort(), ['body', 'flange', 'gasket']);
  // A folded `root` row has to be able to say that three rows are gone below it.
  assert.equal(module.under.get('root'), 3);
  assert.equal(module.under.get('body'), 2);

  // A leaf is one part and no module — the footer wording turns on this.
  const leaf = summarizeHidden(['panel'], parentOf);
  assert.deepEqual([leaf.parts, leaf.modules], [1, 0]);
  assert.equal(leaf.under.get('root'), 1);

  assert.deepEqual([summarizeHidden([], parentOf).parts, summarizeHidden([], parentOf).modules], [0, 0]);
});

test('a summary of a cycle terminates', () => {
  const parentOf = new Map([
    ['a', 'b'],
    ['b', 'a'],
  ]);
  const summary = summarizeHidden(['a'], parentOf);
  assert.deepEqual([...summary.ids].sort(), ['a', 'b']);
  assert.equal(summary.parts, 0);
  assert.equal(summary.modules, 2);
  // Neither node is "below" the other by more than one hop; the walk stops.
  assert.equal(summary.under.get('a'), 1);
  assert.equal(summary.under.get('b'), 1);
});
