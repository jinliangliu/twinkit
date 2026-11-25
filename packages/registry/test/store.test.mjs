import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { MemoryRegistryStore, RegistryError } from '../dist/index.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const example = JSON.parse(readFileSync(path.join(repo, 'examples/valve-assembly/Assembly_Definition.json'), 'utf8'));

const definition = (version, assemblyId = 'tyz_station_001') => ({ ...structuredClone(example), assemblyId, version });

test('the first published version is live, later ones wait', async () => {
  const store = new MemoryRegistryStore();

  const first = await store.publish({ definition: definition('1.0.0') });
  assert.equal(first.active, true);
  assert.equal(first.seq, 1);
  assert.equal(first.definition.nodes.length, 4);

  const second = await store.publish({ definition: definition('1.1.0'), note: 'limits' });
  assert.equal(second.active, false, 'a new version must not take over on its own');
  assert.equal(second.note, 'limits');

  assert.equal((await store.get('tyz_station_001')).version, '1.0.0');
});

test('a published version cannot be rewritten', async () => {
  const store = new MemoryRegistryStore();
  await store.publish({ definition: definition('1.0.0') });

  await assert.rejects(store.publish({ definition: definition('1.0.0') }), (error) => {
    assert.ok(error instanceof RegistryError);
    assert.equal(error.code, 'conflict');
    assert.match(error.message, /already published/);
    return true;
  });
});

test('invalid definitions are refused before anything is stored', async () => {
  const store = new MemoryRegistryStore();
  await assert.rejects(store.publish({ definition: { assemblyId: 'x', version: '1.0.0' } }), /nodes/);
  await assert.rejects(store.publish({ definition: definition('1.0.0', '') }), (error) => error.code === 'invalid');
  assert.deepEqual(await store.list(), [], 'nothing was written');
});

test('an assembly with no nodes is not publishable', async () => {
  const store = new MemoryRegistryStore();
  const empty = { assemblyId: 'empty', version: '1.0.0', nodes: [] };
  await assert.rejects(store.publish({ definition: empty }), (error) => {
    assert.equal(error.code, 'invalid');
    assert.match(error.message, /no nodes/);
    return true;
  });
});

test('versions are listed newest first with the active one flagged', async () => {
  const store = new MemoryRegistryStore();
  await store.publish({ definition: definition('1.0.0') });
  await store.publish({ definition: definition('1.1.0') });
  await store.publish({ definition: definition('1.2.0') });

  const versions = await store.versions('tyz_station_001');
  assert.deepEqual(
    versions.map((item) => item.version),
    ['1.2.0', '1.1.0', '1.0.0'],
  );
  assert.deepEqual(
    versions.map((item) => item.active),
    [false, false, true],
  );
  assert.ok(!('definition' in versions[0]), 'listings stay small');
});

test('activation moves the pointer, forward or back', async () => {
  const store = new MemoryRegistryStore();
  await store.publish({ definition: definition('1.0.0') });
  await store.publish({ definition: definition('1.1.0') });

  const activated = await store.activate('tyz_station_001', '1.1.0');
  assert.equal(activated.active, true);
  assert.equal((await store.get('tyz_station_001')).version, '1.1.0');

  await store.activate('tyz_station_001', '1.0.0');
  assert.equal((await store.get('tyz_station_001')).version, '1.0.0', 'rollback is a pointer move');
  assert.equal((await store.get('tyz_station_001', '1.1.0')).version, '1.1.0', 'the newer version still exists');
  assert.equal((await store.get('tyz_station_001', '1.1.0')).active, false);
});

test('unknown assemblies and versions are not found, not empty', async () => {
  const store = new MemoryRegistryStore();
  await store.publish({ definition: definition('1.0.0') });

  await assert.rejects(store.versions('nope'), (error) => error.code === 'not_found');
  await assert.rejects(store.activate('tyz_station_001', '9.9.9'), (error) => error.code === 'not_found');
  await assert.rejects(store.activate('nope', '1.0.0'), (error) => error.code === 'not_found');
  assert.equal(await store.get('nope'), undefined);
  assert.equal(await store.get('tyz_station_001', '9.9.9'), undefined);
});

test('the assembly list reports the live version, not the newest', async () => {
  const store = new MemoryRegistryStore();
  await store.publish({ definition: definition('1.0.0') });
  await store.publish({ definition: definition('1.1.0') });
  await store.publish({ definition: definition('2.0.0', 'pump_skid') });

  const list = await store.list();
  assert.equal(list.length, 2);
  const station = list.find((item) => item.assemblyId === 'tyz_station_001');
  assert.equal(station.activeVersion, '1.0.0');
  assert.equal(station.versionCount, 2);
  assert.equal(station.nodeCount, 4);
  assert.ok(station.updatedAt);
});

test('definitions are stored as given, byte for byte', async () => {
  const store = new MemoryRegistryStore();
  const original = definition('1.0.0');
  await store.publish({ definition: original });
  assert.deepEqual((await store.get('tyz_station_001')).definition, original);
});
