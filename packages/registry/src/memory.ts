/**
 * In-memory registry.
 *
 * It is a real implementation, not a test double: `--store memory` runs a
 * registry that keeps everything for the life of the process, which is what a
 * demo or a single-tenant pilot needs. It is also what the tests exercise, so
 * the version semantics are verified without requiring a database.
 *
 * The Postgres adapter implements the same interface with the same rules; if
 * the two ever disagree, this one is the specification.
 */
import { label, validatePublish } from './input.js';
import {
  RegistryError,
  type AssemblySummary,
  type PublishInput,
  type RegistryStore,
  type VersionRecord,
  type VersionSummary,
} from './types.js';

/** Stored without the `active` flag, which is derived from the pointer. */
type StoredVersion = Omit<VersionRecord, 'active'>;

export class MemoryRegistryStore implements RegistryStore {
  private readonly byAssembly = new Map<string, StoredVersion[]>();
  private readonly activeVersion = new Map<string, string>();
  private sequence = 0;

  async publish(input: PublishInput): Promise<VersionRecord> {
    const { definition, note } = validatePublish(input);
    const { assemblyId, version } = definition;

    const existing = this.byAssembly.get(assemblyId) ?? [];
    if (existing.some((item) => item.version === version)) {
      throw new RegistryError(
        'conflict',
        `${label(assemblyId, version)} is already published. Bump the version instead of rewriting history.`,
      );
    }

    const record: StoredVersion = {
      assemblyId,
      version,
      seq: ++this.sequence,
      definition,
      publishedAt: new Date().toISOString(),
      ...(note ? { note } : {}),
    };
    existing.push(record);
    this.byAssembly.set(assemblyId, existing);

    // First publish is live; anything after that waits to be activated, so a
    // half-finished publish cannot become what the plant is running.
    if (!this.activeVersion.has(assemblyId)) this.activeVersion.set(assemblyId, version);

    return this.decorate(record);
  }

  async list(): Promise<AssemblySummary[]> {
    const summaries: AssemblySummary[] = [];
    for (const [assemblyId, versions] of this.byAssembly) {
      const active = this.activeVersion.get(assemblyId);
      const record = versions.find((item) => item.version === active) ?? versions[versions.length - 1];
      if (!record) continue;
      summaries.push({
        assemblyId,
        activeVersion: record.version,
        versionCount: versions.length,
        nodeCount: record.definition.nodes.length,
        updatedAt: record.publishedAt,
      });
    }
    return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async versions(assemblyId: string): Promise<VersionSummary[]> {
    const versions = this.byAssembly.get(assemblyId);
    if (!versions) throw new RegistryError('not_found', `Unknown assembly: ${assemblyId}`);
    const active = this.activeVersion.get(assemblyId);
    return [...versions]
      .sort((a, b) => b.seq - a.seq)
      .map((item) => ({
        version: item.version,
        seq: item.seq,
        publishedAt: item.publishedAt,
        ...(item.note ? { note: item.note } : {}),
        active: item.version === active,
      }));
  }

  async get(assemblyId: string, version?: string): Promise<VersionRecord | undefined> {
    const versions = this.byAssembly.get(assemblyId);
    if (!versions) return undefined;
    const wanted = version ?? this.activeVersion.get(assemblyId);
    const record = versions.find((item) => item.version === wanted);
    return record ? this.decorate(record) : undefined;
  }

  async activate(assemblyId: string, version: string): Promise<VersionRecord> {
    const versions = this.byAssembly.get(assemblyId);
    const record = versions?.find((item) => item.version === version);
    if (!record) {
      throw new RegistryError('not_found', `Unknown version: ${label(assemblyId, version)}`);
    }
    this.activeVersion.set(assemblyId, version);
    return this.decorate(record);
  }

  private decorate(record: StoredVersion): VersionRecord {
    return { ...record, active: this.activeVersion.get(record.assemblyId) === record.version };
  }
}
