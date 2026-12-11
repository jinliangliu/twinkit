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
  addMotionKey as addKeyToDraft,
  bindInstance,
  buildCatalog,
  rebindMany,
  clampKeyValue,
  createDraft,
  draftStats,
  clearNodes,
  ensureMotion,
  connectPart,
  fromDefinition,
  instantiatePart,
  setOverride,
  clearOverride,
  moveNode,
  nodeIdFromName,
  preflight,
  rebindInstance,
  setBindingPose,
  removeMotion,
  removeMotionKey as removeKeyFromDraft,
  removeMotionTrack as removeTrackFromDraft,
  removeNode,
  renameNode,
  setConstraint,
  setMotionSettings as setMotionSettingsOnDraft,
  setPosition,
  setRotation,
  snapAnchor,
  templateFromDraft,
  Workspace,
  type AssemblyDraft,
  type CatalogEntry,
  type CatalogIssue,
  type ComponentSpec,
  type ConstraintKind,
  type DraftStats,
  type PartBinding,
  type PartTemplate,
  type Preflight,
  type SnapResult,
} from '@twinkit/authoring';
import { findAssetNode } from '@twinkit/core';
import { parseAssemblyDefinition, type MotionEasing, type MotionLoop } from '@twinkit/protocol';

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

/** `localStorage`, or `undefined` where the global does not exist or is denied. */
function defaultStorage(): Storage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage;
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
  /**
   * `preflight` serialises the draft, validates it and resolves every asset —
   * and the status bar asks for it after every change, publish asks again, and
   * a failed save asks a third time. Cached against the workspace's monotonic
   * revision plus the catalog identity, so it can only be stale by one edit,
   * never wrong about an unchanged draft.
   */
  private preflightCache?: { key: string; result: Preflight };
  /** Bumped when the catalog is replaced; manifests are swapped wholesale. */
  private catalogVersion = 0;
  /** Pending trailing write of the localStorage mirror. */
  private persistTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * The mirror destination, captured once. `localStorage` is a global that a
   * test or an embedded host may replace; a deferred write must land where the
   * state came from, not wherever the global points 250 ms later.
   */
  private readonly storage: Storage | undefined;

  constructor(
    catalog: LibraryAsset[],
    catalogIssues: CatalogIssue[] = [],
    storage: Storage | undefined = defaultStorage(),
  ) {
    this.storage = storage;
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

    // A deferred write must not be the one that gets lost. `pagehide` fires on
    // navigation and on tab close; `visibilitychange` covers the mobile case
    // where a tab is frozen rather than unloaded. `beforeunload` is deliberately
    // not used: it is unreliable and only fires when the page is going away.
    if (typeof window !== 'undefined' && typeof document !== 'undefined') {
      const flush = (): void => this.flush();
      window.addEventListener('pagehide', flush);
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') flush();
      });
    }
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
    const key = `${this.workspace.revision}:${this.state.activeId}:${this.catalogVersion}`;
    const cached = this.preflightCache;
    if (cached?.key === key) return cached.result;
    const result = preflight(this.state.draft, this.state.catalog.map((entry) => entry.manifest));
    this.preflightCache = { key, result };
    return result;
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

  /** Published part templates available to this workspace. */
  get parts() {
    return this.workspace.library;
  }

  /** Catalog rebuilt from the loaded manifests, for resolving part templates. */
  private partCatalog() {
    return buildCatalog(this.state.catalog.map((entry) => entry.manifest));
  }

  /** Publish a new immutable part template version. */
  publishPart(template: PartTemplate): void {
    this.workspace.library.publish(template);
    this.sync({ persist: true });
  }

  /**
   * Publish the subtree under `spec.rootNodeId` as a reusable component.
   *
   * Nested part instances inside the subtree are recorded as pinned child
   * templates rather than flattened nodes: that is what keeps their internal
   * motion and their own future versions addressable. Only the library changes,
   * so this is not an undoable draft edit.
   */
  publishComponent(spec: ComponentSpec): PartTemplate {
    const template = templateFromDraft(this.state.draft, spec, this.partCatalog());
    this.parts.publish(template);
    this.sync({ persist: true });
    return template;
  }

  /** Expand a template instance into the active draft and record its binding. */
  addPartInstance(template: PartTemplate, instanceId: string, position: [number, number, number]): void {
    const catalog = this.partCatalog();
    this.workspace.edit(`Add part ${template.partId}`, (draft) => {
      const instance = {
        id: instanceId,
        template: { partId: template.partId, version: template.version },
        pose: { position, rotation: [0, 0, 0, 1] as [number, number, number, number] },
      };
      const resolved = instantiatePart(draft, template, instance, catalog, this.workspace.library);
      bindInstance(draft, {
        instanceId,
        template: instance.template,
        pose: instance.pose,
        nodeIds: [...resolved.nodeIds.values()],
        ...(resolved.motion ? { trackIds: resolved.motion.tracks.map((track) => track.nodeId) } : {}),
      });
      this.workspace.select(resolved.nodes[0]?.id);
    });
    this.sync();
  }

  /**
   * Record an instance placement after the operator moves it. The placement
   * itself is already in the draft's node and its undo history; only the
   * binding metadata needs following, so this does not open a second edit.
   */
  setPartPose(instanceId: string, position: [number, number, number]): void {
    const binding = this.state.draft.partBindings?.find((item) => item.instanceId === instanceId);
    if (!binding) return;
    setBindingPose(this.state.draft, instanceId, { position, rotation: binding.pose.rotation });
    this.sync();
  }

  /**
   * Snap the child to the target anchor, reparent it under the target and set
   * its mounting joint — one explicit action, one undo entry.
   */
  connect(
    childId: string,
    childAnchorId: string,
    target: { nodeId: string; anchorId: string },
    joint: { constraint: 'fixed' | 'revolute' | 'prismatic'; axis: [number, number, number]; limits?: [number, number] },
  ): void {
    const manifests = this.state.catalog.map((entry) => entry.manifest);
    this.workspace.edit(`Connect ${childId}`, (draft) => {
      connectPart(draft, manifests, {
        childId, childAnchorId, target,
        constraint: joint.constraint,
        axis: joint.axis,
        ...(joint.limits ? { limits: joint.limits } : {}),
      });
    });
    this.sync();
  }

  /** Override one instance parameter, keeping placement and node identity. */
  overridePart(instanceId: string, templateNodeId: string, patch: { limits?: [number, number]; dataBinding?: string }): void {
    this.workspace.edit(`Override ${instanceId}`, (draft) => {
      setOverride(draft, instanceId, templateNodeId, patch, this.workspace.library);
    });
    this.sync();
  }

  /** Restore one overridden field to the template value. */
  clearPartOverride(instanceId: string, templateNodeId: string, field: 'limits' | 'dataBinding'): void {
    this.workspace.edit(`Restore ${instanceId}`, (draft) => {
      clearOverride(draft, instanceId, templateNodeId, field, this.workspace.library);
    });
    this.sync();
  }

  /** Explicitly re-resolve one bound instance to a pinned template version. */
  upgradePart(instanceId: string, version: string): void {
    const catalog = this.partCatalog();
    this.workspace.edit(`Upgrade ${instanceId} to ${version}`, (draft) => {
      rebindInstance(draft, instanceId, this.workspace.library, catalog, version);
    });
    this.sync();
  }

  /** Apply several template upgrades as one undoable draft change. */
  upgradeParts(targets: readonly { instanceId: string; toVersion: string }[]): void {
    if (targets.length === 0) return;
    const catalog = this.partCatalog();
    this.workspace.edit(`Upgrade ${targets.length} ${targets.length === 1 ? 'instance' : 'instances'}`, (draft) => {
      rebindMany(draft, targets, this.workspace.library, catalog);
    });
    this.sync();
  }

  /** Import the asset's own node tree, grafting children onto their parents. */
  addAllParts(entry: CatalogEntry): void {
    this.workspace.edit(`Add ${entry.displayName}`, (draft) => {
      const first = this.importAssetTree(draft, entry);
      if (first) this.workspace.select(first);
    });
    this.sync();
  }

  private importAssetTree(draft: AssemblyDraft, entry: CatalogEntry): string | undefined {
    const draftIdByAssetNode = new Map<string, string>();
    let first: string | undefined;
    const pending = new Map(entry.manifest.nodes.map((node) => [node.id, node]));
    while (pending.size) {
      let progressed = false;
      for (const assetNode of pending.values()) {
        if (assetNode.parentId && !draftIdByAssetNode.has(assetNode.parentId)) continue;
        const existing = draft.nodes.find((node) => node.assetId === entry.assetId &&
          findAssetNode(entry.manifest, node.assetNodeId ?? entry.manifest.rootId)?.id === assetNode.id);
        if (existing) draftIdByAssetNode.set(assetNode.id, existing.id);
        else {
          const parentId = assetNode.parentId ? draftIdByAssetNode.get(assetNode.parentId) : undefined;
          const node = addAssetInstance(draft, entry, { partId: assetNode.id, ...(parentId ? { parentId } : {}) });
          draftIdByAssetNode.set(assetNode.id, node.id);
          first ??= node.id;
        }
        pending.delete(assetNode.id);
        progressed = true;
      }
      if (!progressed) throw new Error(`Invalid asset hierarchy: ${entry.displayName}`);
    }
    return first;
  }

  /** Build the complete candidate before creating a document: no partial import. */
  createDocumentFromAssets(assetIds: readonly string[]): void {
    const entries = [...new Set(assetIds)].map((id) => {
      const entry = this.state.catalog.find((item) => item.assetId === id);
      if (!entry) throw new Error(`Asset is no longer available: ${id}`);
      return entry;
    });
    if (!entries.length) throw new Error('Select at least one asset.');
    const draft = createDraft({ assemblyId: 'untitled', version: '0.1.0' });
    let first: string | undefined;
    for (const entry of entries) {
      const imported = this.importAssetTree(draft, entry);
      first ??= imported;
    }
    // Let Workspace choose a unique document name, then install the candidate.
    const document = this.workspace.create({});
    draft.assemblyId = document.draft.assemblyId;
    Object.assign(document.draft, draft);
    this.workspace.select(first);
    this.sync();
  }

  remove(nodeId: string): void {
    this.workspace.edit(`Remove ${nodeId}`, (draft) => {
      removeNode(draft, nodeId);
    }, { recoverable: true });
    this.sync();
  }

  /**
   * Remove several nodes as **one** undo step.
   *
   * Forty calls to `remove` would be forty steps: pressing Ctrl+Z once after
   * clearing out a run of bolts would bring back one bolt. `removeNode` keeps
   * its adopt semantics here too — the children of a removed node move up a
   * level rather than leaving the document with it.
   *
   * Returns how many nodes actually existed and were removed.
   */
  removeMany(nodeIds: readonly string[]): number {
    const live = new Set(this.state.draft.nodes.map((node) => node.id));
    const targets = [...new Set(nodeIds)].filter((id) => live.has(id));
    if (targets.length === 0) return 0;
    this.workspace.edit(
      `Remove ${targets.length} ${targets.length === 1 ? 'node' : 'nodes'}`,
      (draft) => {
        for (const id of targets) removeNode(draft, id);
      },
      // A batch removal is dozens of parts an operator cannot rebuild from
      // memory; the confirmation offers Ctrl+Z, so the mirror has to keep the
      // offered step even if the tab is closed first.
      { recoverable: true },
    );
    this.sync();
    return targets.length;
  }

  /**
   * Remove every node and return how many left. One undo step, and the document
   * itself survives: its id, version and history are not the parts' business.
   */
  clearNodes(): number {
    const before = this.workspace.active.draft.nodes.length;
    if (before === 0) return 0;
    this.workspace.edit('Clear assembly', (draft) => {
      clearNodes(draft);
    }, { recoverable: true });
    this.sync();
    return before;
  }

  move(nodeId: string, parentId: string | undefined): void {
    this.workspace.edit(`Reparent ${nodeId}`, (draft) => {
      moveNode(draft, nodeId, parentId);
    });
    this.sync();
  }

  /**
   * Rename a node and return the id it ended up with.
   *
   * The caller gets the id back because a rename can normalise what was typed
   * (`DN80 Flange` → `dn80_flange`), and the selection, the tree's fold state
   * and any preview keyed by the old id have to follow it.
   */
  rename(nodeId: string, next: string): string {
    const wasSelected = this.workspace.active.selectedId === nodeId;
    let id = nodeId;
    this.workspace.edit(`Rename ${nodeId}`, (draft) => {
      id = renameNode(draft, nodeId, next).id;
    });
    // `edit` clears a selection that no longer resolves, and the rename is what
    // made it stop resolving. The operator was looking at this node — keep
    // looking at it, or the inspector blanks out mid-rename.
    if (wasSelected) this.workspace.select(id);
    this.sync();
    return id;
  }

  setPosition(nodeId: string, position: [number, number, number]): void {
    this.workspace.edit(`Place ${nodeId}`, (draft) => {
      setPosition(draft, nodeId, position);
    });
    this.sync();
  }

  /**
   * Give a batch of nodes `<base>_01 … <base>_n`, as one undo step.
   *
   * Numbers follow the order the ids arrive in — the order the rows are on
   * screen — and nothing renumbers afterwards: deleting row 3 leaves 1, 2, 4.
   * This is the manual counterpart to the import naming rule, which refuses to
   * count because a derived number would shift under a delete.
   *
   * Refuses before touching the document when a target id is already taken by a
   * node outside the batch, so a failed rename cannot leave half the batch
   * renamed. Returns `[oldId, newId]` pairs: the caller's selection, hidden set
   * and isolation are all keyed by id and have to follow.
   */
  renameMany(nodeIds: readonly string[], base: string): [string, string][] {
    const live = new Set(this.state.draft.nodes.map((node) => node.id));
    const ids = [...new Set(nodeIds)].filter((id) => live.has(id));
    if (ids.length === 0) return [];
    const pad = Math.max(2, String(ids.length).length);
    const targets = ids.map((_, index) =>
      nodeIdFromName(`${base}_${String(index + 1).padStart(pad, '0')}`),
    );
    const renaming = new Set(ids);
    const clash = targets.find((id) =>
      this.state.draft.nodes.some((node) => node.id === id && !renaming.has(node.id)),
    );
    if (clash) throw new Error(`"${clash}" is already used by a node outside this batch.`);

    const pairs: [string, string][] = [];
    const wasActive = this.workspace.active.selectedId;
    this.workspace.edit(`Rename ${ids.length} nodes`, (draft) => {
      for (const [index, id] of ids.entries()) {
        const next = targets[index] as string;
        pairs.push([id, renameNode(draft, id, next).id]);
      }
    });
    // Same reason as `rename`: `edit` drops a selection whose id stopped
    // resolving, and the active row is a member of the batch often enough that
    // losing it would blank the inspector the moment the batch is renamed.
    const moved = pairs.find(([from]) => from === wasActive);
    if (moved) this.workspace.select(moved[1]);
    this.sync();
    return pairs;
  }

  setRotation(nodeId: string, axis: [number, number, number], degrees: number): void {
    this.workspace.edit(`Rotate ${nodeId}`, (draft) => {
      setRotation(draft, nodeId, axis, degrees);
    });
    this.sync();
  }

  setConstraint(
    nodeId: string,
    patch: {
      constraint?: ConstraintKind;
      limits?: [number, number];
      dataBinding?: string;
      axis?: [number, number, number];
      pivot?: [number, number, number];
    },
  ): void {
    this.workspace.edit(`${describeConstraintPatch(patch)} ${nodeId}`, (draft) => {
      setConstraint(draft, nodeId, patch);
    });
    this.sync();
  }

  /** Replace the design-time catalog after a conversion without a page reload. */
  setCatalog(assets: LibraryAsset[], issues: CatalogIssue[] = []): void {
    this.state.catalog = assets;
    this.state.catalogIssues = issues;
    this.catalogVersion += 1;
    this.sync({ persist: false });
  }

  setMeta(patch: { assemblyId?: string; version?: string }): void {
    this.workspace.setMeta(patch);
    this.sync();
  }

  // ----------------------------------------------------------------- motion

  /**
   * Create a clip and remember the joint's current pose at t=0.
   *
   * An empty clip is a trap: it looks ready, publishes as a no-op, and the
   * operator has to discover why nothing moves after deployment. The first key
   * is the pose the Preview slider already shows, so the sequence starts as a
   * real action that can only grow from here.
   */
  startMotion(nodeId?: string, value?: number): void {
    this.workspace.edit('Start action sequence', (draft) => {
      const node = nodeId ? draft.nodes.find((item) => item.id === nodeId) : undefined;
      if (!node || node.constraint === 'fixed') {
        ensureMotion(draft);
        return;
      }
      const [min, max] = node.limits ?? (node.constraint === 'prismatic' ? [0, 0.1] : [0, 90]);
      const initial = clampKeyValue(node, Math.min(max, Math.max(min, value ?? min)));
      addKeyToDraft(draft, node.id, { time: 0, value: initial });
    });
    this.sync();
  }

  /**
   * Add or move a key for one node. `time` and `value` are in seconds and the
   * joint's own unit, exactly what the timeline and the preview slider show.
   */
  addMotionKey(nodeId: string, time: number, value: number, ease?: MotionEasing): void {
    this.workspace.edit(`Key ${nodeId} at ${time.toFixed(2)}s`, (draft) => {
      addKeyToDraft(draft, nodeId, { time, value, ...(ease ? { ease } : {}) });
    });
    this.sync();
  }

  removeMotionKey(nodeId: string, time: number): void {
    this.workspace.edit(`Remove key on ${nodeId}`, (draft) => {
      removeKeyFromDraft(draft, nodeId, time);
    });
    this.sync();
  }

  removeMotionTrack(nodeId: string): void {
    this.workspace.edit(`Stop animating ${nodeId}`, (draft) => {
      removeTrackFromDraft(draft, nodeId);
    });
    this.sync();
  }

  setMotionSettings(patch: { duration?: number; loop?: MotionLoop }): void {
    const label = patch.duration !== undefined
      ? `Set action length to ${patch.duration.toFixed(2)}s`
      : `Set action loop to ${patch.loop}`;
    this.workspace.edit(label, (draft) => {
      setMotionSettingsOnDraft(draft, patch);
    });
    this.sync();
  }

  clearMotion(): void {
    this.workspace.edit('Remove action sequence', (draft) => {
      removeMotion(draft);
    });
    this.sync();
  }

  /**
   * Place a part so one of its anchors meets an anchor on another part.
   * Undoable like any other edit. Bare anchors translate only; when both sides
   * carry a `socket`, the plug is also rotated onto the port's axis.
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

  /**
   * The mirror is written at most this often while editing.
   *
   * `sync` runs on every joint drag frame, and serialising the whole workspace
   * per frame is what made dragging feel different from a static view. A
   * trailing write keeps the mirror at most this stale instead of waiting for
   * the operator to stop: a crash should cost 250 ms, not the whole session.
   */
  private static readonly PERSIST_INTERVAL_MS = 250;

  private persist(): void {
    if (this.persistTimer !== undefined) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      this.writeMirror();
    }, StudioStore.PERSIST_INTERVAL_MS);
  }

  /**
   * Write the mirror now, if a write is pending.
   *
   * Called on page hide and by tests. It does not write when nothing is
   * scheduled: a flush with no pending change would serialise the workspace for
   * a page that is closing anyway.
   */
  flush(): void {
    if (this.persistTimer === undefined) return;
    clearTimeout(this.persistTimer);
    this.persistTimer = undefined;
    this.writeMirror();
  }

  private writeMirror(): void {
    // No storage means a non-browser host: nothing to mirror, and no error to
    // report. Editing must never depend on the mirror succeeding.
    if (!this.storage) return;
    try {
      this.storage.setItem(STORAGE_KEY, JSON.stringify(this.workspace.toJSON()));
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
  pivot?: [number, number, number];
}): string {
  if (patch.constraint) return `Joint ${patch.constraint} on`;
  if (patch.limits) return 'Travel of';
  if (patch.dataBinding !== undefined) return 'Signal of';
  if (patch.pivot !== undefined) return 'Pivot of';
  return 'Axis of';
}
