#!/usr/bin/env node
/**
 * Registry service.
 *
 * Operationally this is glue: choose a store, apply the schema, listen. The
 * rules live in `@twinkit/registry`, which is tested without a process.
 *
 *   node apps/registry/dist/main.js --port 8790 --store memory
 *   DATABASE_URL=postgres://… node apps/registry/dist/main.js --migrate --port 8790
 *
 * Environment:
 *   PORT, HOST            listen address (flags win)
 *   DATABASE_URL          selects the Postgres store
 *   REGISTRY_STORE        memory | postgres (defaults to postgres when a URL exists)
 *   REGISTRY_TOKEN        bearer token required on every route but /health and /metrics
 *   REGISTRY_ALLOW_ORIGIN CORS origin (defaults to *)
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import {
  applySchema,
  createPostgresStore,
  createRegistryHandler,
  MemoryRegistryStore,
  type RegistryStore,
} from '@twinkit/registry';

const here = path.dirname(fileURLToPath(import.meta.url));
// A deployed registry is a shell script next to its SQL, not a checkout; the
// relative path is only the default for running straight out of the repo.
const schemaPath = path.resolve(
  process.env.REGISTRY_SCHEMA ?? path.resolve(here, '../../packages/registry/sql/schema.sql'),
);

const USAGE = `Usage: node apps/registry/dist/main.js [options]

Options:
      --port <n>        Listen port (default 8790, or PORT)
      --host <addr>     Bind address (default 127.0.0.1, or HOST)
      --store <name>    memory | postgres (default: postgres when DATABASE_URL is set)
      --migrate         Apply the SQL schema to DATABASE_URL before starting
      --schema <file>   Schema file for --migrate (default: packages/registry/sql/schema.sql)
      --seed <file>     Publish this definition if the registry is empty
  -h, --help            Show this help
`;

async function buildStore(
  storeName: string,
  migrate: boolean,
  schemaFile: string,
): Promise<RegistryStore & { label: string }> {
  if (storeName === 'memory') {
    return Object.assign(new MemoryRegistryStore(), { label: 'memory' });
  }

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL is required for --store postgres (or pass --store memory).');
  }

  if (migrate) {
    await applySchema(connectionString, await readFile(schemaFile, 'utf8'));
    process.stdout.write('schema applied\n');
  }

  const store = await createPostgresStore({ connectionString });
  return Object.assign(store, { label: 'postgres' });
}

async function seedIfEmpty(store: RegistryStore, file: string): Promise<string | undefined> {
  const existing = await store.list();
  if (existing.length > 0) return undefined;

  const definition = JSON.parse(await readFile(file, 'utf8'));
  const record = await store.publish({ definition, note: 'seed' });
  return `${record.assemblyId}@${record.version}`;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  while (args[0] === '--') args.shift();

  const { values } = parseArgs({
    args,
    options: {
      port: { type: 'string' },
      host: { type: 'string' },
      store: { type: 'string' },
      migrate: { type: 'boolean', default: false },
      seed: { type: 'string' },
      schema: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) {
    process.stdout.write(USAGE);
    return;
  }

  const storeName = values.store ?? process.env.REGISTRY_STORE ?? (process.env.DATABASE_URL ? 'postgres' : 'memory');
  if (storeName !== 'memory' && storeName !== 'postgres') {
    throw new Error(`Unknown store "${storeName}". Use memory or postgres.`);
  }

  const store = await buildStore(storeName, values.migrate, values.schema ?? schemaPath);
  if (values.seed) {
    const seeded = await seedIfEmpty(store, path.resolve(values.seed));
    if (seeded) process.stdout.write(`seeded ${seeded}\n`);
  }

  const handler = createRegistryHandler(store, {
    storeName: store.label,
    ...(process.env.REGISTRY_TOKEN ? { token: process.env.REGISTRY_TOKEN } : {}),
    ...(process.env.REGISTRY_ALLOW_ORIGIN ? { allowOrigin: process.env.REGISTRY_ALLOW_ORIGIN } : {}),
    log: (event) => {
      process.stdout.write(`${JSON.stringify({
        ts: new Date().toISOString(),
        service: 'twinkit-registry',
        ...event,
      })}\n`);
    },
  });

  const port = Number(values.port ?? process.env.PORT ?? 8790);
  const host = values.host ?? process.env.HOST ?? '127.0.0.1';

  // A registry that answers the network without a token publishes the plant's
  // assembly definitions to whoever can route to it. Loopback is the documented
  // way to run without one; anything else must be credentialed.
  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  if (!process.env.REGISTRY_TOKEN && !loopback) {
    throw new Error(
      `Refusing to listen on ${host} without REGISTRY_TOKEN: every assembly definition would be readable. ` +
        'Set REGISTRY_TOKEN, or bind 127.0.0.1 behind a proxy that authenticates.',
    );
  }

  const server = createServer((req, res) => {
    handler(req, res).catch((error: Error) => {
      const traceId = String(res.getHeader('x-request-id') ?? 'unknown');
      process.stderr.write(`registry request failed (${traceId}): ${error.message}\n`);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });

  server.listen(port, host, () => {
    process.stdout.write(`TwinKit registry (${store.label}) on http://${host}:${port}\n`);
    if (process.env.REGISTRY_TOKEN) process.stdout.write('bearer token required (except /health and /metrics)\n');
  });

  const shutdown = (signal: string): void => {
    process.stdout.write(`\n${signal}: closing\n`);
    server.close(() => {
      void store.close?.().finally(() => process.exit(0));
    });
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error: Error) => {
  process.stderr.write(`registry failed: ${error.message}\n`);
  process.exitCode = 1;
});
