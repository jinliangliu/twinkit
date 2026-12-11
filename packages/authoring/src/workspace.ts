/**
 * A workspace of documents.
 *
 * Studio edits more than one assembly, and the moment there is more than one,
 * three questions stop having obvious answers: which undo stack does a keystroke
 * belong to, what does the unsaved marker mean, and what happens when the last
 * document is deleted. This module answers them once:
 *
 * - **History belongs to the document.** Switching away and back keeps that
 *   document's stack. A single global stack would let undo in assembly B
 *   restore a draft from assembly A.
 * - **The marker belongs to the document.** `baseline` is the definition as it
 *   last left the workspace (load or export); `dirty` compares against it.
 * - **There is always one document.** Deleting the last one replaces it with a
 *   fresh empty draft, so no view has to render "no document" as a special case.
 *
 * DOM-free and storage-free: the caller decides where `toJSON()` goes.
 */
import { createDraft, fromDefinition, toDefinition, type AssemblyDraft } from './draft.js';
import { DraftHistory } from './history.js';
import { PartLibrary, type PartLibraryJSON } from './part-library.js';
import type { PartBinding } from './part-bindings.js';
import { serializeDefinition } from './publish.js';
import { parseAssemblyDefinition, type AssemblyDefinition } from '@twinkit/protocol';

/**
 * The state one destructive edit replaced, kept as the single undo step that
 * survives a page reload.
 *
 * The mirror stores documents, not history, so a reloaded workspace used to
 * start with an empty stack — which made the delete confirmation's "Ctrl+Z
 * restores the nodes" false the moment the tab was closed. Persisting a hundred
 * snapshots is not affordable in `localStorage`; persisting the *last
 * destructive* one is, and clearing a tree is exactly the edit an operator
 * cannot rebuild by hand.
 *
 * It is consumed once, by `fromJSON`: the entry moves into the in-memory stack
 * and is not written back, so a second reload cannot replay it into a stack
 * that already has newer steps above it.
 */
export interface WorkspaceRecovery {
  label: string;
  draft: AssemblyDraft;
  selectedId?: string;
}

export interface WorkspaceDocument {
  /** Stable within the workspace; never shown to the user. */
  id: string;
  draft: AssemblyDraft;
  /** Canonical definition at the last load or export. `''` means unknown. */
  baseline: string;
  history: DraftHistory;
  /**
   * Pending reload-survivable undo step. Set by a destructive edit, cleared by
   * the restore that reads it. Absent for documents that never lost anything.
   */
  recovery?: WorkspaceRecovery;
  /**
   * Selected node, part of the editing session rather than the document: it is
   * not persisted, but it does travel with undo so undoing a delete hands the
   * part back selected instead of leaving the inspector empty.
   */
  selectedId?: string;
  /**
   * Bumped on every change to `draft`. Drafts are mutated in place, so object
   * identity says nothing about whether a derived value is still valid; this is
   * the thing caches key on.
   */
  revision: number;
  /** `dirty` is a full serialisation comparison, so it is cached per revision. */
  dirtyCache?: { revision: number; dirty: boolean };
}

export interface WorkspaceJSON {
  schemaVersion: 1;
  activeId: string;
  documents: {
    id: string;
    baseline: string;
    draft: AssemblyDefinition;
    /** Authoring-only template links; absent in documents that never used Parts. */
    bindings?: PartBinding[];
    /**
     * One reload-survivable undo step for the last destructive edit. Written as
     * a definition, not a draft, so it validates on the way back in like every
     * other persisted draft. Absent when there is nothing to recover.
     */
    recovery?: { label: string; draft: AssemblyDefinition; selectedId?: string };
  }[];
  /** Versioned part templates referenced by the bindings above. */
  parts?: PartLibraryJSON;
}

export interface WorkspaceInit {
  documents: { id?: string; draft: AssemblyDraft; baseline?: string }[];
  activeId?: string;
  library?: PartLibrary;
}

const UNTITLED = 'untitled_assembly';

/** `name`, `name_2`, `name_3` … — the same rule assembly node ids use. */
export function uniqueAssemblyId(taken: Iterable<string>, desired: string): string {
  const base = desired.trim() || UNTITLED;
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let index = 2; ; index += 1) {
    const candidate = `${base}_${index}`;
    if (!used.has(candidate)) return candidate;
  }
}

const fingerprint = (draft: AssemblyDraft): string => serializeDefinition(toDefinition(draft));

function nextDocumentId(existing: readonly WorkspaceDocument[]): string {
  const used = new Set(existing.map((document) => document.id));
  for (let index = 1; ; index += 1) {
    const candidate = `doc_${index}`;
    if (!used.has(candidate)) return candidate;
  }
}

export class Workspace {
  private readonly items: WorkspaceDocument[];
  private currentId: string;
  private readonly templateLibrary: PartLibrary;
  /**
   * Changes whenever anything a view could render changes: any draft, the
   * active document, the set of documents, or a baseline (dirty marker).
   *
   * Monotonic on purpose. A cache keyed on it can only be wrong by being
   * stale for one revision, never by colliding with an older state.
   */
  private stamp = 0;

  constructor(init: WorkspaceInit) {
    if (init.documents.length === 0) {
      throw new TypeError('A workspace needs at least one document.');
    }

    this.items = init.documents.map((item, index) => {
      const draft = item.draft;
      return {
        id: item.id ?? `doc_${index + 1}`,
        draft,
        // An omitted baseline means "this draft was just created here, it is
        // the document you have". An explicit `''` means "restored, but we do
        // not know when it last left the workspace", which counts as dirty.
        baseline: item.baseline ?? fingerprint(draft),
        history: new DraftHistory(),
        revision: 0,
      };
    });

    const ids = new Set<string>();
    for (const document of this.items) {
      if (ids.has(document.id)) throw new TypeError(`Duplicate document id "${document.id}".`);
      ids.add(document.id);
    }

    const first = this.items[0];
    if (!first) throw new TypeError('A workspace needs at least one document.');
    this.currentId = init.activeId && ids.has(init.activeId) ? init.activeId : first.id;
    this.templateLibrary = init.library ?? new PartLibrary();
  }

  /** Versioned part templates available to this workspace. */
  get library(): PartLibrary {
    return this.templateLibrary;
  }

  /** Read a persisted workspace, or `undefined` when the payload is unusable. */
  static fromJSON(value: unknown): Workspace | undefined {
    if (typeof value !== 'object' || value === null) return undefined;
    const payload = value as Partial<WorkspaceJSON>;
    if (!Array.isArray(payload.documents) || payload.documents.length === 0) return undefined;

    try {
      const documents = payload.documents.map((entry, index) => {
        if (typeof entry !== 'object' || entry === null) throw new TypeError('bad document');
        const definition = parseAssemblyDefinition(entry.draft);
        const draft = fromDefinition(definition);
        // Bindings are authoring metadata, not part of the published contract.
        // A malformed binding must not discard the whole document.
        if ('bindings' in entry && Array.isArray(entry.bindings)) {
          draft.partBindings = structuredClone(entry.bindings as PartBinding[]);
        }
        return {
          id: typeof entry.id === 'string' && entry.id.length > 0 ? entry.id : `doc_${index + 1}`,
          draft,
          // `''` on purpose when the field is missing: a restored document with
          // no recorded export is unsaved, not miraculously clean.
          baseline: typeof entry.baseline === 'string' ? entry.baseline : '',
        };
      });
      // A missing or damaged library is not fatal: old workspaces never had
      // one, and a draft stays editable even if its template links are gone.
      const library = PartLibrary.fromJSON(payload.parts) ?? new PartLibrary();
      const workspace = new Workspace({
        documents,
        library,
        ...(typeof payload.activeId === 'string' ? { activeId: payload.activeId } : {}),
      });
      // Move each pending recovery into the in-memory stack. It is read here
      // and never written back, so the step exists exactly until it is used:
      // one reload keeps the delete undone-able, a second reload does not offer
      // to undo a state that two sessions have already changed.
      for (const [index, entry] of payload.documents.entries()) {
        const document = workspace.items[index];
        if (!document || !entry.recovery) continue;
        // A damaged recovery is not a damaged document: failing to restore the
        // way back must not cost the operator the draft that survived.
        try {
          const restored = parseAssemblyDefinition(entry.recovery.draft);
          const before = fromDefinition(restored);
          if ('bindings' in entry.recovery && Array.isArray(entry.recovery.bindings)) {
            before.partBindings = structuredClone(entry.recovery.bindings as PartBinding[]);
          }
          const label = typeof entry.recovery.label === 'string' ? entry.recovery.label : 'Restore';
          const selected =
            typeof entry.recovery.selectedId === 'string' ? entry.recovery.selectedId : undefined;
          document.history.seed(label, { draft: before, ...(selected ? { selectedId: selected } : {}) });
        } catch {
          // Keep loading.
        }
      }
      return workspace;
    } catch {
      return undefined;
    }
  }

  get documents(): readonly WorkspaceDocument[] {
    return this.items;
  }

  /**
   * Monotonic change counter for derived values (`preflight`, the dirty
   * marker). Every mutating method bumps it; nothing else may.
   */
  get revision(): number {
    return this.stamp;
  }

  get activeId(): string {
    return this.currentId;
  }

  get active(): WorkspaceDocument {
    const document = this.items.find((item) => item.id === this.currentId);
    if (!document) throw new Error(`Active document "${this.currentId}" is missing.`);
    return document;
  }

  /** Distinct assembly ids, for the document switcher. */
  names(): Map<string, string> {
    return new Map(this.items.map((document) => [document.id, document.draft.assemblyId]));
  }

  /** True when the active document differs from the one last loaded or exported. */
  get dirty(): boolean {
    return this.isDirty(this.currentId);
  }

  /** Per-document marker, so the switcher can mark unsaved documents. */
  isDirty(id: string): boolean {
    const document = this.items.find((item) => item.id === id);
    if (!document) return false;
    // Serialising the whole definition per document per keystroke was the
    // reason a status-bar refresh cost as much as the edit that caused it.
    const cached = document.dirtyCache;
    if (cached && cached.revision === document.revision) return cached.dirty;
    const dirty = fingerprint(document.draft) !== document.baseline;
    document.dirtyCache = { revision: document.revision, dirty };
    return dirty;
  }

  get canUndo(): boolean {
    return this.active.history.canUndo;
  }

  get canRedo(): boolean {
    return this.active.history.canRedo;
  }

  get undoLabel(): string | undefined {
    return this.active.history.undoLabel;
  }

  get redoLabel(): string | undefined {
    return this.active.history.redoLabel;
  }

  activate(id: string): void {
    if (!this.items.some((document) => document.id === id)) {
      throw new Error(`Unknown document: ${id}`);
    }
    if (id === this.currentId) return;
    this.currentId = id;
    this.stamp += 1;
  }

  /**
   * Add a document and make it active. The name is made unique, because two
   * documents with the same assembly id are indistinguishable in the switcher
   * and ambiguous in a published file.
   */
  create(init: { assemblyId?: string; draft?: AssemblyDraft } = {}): WorkspaceDocument {
    const draft =
      init.draft ??
      createDraft({ assemblyId: uniqueAssemblyId(this.takenNames(), init.assemblyId ?? UNTITLED) });

    const document: WorkspaceDocument = {
      id: nextDocumentId(this.items),
      draft,
      baseline: '',
      history: new DraftHistory(),
      revision: 0,
    };
    // A hand-supplied draft still gets a unique name; the caller asked for a
    // document, not for a naming collision.
    document.draft.assemblyId = uniqueAssemblyId(this.takenNames(), document.draft.assemblyId);
    document.baseline = fingerprint(document.draft);

    this.items.push(document);
    this.currentId = document.id;
    this.stamp += 1;
    return document;
  }

  /** Open a definition as its own document, without touching the others. */
  createFromDefinition(definition: AssemblyDefinition): WorkspaceDocument {
    const draft = fromDefinition(definition);
    draft.assemblyId = uniqueAssemblyId(this.takenNames(), draft.assemblyId);
    return this.create({ draft });
  }

  /**
   * Remove a document. Removing the last one leaves a fresh empty draft behind
   * so every view can keep assuming there is something to show.
   */
  remove(id: string): void {
    const index = this.items.findIndex((document) => document.id === id);
    if (index < 0) throw new Error(`Unknown document: ${id}`);

    this.items.splice(index, 1);
    this.stamp += 1;
    if (this.items.length === 0) {
      const replacement: WorkspaceDocument = {
        id: 'doc_1',
        draft: createDraft({ assemblyId: UNTITLED }),
        baseline: '',
        history: new DraftHistory(),
        revision: 0,
      };
      replacement.baseline = fingerprint(replacement.draft);
      this.items.push(replacement);
      this.currentId = replacement.id;
      return;
    }

    if (this.currentId === id) {
      // Prefer the neighbour that took its place, else the one before it.
      const next = this.items[Math.min(index, this.items.length - 1)] ?? this.items[0];
      if (next) this.currentId = next.id;
    }
  }

  /**
   * Mutate the active draft and remember how to undo it.
   *
   * Nothing is recorded when the definition is unchanged: tabbing through an
   * inspector fires `change` on every field, and three undo steps that restore
   * three identical drafts make undo look broken.
   *
   * `recoverable` marks the edits whose loss an operator cannot rebuild by hand
   * — clearing the tree, removing a batch. Their replaced state is also written
   * to the mirror as `recovery`, so a reload does not silently revoke the undo
   * the confirmation promised. Any *other* recorded edit clears it: once the
   * operator keeps working, the promise belongs to the live session's stack, and
   * a stale recovery step would later undo more than the click that made it.
   */
  edit(label: string, mutator: (draft: AssemblyDraft) => void, options: { recoverable?: boolean } = {}): void {
    const document = this.active;
    const before = structuredClone(document.draft);
    const beforePrint = fingerprint(document.draft);
    // Captured before the mutator runs: undoing a delete must hand the part
    // back selected, and by then the live selection has already been cleared.
    const beforeSelection = document.selectedId;

    mutator(document.draft);

    // A mutator may delete the selected node; a selection pointing at nothing
    // is what makes an inspector render a stale record.
    if (document.selectedId && !document.draft.nodes.some((node) => node.id === document.selectedId)) {
      document.selectedId = undefined;
    }

    if (fingerprint(document.draft) !== beforePrint) {
      // `before` was cloned before the mutator ran and is never touched again.
      // Hand that copy to the history instead of cloning it a second time;
      // only a recoverable edit needs a second copy, for the separate mirror
      // entry that survives a reload.
      document.history.recordOwned(label, { draft: before, selectedId: beforeSelection });
      document.recovery = options.recoverable
        ? {
            label,
            // Detached from the history's copy: undo makes that one the live
            // draft, and the mirror must keep its own untouched way back.
            draft: structuredClone(before),
            ...(beforeSelection ? { selectedId: beforeSelection } : {}),
          }
        : undefined;
      this.bump(document);
    }
  }

  /** One place that invalidates derived values for a document. */
  private bump(document: WorkspaceDocument): void {
    document.revision += 1;
    document.dirtyCache = undefined;
    this.stamp += 1;
  }

  select(nodeId: string | undefined): void {
    this.active.selectedId = nodeId;
  }

  /** Rename the active document, keeping assembly ids unique. */
  setMeta(patch: { assemblyId?: string; version?: string }): void {
    if (patch.assemblyId === undefined && patch.version === undefined) return;
    const uniqueName =
      patch.assemblyId === undefined
        ? undefined
        : uniqueAssemblyId(this.takenNames(this.active.id), patch.assemblyId);

    this.edit(patch.assemblyId === undefined ? 'Set version' : 'Rename document', (draft) => {
      if (uniqueName !== undefined) draft.assemblyId = uniqueName;
      if (patch.version !== undefined) draft.version = patch.version.trim() || draft.version;
    });
  }

  markExported(): void {
    this.active.baseline = fingerprint(this.active.draft);
    // The draft did not change, but its dirty marker did.
    this.active.dirtyCache = undefined;
    this.stamp += 1;
  }

  /**
   * Replace the active draft wholesale, without history. Only the first-run
   * seed uses it: "undo the document you started with" is not a useful offer,
   * and the workspace is empty at that point anyway.
   */
  resetActive(definition: AssemblyDefinition): void {
    const document = this.active;
    const draft = fromDefinition(definition);
    draft.assemblyId = uniqueAssemblyId(this.takenNames(document.id), draft.assemblyId);
    document.draft = draft;
    document.selectedId = draft.nodes[0]?.id;
    document.baseline = fingerprint(draft);
    // The whole document was replaced; a pending way back to the previous one
    // would restore nodes nobody in this session ever saw.
    document.recovery = undefined;
    this.bump(document);
  }

  /** Label of the edit that was undone, or `undefined` at the start. */
  undo(): string | undefined {
    return this.step('undo');
  }

  redo(): string | undefined {
    return this.step('redo');
  }

  private step(direction: 'undo' | 'redo'): string | undefined {
    const document = this.active;
    const current = { draft: document.draft, selectedId: document.selectedId };
    const entry = document.history[direction](current);
    if (!entry) return undefined;

    document.draft = entry.draft;
    document.selectedId =
      entry.selectedId && entry.draft.nodes.some((node) => node.id === entry.selectedId)
        ? entry.selectedId
        : undefined;
    // Once the stack has moved, the pending reload step no longer describes
    // the next thing undo would do. Keeping it would offer, after a reload, to
    // restore a state this session has already walked away from.
    document.recovery = undefined;
    this.bump(document);
    return entry.label;
  }

  toJSON(): WorkspaceJSON {
    return {
      schemaVersion: 1,
      activeId: this.currentId,
      ...(this.templateLibrary.size > 0 ? { parts: this.templateLibrary.toJSON() } : {}),
      documents: this.items.map((document) => ({
        id: document.id,
        baseline: document.baseline,
        draft: toDefinition(document.draft),
        ...(document.draft.partBindings?.length
          ? { bindings: structuredClone(document.draft.partBindings) }
          : {}),
        // Written as a definition for the same reason the draft is: the mirror
        // only ever stores contract-shaped JSON, so the way back in is the one
        // parser the document itself already trusts.
        ...(document.recovery
          ? {
              recovery: {
                label: document.recovery.label,
                draft: toDefinition(document.recovery.draft),
                ...(document.recovery.selectedId
                  ? { selectedId: document.recovery.selectedId }
                  : {}),
              },
            }
          : {}),
      })),
    };
  }

  private takenNames(excludeId?: string): Set<string> {
    return new Set(
      this.items
        .filter((document) => document.id !== excludeId)
        .map((document) => document.draft.assemblyId),
    );
  }
}
