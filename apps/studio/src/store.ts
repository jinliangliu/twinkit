/**
 * Studio state.
 *
 * The rules (documents, per-document history, derived dirty marker) live in
 * `@twinkit/authoring`'s `Workspace`; this class adds the three things the
 * browser owns: the asset catalog, the localStorage mirror, and notifying views.
 *
 * `state.draft` is the active document's draft, not a second copy: every action
 * mutates the workspace and then re-reads it, so a view can never render a
 * document the workspace does not have.
 */
import {
  addAssetInstance,
  createDraft,
  draftStats,
  fromDefinition,
  moveNode,
  preflight,
  removeNode,
  setConstraint,
  setPosition,
  setRotation,
  snapAnchor,
  Workspace,
  type AssemblyDraft,
  type CatalogEntry,
  type CatalogIssue,
  type ConstraintKind,
  type DraftStats,
  type Preflight,
  type SnapResult,
} from '@twinkit/authoring';
import { parseAssemblyDefinition } from '@twinkit/protocol';

import type { LibraryAsset } from './library.js';

/** Current format: a set of documents plus which one is open. */
const STORAGE_KEY = 'twinkit.studio.workspace.v1';
/** Format written by earlier builds: a single draft. Read once, then migrated. */
const LEGACY_KEY = 'twinkit.studio.draft.v1';

export interface StudioDocumentSummary {
  id: string;
  /** The draft's assembly id; there is no second name to keep in sync. */
  name: string;
  version: string;
  dirty: boolean;
}

export interface StudioState {
  catalog: LibraryAsset[];
  catalogIssues: CatalogIssue[];
  documents: StudioDocumentSummary[];
  activeId: string;
  draft: AssemblyDraft;
  selectedId?: string;
  dirty: boolean;
}

function readJson(key: string): unknown {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Restore the workspace, or migrate the single draft an older build wrote.
 * Anything unreadable falls back to a new document rather than a half-loaded
 * workspace: a partially restored set is worse than a clean start.
 */
function restoreWorkspace(): Workspace | undefined {
  const stored = readJson(STORAGE_KEY);
  if (stored !== undefined) return Workspace.fromJSON(stored);

  const legacy = readJson(LEGACY_KEY);
  if (legacy === undefined) return undefined;
  try {
    const definition = parseAssemblyDefinition(legacy);
    const previous = legacy as { baseline?: unknown };
    return new Workspace({
      documents: [
        {
          draft: fromDefinition(definition),
          // Same rule as `Workspace.fromJSON`: unknown means unsaved.
          baseline: typeof previous.baseline === 'string' ? previous.baseline : '',
        },
      ],
    });
  } catch {
    return undefined;
  }
}

export class StudioStore {
  readonly state: StudioState;
  /**
   * True when documents were read from `localStorage`, even a single empty one.
   * The first-run seed must not re-appear just because the operator deleted
   * everything and reloaded.
   */
  readonly sessionRestored: boolean;
  private readonly listeners = new Set<(state: StudioState) => void>();
  private readonly workspace: Workspace;

  constructor(catalog: LibraryAsset[], catalogIssues: CatalogIssue[] = []) {
    const restored = restoreWorkspace();
    this.workspace =
      restored ??
      new Workspace({
        documents: [{ draft: createDraft({ assemblyId: 'tyz_station_001', version: '0.1.0' }) }],
      });
    this.sessionRestored = restored !== undefined;

    this.state = {
      catalog,
      catalogIssues,
      documents: [],
      activeId: this.workspace.activeId,
      draft: this.workspace.active.draft,
      dirty: false,
    };
    this.sync();
  }

  subscribe(listener: (state: StudioState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get selected(): AssemblyDraft['nodes'][number] | undefined {
    const { draft, selectedId } = this.state;
    return selectedId ? draft.nodes.find((node) => node.id === selectedId) : undefined;
  }

  get stats(): DraftStats {
    return draftStats(this.state.draft);
  }

  get canUndo(): boolean {
    return this.workspace.canUndo;
  }

  get canRedo(): boolean {
    return this.workspace.canRedo;
  }

  get undoLabel(): string | undefined {
    return this.workspace.undoLabel;
  }

  get redoLabel(): string | undefined {
    return this.workspace.redoLabel;
  }

  preflight(): Preflight {
    return preflight(this.state.draft, this.state.catalog.map((entry) => entry.manifest));
  }

  /** Selection is UI state, so it neither persists nor enters history by itself. */
  select(nodeId: string | undefined): void {
    if (this.state.selectedId === nodeId) return;
    this.workspace.select(nodeId);
    this.sync({ persist: false });
  }

  addPart(entry: CatalogEntry, partId: string, parentId?: string): void {
    this.workspace.edit(`Add ${partId}`, (draft) => {
      const node = addAssetInstance(draft, entry, { partId, ...(parentId ? { parentId } : {}) });
      this.workspace.select(node.id);
    });
    this.sync();
  }

  /** Import the asset's own node tree, grafting children onto their parents. */
  addAllParts(entry: CatalogEntry): void {
    this.workspace.edit(`Add ${entry.displayName}`, (draft) => {
      const draftIdByAssetNode = new Map<string, string>();
      let first: string | undefined;

      for (const assetNode of entry.manifest.nodes) {
        const key = assetNode.name ?? assetNode.id;
        const existing = draft.nodes.find(
          (node) => node.assetId === entry.assetId && node.assetNodeId === key,
        );
        if (existing) {
          draftIdByAssetNode.set(assetNode.id, existing.id);
          continue;
        }

        const parentId = assetNode.parentId ? draftIdByAssetNode.get(assetNode.parentId) : undefined;
        const node = addAssetInstance(draft, entry, {
          partId: assetNode.id,
          ...(parentId ? { parentId } : {}),
        });
        draftIdByAssetNode.set(assetNode.id, node.id);
        first ??= node.id;
      }

      if (first) this.workspace.select(first);
    });
    this.sync();
  }

  remove(nodeId: string): void {
    this.workspace.edit(`Remove ${nodeId}`, (draft) => {
      removeNode(draft, nodeId);
    });
    this.sync();
  }

  move(nodeId: string, parentId: string | undefined): void {
    this.workspace.edit(`Reparent ${nodeId}`, (draft) => {
      moveNode(draft, nodeId, parentId);
    });
    this.sync();
  }

  setPosition(nodeId: string, position: [number, number, number]): void {
    this.workspace.edit(`Place ${nodeId}`, (draft) => {
      setPosition(draft, nodeId, position);
    });
    this.sync();
  }

  setRotation(nodeId: string, axis: [number, number, number], degrees: number): void {
    this.workspace.edit(`Rotate ${nodeId}`, (draft) => {
      setRotation(draft, nodeId, axis, degrees);
    });
    this.sync();
  }

  setConstraint(
    nodeId: string,
    patch: { constraint?: ConstraintKind; limits?: [number, number]; dataBinding?: string; axis?: [number, number, number] },
  ): void {
    this.workspace.edit(`${describeConstraintPatch(patch)} ${nodeId}`, (draft) => {
      setConstraint(draft, nodeId, patch);
    });
    this.sync();
  }

  setMeta(patch: { assemblyId?: string; version?: string }): void {
    this.workspace.setMeta(patch);
    this.sync();
  }

  /**
   * Place a part so one of its anchors meets an anchor on another part.
   * Undoable like any other edit; rotation is untouched by design.
   */
  snap(
    nodeId: string,
    anchorId: string,
    target: { nodeId: string; anchorId: string },
  ): SnapResult {
    const manifests = this.state.catalog.map((entry) => entry.manifest);
    let result: SnapResult | undefined;
    this.workspace.edit(`Snap ${nodeId}`, (draft) => {
      result = snapAnchor(draft, manifests, { nodeId, anchorId }, target);
    });
    this.sync();
    if (!result) throw new Error(`Snapping ${nodeId} produced no result.`);
    return result;
  }

  /** Open a definition as its own document; the current one is left alone. */
  openDocument(document_: unknown): StudioDocumentSummary {
    const definition = parseAssemblyDefinition(document_);
    const created = this.workspace.createFromDefinition(definition);
    this.sync();
    return { id: created.id, name: created.draft.assemblyId, version: created.draft.version, dirty: false };
  }

  /**
   * Replace the active document with a definition, used by the first-run seed.
   * Not undoable: "undo the document you started with" is not a useful offer.
   */
  resetActive(document_: unknown): void {
    this.workspace.resetActive(parseAssemblyDefinition(document_));
    this.sync();
  }

  markExported(): void {
    this.workspace.markExported();
    this.sync();
  }

  createDocument(): void {
    this.workspace.create({});
    this.sync();
  }

  removeDocument(id: string): void {
    this.workspace.remove(id);
    this.sync();
  }

  activate(id: string): void {
    if (id === this.workspace.activeId) return;
    this.workspace.activate(id);
    this.sync();
  }

  undo(): string | undefined {
    const label = this.workspace.undo();
    if (label) this.sync();
    return label;
  }

  redo(): string | undefined {
    const label = this.workspace.redo();
    if (label) this.sync();
    return label;
  }

  /** Re-read the workspace into `state`, then persist and notify. */
  private sync({ persist = true }: { persist?: boolean } = {}): void {
    const active = this.workspace.active;
    this.state.documents = this.workspace.documents.map((document) => ({
      id: document.id,
      name: document.draft.assemblyId,
      version: document.draft.version,
      dirty: this.workspace.isDirty(document.id),
    }));
    this.state.activeId = active.id;
    this.state.draft = active.draft;
    this.state.selectedId = active.selectedId;
    this.state.dirty = this.workspace.dirty;

    if (persist) this.persist();
    for (const listener of this.listeners) listener(this.state);
  }

  private persist(): void {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.workspace.toJSON()));
    } catch {
      // A full quota must not break editing.
    }
  }
}

function describeConstraintPatch(patch: {
  constraint?: ConstraintKind;
  limits?: [number, number];
  dataBinding?: string;
  axis?: [number, number, number];
}): string {
  if (patch.constraint) return `Joint ${patch.constraint} on`;
  if (patch.limits) return 'Travel of';
  if (patch.dataBinding !== undefined) return 'Signal of';
  return 'Axis of';
}
