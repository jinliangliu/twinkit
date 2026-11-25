/**
 * Registry domain types.
 *
 * A published version is immutable: the definition that a runtime loaded
 * yesterday must still be the same bytes today, or "roll back" means nothing.
 * Changing an assembly means publishing a new version and activating it, which
 * is a pointer move rather than a rewrite.
 */
import type { AssemblyDefinition } from '@twinkit/protocol';

export interface PublishInput {
  /** Untrusted definition; the store validates it before writing anything. */
  definition: unknown;
  /** Free-form note shown in version lists, e.g. "rebalanced handwheel limits". */
  note?: string;
}

export interface VersionRecord {
  assemblyId: string;
  version: string;
  /** Publish order across the whole registry; newer versions have larger values. */
  seq: number;
  definition: AssemblyDefinition;
  publishedAt: string;
  note?: string;
  /** A published version stays readable forever; only one is active. */
  active: boolean;
}

/** What a list endpoint returns: no definitions, so a listing stays small. */
export interface VersionSummary {
  version: string;
  seq: number;
  publishedAt: string;
  note?: string;
  active: boolean;
}

export interface AssemblySummary {
  assemblyId: string;
  activeVersion: string;
  versionCount: number;
  nodeCount: number;
  updatedAt: string;
}

export type RegistryErrorCode = 'invalid' | 'conflict' | 'not_found';

export class RegistryError extends Error {
  readonly code: RegistryErrorCode;

  constructor(code: RegistryErrorCode, message: string) {
    super(message);
    this.name = 'RegistryError';
    this.code = code;
  }
}

export interface RegistryStore {
  /**
   * Store a new version. The first version of an assembly becomes active;
   * later ones are published dormant until `activate` names them.
   */
  publish(input: PublishInput): Promise<VersionRecord>;
  /** Every assembly with its active version. */
  list(): Promise<AssemblySummary[]>;
  /** Versions of one assembly, newest first. Throws `not_found` for an unknown id. */
  versions(assemblyId: string): Promise<VersionSummary[]>;
  /** A specific version, or the active one when `version` is omitted. */
  get(assemblyId: string, version?: string): Promise<VersionRecord | undefined>;
  /** Point the assembly at an existing version (rollback or roll-forward). */
  activate(assemblyId: string, version: string): Promise<VersionRecord>;
  close?(): Promise<void>;
}
