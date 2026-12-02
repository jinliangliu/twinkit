/**
 * Placement as deployment configuration.
 *
 * The twin is the only process that knows where a plant is: the published
 * definition stays location-free, and a host asks `/geo` for the matrix that
 * puts the scene on the ellipsoid. These tests pin both halves of that contract
 * — the HTTP shape and the matrices — plus the refusal to start on a site that
 * does not exist.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { geodeticToEcef } from '@twinkit/runtime';

import { TwinService } from '../dist/server.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const example = JSON.parse(readFileSync(path.join(repo, 'examples/valve-assembly/Assembly_Definition.json'), 'utf8'));
const manifest = JSON.parse(readFileSync(path.join(repo, 'examples/joint-animation/valve.asset.json'), 'utf8'));

const definition = () => ({ ...structuredClone(example), version: '1.0.0' });
const load = async () => ({ definition: definition(), assets: [manifest], label: 'geo-fixture' });

async function startTwin(t, options = {}) {
  const service = await TwinService.create({ load, heartbeatMs: 60_000, ...options });
  const server = createServer((req, res) => {
    service.handler(req, res).catch((error) => {
      res.writeHead(500);
      res.end(String(error));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await service.close();
    await new Promise((resolve) => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return async (path_) => {
    const response = await fetch(`${base}${path_}`);
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined };
  };
}

const close = (actual, expected, tolerance, label) => {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${label}: expected ${expected} ± ${tolerance}, got ${actual}`);
};

/** Column-major 4×4 product, written out so the test does not trust the code under test. */
function multiply(a, b) {
  const out = new Array(16).fill(0);
  for (let column = 0; column < 4; column += 1) {
    for (let row = 0; row < 4; row += 1) {
      let sum = 0;
      for (let k = 0; k < 4; k += 1) sum += a[k * 4 + row] * b[column * 4 + k];
      out[column * 4 + row] = sum;
    }
  }
  return out;
}

test('a twin without an origin says so instead of returning 404', async (t) => {
  const call = await startTwin(t);
  const geo = await call('/geo');
  assert.equal(geo.status, 200);
  assert.equal(geo.body.configured, false);
  assert.match(geo.body.reason, /TWINKIT_SITE/);

  const health = await call('/health');
  assert.equal(health.body.geoConfigured, false);
});

test('a configured origin is served with both matrices, column-major', async (t) => {
  const call = await startTwin(t, {
    // Longitude 190 is the same meridian as -170; the service normalises it.
    origin: { latitude: 31.2304, longitude: 190, height: 4, heading: 0 },
  });

  const geo = await call('/geo');
  assert.equal(geo.status, 200);
  assert.equal(geo.body.configured, true);
  assert.equal(geo.body.units, 'metres');
  close(geo.body.origin.longitude, -170, 1e-12, 'longitude wrapped');
  assert.equal(geo.body.origin.heading, 0);
  assert.equal(geo.body.sceneToEcef.length, 16);
  assert.equal(geo.body.ecefToScene.length, 16);

  // Translation is the site on the ellipsoid. The reference comes from the
  // contract function, itself anchored on published WGS84 figures in the
  // runtime tests; this line checks the service serves that same frame.
  const expected = geodeticToEcef({ latitude: 31.2304, longitude: -170, height: 4 });
  const ecef = geo.body.sceneToEcef;
  for (let i = 0; i < 3; i += 1) close(ecef[12 + i], expected[i], 1e-6, `ecef[${i}]`);

  const health = await call('/health');
  assert.equal(health.body.geoConfigured, true);
});

test('the two served matrices are inverses of each other', async (t) => {
  const call = await startTwin(t, {
    origin: { latitude: 31.2304, longitude: 121.4737, height: 4, heading: 47 },
  });
  const { sceneToEcef, ecefToScene } = (await call('/geo')).body;
  const product = multiply(sceneToEcef, ecefToScene);
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  for (let i = 0; i < 16; i += 1) close(product[i], identity[i], 1e-9, `product[${i}]`);
});

test('an impossible origin stops the service at startup', async () => {
  await assert.rejects(
    () => TwinService.create({ load, origin: { latitude: 91, longitude: 0, height: 0 } }),
    /origin is invalid.*latitude/i,
  );
  await assert.rejects(
    () => TwinService.create({ load, origin: { latitude: 0, longitude: 0 } }),
    /origin is invalid.*height/i,
  );
});
