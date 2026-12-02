/**
 * The camera half of the handoff.
 *
 * Two things are easy to get wrong and impossible to notice on screen: a pose
 * converted without the rotation (the camera looks at the right point from the
 * wrong side) and a threshold without hysteresis (the view flickers between
 * engines at the boundary). These tests pin both.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  cameraEcefToScene,
  cameraSceneToEcef,
  enuBasis,
  evaluateHandoff,
  handoffDistance,
  localToEcef,
} from '../dist/index.js';

/** Shanghai People's Square, north-up. */
const SITE = { latitude: 31.2304, longitude: 121.4737, height: 4, heading: 0 };

const close = (actual, expected, tolerance, label) => {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${label}: expected ${expected} ± ${tolerance}, got ${actual}`);
};

test('an ECEF camera east of the site becomes a local camera on +X', () => {
  const camera = cameraEcefToScene(SITE, {
    position: localToEcef(SITE, [100, 0, 0]),
    target: localToEcef(SITE, [0, 0, 0]),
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
    position: localToEcef(SITE, [0, 100, 0]),
    target: localToEcef(SITE, [0, 0, 0]),
  };
  assert.throws(() => cameraEcefToScene(SITE, topDown), /parallel/);

  // A survey camera points its up at true north; in a north-up scene that is -Z.
  const { north } = enuBasis(SITE);
  const camera = cameraEcefToScene(SITE, { ...topDown, up: north });
  close(camera.up[0], 0, 1e-9, 'up x');
  close(camera.up[1], 0, 1e-9, 'up y');
  close(camera.up[2], -1, 1e-9, 'up z (north is -Z at heading 0)');
});

test('a local camera round-trips through ECEF', () => {
  const camera = {
    position: [12.5, 3.25, -7.75],
    target: [0, 1, 0],
    up: [0, 1, 0],
  };
  const back = cameraEcefToScene(SITE, cameraSceneToEcef(SITE, camera));
  for (let i = 0; i < 3; i += 1) {
    close(back.position[i], camera.position[i], 1e-6, `position[${i}]`);
    close(back.target[i], camera.target[i], 1e-6, `target[${i}]`);
    close(back.up[i], camera.up[i], 1e-9, `up[${i}]`);
  }
});

test('the distance is measured to the scene origin, in metres', () => {
  close(handoffDistance(SITE, localToEcef(SITE, [0, 100, 0])), 100, 1e-6, 'height only');
  close(handoffDistance(SITE, localToEcef(SITE, [300, 400, 0])), 500, 1e-6, '3-4-5');
  close(handoffDistance(SITE, localToEcef(SITE, [0, 0, 0])), 0, 1e-6, 'origin');
});

test('the handoff hysteresis holds at the boundary instead of flickering', () => {
  const thresholds = { enter: 500, exit: 800 };
  // Approaching: macro until it is at or inside enter.
  assert.equal(evaluateHandoff(900, 'macro', thresholds), 'macro');
  assert.equal(evaluateHandoff(501, 'macro', thresholds), 'macro');
  assert.equal(evaluateHandoff(500, 'macro', thresholds), 'micro');
  // Leaving: micro until it is at or beyond exit.
  assert.equal(evaluateHandoff(600, 'micro', thresholds), 'micro');
  assert.equal(evaluateHandoff(799, 'micro', thresholds), 'micro');
  assert.equal(evaluateHandoff(800, 'micro', thresholds), 'macro');
  // The overlap is the point: 600 m stays in whichever mode it already had.
  assert.equal(evaluateHandoff(600, 'macro', thresholds), 'macro');
  assert.equal(evaluateHandoff(600, 'micro', thresholds), 'micro');
});

test('nonsense thresholds and distances are refused, not clamped', () => {
  assert.throws(() => evaluateHandoff(100, 'macro', { enter: 0, exit: 800 }), /thresholds/);
  assert.throws(() => evaluateHandoff(100, 'macro', { enter: 800, exit: 500 }), /thresholds/);
  assert.throws(() => evaluateHandoff(100, 'macro', { enter: 500, exit: 500 }), /thresholds/);
  assert.throws(() => evaluateHandoff(Number.NaN, 'macro'), /distance/);
  assert.throws(() => evaluateHandoff(-1, 'macro'), /distance/);
});

test('a camera with no view direction is refused', () => {
  assert.throws(
    () => cameraEcefToScene(SITE, { position: localToEcef(SITE, [1, 1, 1]), target: localToEcef(SITE, [1, 1, 1]) }),
    /differ/,
  );
});
