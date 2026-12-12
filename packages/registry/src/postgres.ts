/**
 * PostgreSQL adapter.
 *
 * Statement-per-operation, no explicit transaction: `active_version` is
 * nullable and the first published version is resolved on read, so "publish"
 * never has to update two tables together. That removes the classic bug where a
 * crash between the two writes leaves an assembly with a version that nothing
 * points at.
 *
 * The store takes a `Queryable` rather than a `Pool` so the tests can assert
 * the statements and parameters without a database. That is not a substitute
 * for running against Postgres — see the README for what is and is not covered.
 */
import type { Pool, QueryResultRow } from 'pg';

import { label, validatePublish } from './input.js';
import {
  RegistryError,
  type AssemblySummary,
  type PublishInput,
  type RegistryStore,
  type VersionRecord,
  type VersionSummary,
} from './types.js';
import type { AssemblyDefinition } from '@twinkit/protocol';

export interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(sql: string, params?: unknown[]): Promise<{ rows: R[] }>;
}

interface AssemblyRow extends QueryResultRow {
  assembly_id: string;
  active_version: string | null;
  updated_at: Date | string;
}

interface VersionRow extends QueryResultRow {
  version: string;
  seq: string | number;
  definition: AssemblyDefinition;
  note: string | null;
  published_at: Date | string;
}

/** One row per assembly from the single-statement `list()` query below. */
interface SummaryRow extends QueryResultRow {
  assembly_id: string;
  active_version: string | null;
  versions: string[];
  seqs: Array<string | number>;
  node_counts: Array<string | number | null>;
  published_ats: Array<Date | string>;
  version_count: string | number;
}

const iso = (value: Date | string): string => (value instanceof Date ? value.toISOString() : new Date(value).toISOString());

/** Postgres unique-violation, thrown when a version is republished. */
function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === '23505';
}

export class PostgresRegistryStore implements RegistryStore {
  constructor(private readonly db: Queryable) {}

  async publish(input: PublishInput): Promise<VersionRecord> {
    const { definition, note } = validatePublish(input);

    await this.db.query('INSERT INTO assemblies (assembly_id) VALUES ($1) ON CONFLICT (assembly_id) DO NOTHING', [
      definition.assemblyId,
    ]);

    let inserted: VersionRow;
    try {
      const result = await this.db.query<VersionRow>(
        `INSERT INTO assembly_versions (assembly_id, version, definition, note)
         VALUES ($1, $2, $3::jsonb, $4)
         RETURNING version, seq, definition, note, published_at`,
        [definition.assemblyId, definition.version, JSON.stringify(definition), note ?? null],
      );
      const row = result.rows[0];
      if (!row) throw new Error('Insert returned no row.');
      inserted = row;
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new RegistryError(
          'conflict',
          `${label(definition.assemblyId, definition.version)} is already published. Bump the version instead of rewriting history.`,
        );
      }
      throw error;
    }

    // `assemblies.updated_at` mirrors the *live* version's `published_at`, which
    // is exactly what `MemoryRegistryStore.list()` reports as `updatedAt`.
    //
    // Publishing is not "updating" an assembly in that sense: a new version waits
    // for `activate` (ARCHITECTURE §7), so the document a plant runs has not
    // changed and the assembly must not jump in a list sorted by this column. The
    // one exception is the first publish — `active_version` stays NULL and
    // resolves to the earliest version on read, so that version is already live.
    await this.db.query(
      `UPDATE assemblies
          SET updated_at = (SELECT v.published_at FROM assembly_versions v
                             WHERE v.assembly_id = $1 AND v.version = $2)
        WHERE assembly_id = $1
          AND active_version IS NULL`,
      [definition.assemblyId, definition.version],
    );

    const activeVersion = await this.activeVersionOf(definition.assemblyId);
    return this.record(definition.assemblyId, inserted, activeVersion);
  }

  /**
   * One statement for the whole catalogue: the old loop issued 1 + 3N queries
   * (all assemblies, then pointer + count per assembly) — 61 round trips for
   * 20 assemblies. Here each assembly arrives with its versions, sequence
   * numbers, per-version node counts and publish times in a single pass; the
   * active version is resolved in JS, exactly as `MemoryRegistryStore.list()`
   * does (the reference implementation). All ordering is by seq/published_at
   * in JS — no ordered aggregates — so the query runs on any engine that
   * supports `array_agg`, including pg-mem.
   *
   * `updatedAt` is the *live version's* published_at, not
   * `assemblies.updated_at`: that column is only touched by the first publish
   * and by activate, so a waiting version would otherwise make a stale live
   * document look freshly updated. The memory store reports the same value.
   *
   * An assembly with no versions is excluded by the INNER JOIN, which is the
   * same as the old `if (!activeVersion) continue`.
   */
  async list(): Promise<AssemblySummary[]> {
    const result = await this.db.query<SummaryRow>(
      `SELECT a.assembly_id, a.active_version,
              array_agg(v.version) AS versions,
              array_agg(v.seq) AS seqs,
              array_agg(jsonb_array_length(v.definition->'nodes')) AS node_counts,
              array_agg(v.published_at) AS published_ats,
              count(*) AS version_count
         FROM assemblies a
         JOIN assembly_versions v ON v.assembly_id = a.assembly_id
        GROUP BY a.assembly_id, a.active_version`,
    );

    const summaries = result.rows.map((row) => {
      const versions = row.versions.map((version, index) => ({
        version,
        seq: Number(row.seqs[index]),
        nodeCount: Number(row.node_counts[index] ?? 0),
        publishedAt: iso(row.published_ats[index]!),
      }));
      const earliest = versions.reduce((a, b) => (b.seq < a.seq ? b : a));
      const latest = versions.reduce((a, b) => (b.seq > a.seq ? b : a));
      // The live version: the explicit pointer, else the earliest published
      // one. A stale pointer falls back to the *last* published version —
      // `versions.find(...) ?? versions.at(-1)` in the memory store.
      const active = row.active_version
        ? (versions.find((item) => item.version === row.active_version) ?? latest)
        : earliest;

      return {
        assemblyId: row.assembly_id,
        activeVersion: active.version,
        versionCount: Number(row.version_count),
        nodeCount: active.nodeCount,
        updatedAt: active.publishedAt,
      };
    });

    return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async versions(assemblyId: string): Promise<VersionSummary[]> {
    const activeVersion = await this.activeVersionOf(assemblyId);
    if (activeVersion === undefined) throw new RegistryError('not_found', `Unknown assembly: ${assemblyId}`);

    const result = await this.db.query<VersionRow>(
      `SELECT version, seq, definition, note, published_at
         FROM assembly_versions
        WHERE assembly_id = $1
        ORDER BY seq DESC`,
      [assemblyId],
    );

    return result.rows.map((row) => ({
      version: row.version,
      seq: Number(row.seq),
      publishedAt: iso(row.published_at),
      ...(row.note ? { note: row.note } : {}),
      active: row.version === activeVersion,
    }));
  }

  async get(assemblyId: string, version?: string): Promise<VersionRecord | undefined> {
    const resolvedVersion = await this.resolveVersion(assemblyId, version);
    if (!resolvedVersion) return undefined;

    const result = await this.db.query<VersionRow>(
      `SELECT version, seq, definition, note, published_at
         FROM assembly_versions
        WHERE assembly_id = $1 AND version = $2`,
      [assemblyId, resolvedVersion],
    );
    const row = result.rows[0];
    if (!row) return undefined;

    return this.record(assemblyId, row, await this.activeVersionOf(assemblyId));
  }

  async activate(assemblyId: string, version: string): Promise<VersionRecord> {
    const activeVersion = await this.activeVersionOf(assemblyId);
    if (activeVersion === undefined) throw new RegistryError('not_found', `Unknown assembly: ${assemblyId}`);

    // Same invariant as `publish`: the sort key is the live version's own
    // publication time, not the moment an operator moved the pointer. Using
    // `now()` here was the other half of the drift — a rollback to an older
    // version would have made an old document look like the newest one.
    const updated = await this.db.query(
      `UPDATE assemblies
          SET active_version = $2,
              updated_at = (SELECT v.published_at FROM assembly_versions v
                             WHERE v.assembly_id = $1 AND v.version = $2)
        WHERE assembly_id = $1
          AND EXISTS (SELECT 1 FROM assembly_versions v WHERE v.assembly_id = $1 AND v.version = $2)
        RETURNING assembly_id`,
      [assemblyId, version],
    );
    if (updated.rows.length === 0) {
      throw new RegistryError('not_found', `Unknown version: ${label(assemblyId, version)}`);
    }

    const result = await this.db.query<VersionRow>(
      `SELECT version, seq, definition, note, published_at
         FROM assembly_versions WHERE assembly_id = $1 AND version = $2`,
      [assemblyId, version],
    );
    const row = result.rows[0];
    if (!row) throw new RegistryError('not_found', `Unknown version: ${label(assemblyId, version)}`);
    return this.record(assemblyId, row, version);
  }

  async close(): Promise<void> {
    const maybePool = this.db as Partial<Pool>;
    if (typeof maybePool.end === 'function') await maybePool.end();
  }

  /**
   * The version an assembly is running: the explicit pointer, else the first
   * published one. `undefined` means the assembly does not exist.
   *
   * Two plain statements rather than one correlated `COALESCE`: the fallback is
   * a rule, not a query trick, and this version runs on every Postgres-compatible
   * engine the tests can reach.
   */
  private async activeVersionOf(assemblyId: string): Promise<string | undefined> {
    const result = await this.db.query<AssemblyRow>(
      'SELECT assembly_id, active_version, updated_at FROM assemblies WHERE assembly_id = $1',
      [assemblyId],
    );
    const row = result.rows[0];
    if (!row) return undefined;
    if (row.active_version) return row.active_version;

    const first = await this.db.query<{ version: string }>(
      'SELECT version FROM assembly_versions WHERE assembly_id = $1 ORDER BY seq ASC LIMIT 1',
      [assemblyId],
    );
    return first.rows[0]?.version;
  }

  private async resolveVersion(assemblyId: string, version?: string): Promise<string | undefined> {
    if (version) return version;
    return this.activeVersionOf(assemblyId);
  }

  private record(assemblyId: string, row: VersionRow, activeVersion: string | undefined): VersionRecord {
    return {
      assemblyId,
      version: row.version,
      seq: Number(row.seq),
      definition: row.definition,
      publishedAt: iso(row.published_at),
      ...(row.note ? { note: row.note } : {}),
      active: row.version === activeVersion,
    };
  }
}

export interface PostgresOptions {
  connectionString: string;
  /** Pool size. Defaults to 5. */
  max?: number;
  /** Set false when the caller manages the schema out of band. */
  ssl?: boolean;
}

/**
 * `pg` is CommonJS. Node's ESM loader only exposes the named exports that
 * cjs-module-lexer can prove statically, and that set changed across releases:
 * pg 8.13.1 exports `default` only, while 8.23 also exposes `Client` and `Pool`
 * as names. Destructuring the namespace therefore works or throws
 * "Client is not a constructor" depending on which version happens to be
 * installed — and the container installs its own copy.
 *
 * Reading them off the default export, which is always `module.exports` for a
 * CJS module, works on both. This is about not depending on a packaging detail
 * of a specific pg release.
 */
async function loadPg(): Promise<typeof import('pg')> {
  const namespace = (await import('pg')) as typeof import('pg') & { default?: typeof import('pg') };
  return namespace.default ?? namespace;
}

/** Connect lazily so a memory-backed registry never loads the driver. */
export async function createPostgresStore(options: PostgresOptions): Promise<RegistryStore> {
  const { Pool } = await loadPg();
  const pool = new Pool({
    connectionString: options.connectionString,
    max: options.max ?? 5,
    ...(options.ssl === undefined ? {} : { ssl: options.ssl }),
  });
  // Fail on start, not on the first publish: a registry that cannot reach its
  // database should not look healthy.
  await pool.query('SELECT 1');
  return new PostgresRegistryStore(pool);
}

/**
 * Apply `sql/schema.sql` in one round trip. Statements are idempotent, so
 * running it on every deploy is safe and keeps a fresh database one command
 * away from working.
 */
export async function applySchema(connectionString: string, sql: string): Promise<void> {
  const { Client } = await loadPg();
  const client = new Client({ connectionString });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}
