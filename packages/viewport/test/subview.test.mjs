/**
 * Sub view content: which nodes a target owns, and the orbit that frames them.
 *
 * The framing test is the one that matters: the window is a different shape
 * from the canvas, so a distance computed for the main viewport crops the
 * part. `fitDistance` handles the aspect, and this pins the contract.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { subViewOrbit, subtreeIds } from '../dist/subview.js';

import { orthographicHalfHeight, eyeFromOrbit } from '../dist/camera.js';
import { Stage } from '../dist/stage.js';

test('orthographic fit encloses box corners in both backend depth domains and ignores perspective depth scaling', () => {
  const box = { min: [-3,-1,-2], max: [3,1,2] };
  for (const aspect of [0.6, 1, 2]) for (const yaw of [0,45,90]) for (const backend of ['webgl','webgpu']) {
    const orbit = { target: [0,0,0], distance: 25, yaw, pitch: 35.264 };
    const halfHeight = orthographicHalfHeight(box, aspect, yaw, orbit.pitch);
    const stage = Object.create(Stage.prototype);
    stage.backend = backend;
    const camera = { current: orbit, halfHeight, eye: () => eyeFromOrbit(orbit) };
    const { viewProjection: matrix } = stage.cameraMatrices(600 * aspect, 600, camera);
    for (const x of [-3,3]) for (const y of [-1,1]) for (const z of [-2,2]) {
      const p = matrix.transform([x,y,z,1]);
      assert.ok(Math.abs(p[0]/p[3]) < 1 && Math.abs(p[1]/p[3]) < 1);
      assert.ok(p[2]/p[3] >= (backend === 'webgpu' ? 0 : -1) && p[2]/p[3] <= 1);
    }
    const a = matrix.transform([0,0,0,1]);
    const b = matrix.transform([0,0,1,1]);
    assert.equal(a[3], b[3], 'orthographic homogeneous w must not depend on depth');
  }
});

const tree = {
  root: ['module', 'screw'],
  module: ['body', 'stem'],
  body: [],
  stem: [],
  screw: [],
};

const childrenOf = (id) => tree[id] ?? [];

test('a target owns itself and every descendant', () => {
  assert.deepEqual([...subtreeIds('module', childrenOf)].sort(), ['body', 'module', 'stem']);
  assert.deepEqual([...subtreeIds('root', childrenOf)].sort(), ['body', 'module', 'root', 'screw', 'stem']);
  assert.deepEqual([...subtreeIds('body', childrenOf)], ['body']);
});

test('an unknown target is a set of one, not an empty set', () => {
  // The node may still be mountable later; the window shows it as a single
  // part rather than reporting "no geometry".
  assert.deepEqual([...subtreeIds('ghost', childrenOf)], ['ghost']);
});

test('a parent cycle terminates', () => {
  const cyclic = { a: ['b'], b: ['a'] };
  assert.deepEqual([...subtreeIds('a', (id) => cyclic[id] ?? [])].sort(), ['a', 'b']);
});

test('the framing orbit targets the box centre', () => {
  const orbit = subViewOrbit({ min: [0, 0, 0], max: [2, 1, 0.5] }, 4 / 3, 45, 35.264);
  assert.ok(orbit);
  assert.deepEqual(orbit.target, [1, 0.5, 0.25]);
  assert.ok(orbit.distance > 0);
});

test('a narrower window needs a longer distance', () => {
  const box = { min: [-1, -1, -1], max: [1, 1, 1] };
  const wide = subViewOrbit(box, 16 / 9, 45, 35.264);
  const narrow = subViewOrbit(box, 3 / 4, 45, 35.264);
  assert.ok(wide && narrow);
  // A portrait window is the tighter constraint: fitDistance keys off the
  // smaller of the two half-angles, so the camera must back off further.
  assert.ok(narrow.distance > wide.distance, `${narrow.distance} !> ${wide.distance}`);
});

test('a degenerate or missing box has no orbit', () => {
  assert.equal(subViewOrbit(undefined, 1.5, 45, 35.264), undefined);
  const nan = subViewOrbit({ min: [Number.NaN, 0, 0], max: [1, 1, 1] }, 1.5, 45, 35.264);
  assert.equal(nan, undefined);

  // A zero-size box still needs a camera that is not inside the part: the
  // distance floor keeps a one-millimetre detail viewable instead of putting
  // the eye on its surface.
  const flat = subViewOrbit({ min: [0, 0, 0], max: [0, 0, 0] }, 1.5, 45, 35.264);
  assert.ok(flat);
  assert.ok(flat.distance >= 0.3, `distance ${flat.distance}`);
  assert.deepEqual(flat.target, [0, 0, 0]);
});
