/**
 * The macro/micro coordinate contract, checked against values that can be
 * looked up.
 *
 * A coordinate bug here does not look like a bug: the assembly lands somewhere
 * plausible, a few hundred metres off, and only a survey closes the gap. So the
 * anchors are published WGS84 figures rather than round-trips — a round-trip
 * happily agrees with itself while both directions are wrong.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ecefToGeodetic,
  ecefToLocal,
  enuBasis,
  enuToEcefMatrix,
  geodeticToEcef,
  localToEcef,
  normalizeHeading,
  normalizeLongitude,
  parseGeodeticOrigin,
  sceneToEcefMatrix,
  sceneToEnuMatrix,
} from '../dist/index.js';

/** WGS84 semi-major axis, and the polar radius it flattens to. */
const A = 6378137;
const B = A * (1 - 1 / 298.257223563);

/** Shanghai People's Square, used as the "did anything move" tripwire. */
const SITE = { latitude: 31.2304, longitude: 121.4737, height: 4, heading: 0 };

const close = (actual, expected, tolerance, label) => {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label}: expected ${expected} ± ${tolerance}, got ${actual}`,
  );
};

test('the equator on the prime meridian lands on the semi-major axis', () => {
  const [x, y, z] = geodeticToEcef({ latitude: 0, longitude: 0, height: 0 });
  close(x, A, 1e-6, 'x');
  close(y, 0, 1e-6, 'y');
  close(z, 0, 1e-6, 'z');
});

test('the north pole lands on the polar radius, not on the semi-major axis', () => {
  const [x, y, z] = geodeticToEcef({ latitude: 90, longitude: 0, height: 0 });
  close(x, 0, 1e-6, 'x');
  close(y, 0, 1e-6, 'y');
  close(z, B, 1e-6, 'z');
});

test('a known survey point comes out where the geodesy says it should', () => {
  const [x, y, z] = geodeticToEcef(SITE);
  close(x, -2850075.29, 0.05, 'x');
  close(y, 4655695.8, 0.05, 'y');
  close(z, 3287765.23, 0.05, 'z');
});

test('geodetic → ECEF → geodetic is stable to a micrometre in height', () => {
  const samples = [
    { latitude: 0, longitude: 0, height: 0 },
    SITE,
    { latitude: -33.8688, longitude: 151.2093, height: 58 },
    { latitude: 78.2232, longitude: 15.6469, height: 480 },
    { latitude: -89.9, longitude: 179.9, height: 2835 },
  ];
  for (const sample of samples) {
    const back = ecefToGeodetic(geodeticToEcef(sample));
    close(back.latitude, sample.latitude, 1e-9, `latitude at ${sample.latitude}`);
    // Longitude is meaningless at a pole, so compare it where it has meaning.
    if (Math.abs(sample.latitude) < 89) {
      close(back.longitude, sample.longitude, 1e-9, `longitude at ${sample.longitude}`);
    }
    close(back.height, sample.height, 1e-6, `height at ${sample.latitude}`);
  }
});

test('a longitude wraps at the antimeridian and a heading into [0, 360)', () => {
  close(normalizeLongitude(190), -170, 1e-12, '190');
  close(normalizeLongitude(-190), 170, 1e-12, '-190');
  close(normalizeLongitude(180), -180, 1e-12, '180');
  close(normalizeHeading(-90), 270, 1e-12, '-90');
  close(normalizeHeading(360), 0, 1e-12, '360');
  close(normalizeHeading(725), 5, 1e-12, '725');
  // In range, the value comes back exactly: a configuration echo must match
  // what the operator wrote, not a modulo round-trip with a 1e-14 tail.
  assert.equal(normalizeLongitude(121.4737), 121.4737);
  assert.equal(normalizeHeading(45), 45);
});

test('the ENU basis is orthonormal and right handed', () => {
  const { east, north, up } = enuBasis(SITE);
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  for (const [label, v] of [['east', east], ['north', north], ['up', up]]) {
    close(Math.hypot(v[0], v[1], v[2]), 1, 1e-12, `${label} is a unit vector`);
  }
  close(dot(east, north), 0, 1e-12, 'east ⟂ north');
  close(dot(east, up), 0, 1e-12, 'east ⟂ up');
  close(dot(north, up), 0, 1e-12, 'north ⟂ up');
  // east × north = up, i.e. the frame is right handed.
  const cross = [
    east[1] * north[2] - east[2] * north[1],
    east[2] * north[0] - east[0] * north[2],
    east[0] * north[1] - east[1] * north[0],
  ];
  for (let i = 0; i < 3; i += 1) close(cross[i], up[i], 1e-12, `east × north = up [${i}]`);
});

test('the ENU matrix is column-major and its axes are the basis vectors', () => {
  const m = enuToEcefMatrix(SITE);
  const origin = geodeticToEcef(SITE);
  const { east, north, up } = enuBasis(SITE);
  for (let i = 0; i < 3; i += 1) {
    close(m[12 + i], origin[i], 1e-6, `translation [${i}]`);
    close(m[i], east[i], 1e-12, `column 0 (east) [${i}]`);
    close(m[4 + i], north[i], 1e-12, `column 1 (north) [${i}]`);
    close(m[8 + i], up[i], 1e-12, `column 2 (up) [${i}]`);
  }
});

test('heading 0 puts scene +X east, +Y up, and -Z north', () => {
  const m = sceneToEnuMatrix(0);
  // Columns are the images of the scene axes in ENU: column 0 is m[0..2],
  // column 1 is m[4..6], column 2 is m[8..10].
  close(m[0], 1, 1e-12, '+X → east');
  close(m[6], 1, 1e-12, '+Y → up');
  close(m[9], -1, 1e-12, '+Z → south, so -Z → north');
});

test('heading 90 turns -Z to the east', () => {
  const m = sceneToEnuMatrix(90);
  close(m[8], -1, 1e-12, '-Z → east');
  close(m[9], 0, 1e-12, '-Z has no north component');
  close(m[1], -1, 1e-12, '+X → south');
});

test('a scene point round-trips through ECEF to the sub-micrometre', () => {
  const points = [
    [0, 0, 0],
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, -1],
    [12.5, -3.25, 7.75],
  ];
  for (const point of points) {
    const back = ecefToLocal(SITE, localToEcef(SITE, point));
    for (let i = 0; i < 3; i += 1) close(back[i], point[i], 1e-6, `[${i}] of ${point}`);
  }
});

test('one metre up the scene Y axis raises the ECEF height by one metre', () => {
  const above = localToEcef(SITE, [0, 1, 0]);
  const back = ecefToGeodetic(above);
  close(back.height, SITE.height + 1, 1e-6, 'height');
  close(back.latitude, SITE.latitude, 1e-9, 'latitude');
  close(back.longitude, SITE.longitude, 1e-9, 'longitude');
});

test('the matrix translation is the site origin, not a rotated copy', () => {
  const m = sceneToEcefMatrix({ ...SITE, heading: 47 });
  const origin = geodeticToEcef(SITE);
  for (let i = 0; i < 3; i += 1) close(m[12 + i], origin[i], 1e-6, `translation [${i}]`);
});

test('a pole converts without NaN', () => {
  for (const latitude of [90, -90]) {
    const ecef = geodeticToEcef({ latitude, longitude: 0, height: 100 });
    assert.ok(ecef.every(Number.isFinite), `pole ${latitude} produced a non-finite ECEF`);
    const back = ecefToGeodetic(ecef);
    assert.ok(Number.isFinite(back.height), `pole ${latitude} height`);
    close(Math.abs(back.latitude), 90, 1e-9, `pole ${latitude} latitude`);
  }
});

test('an origin from configuration is validated and normalised', () => {
  const parsed = parseGeodeticOrigin({ latitude: 31.2304, longitude: 190, height: 4, heading: -90 });
  close(parsed.longitude, -170, 1e-12, 'longitude wrapped');
  close(parsed.heading, 270, 1e-12, 'heading wrapped');
  assert.equal(parsed.latitude, 31.2304);
  // A missing heading is north, not an error: most sites have no single front.
  assert.equal(parseGeodeticOrigin({ latitude: 0, longitude: 0, height: 0 }).heading, 0);
});

test('an impossible origin is rejected instead of clamped', () => {
  assert.throws(() => parseGeodeticOrigin({ latitude: 91, longitude: 0, height: 0 }), /latitude/);
  assert.throws(() => parseGeodeticOrigin({ latitude: 0, longitude: Number.NaN, height: 0 }), /longitude/);
  assert.throws(() => parseGeodeticOrigin({ latitude: 0, longitude: 0 }), /height/);
  assert.throws(() => parseGeodeticOrigin(null), /object/);
  assert.throws(() => parseGeodeticOrigin([]), /object/);
});
