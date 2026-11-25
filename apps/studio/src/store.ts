/**
 * Studio state.
 *
 * One draft, one catalog, one selection. Views subscribe and re-render their
 * own panel, so a keystroke in the inspector does not rebuild the tree or the
 * viewport. The draft is mirrored into `localStorage` because losing an
 * assembly to a page reload is the kind of bug an operator never forgives.
 *
 * Every draft change goes through `edit()`, which records the previous state
 * before mutating it. `dirty` is derived, not set by hand: it compares the
 * current definition against the one last loaded or created, so undoing back to
 * that point clears the marker instead of leaving it lit.
 */
import {
  addAssetInstance,
  createDraft,
  DraftHistory,
  draftStats,
  fromDefinition,
  moveNode,
  preflight,
  removeNode,
  serializeDefinition,
  setConstraint,
  setPosition,
  setRotation,
  toDefinition,
  type AssemblyDraft,
  type CatalogEntry,
  type CatalogIssue,
  type ConstraintKind,
  type DraftSnapshot,
  type DraftStats,
  type Preflight,
} from '@twinkit/authoring';
import { parseAssemblyDefinition } from '@twinkit/protocol';

import type { LibraryAsset } from './library.js';

const STORAGE_KEY = 'twinkit.studio.draft.v1';

export interface StudioState {
  catalog: LibraryAsset[];
  catalogIssues: CatalogIssue[];
  draft: AssemblyDraft;
  selectedId?: string;
  dirty: boolean;
}

interface RestoredDraft {
  draft: AssemblyDraft;
  /**
   * The document as it last left Studio (load or export). Absent for a draft
   * written before the marker existed, in which case the draft counts as
   * unexported rather than pretending to be clean.
   */
  baseline?: string;
}

function restoreDraft(): RestoredDraft | undefined {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw);
    return {
      draft: fromDefinition(parseAssemblyDefinition(parsed)),
      ...(typeof parsed?.baseline === 'string' ? { baseline: parsed.baseline } : {}),
    };
  } catch {
    return undefined;
  }
}

export class StudioStore {
  readonly state: StudioState;
  /**
   * True when a draft was read from `localStorage`, even an empty one. The
   * first-run seed must not re-appear just because the operator pressed New and
   * reloaded.
   */
  readonly sessionRestored: boolean;
  private readonly listeners = new Set<(state: StudioState) => void>();
  private readonly history = new DraftHistory({ limit: 100 });
  /** Serialized definition at the last load/new, for the dirty marker. */
  private baseline: string;

  constructor(catalog: LibraryAsset[], catalogIssues: CatalogIssue[] = []) {
    const restored = restoreDraft();
    this.state = {
      catalog,
      catalogIssues,
      draft: restored?.draft ?? createDraft({ assemblyId: 'tyz_station_001', version: '0.1.0' }),
      dirty: false,
    };
    this.sessionRestored = restored !== undefined;
    // A brand-new draft is the document you have, so it starts clean. A
    // restored draft that predates the marker had no recorded export, so it
    // starts dirty rather than claiming the operator already saved it.
    this.baseline = restored?.baseline ?? (restored ? '' : this.fingerprint());
    this.state.dirty = this.fingerprint() !== this.baseline;
  }

  subscribe(listener: (state: StudioState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Non-undoable state change. Selection belongs here: undoing a delete should
   * not double as undoing a click.
   */
  update(mutator: (state: StudioState) => void): void {
    mutator(this.state);
    this.persist();
    this.notify();
  }

  get selected(): AssemblyDraft['nodes'][number] | undefined {
    const { draft, selectedId } = this.state;
    return selectedId ? draft.nodes.find((node) => node.id === selectedId) : undefined;
  }

  get stats(): DraftStats {
    return draftStats(this.state.draft);
  }

  get canUndo(): boolean {
    return this.history.canUndo;
  }

  get canRedo(): boolean {
    return this.history.canRedo;
  }

  get undoLabel(): string | undefined {
    return this.history.undoLabel;
  }

  get redoLabel(): string | undefined {
    return this.history.redoLabel;
  }

  preflight(): Preflight {
    return preflight(this.state.draft, this.state.catalog.map((entry) => entry.manifest));
  }

  select(nodeId: string | undefined): void {
    if (this.state.selectedId === nodeId) return;
    this.update((state) => {
      state.selectedId = nodeId;
    });
  }

  addPart(entry: CatalogEntry, partId: string, parentId?: string): void {
    this.edit(`Add ${partId}`, (state) => {
      const node = addAssetInstance(state.draft, entry, { partId, ...(parentId ? { parentId } : {}) });
      state.selectedId = node.id;
    });
  }

  /** Import the asset's own node tree, grafting children onto their parents. */
  addAllParts(entry: CatalogEntry): void {
    this.edit(`Add ${entry.displayName}`, (state) => {
      const draftIdByAssetNode = new Map<string, string>();
      let first: string | undefined;

      for (const assetNode of entry.manifest.nodes) {
        const key = assetNode.name ?? assetNode.id;
        const existing = state.draft.nodes.find(
          (node) => node.assetId === entry.assetId && node.assetNodeId === key,
        );
        if (existing) {
          draftIdByAssetNode.set(assetNode.id, existing.id);
          continue;
        }

        const parentId = assetNode.parentId ? draftIdByAssetNode.get(assetNode.parentId) : undefined;
        const node = addAssetInstance(state.draft, entry, {
          partId: assetNode.id,
          ...(parentId ? { parentId } : {}),
        });
        draftIdByAssetNode.set(assetNode.id, node.id);
        first ??= node.id;
      }

      if (first) state.selectedId = first;
    });
  }

  remove(nodeId: string): void {
    this.edit(`Remove ${nodeId}`, (state) => {
      removeNode(state.draft, nodeId);
      if (state.selectedId === nodeId) state.selectedId = undefined;
    });
  }

  move(nodeId: string, parentId: string | undefined): void {
    this.edit(`Reparent ${nodeId}`, (state) => {
      moveNode(state.draft, nodeId, parentId);
    });
  }

  setPosition(nodeId: string, position: [number, number, number]): void {
    this.edit(`Place ${nodeId}`, (state) => {
      setPosition(state.draft, nodeId, position);
    });
  }

  setRotation(nodeId: string, axis: [number, number, number], degrees: number): void {
    this.edit(`Rotate ${nodeId}`, (state) => {
      setRotation(state.draft, nodeId, axis, degrees);
    });
  }

  setConstraint(
    nodeId: string,
    patch: { constraint?: ConstraintKind; limits?: [number, number]; dataBinding?: string; axis?: [number, number, number] },
  ): void {
    this.edit(`${describeConstraintPatch(patch)} ${nodeId}`, (state) => {
      setConstraint(state.draft, nodeId, patch);
    });
  }

  setMeta(patch: { assemblyId?: string; version?: string }): void {
    this.edit(patch.assemblyId === undefined ? 'Set version' : 'Rename assembly', (state) => {
      if (patch.assemblyId !== undefined) state.draft.assemblyId = patch.assemblyId.trim() || state.draft.assemblyId;
      if (patch.version !== undefined) state.draft.version = patch.version.trim() || state.draft.version;
    });
  }

  /**
   * Open a document. Undoable by default: importing over an unsaved draft is
   * exactly the mistake undo exists for. The first-run seed opts out, because
   * "undo the document you started with" is not a useful offer.
   */
  loadDefinition(
    document_: unknown,
    options: { markClean?: boolean; undoable?: boolean } = {},
  ): void {
    const definition = parseAssemblyDefinition(document_);
    const draft = fromDefinition(definition);

    // The baseline is the *normalized* draft, not the file: importing rounds
    // numbers and drops empty constraints, and comparing against the raw
    // document would mark a freshly opened file as modified.
    if (options.markClean === true) this.baseline = serializeDefinition(toDefinition(draft));
    this.applyChange(
      `Load ${definition.assemblyId}`,
      (state) => {
        state.draft = draft;
        state.selectedId = draft.nodes[0]?.id;
      },
      options.undoable !== false,
    );
  }

  clear(): void {
    const draft = createDraft({ assemblyId: this.state.draft.assemblyId, version: '0.1.0' });
    this.baseline = serializeDefinition(toDefinition(draft));
    this.applyChange('New draft', (state) => {
      state.draft = draft;
      state.selectedId = undefined;
    });
  }

  /**
   * The definition just left Studio as a download. Undo history survives: an
   * export is not an edit, and losing undo because a file was saved would be a
   * worse surprise than a marker.
   */
  markExported(): void {
    this.baseline = this.fingerprint();
    this.state.dirty = false;
    this.persist();
    this.notify();
  }

  /**
   * Step back. Returns the label that was undone so the shell can say what
   * happened, or `undefined` at the start of history.
   */
  undo(): string | undefined {
    const entry = this.history.undo(this.snapshot());
    if (!entry) return undefined;
    this.restore(entry);
    return entry.label;
  }

  redo(): string | undefined {
    const entry = this.history.redo(this.snapshot());
    if (!entry) return undefined;
    this.restore(entry);
    return entry.label;
  }

  private snapshot(): DraftSnapshot {
    return { draft: this.state.draft, selectedId: this.state.selectedId };
  }

  private fingerprint(): string {
    return serializeDefinition(this.preflight().definition);
  }

  /** Record then mutate. The only path a draft edit may take. */
  private edit(label: string, mutator: (state: StudioState) => void): void {
    this.applyChange(label, mutator, true);
  }

  private applyChange(
    label: string,
    mutator: (state: StudioState) => void,
    undoable = true,
  ): void {
    // Tab through the inspector and every field reports a change even when the
    // number is the same. Recording those would make undo look broken — three
    // presses restoring three identical drafts — so an edit is only kept when
    // the definition actually moved.
    const before = undoable
      ? { draft: structuredClone(this.state.draft), selectedId: this.state.selectedId }
      : undefined;
    const beforePrint = undoable ? this.fingerprint() : '';

    mutator(this.state);
    const afterPrint = this.fingerprint();

    if (before && afterPrint !== beforePrint) this.history.record(label, before);
    this.state.dirty = afterPrint !== this.baseline;
    this.persist();
    this.notify();
  }

  private restore(entry: DraftSnapshot): void {
    const ids = new Set(entry.draft.nodes.map((node) => node.id));
    const keep = this.state.selectedId;
    // Keep the current selection when it survived; otherwise fall back to the
    // one recorded with the snapshot, and only then to nothing.
    const nextSelection =
      keep && ids.has(keep) ? keep : entry.selectedId && ids.has(entry.selectedId) ? entry.selectedId : undefined;

    this.state.draft = entry.draft;
    this.state.selectedId = nextSelection;
    this.state.dirty = this.fingerprint() !== this.baseline;
    this.persist();
    this.notify();
  }

  private notify(): void {
    for (const listener of this.listeners) listener(this.state);
  }

  private persist(): void {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          assemblyId: this.state.draft.assemblyId,
          version: this.state.draft.version,
          nodes: this.preflight().definition.nodes,
          baseline: this.baseline,
        }),
      );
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
