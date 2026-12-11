/**
 * Sandboxed workspace model.
 *
 * The MCP server is stateful on purpose: an agent opens an assembly once, then
 * pokes joints and feeds simulated telemetry. All state is in-process and dies
 * with the session — nothing here can reach a PLC, a gateway or the network.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';

import {
  formatValidationIssues,
  isAssetManifest,
  validateAssemblyDefinition,
  validateAssetManifest,
  type AssetManifest,
  type AssemblyDefinition,
} from '@twinkit/protocol';
import { TwinRuntime } from '@twinkit/runtime';

/** Directories that never contain authored definitions or generated assets. */
const SKIP_DIRECTORIES = new Set([
  '.git',
  '.hg',
  '.svn',
  '.workbuddy',
  '.vitepress',
  '.turbo',
  '.pnpm',
  '.cache',
  'node_modules',
  'dist',
  'build',
  'coverage',
  'tmp',
  'temp',
]);

const MAX_SCAN_DEPTH = 8;
const MAX_SCAN_FILES = 4000;

export interface AssetRecord {
  manifest: AssetManifest;
  /** Workspace-relative, POSIX style. */
  file: string;
  /** Workspace-relative GLB path, only set when the GLB stays inside the root. */
  glbFile?: string;
  glbExists: boolean;
}

export interface AssemblyRecord {
  definition: AssemblyDefinition;
  file: string;
}

export interface WorkspaceWarning {
  file?: string;
  message: string;
}

export interface OpenAssemblyInput {
  assemblyId?: string;
  /** Workspace-relative or absolute path inside the workspace. */
  file?: string;
  /** Inline, untrusted definition. Validated before use. */
  definition?: unknown;
}

export interface RuntimeSession {
  assemblyId: string;
  source: string;
  openedAt: string;
  runtime: TwinRuntime;
  warnings: string[];
}

export interface AssetSummary {
  assetId: string;
  version: string;
  displayName?: string;
  file: string;
  triangleCount: number;
  nodeCount: number;
  glb: { uri: string; bytes: number; exists: boolean };
  bounds?: AssetManifest['bounds'];
}

export interface WorkspaceSummary {
  workspaceRoot: string;
  assemblies: Array<{
    assemblyId: string;
    version: string;
    file: string;
    nodeCount: number;
    rootCount: number;
    jointCount: number;
  }>;
  assets: AssetSummary[];
  loadErrors: WorkspaceWarning[];
  activeAssemblyId?: string;
}

const toPosix = (value: string): string => value.split(path.sep).join('/');

/** True when `relative` (from path.relative) points outside the sandbox root. */
const escapesRoot = (relative: string): boolean =>
  relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** A definition or a manifest, judged by file name. */
function classify(file: string): 'asset' | 'assembly' | undefined {
  const base = path.basename(file);
  if (base === 'asset.manifest.json' || base.endsWith('.asset.json')) return 'asset';
  if (
    base === 'Assembly_Definition.json' ||
    base.endsWith('.assembly.json') ||
    base.endsWith('.assembly-definition.json')
  ) {
    return 'assembly';
  }
  return undefined;
}

async function readJsonFile(absolute: string): Promise<unknown> {
  const text = await fs.readFile(absolute, 'utf8');
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new Error(`Invalid JSON: ${errorMessage(error)}`);
  }
}

export class TwinWorkspace {
  readonly root: string;
  private realRoot: string;
  private readonly assemblies = new Map<string, AssemblyRecord>();
  private readonly assets = new Map<string, AssetRecord>();
  private readonly warnings: WorkspaceWarning[] = [];
  private readonly sessions = new Map<string, RuntimeSession>();
  private activeId: string | undefined;

  private constructor(root: string) {
    this.root = root;
    this.realRoot = root;
  }

  /**
   * Open a directory and index every assembly definition and asset manifest
   * found inside it. Broken files are reported as warnings instead of making
   * the whole server unusable.
   */
  static async open(root: string): Promise<TwinWorkspace> {
    const absolute = path.resolve(root);
    const stats = await fs.stat(absolute).catch(() => undefined);
    if (!stats?.isDirectory()) {
      throw new Error(`Workspace root is not a directory: ${absolute}`);
    }
    const workspace = new TwinWorkspace(absolute);
    workspace.realRoot = await fs.realpath(absolute);
    await workspace.scan();
    return workspace;
  }

  /**
   * Re-index the workspace from disk. Existing sessions keep their snapshot.
   *
   * No registered tool calls this: conversion registers its output manifest
   * directly via `registerAssetFile`, so a converted asset is available to the
   * next `open_assembly` without a rescan. Keep this method for callers that
   * write assembly files behind the server's back and deliberately want a
   * fresh index; do not call it after conversion — it rebuilds the whole index
   * and can disagree with sessions that are already open.
   */
  async reload(): Promise<void> {
    this.assemblies.clear();
    this.assets.clear();
    this.warnings.length = 0;
    await this.scan();
  }

  private async scan(): Promise<void> {
    const files: string[] = [];
    await this.walk(this.root, 0, files);
    files.sort();

    for (const file of files) {
      const absolute = path.join(this.root, file);
      try {
        const value = await readJsonFile(absolute);
        if (classify(file) === 'asset') {
          await this.registerAssetDocument(value, file);
        } else {
          this.registerAssemblyDocument(value, file);
        }
      } catch (error) {
        this.warnings.push({ file, message: errorMessage(error) });
      }
    }
  }

  private async walk(directory: string, depth: number, out: string[]): Promise<void> {
    if (depth > MAX_SCAN_DEPTH || out.length >= MAX_SCAN_FILES) return;

    let entries;
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (out.length >= MAX_SCAN_FILES) return;
      const absolute = path.join(directory, entry.name);

      if (entry.isDirectory()) {
        if (SKIP_DIRECTORIES.has(entry.name) || entry.name.startsWith('.')) continue;
        await this.walk(absolute, depth + 1, out);
        continue;
      }
      if (!entry.isFile()) continue;

      const relative = toPosix(path.relative(this.root, absolute));
      if (classify(relative)) out.push(relative);
    }
  }

  private registerAssemblyDocument(value: unknown, file: string): AssemblyRecord {
    const report = validateAssemblyDefinition(value);
    if (!report.ok) {
      throw new Error(formatValidationIssues('Invalid assembly definition', report));
    }
    const definition = value as AssemblyDefinition;
    const existing = this.assemblies.get(definition.assemblyId);
    if (existing) {
      this.warnings.push({
        file,
        message: `Duplicate assemblyId "${definition.assemblyId}" already loaded from ${existing.file}; keeping the first one.`,
      });
      return existing;
    }
    const record: AssemblyRecord = { definition, file };
    this.assemblies.set(definition.assemblyId, record);
    return record;
  }

  private async registerAssetDocument(value: unknown, file: string): Promise<AssetRecord> {
    if (!isAssetManifest(value)) {
      const report = validateAssetManifest(value);
      throw new Error(formatValidationIssues('Invalid asset manifest', report));
    }
    const existing = this.assets.get(value.assetId);
    if (existing) {
      this.warnings.push({
        file,
        message: `Duplicate assetId "${value.assetId}" already loaded from ${existing.file}; keeping the first one.`,
      });
      return existing;
    }

    const location = await this.locateGlb(value, file);
    const record: AssetRecord = {
      manifest: value,
      file,
      glbExists: location.exists,
      ...(location.file ? { glbFile: location.file } : {}),
    };
    this.assets.set(value.assetId, record);
    return record;
  }

  private async locateGlb(
    manifest: AssetManifest,
    manifestFile: string,
  ): Promise<{ exists: boolean; file?: string }> {
    const directory = path.dirname(path.join(this.root, manifestFile));
    const absolute = path.resolve(directory, manifest.glb.uri);
    const relative = path.relative(this.root, absolute);
    if (escapesRoot(relative)) return { exists: false };

    const exists = await fs
      .stat(absolute)
      .then((stats) => stats.isFile())
      .catch(() => false);
    return exists ? { exists, file: toPosix(relative) } : { exists };
  }

  /** Load a manifest that was just written by the converter. */
  async registerAssetFile(absoluteOrRelative: string): Promise<AssetRecord> {
    const absolute = await this.resolveFile(absoluteOrRelative, ['.json']);
    const file = toPosix(path.relative(this.root, absolute));
    const value = await readJsonFile(absolute);
    return this.registerAssetDocument(value, file);
  }

  get active(): RuntimeSession | undefined {
    return this.activeId ? this.sessions.get(this.activeId) : undefined;
  }

  requireSession(assemblyId?: string): RuntimeSession {
    if (assemblyId !== undefined) {
      const session = this.sessions.get(assemblyId);
      if (!session) throw new Error(`Assembly "${assemblyId}" is not open. Call twinkit_open_assembly first.`);
      return session;
    }
    const session = this.active;
    if (!session) throw new Error('No assembly is open. Call twinkit_open_assembly first.');
    return session;
  }

  listAssemblies(): AssemblyRecord[] {
    return [...this.assemblies.values()];
  }

  getAssembly(assemblyId: string): AssemblyRecord {
    const record = this.assemblies.get(assemblyId);
    if (!record) {
      const known = [...this.assemblies.keys()];
      throw new Error(
        known.length > 0
          ? `Unknown assemblyId "${assemblyId}". Known assemblies: ${known.join(', ')}.`
          : 'No assembly definition is indexed in this workspace.',
      );
    }
    return record;
  }

  listAssets(): AssetRecord[] {
    return [...this.assets.values()];
  }

  getAsset(assetId: string): AssetRecord {
    const record = this.assets.get(assetId);
    if (!record) {
      const known = [...this.assets.keys()];
      throw new Error(
        known.length > 0
          ? `Unknown assetId "${assetId}". Known assets: ${known.join(', ')}.`
          : 'No asset manifest is indexed in this workspace.',
      );
    }
    return record;
  }

  /** Open (or re-open) an assembly and build a fresh simulated runtime for it. */
  async openAssembly(input: OpenAssemblyInput): Promise<RuntimeSession> {
    const { definition, file, source } = await this.loadDefinition(input);

    const runtime = new TwinRuntime({
      definition,
      assets: this.listAssets().map((record) => record.manifest),
    });

    const warnings: string[] = [];
    const resolution = runtime.assetResolution;
    if (definition.nodes.length === 0) {
      // The protocol permits an empty draft (Studio starts every document
      // that way), so the validator cannot reject it. The runtime must still
      // say the scene is empty rather than returning `ready: true`.
      warnings.push('This assembly has no nodes; the scene is empty.');
    }
    if (resolution.unresolved.length > 0) {
      warnings.push(
        `${resolution.unresolved.length} binding(s) could not be resolved; the scene is not renderable as authored.`,
      );
    }
    if (resolution.duplicateAssetIds.length > 0) {
      warnings.push(`Duplicate asset ids: ${resolution.duplicateAssetIds.join(', ')}.`);
    }
    for (const asset of resolution.assets.values()) {
      if (asset.glb.sha256 === undefined) {
        warnings.push(`Asset "${asset.assetId}" has no glb.sha256; integrity cannot be verified.`);
      }
    }

    const session: RuntimeSession = {
      assemblyId: definition.assemblyId,
      source: file ? `file:${file}` : source,
      openedAt: new Date().toISOString(),
      runtime,
      warnings,
    };

    this.sessions.set(definition.assemblyId, session);
    this.activeId = definition.assemblyId;
    return session;
  }

  private async loadDefinition(
    input: OpenAssemblyInput,
  ): Promise<{ definition: AssemblyDefinition; file?: string; source: string }> {
    if (input.definition !== undefined) {
      const report = validateAssemblyDefinition(input.definition);
      if (!report.ok) {
        throw new Error(formatValidationIssues('Inline assembly definition', report));
      }
      return { definition: input.definition as AssemblyDefinition, source: 'inline' };
    }

    if (input.file !== undefined) {
      const absolute = await this.resolveFile(input.file, ['.json']);
      const file = toPosix(path.relative(this.root, absolute));
      const value = await readJsonFile(absolute);
      const report = validateAssemblyDefinition(value);
      if (!report.ok) {
        throw new Error(formatValidationIssues(`Assembly definition ${file}`, report));
      }
      const definition = value as AssemblyDefinition;
      this.registerAssemblyDocument(definition, file);
      return { definition, file, source: `file:${file}` };
    }

    if (input.assemblyId !== undefined) {
      const record = this.getAssembly(input.assemblyId);
      return { definition: record.definition, file: record.file, source: 'registry' };
    }

    throw new Error('Provide assemblyId, file or an inline definition.');
  }

  /**
   * Resolve a caller-supplied path inside the sandbox. Rejects `..` escapes and
   * symlinks that point outside the workspace, then enforces the extension
   * allowlist so a tool cannot be tricked into reading arbitrary files.
   */
  async resolveFile(candidate: string, allowedExtensions: string[] = []): Promise<string> {
    const absolute = path.isAbsolute(candidate)
      ? path.resolve(candidate)
      : path.resolve(this.root, candidate);

    if (escapesRoot(path.relative(this.root, absolute))) {
      throw new Error(`Path is outside the workspace root: ${candidate}`);
    }

    const real = await fs.realpath(absolute).catch(() => {
      throw new Error(`File not found: ${candidate}`);
    });

    if (escapesRoot(path.relative(this.realRoot, real))) {
      throw new Error(`Path resolves outside the workspace root through a symlink: ${candidate}`);
    }

    if (allowedExtensions.length > 0) {
      const extension = path.extname(real).toLowerCase();
      if (!allowedExtensions.includes(extension)) {
        throw new Error(
          `Unsupported file type "${extension || '(none)'}". Allowed: ${allowedExtensions.join(', ')}.`,
        );
      }
    }

    const stats = await fs.stat(real);
    if (!stats.isFile()) throw new Error(`Not a file: ${candidate}`);
    return real;
  }

  /**
   * Resolve an output directory, creating it inside the sandbox when needed.
   *
   * `mkdir(..., { recursive: true })` follows symlinks, so checking `realpath`
   * *after* the call is too late: a link inside the workspace pointing out of it
   * would already have created the directories on the far side. This walks the
   * path from the real workspace root one component at a time, refusing any
   * component that is already a symlink, and only ever creates directories it
   * has just proven to be inside.
   */
  async resolveOutputDirectory(candidate: string): Promise<string> {
    const absolute = path.isAbsolute(candidate)
      ? path.resolve(candidate)
      : path.resolve(this.root, candidate);

    if (escapesRoot(path.relative(this.root, absolute))) {
      throw new Error(`Output directory is outside the workspace root: ${candidate}`);
    }

    // Re-anchor on the real root so a symlinked workspace is still writable,
    // then refuse anything that resolves away from it.
    const relative = path.relative(this.root, absolute);
    if (relative === '' || relative === '.') return this.realRoot;

    let current = this.realRoot;
    for (const segment of relative.split(path.sep)) {
      if (segment === '' || segment === '.') continue;
      if (segment === '..') throw new Error(`Output directory is outside the workspace root: ${candidate}`);
      current = path.join(current, segment);
      let stats;
      try {
        stats = await fs.lstat(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        await fs.mkdir(current);
        stats = await fs.lstat(current);
      }
      if (stats.isSymbolicLink()) {
        throw new Error(`Output directory resolves outside the workspace root through a symlink: ${candidate}`);
      }
      if (!stats.isDirectory()) {
        throw new Error(`Not a directory: ${candidate}`);
      }
    }

    if (escapesRoot(path.relative(this.realRoot, current))) {
      throw new Error(`Output directory resolves outside the workspace root: ${candidate}`);
    }
    return current;
  }

  summary(): WorkspaceSummary {
    return {
      workspaceRoot: this.root,
      assemblies: this.listAssemblies().map((record) => ({
        assemblyId: record.definition.assemblyId,
        version: record.definition.version,
        file: record.file,
        nodeCount: record.definition.nodes.length,
        rootCount: record.definition.nodes.filter((node) => node.parentId === undefined).length,
        jointCount: record.definition.nodes.filter((node) =>
          (node.constraints ?? []).some((constraint) => constraint.type !== 'fixed'),
        ).length,
      })),
      assets: this.listAssets().map((record) => this.summarizeAsset(record)),
      loadErrors: [...this.warnings],
      ...(this.activeId ? { activeAssemblyId: this.activeId } : {}),
    };
  }

  summarizeAsset(record: AssetRecord): AssetSummary {
    const { manifest } = record;
    return {
      assetId: manifest.assetId,
      version: manifest.version,
      ...(manifest.displayName ? { displayName: manifest.displayName } : {}),
      file: record.file,
      triangleCount: manifest.triangleCount,
      nodeCount: manifest.nodes.length,
      glb: { uri: manifest.glb.uri, bytes: manifest.glb.bytes, exists: record.glbExists },
      ...(manifest.bounds ? { bounds: manifest.bounds } : {}),
    };
  }
}
