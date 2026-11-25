import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { DataType, newDb } from 'pg-mem';

import { PostgresRegistryStore, RegistryError } from '../dist/index.js';

/**
 * The Postgres adapter, executed against pg-mem — a real SQL engine with a
 * Postgres grammar. That is stricter than a recording fake: the schema, the
 * inserts, the ordering and the pointer update all run.
 *
 * pg-mem implements a subset of Postgres built-ins, so anything it lacks is
 * registered here with the same semantics. `pnpm registry:smoke` remains the
 * check against an actual server.
 */
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const example = JSON.parse(readFileSync(path.join(repo, 'examples/valve-assembly/Assembly_Definition.json'), 'utf8'));

const definition = (version, assemblyId = 'tyz_station_001') => ({ ...structuredClone(example), assemblyId, version });

function createPool() {
  const db = newDb({ autoCreateForeignKeyIndices: true });
  db.public.registerFunction({
    name: 'jsonb_array_length',
    args: [DataType.jsonb],
    returns: DataType.integer,
    implementation: (value) => (Array.isArray(value) ? value.length : 0),
  });
  db.public.none(readFileSync(path.join(repo, 'packages/registry/sql/schema.sql'), 'utf8'));
  const { Pool } = db.adapters.createPg();
  return new Pool();
}

function createStore() {
  const pool = createPool();
  return { store: new PostgresRegistryStore(pool), pool };
}

test('the schema accepts a publish and the first version is live', async () => {
  const { store } = createStore();

  const first = await store.publish({ definition: definition('1.0.0'), note: 'first' });
  assert.equal(first.version, '1.0.0');
  assert.equal(first.active, true);
  assert.equal(first.seq, 1);
  assert.equal(first.note, 'first');
  assert.equal(first.definition.nodes.length, 4);

  const second = await store.publish({ definition: definition('1.1.0') });
  assert.equal(second.active, false, 'a later version waits for activation');
  assert.equal(second.seq, 2);
});

test('republishing a version is a conflict, not a rewrite', async () => {
  const { store } = createStore();
  await store.publish({ definition: definition('1.0.0') });

  await assert.rejects(store.publish({ definition: definition('1.0.0') }), (error) => {
    assert.ok(error instanceof RegistryError);
    assert.equal(error.code, 'conflict');
    return true;
  });
});

test('get resolves the pointer, then the first publish', async () => {
  const { store } = createStore();
  await store.publish({ definition: definition('1.0.0') });
  await store.publish({ definition: definition('1.1.0') });

  assert.equal((await store.get('tyz_station_001')).version, '1.0.0');
  assert.equal((await store.get('tyz_station_001', '1.1.0')).version, '1.1.0');
  assert.equal((await store.get('tyz_station_001', '1.1.0')).active, false);
  assert.equal(await store.get('ghost'), undefined);
  assert.equal(await store.get('tyz_station_001', '9.9.9'), undefined);
});

test('activation moves the pointer and can be undone', async () => {
  const { store } = createStore();
  await store.publish({ definition: definition('1.0.0') });
  await store.publish({ definition: definition('1.1.0') });

  const activated = await store.activate('tyz_station_001', '1.1.0');
  assert.equal(activated.active, true);
  assert.equal((await store.get('tyz_station_001')).version, '1.1.0');

  await store.activate('tyz_station_001', '1.0.0');
  assert.equal((await store.get('tyz_station_001')).version, '1.0.0', 'rollback is a pointer move');
  assert.equal((await store.get('tyz_station_001', '1.1.0')).version, '1.1.0', 'nothing was deleted');
});

test('unknown assemblies and versions are not found', async () => {
  const { store } = createStore();
  await store.publish({ definition: definition('1.0.0') });

  await assert.rejects(store.versions('nope'), (error) => error.code === 'not_found');
  await assert.rejects(store.activate('nope', '1.0.0'), (error) => error.code === 'not_found');
  await assert.rejects(store.activate('tyz_station_001', '9.9.9'), (error) => error.code === 'not_found');
});

test('versions come newest first with the live one flagged', async () => {
  const { store } = createStore();
  await store.publish({ definition: definition('1.0.0') });
  await store.publish({ definition: definition('1.1.0') });
  await store.publish({ definition: definition('1.2.0') });
  await store.activate('tyz_station_001', '1.1.0');

  const versions = await store.versions('tyz_station_001');
  assert.deepEqual(
    versions.map((item) => [item.version, item.active]),
    [
      ['1.2.0', false],
      ['1.1.0', true],
      ['1.0.0', false],
    ],
  );
  assert.ok(versions[0].publishedAt.endsWith('Z'));
});

test('the summary list reports the live version and counts', async () => {
  const { store } = createStore();
  await store.publish({ definition: definition('1.0.0') });
  await store.publish({ definition: definition('1.1.0') });
  await store.publish({ definition: definition('1.0.0', 'pump_skid') });

  const list = await store.list();
  const station = list.find((item) => item.assemblyId === 'tyz_station_001');
  assert.equal(station.activeVersion, '1.0.0');
  assert.equal(station.versionCount, 2);
  assert.equal(station.nodeCount, 4);
  assert.ok(station.updatedAt);

  assert.ok(list.some((item) => item.assemblyId === 'pump_skid'));
});

test('invalid definitions never reach the database', async () => {
  const { store, pool } = createStore();

  await assert.rejects(store.publish({ definition: { assemblyId: 'x' } }), /nodes/);
  await assert.rejects(store.publish({ definition: { assemblyId: 'x', version: '1.0.0', nodes: [] } }), /no nodes/);

  const rows = await pool.query('SELECT count(*) AS n FROM assemblies');
  assert.equal(Number(rows.rows[0].n), 0);
});
