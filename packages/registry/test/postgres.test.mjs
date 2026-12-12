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

test('list() reports the live version publish time, not the newest upload', async () => {
  // Independent review caught a latent drift: `assemblies.updated_at` is
  // written by the first publish only, but publish never sets the pointer,
  // so a second (waiting) version left active=v1 while the column held v2's
  // time. The memory store reports the live version's publishedAt. Assert the
  // contract and the resulting sort order through the public `list()`.
  const { store } = createStore();
  await store.publish({ definition: definition('1.0.0', 'a') });
  await new Promise((resolve) => setTimeout(resolve, 1_100)); // pg-mem now(): 1s resolution
  await store.publish({ definition: definition('2.0.0', 'a') }); // waits for activation
  await store.publish({ definition: definition('1.0.0', 'b') }); // published last

  const list = await store.list();
  const a = list.find((item) => item.assemblyId === 'a');
  assert.equal(a.activeVersion, '1.0.0');
  assert.ok(a.updatedAt.endsWith('Z'));
  // 'b' was published after 'a' v1, so it must sort ahead of 'a'. If updatedAt
  // came from the waiting v2, 'a' would wrongly jump to the top.
  assert.equal(list[0].assemblyId, 'b');
});

test('list() issues one statement regardless of catalogue size', async () => {
  // L-2: the old loop issued 1 + 3N queries (assemblies, then pointer and
  // counts per assembly) — 61 round trips at N=20. A recording Queryable
  // proves the shape is now a single JOIN+GROUP BY statement, independent of
  // how many assemblies are returned. pg-mem below proves the semantics.
  const seen = [];
  const db = {
    async query(sql) {
      seen.push(sql);
      // Two assemblies, each with one published version and one node.
      if (sql.includes('array_agg')) {
        return {
          rows: [
            {
              assembly_id: 'b', active_version: null,
              versions: ['1.0.0'], seqs: [2], node_counts: [3],
              published_ats: ['2026-01-02T00:00:00Z'], version_count: 1,
            },
            {
              assembly_id: 'a', active_version: '1.0.0',
              versions: ['1.0.0'], seqs: [1], node_counts: [4],
              published_ats: ['2026-01-01T00:00:00Z'], version_count: 1,
            },
          ],
        };
      }
      throw new Error(`unexpected statement: ${sql}`);
    },
  };

  const list = await new PostgresRegistryStore(db).list();
  assert.equal(seen.length, 1, 'one query for the whole catalogue');
  assert.match(seen[0], /JOIN assembly_versions/);
  assert.match(seen[0], /GROUP BY/);
  assert.deepEqual(
    list.map((item) => [item.assemblyId, item.activeVersion, item.nodeCount]),
    [['b', '1.0.0', 3], ['a', '1.0.0', 4]],
  );
});

test('list() keeps the live-version counts at the N=20 scale', async () => {
  // Same scale the review benchmark used (61 queries). Verify that collapsing
  // to one statement does not change what a client sees: the active pointer
  // wins, otherwise the earliest version; an assembly with no versions stays
  // hidden. Versions carry different node counts so the choice is observable.
  const { store, pool } = createStore();
  const withNodes = (version, assemblyId, count) => {
    const def = definition(version, assemblyId);
    def.nodes = Array.from({ length: count }, (_, i) => ({ ...structuredClone(example.nodes[0]), id: `n${i}` }));
    return def;
  };
  for (let i = 0; i < 20; i += 1) {
    const id = `asm_${String(i).padStart(2, '0')}`;
    await store.publish({ definition: withNodes('1.0.0', id, 2) });
    await store.publish({ definition: withNodes('2.0.0', id, 5) });
    // Even ids activate the second version; odd ids leave the pointer NULL so
    // the earliest (1.0.0) stays live. This exercises both resolution paths.
    if (i % 2 === 0) await store.activate(id, '2.0.0');
  }
  // An assembly row with no versions must not appear.
  await pool.query("INSERT INTO assemblies (assembly_id) VALUES ('no_versions')");

  const list = await store.list();
  assert.equal(list.length, 20, 'empty assemblies are excluded');
  for (const item of list) {
    const i = Number(item.assemblyId.slice(4));
    assert.equal(item.versionCount, 2);
    if (i % 2 === 0) {
      assert.equal(item.activeVersion, '2.0.0', 'explicit pointer wins');
      assert.equal(item.nodeCount, 5);
    } else {
      assert.equal(item.activeVersion, '1.0.0', 'no pointer resolves to the earliest version');
      assert.equal(item.nodeCount, 2);
    }
  }
});
