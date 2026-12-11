/**
 * The macro/micro switch, in metres and dimensionless blends.
 *
 * A wrong threshold is not visible as an error: the globe and the parts both
 * look fine, they just swap at a distance where one of them is empty. So the
 * tests pin the numbers a host would otherwise have to discover by watching.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  boundsCenter,
  boundsRadius,
  cameraDistance,
  cameraEcefToScene,
  cameraSceneToEcef,
  classifyView,
  enuBasis,
  HANDOFF,
  handoffBlend,
  localCamera,
  localToEcef,
} from '../dist/index.js';

const SITE = { latitude: 31.2304, longitude: 121.4737, height: 4, heading: 25 };
const BOX = { min: [0, 0, 0], max: [10, 10, 10] };

const close = (actual, expected, tolerance, label) => {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${label}: expected ${expected} ± ${tolerance}, got ${actual}`);
};

test('the scene radius is half the box diagonal, and the centre is the middle', () => {
  close(boundsRadius(BOX), Math.sqrt(300) / 2, 1e-12, 'radius');
  assert.deepEqual(boundsCenter(BOX), [5, 5, 5]);
  // A degenerate box still has a usable, non-zero radius.
  assert.ok(boundsRadius({ min: [1, 1, 1], max: [1, 1, 1] }) > 0);
});

test('the camera distance is measured to the scene centre in scene metres', () => {
  const above = localToEcef(SITE, [0, 100, 0]);
  close(cameraDistance(SITE, above), 100, 1e-6, 'distance to origin');
  close(cameraDistance(SITE, above, [0, 10, 0]), 90, 1e-6, 'distance to centre');
  assert.throws(() => cameraDistance(SITE, [Number.NaN, 0, 0]), /finite/);
});

test('close is micro, far is macro, and a first frame splits at the midpoint', () => {
  const radius = 10; // micro ≤ 20 m, macro ≥ 40 m
  assert.equal(classifyView(5, radius), 'micro');
  assert.equal(classifyView(20, radius), 'micro');
  assert.equal(classifyView(30, radius), 'micro', 'midpoint belongs to micro');
  assert.equal(classifyView(40, radius), 'macro');
  assert.equal(classifyView(200, radius), 'macro');
});

test('hysteresis keeps the current engine until the other threshold is crossed', () => {
  const radius = 10;
  // Already micro: survives the whole band, switches only past 40 m.
  assert.equal(classifyView(35, radius, 'micro'), 'micro');
  assert.equal(classifyView(41, radius, 'micro'), 'macro');
  // Already macro: survives the band, switches only inside 20 m.
  assert.equal(classifyView(25, radius, 'macro'), 'macro');
  assert.equal(classifyView(19, radius, 'macro'), 'micro');
  // The two directions disagree inside the band, which is the point.
  assert.notEqual(classifyView(30, radius, 'micro'), classifyView(30, radius, 'macro'));
});

test('the blend runs 0 → 1 with no jump at either end', () => {
  const radius = 10;
  close(handoffBlend(40, radius), 0, 1e-12, 'at macro threshold');
  close(handoffBlend(30, radius), 0.5, 1e-12, 'halfway');
  close(handoffBlend(20, radius), 1, 1e-12, 'at micro threshold');
  close(handoffBlend(5, radius), 1, 1e-12, 'inside micro');
  close(handoffBlend(400, radius), 0, 1e-12, 'far outside');

  // Monotonic: closer never means less micro.
  let previous = 0;
  for (let distance = 100; distance >= 10; distance -= 1) {
    const value = handoffBlend(distance, radius);
    assert.ok(value >= previous - 1e-12, `blend went backwards at ${distance} m`);
    previous = value;
  }
});

test('the thresholds are multiples of the scene radius, not absolute metres', () => {
  assert.equal(HANDOFF.microRadiusFactor, 2);
  assert.equal(HANDOFF.macroRadiusFactor, 4);
  // A valve 100× smaller hands over at 1/100th the distance.
  assert.equal(classifyView(0.6, 0.1), classifyView(60, 10));
});

test('the camera lands where the local frame says it should', () => {
  const camera = localToEcef(SITE, [12, 34, -5]);
  const local = localCamera(SITE, camera);
  close(local[0], 12, 1e-6, 'x');
  close(local[1], 34, 1e-6, 'y');
  close(local[2], -5, 1e-6, 'z');
});

test('an unusable radius or distance is rejected, never guessed', () => {
  for (const fn of [classifyView, handoffBlend]) {
    assert.throws(() => fn(10, 0), /positive number of metres/, 'zero radius describes an empty scene');
    assert.throws(() => fn(10, -10), /positive/);
    assert.throws(() => fn(10, Number.NaN), /positive/);
    assert.throws(() => fn(10, Number.POSITIVE_INFINITY), /positive/);
  }
  assert.throws(() => classifyView(-1, 10), /non-negative/);
  assert.throws(() => handoffBlend(Number.POSITIVE_INFINITY, 10), /finite/);
});

/** The pose tests want a north-up site, so heading is pinned here, not above. */
const NORTH_UP = { latitude: 31.2304, longitude: 121.4737, height: 4, heading: 0 };

test('an ECEF camera east of the site becomes a local camera on +X', () => {
  const camera = cameraEcefToScene(NORTH_UP, {
    position: localToEcef(NORTH_UP, [100, 0, 0]),
    target: localToEcef(NORTH_UP, [0, 0, 0]),
  });
  close(camera.position[0], 100, 1e-6, 'local x');
  close(camera.position[1], 0, 1e-6, 'local y');
  close(camera.position[2], 0, 1e-6, 'local z');
  close(camera.target[0], 0, 1e-6, 'target x');
  // Without an explicit up, the scene's own +Y is used.
  close(camera.up[0], 0, 1e-12, 'up x');
  close(camera.up[1], 1, 1e-12, 'up y');
  close(camera.up[2], 0, 1e-12, 'up z');
});

test('a top-down camera needs an up vector, and a supplied one is rotated', () => {
  // Looking straight down means the default +Y is parallel to the view: the
  // roll is undefined, so this must be refused rather than guessed.
  const topDown = {
    position: localToEcef(NORTH_UP, [0, 100, 0]),
    target: localToEcef(NORTH_UP, [0, 0, 0]),
  };
  assert.throws(() => cameraEcefToScene(NORTH_UP, topDown), /parallel/);

  // A survey camera points its up at true north; north-up means that is -Z.
  const camera = cameraEcefToScene(NORTH_UP, { ...topDown, up: enuBasis(NORTH_UP).north });
  close(camera.up[0], 0, 1e-9, 'up x');
  close(camera.up[1], 0, 1e-9, 'up y');
  close(camera.up[2], -1, 1e-9, 'up z (north is -Z at heading 0)');
});

test('a local camera pose round-trips through ECEF', () => {
  const camera = { position: [12.5, 3.25, -7.75], target: [0, 1, 0], up: [0, 1, 0] };
  const back = cameraEcefToScene(NORTH_UP, cameraSceneToEcef(NORTH_UP, camera));
  for (let i = 0; i < 3; i += 1) {
    close(back.position[i], camera.position[i], 1e-6, `position[${i}]`);
    close(back.target[i], camera.target[i], 1e-6, `target[${i}]`);
    close(back.up[i], camera.up[i], 1e-9, `up[${i}]`);
  }
});

test('a camera with no view direction is refused', () => {
  assert.throws(
    () => cameraEcefToScene(NORTH_UP, {
      position: localToEcef(NORTH_UP, [1, 1, 1]),
      target: localToEcef(NORTH_UP, [1, 1, 1]),
    }),
    /differ/,
  );
});
