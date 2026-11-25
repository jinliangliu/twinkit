#!/usr/bin/env node
/**
 * Postgres smoke test.
 *
 * The unit tests for the adapter run against a recording fake, which cannot
 * prove the SQL. This script does: it applies `sql/schema.sql` to a real
 * database, publishes, activates, reads back, then removes what it wrote.
 *
 *   DATABASE_URL=postgres://… node packages/registry/scripts/smoke.mjs
 *
 * Without DATABASE_URL it prints a skip and exits 0, so `pnpm test` and CI can
 * run it unconditionally.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { applySchema, createPostgresStore } from '../dist/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const schemaPath = path.resolve(here, '../sql/schema.sql');

const definition = (version, nodeCount) => ({
  assemblyId: `smoke_${Date.now().toString(36)}`,
  version,
  nodes: Array.from({ length: nodeCount }, (_, index) => ({
    id: `node_${index}`,
    assetId: 'lib_smoke_v1',
    transform: { position: [index, 0, 0], rotation: [0, 0, 0, 1] },
  })),
});

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  process.stdout.write('registry smoke: skipped (set DATABASE_URL to run it)\n');
  process.exit(0);
}

const store = await createPostgresStore({ connectionString });
let assemblyId;

try {
  await applySchema(connectionString, await readFile(schemaPath, 'utf8'));
  process.stdout.write('registry smoke: schema applied\n');

  const first = definition('1.0.0', 2);
  assemblyId = first.assemblyId;

  const published = await store.publish({ definition: first });
  if (!published.active) throw new Error('the first version should be live');
  process.stdout.write(`  published ${published.assemblyId}@${published.version} seq=${published.seq}\n`);

  const second = await store.publish({ definition: { ...first, version: '1.1.0', nodes: [...first.nodes, { ...first.nodes[0], id: 'node_extra' }] } });
  if (second.active) throw new Error('a later version must not take over on its own');

  const active = await store.get(first.assemblyId);
  if (active.version !== '1.0.0') throw new Error(`active version drifted: ${active.version}`);

  const activated = await store.activate(first.assemblyId, '1.1.0');
  if (!activated.active) throw new Error('activation did not move the pointer');

  const versions = await store.versions(first.assemblyId);
  if (versions.length !== 2) throw new Error(`expected 2 versions, saw ${versions.length}`);

  const summaries = await store.list();
  const summary = summaries.find((item) => item.assemblyId === first.assemblyId);
  if (!summary || summary.activeVersion !== '1.1.0' || summary.nodeCount !== 3) {
    throw new Error(`summary is wrong: ${JSON.stringify(summary)}`);
  }

  let conflict = false;
  try {
    await store.publish({ definition: first });
  } catch (error) {
    conflict = error.code === 'conflict';
  }
  if (!conflict) throw new Error('republishing an existing version should conflict');

  process.stdout.write('registry smoke: ok\n');
} catch (error) {
  process.stderr.write(`registry smoke failed: ${error.message}\n`);
  process.exitCode = 1;
} finally {
  if (assemblyId) {
    // Clean up so repeated runs stay idempotent; the cascade removes versions.
    const { Client } = await import('pg');
    const client = new Client({ connectionString });
    await client.connect();
    try {
      await client.query('DELETE FROM assemblies WHERE assembly_id = $1', [assemblyId]);
    } finally {
      await client.end();
    }
  }
  await store.close?.();
}
