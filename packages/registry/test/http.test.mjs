import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createRegistryHandler, MemoryRegistryStore } from '../dist/index.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const example = JSON.parse(readFileSync(path.join(repo, 'examples/valve-assembly/Assembly_Definition.json'), 'utf8'));
const definition = (version, assemblyId = 'tyz_station_001') => ({ ...structuredClone(example), assemblyId, version });

async function start(t, options = {}) {
  const store = new MemoryRegistryStore();
  const handler = createRegistryHandler(store, { storeName: 'memory', ...options });
  const server = createServer((req, res) => {
    handler(req, res).catch((error) => {
      res.writeHead(500);
      res.end(String(error));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  const base = `http://127.0.0.1:${address.port}`;

  const call = async (path_, init) => {
    const response = await fetch(`${base}${path_}`, init);
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : undefined };
  };
  return { store, base, call };
}

const post = (body) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

test('publish, list, activate over HTTP', async (t) => {
  const { call } = await start(t);

  const health = await call('/health');
  assert.equal(health.status, 200);
  assert.deepEqual(health.body, {
    ok: true,
    store: 'memory',
    metrics: { requests: 1, reads: 1, writes: 0, unauthorized: 0, notFound: 0, errors: 0 },
  });

  const first = await call('/assemblies', post(definition('1.0.0')));
  assert.equal(first.status, 201);
  assert.equal(first.body.assembly.active, true);

  const second = await call('/assemblies', post({ definition: definition('1.1.0'), note: 'tuned' }));
  assert.equal(second.status, 201);
  assert.equal(second.body.assembly.active, false);

  const list = await call('/assemblies');
  assert.equal(list.body.assemblies.length, 1);
  assert.equal(list.body.assemblies[0].activeVersion, '1.0.0');
  assert.equal(list.body.assemblies[0].versionCount, 2);

  const active = await call('/assemblies/tyz_station_001');
  assert.equal(active.body.assembly.version, '1.0.0');
  assert.equal(active.body.assembly.definition.nodes.length, 4);

  const versions = await call('/assemblies/tyz_station_001/versions');
  assert.deepEqual(
    versions.body.versions.map((item) => item.version),
    ['1.1.0', '1.0.0'],
  );

  const byVersion = await call('/assemblies/tyz_station_001/versions/1.1.0');
  assert.equal(byVersion.body.assembly.version, '1.1.0');

  const activated = await call('/assemblies/tyz_station_001/activate', post({ version: '1.1.0' }));
  assert.equal(activated.status, 200);
  assert.equal(activated.body.assembly.active, true);
  assert.equal((await call('/assemblies/tyz_station_001')).body.assembly.version, '1.1.0');

  // Rollback is the same call in the other direction.
  await call('/assemblies/tyz_station_001/activate', post({ version: '1.0.0' }));
  assert.equal((await call('/assemblies/tyz_station_001')).body.assembly.version, '1.0.0');
});

test('recommended views survive registry publish, including a future target', async (t) => {
  const { call } = await start(t);
  const candidate = definition('2.0.0');
  candidate.views = [{ id: 'future-camera', target: 'future-node', camera: { view: 'front', framing: 1.2 } }];
  const published = await call('/assemblies', post(candidate));
  assert.equal(published.status, 201);
  const loaded = await call('/assemblies/tyz_station_001');
  assert.deepEqual(loaded.body.assembly.definition.views, candidate.views);
});

test('republishing a version is a conflict, not an overwrite', async (t) => {
  const { call } = await start(t);
  await call('/assemblies', post(definition('1.0.0')));

  const again = await call('/assemblies', post(definition('1.0.0')));
  assert.equal(again.status, 409);
  assert.equal(again.body.error.code, 'conflict');
});

test('a bad definition is rejected with the validator’s reasons', async (t) => {
  const { call } = await start(t);

  const broken = await call('/assemblies', post({ assemblyId: 'x', version: '1.0.0' }));
  assert.equal(broken.status, 400);
  assert.equal(broken.body.error.code, 'invalid');
  assert.match(broken.body.error.message, /nodes/);

  const malformed = await call('/assemblies', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{not json',
  });
  assert.equal(malformed.status, 400);
  assert.match(malformed.body.error.message, /not valid JSON/);
});

test('unknown routes, versions and methods answer distinctly', async (t) => {
  const { call } = await start(t);
  await call('/assemblies', post(definition('1.0.0')));

  assert.equal((await call('/nope')).status, 404);
  assert.equal((await call('/assemblies/ghost')).status, 404);
  assert.equal((await call('/assemblies/tyz_station_001/versions/9.9.9')).status, 404);
  assert.equal((await call('/assemblies/tyz_station_001/activate', post({ version: '9.9.9' }))).status, 404);
  assert.equal((await call('/assemblies/tyz_station_001/activate', post({}))).status, 400);

  const put = await call('/assemblies', { method: 'PUT' });
  assert.equal(put.status, 405);
});

test('read requests carry trace ids, structured events and counters', async (t) => {
  const events = [];
  const { base, call } = await start(t, { log: (event) => events.push(event) });
  const list = await call('/assemblies', { headers: { 'x-request-id': 'trace-read-12345678' } });
  assert.equal(list.status, 200);
  assert.equal(list.headers.get('x-request-id'), 'trace-read-12345678');
  assert.ok(events.some((event) => event.event === 'request'
    && event.path === '/assemblies'
    && event.status === 200
    && event.requestId === 'trace-read-12345678'
    && typeof event.durationMs === 'number'));

  const health = await call('/health');
  assert.ok(health.body.metrics.reads >= 2);
  assert.equal(health.body.metrics.writes, 0);

  const metrics = await fetch(`${base}/metrics`);
  const text = await metrics.text();
  assert.equal(metrics.status, 200);
  assert.match(text, /twinkit_registry_reads_total \d+/);
  assert.match(text, /twinkit_registry_errors_total 0/);
});

test('a configured token guards everything but health', async (t) => {
  const { call } = await start(t, { token: 's3cret' });

  assert.equal((await call('/health')).status, 200);

  const denied = await call('/assemblies');
  assert.equal(denied.status, 401);
  assert.equal(denied.body.error.code, 'unauthorized');

  const wrong = await call('/assemblies', { headers: { authorization: 'Bearer nope' } });
  assert.equal(wrong.status, 401);

  const allowed = await call('/assemblies', { headers: { authorization: 'Bearer s3cret' } });
  assert.equal(allowed.status, 200);

  const publish = await call('/assemblies', {
    ...post(definition('1.0.0')),
    headers: { 'content-type': 'application/json', authorization: 'Bearer s3cret' },
  });
  assert.equal(publish.status, 201);
});

test('oversized bodies are refused before parsing', async (t) => {
  const { call } = await start(t, { maxBodyBytes: 512 });
  const response = await call('/assemblies', post(definition('1.0.0')));
  assert.equal(response.status, 413);
  assert.equal(response.body.error.code, 'too_large');
});

test('CORS preflight is answered without a token', async (t) => {
  const { call } = await start(t, { token: 's3cret', allowOrigin: 'http://127.0.0.1:5180' });

  const preflight = await call('/assemblies', { method: 'OPTIONS' });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://127.0.0.1:5180');
  assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /authorization/);
});
