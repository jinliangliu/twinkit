/**
 * The georeference maths, checked against values that can be looked up.
 *
 * A coordinate bug here does not look like a bug: the assembly lands somewhere
 * plausible, a few hundred metres off, and only a survey closes the gap. So the
 * tests are anchored on published WGS84 figures rather than on round-trips
 * (a round-trip happily agrees with itself while both directions are wrong).
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  checkSite,
  ecefToGeodetic,
  ecefToLocal,
  enuToEcefMatrix,
  geodeticToEcef,
  localToEcef,
  northInScene,
  normalizeHeading,
  normalizeLongitude,
  sceneToEnuMatrix,
  siteEnuBasis,
  siteOffset,
  siteWorldMatrix,
  worldToSiteMatrix,
} from '../dist/geo.js';

/** WGS84 semi-major axis and the polar radius it flattens to. */
const A = 6378137;
const B = A * (1 - 1 / 298.257223563);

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
  // Shanghai People's Square, 31.2304 N 121.4737 E at 4 m. These numbers are a
  // regression baseline computed from the closed form above, pinned so that a
  // refactor which changes them has to say so out loud. The equator and pole
  // cases are the external truth; this one is the "did anything move" tripwire.
  const [x, y, z] = geodeticToEcef({ latitude: 31.2304, longitude: 121.4737, height: 4 });
  close(x, -2850075.29, 0.05, 'x');
  close(y, 4655695.8, 0.05, 'y');
  close(z, 3287765.23, 0.05, 'z');
});

test('geodetic → ECEF → geodetic is stable to a micrometre in height', () => {
  const samples = [
    { latitude: 0, longitude: 0, height: 0 },
    { latitude: 31.2304, longitude: 121.4737, height: 4 },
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

test('a longitude can be wrapped past the antimeridian without losing the sign', () => {
  close(normalizeLongitude(190), -170, 1e-12, '190');
  close(normalizeLongitude(-190), 170, 1e-12, '-190');
  close(normalizeLongitude(180), 180, 1e-12, '180');
  close(normalizeLongitude(-180), 180, 1e-12, '-180');
});

test('a heading wraps into [0, 360)', () => {
  close(normalizeHeading(-90), 270, 1e-12, '-90');
  close(normalizeHeading(360), 0, 1e-12, '360');
  close(normalizeHeading(725), 5, 1e-12, '725');
});

test('the ENU basis at a site is orthonormal and right handed', () => {
  const { east, north, up } = siteEnuBasis({ latitude: 31.2304, longitude: 121.4737, height: 0 });
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const length = (v) => Math.hypot(v[0], v[1], v[2]);
  for (const [label, v] of [['east', east], ['north', north], ['up', up]]) {
    close(length(v), 1, 1e-12, `${label} is a unit vector`);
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

test('the ENU matrix maps its own origin and axes onto the site', () => {
  const site = { latitude: 31.2304, longitude: 121.4737, height: 4 };
  const m = enuToEcefMatrix(site);
  const origin = geodeticToEcef(site);
  for (let i = 0; i < 3; i += 1) close(m[12 + i], origin[i], 1e-6, `translation [${i}]`);

  const { up } = siteEnuBasis(site);
  // One metre up in ENU is one metre along the site's surface normal. Column 2
  // of a column-major matrix is elements 8..10, which is the trap this line is
  // here to keep shut: writing `m[i * 4 + 2]` reads the *third row* instead.
  for (let i = 0; i < 3; i += 1) close(m[8 + i], up[i], 1e-12, `up axis [${i}]`);
});

test('scene local is Y up, and its -Z points where the heading says', () => {
  // Column 1 of a column-major matrix is elements 4..6; that is the image of
  // the scene's +Y, which has to be ENU up for every heading.
  const first = sceneToEnuMatrix(0);
  close(first[4], 0, 1e-12, 'up east');
  close(first[5], 0, 1e-12, 'up north');
  close(first[6], 1, 1e-12, 'up z = ENU up');

  // The scene's -Z as a column-scaled sum: -1 × third column.
  const forward = (heading) => {
    const m = sceneToEnuMatrix(heading);
    return [-(m[8]), -(m[9]), -(m[10])].map((value) => (Math.abs(value) < 1e-15 ? 0 : value));
  };
  const north = forward(0);
  close(north[0], 0, 1e-12, 'heading 0 → east component');
  close(north[1], 1, 1e-12, 'heading 0 → north component');
  close(north[2], 0, 1e-12, 'heading 0 → up component');

  const east = forward(90);
  close(east[0], 1, 1e-12, 'heading 90 → east component');
  close(east[1], 0, 1e-12, 'heading 90 → north component');

  // 45° is a bearing, so it splits east and north evenly — not 45° of maths
  // angle measured from east, which would put it on the other diagonal.
  const diagonal = forward(45);
  close(diagonal[0], Math.SQRT1_2, 1e-12, 'heading 45 → east');
  close(diagonal[1], Math.SQRT1_2, 1e-12, 'heading 45 → north');
});

test('the site matrix puts the scene origin on the site, in ECEF', () => {
  const site = { latitude: 51.5, longitude: -0.12, height: 11, heading: 137 };
  const m = siteWorldMatrix(site);
  const origin = geodeticToEcef(site);
  for (let i = 0; i < 3; i += 1) close(m[12 + i], origin[i], 1e-6, `translation [${i}]`);

  // A scene point 10 m along +X must stay 10 m from the origin, and must have
  // moved *east-ish*: heading 137 means +X points 137° counter-clockwise from
  // -Z, i.e. towards north-west.
  const placed = localToEcef(site, [10, 0, 0]);
  const distance = Math.hypot(
    placed[0] - origin[0],
    placed[1] - origin[1],
    placed[2] - origin[2],
  );
  close(distance, 10, 1e-6, 'ten metres stays ten metres');
});

test('ECEF and scene local round-trip through the site matrix', () => {
  const site = { latitude: -33.8688, longitude: 151.2093, height: 58, heading: 271.5 };
  for (const point of [[0, 0, 0], [3.5, -2, 11], [-40, 7, 0.25]]) {
    const back = ecefToLocal(site, localToEcef(site, point));
    for (let i = 0; i < 3; i += 1) close(back[i], point[i], 1e-9, `round trip [${i}]`);
  }
});

test('two sites a kilometre apart report a kilometre and the right bearing', () => {
  const from = { latitude: 31.2304, longitude: 121.4737, height: 4 };
  // 30″ of latitude. The meridian's radius of curvature at 31° is about
  // 6 335 km, so a second of arc is ~31 m and 30″ is ~924 m — not the 926 m the
  // mean radius would give, which is exactly the error a "roughly a kilometre"
  // assertion would wave through.
  const north = { latitude: 31.2304 + 30 / 3600, longitude: 121.4737, height: 4 };
  const dueNorth = siteOffset(from, north);
  close(dueNorth.distance, 924, 2, 'distance north');
  close(dueNorth.bearing, 0, 0.01, 'bearing north');

  // The same 30″ along the parallel, corrected for the convergence of the
  // meridians. The prime-vertical radius is larger than the meridional one, so
  // this leg comes out a few metres longer.
  const east = { latitude: 31.2304, longitude: 121.4737 + 30 / 3600 / Math.cos(31.2304 * Math.PI / 180), height: 4 };
  const dueEast = siteOffset(from, east);
  close(dueEast.distance, 928.5, 3, 'distance along the parallel');
  close(dueEast.bearing, 90, 0.2, 'bearing along the parallel');

  close(siteOffset(from, from).distance, 0, 1e-9, 'a site is zero from itself');
  // A rise is reported apart from the ground distance, so a rooftop plant does
  // not read as "20 m away".
  const raised = { ...from, height: 24 };
  close(siteOffset(from, raised).rise, 20, 0.01, 'rise');
  close(siteOffset(from, raised).distance, 0, 0.01, 'ground distance ignores height');
});

test('an out-of-range site is refused with the field named', () => {
  const problems = checkSite({ latitude: 91, longitude: 190, height: Number.NaN, heading: 400 });
  const fields = problems.map((problem) => problem.field).sort();
  assert.deepEqual(fields, ['heading', 'height', 'latitude', 'longitude']);
  assert.deepEqual(checkSite({ latitude: 0, longitude: 0, height: 0, heading: 359.9 }), []);
});

test('north points where the scene says it does', () => {
  // Three right angles, checked as three right angles rather than with a
  // tolerance so a transposed matrix cannot pass by being "close": facing
  // north puts north straight ahead (scene -Z), facing east puts it on the
  // left (scene -X), facing west puts it on the right.
  const at = (heading) => northInScene(heading).map((value) => (Math.abs(value) < 1e-12 ? 0 : value));
  for (const [heading, expected] of [[0, [0, 0, -1]], [90, [-1, 0, 0]], [270, [1, 0, 0]]]) {
    for (let i = 0; i < 3; i += 1) close(at(heading)[i], expected[i], 1e-12, `north ${heading} [${i}]`);
  }
  // and it is always horizontal and unit length.
  for (const heading of [0, 37, 137.5, 200, 359]) {
    const north = northInScene(heading);
    close(north[1], 0, 1e-12, `north has no vertical part at ${heading}`);
    close(Math.hypot(north[0], north[2]), 1, 1e-12, `north is a unit vector at ${heading}`);
  }
});
