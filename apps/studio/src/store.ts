/**
 * Studio state.
 *
 * One draft, one catalog, one selection. Views subscribe and re-render their
 * own panel, so a keystroke in the inspector does not rebuild the tree or the
 * viewport. The draft is mirrored into `localStorage` because losing an
 * assembly to a page reload is the kind of bug an operator never forgives.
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
  type AssemblyDraft,
  type CatalogEntry,
  type CatalogIssue,
  type ConstraintKind,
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

function restoreDraft(): AssemblyDraft | undefined {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return undefined;
    return fromDefinition(parseAssemblyDefinition(JSON.parse(raw)));
  } catch {
    return undefined;
  }
}

export class StudioStore {
  readonly state: StudioState;
  private readonly listeners = new Set<(state: StudioState) => void>();

  constructor(catalog: LibraryAsset[], catalogIssues: CatalogIssue[] = []) {
    const restored = restoreDraft();
    this.state = {
      catalog,
      catalogIssues,
      draft: restored ?? createDraft({ assemblyId: 'tyz_station_001', version: '0.1.0' }),
      dirty: restored !== undefined,
    };
  }

  subscribe(listener: (state: StudioState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Mutate the draft through an action, then notify views and persist. */
  update(mutator: (state: StudioState) => void): void {
    mutator(this.state);
    this.persist();
    for (const listener of this.listeners) listener(this.state);
  }

  get selected(): AssemblyDraft['nodes'][number] | undefined {
    const { draft, selectedId } = this.state;
    return selectedId ? draft.nodes.find((node) => node.id === selectedId) : undefined;
  }

  get stats(): DraftStats {
    return draftStats(this.state.draft);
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
    this.update((state) => {
      const node = addAssetInstance(state.draft, entry, { partId, ...(parentId ? { parentId } : {}) });
      state.selectedId = node.id;
      state.dirty = true;
    });
  }

  /** Import the asset's own node tree, grafting children onto their parents. */
  addAllParts(entry: CatalogEntry): void {
    this.update((state) => {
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
      state.dirty = true;
    });
  }

  remove(nodeId: string): void {
    this.update((state) => {
      removeNode(state.draft, nodeId);
      if (state.selectedId === nodeId) state.selectedId = undefined;
      state.dirty = true;
    });
  }

  move(nodeId: string, parentId: string | undefined): void {
    this.update((state) => {
      moveNode(state.draft, nodeId, parentId);
      state.dirty = true;
    });
  }

  setPosition(nodeId: string, position: [number, number, number]): void {
    this.update((state) => {
      setPosition(state.draft, nodeId, position);
      state.dirty = true;
    });
  }

  setRotation(nodeId: string, axis: [number, number, number], degrees: number): void {
    this.update((state) => {
      setRotation(state.draft, nodeId, axis, degrees);
      state.dirty = true;
    });
  }

  setConstraint(
    nodeId: string,
    patch: { constraint?: ConstraintKind; limits?: [number, number]; dataBinding?: string; axis?: [number, number, number] },
  ): void {
    this.update((state) => {
      setConstraint(state.draft, nodeId, patch);
      state.dirty = true;
    });
  }

  setMeta(patch: { assemblyId?: string; version?: string }): void {
    this.update((state) => {
      if (patch.assemblyId !== undefined) state.draft.assemblyId = patch.assemblyId.trim() || state.draft.assemblyId;
      if (patch.version !== undefined) state.draft.version = patch.version.trim() || state.draft.version;
      state.dirty = true;
    });
  }

  loadDefinition(document_: unknown, options: { markClean?: boolean } = {}): void {
    const definition = parseAssemblyDefinition(document_);
    this.update((state) => {
      state.draft = fromDefinition(definition);
      state.selectedId = state.draft.nodes[0]?.id;
      state.dirty = options.markClean !== true;
    });
  }

  clear(): void {
    this.update((state) => {
      state.draft = createDraft({ assemblyId: state.draft.assemblyId, version: '0.1.0' });
      state.selectedId = undefined;
      state.dirty = false;
    });
  }

  private persist(): void {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          assemblyId: this.state.draft.assemblyId,
          version: this.state.draft.version,
          nodes: this.preflight().definition.nodes,
        }),
      );
    } catch {
      // A full quota must not break editing.
    }
  }
}
