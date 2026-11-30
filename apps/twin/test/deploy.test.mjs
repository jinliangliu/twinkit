/**
 * Integration: publish to a live registry, serve it from a twin, roll back,
 * reload. Everything runs in-process on ephemeral ports — no external services,
 * so this is the check that fails when the two halves disagree about JSON.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createRegistryHandler, MemoryRegistryStore } from '@twinkit/registry';

import { TwinService } from '../dist/server.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const example = JSON.parse(readFileSync(path.join(repo, 'examples/valve-assembly/Assembly_Definition.json'), 'utf8'));

const definition = (version, nodes = example.nodes) => ({ ...structuredClone(example), version, nodes });

async function listen(t, handler) {
  const server = createServer((req, res) => {
    handler(req, res).catch((error) => {
      res.writeHead(500);
      res.end(String(error));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test('publish → twin → rollback → reload', async (t) => {
  const store = new MemoryRegistryStore();
  const registryBase = await listen(t, createRegistryHandler(store, { storeName: 'memory' }));

  const telemetryToken = 'test-telemetry-credential-32-chars';
  const reloadToken = 'test-reload-credential-32-chars-ok';
  const signal = 'PLC.valve_01_status';
  const post = async (url, body, token) => {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };

  // The editor publishes the first version; it becomes live immediately.
  const published = await post(`${registryBase}/assemblies`, { definition: definition('1.0.0') });
  assert.equal(published.status, 201);

  // A twin started against the registry serves exactly that version.
  const twin = await TwinService.create({
    writeAccess: { telemetry: { token: telemetryToken, signals: [signal] }, reloadToken },
    load: async () => {
      const response = await fetch(`${registryBase}/assemblies/tyz_station_001`);
      assert.equal(response.status, 200);
      const payload = await response.json();
      return {
        definition: payload.assembly.definition,
        label: `${payload.assembly.assemblyId}@${payload.assembly.version} (registry)`,
      };
    },
  });
  t.after(() => twin.close());

  const twinServer = await listen(t, twin.handler);
  const health = await (await fetch(`${twinServer}/health`)).json();
  assert.equal(health.version, '1.0.0');
  assert.equal(health.nodes, 4);

  const frame = await post(`${twinServer}/telemetry`, {
    type: 'telemetry',
    signal,
    value: 30,
    ts: Date.now(),
  }, telemetryToken);
  assert.equal(frame.status, 202);
  assert.deepEqual(frame.body.moved, ['valve_stem_01', 'valve_handwheel_01']);

  // A new version is published dormant, then activated — the deployment path.
  const extra = {
    id: 'valve_spare_01',
    assetId: 'lib_valve_demo_v1',
    assetNodeId: 'valve_body_01',
    transform: { position: [0, 0, 0], rotation: [0, 0, 0, 1] },
  };
  assert.equal((await post(`${registryBase}/assemblies`, { definition: definition('1.1.0', [...example.nodes, extra]) })).status, 201);
  assert.equal((await (await fetch(`${twinServer}/health`)).json()).version, '1.0.0', 'publishing alone does not move the twin');

  const activated = await post(`${registryBase}/assemblies/tyz_station_001/activate`, { version: '1.1.0' });
  assert.equal(activated.body.assembly.active, true);

  const reloaded = await post(`${twinServer}/reload`, {}, reloadToken);
  assert.equal(reloaded.status, 200);
  assert.equal(reloaded.body.version, '1.1.0');

  const after = await (await fetch(`${twinServer}/health`)).json();
  assert.equal(after.nodes, 5);
  assert.equal(after.frames, 0, 'reload starts a fresh frame count for the new document');

  // Roll back: the runtime follows the pointer, not the newest row.
  await post(`${registryBase}/assemblies/tyz_station_001/activate`, { version: '1.0.0' });
  const rolledBack = await post(`${twinServer}/reload`, {}, reloadToken);
  assert.equal(rolledBack.body.version, '1.0.0');
  assert.equal((await (await fetch(`${twinServer}/health`)).json()).nodes, 4);
});
