import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { DataType, newDb } from 'pg-mem';

import { MemoryRegistryStore, PostgresRegistryStore } from '../dist/index.js';

/**
 * `ARCHITECTURE.md` §7: the memory store is the reference, "when the two
 * disagree, it is right". Nothing enforced that, and the two had already
 * drifted — `list()` sorts on `updated_at`, which the Postgres adapter only
 * refreshed on `activate`, so publishing a new version of an existing assembly
 * moved it to the top of the memory list and left it where it was in Postgres.
 *
 * This runs one scenario against both stores and compares what a client sees.
 * Timestamps are excluded: the two clock sources are not the same object, and
 * the contract is about order, not about matching milliseconds.
 */
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const example = JSON.parse(readFileSync(path.join(repo, 'examples/valve-assembly/Assembly_Definition.json'), 'utf8'));
const definition = (version, assemblyId) => ({ ...structuredClone(example), assemblyId, version });

function postgresStore() {
  const db = newDb({ autoCreateForeignKeyIndices: true });
  db.public.registerFunction({
    name: 'jsonb_array_length',
    args: [DataType.jsonb],
    returns: DataType.integer,
    implementation: (value) => (Array.isArray(value) ? value.length : 0),
  });
  db.public.none(readFileSync(path.join(repo, 'packages/registry/sql/schema.sql'), 'utf8'));
  const { Pool } = db.adapters.createPg();
  return new PostgresRegistryStore(new Pool());
}

const stores = () => ({
  memory: new MemoryRegistryStore(),
  postgres: postgresStore(),
});

/** What a client can observe, with clock- and store-specific fields removed. */
async function observe(store) {
  const list = await store.list();
  return {
    assemblies: list.map((item) => ({
      assemblyId: item.assemblyId,
      activeVersion: item.activeVersion,
      versionCount: item.versionCount,
      nodeCount: item.nodeCount,
    })),
    // `publishedAt` and `updatedAt` come from two different clocks; order and
    // flags are the contract.
    versions: (await store.versions('tyz_station_001')).map((item) => ({
      version: item.version,
      seq: item.seq,
      active: item.active,
      note: item.note,
    })),
    live: (await store.get('tyz_station_001')).version,
    older: (await store.get('tyz_station_001', '1.0.0')).active,
  };
}

test('memory and Postgres answer the same questions the same way', async () => {
  const { memory, postgres } = stores();

  const steps = [];
  for (const store of [memory, postgres]) {
    await store.publish({ definition: definition('1.0.0', 'tyz_station_001') });
    await store.publish({ definition: definition('1.0.0', 'second_assembly') });

    // pg-mem's `now()` has one-second resolution, so two publishes in the same
    // second are indistinguishable and any ordering assertion would be a coin
    // flip. A real Postgres has microseconds; the gap is for the double only.
    await new Promise((resolve) => setTimeout(resolve, 1_100));

    // Roll back to the older document. The list is ordered by the *live*
    // version's publication time, so this must not make the older assembly look
    // freshly updated — Postgres used to stamp `now()` here while the memory
    // store kept reporting the version's own date.
    await store.activate('tyz_station_001', '1.0.0');
    steps.push(await observe(store));

    // A version that waits for activation changes neither store's timestamp.
    await store.publish({ definition: definition('1.1.0', 'tyz_station_001') });
    steps.push(await observe(store));
  }

  assert.deepEqual(steps[0], steps[2], 'activating an older version must agree in both stores');
  assert.deepEqual(steps[1], steps[3], 'a waiting version must not reorder the list in either store');
  assert.deepEqual(
    steps[0].assemblies.map((item) => item.assemblyId),
    ['second_assembly', 'tyz_station_001'],
    'the live document, not the newest upload, decides the order',
  );
  assert.equal(steps[1].assemblies[1].versionCount, 2, 'the waiting version is stored and counted');
  assert.equal(steps[1].assemblies[1].activeVersion, '1.0.0', 'and it is not live');
});

test('a republish is a conflict in both stores', async () => {
  const { memory, postgres } = stores();
  for (const store of [memory, postgres]) {
    await store.publish({ definition: definition('1.0.0', 'tyz_station_001') });
    await assert.rejects(
      store.publish({ definition: definition('1.0.0', 'tyz_station_001') }),
      (error) => error.code === 'conflict',
    );
  }
});
