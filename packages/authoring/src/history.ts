/**
 * Undo/redo for the draft.
 *
 * A snapshot stack, not a command log. The draft is a small plain object and
 * every editor action already replaces whole state; a command object per action
 * would need a hand-written inverse that can silently disagree with the model
 * after the next field is added. Snapshots cannot drift for the reason that a
 * copy is a copy.
 *
 * The trade-off is memory, which is bounded by `limit` and by the fact that a
 * draft is a few hundred nodes of numbers — the expensive things (GLBs, GPU
 * buffers) live outside it and are never copied.
 *
 * Selection travels with the snapshot: undoing a delete should hand the part
 * back selected, and redoing it should not leave the inspector pointing at a
 * node that no longer exists. The store decides which selection to keep; this
 * module only reports what was current on both sides.
 */
import type { AssemblyDraft } from './draft.js';

export interface DraftSnapshot {
  draft: AssemblyDraft;
  selectedId?: string;
}

export interface HistoryEntry extends DraftSnapshot {
  /** What the edit did, e.g. "Remove valve_body_01". Shown on the undo control. */
  label: string;
}

export interface HistoryOptions {
  /** Maximum undo steps kept. Defaults to 100. */
  limit?: number;
}

const DEFAULT_LIMIT = 100;

function snapshotOf(value: DraftSnapshot): DraftSnapshot {
  return {
    draft: structuredClone(value.draft),
    ...(value.selectedId === undefined ? {} : { selectedId: value.selectedId }),
  };
}

export class DraftHistory {
  private readonly limit: number;
  /** States before each edit, oldest first. */
  private past: HistoryEntry[] = [];
  /** States returned by undo, newest last, so redo can walk forward. */
  private future: HistoryEntry[] = [];

  constructor(options: HistoryOptions = {}) {
    const limit = options.limit ?? DEFAULT_LIMIT;
    if (!Number.isInteger(limit) || limit < 1) {
      throw new TypeError(`History limit must be a positive integer, received ${limit}.`);
    }
    this.limit = limit;
  }

  get canUndo(): boolean {
    return this.past.length > 0;
  }

  get canRedo(): boolean {
    return this.future.length > 0;
  }

  /** Label of the edit that undo would reverse. */
  get undoLabel(): string | undefined {
    return this.past.at(-1)?.label;
  }

  /** Label of the edit that redo would replay. */
  get redoLabel(): string | undefined {
    return this.future.at(-1)?.label;
  }

  get depth(): { past: number; future: number } {
    return { past: this.past.length, future: this.future.length };
  }

  /**
   * Install one entry as the oldest undo step.
   *
   * Used when a workspace is restored from disk with the state a destructive
   * edit replaced: the reloaded session must be able to undo that edit, and it
   * can only do so if the entry sits *under* everything the session records
   * next. Refuses to run on a non-empty stack, because an entry inserted above
   * existing steps would restore a state that never preceded them.
   */
  seed(label: string, snapshot: DraftSnapshot): boolean {
    if (this.past.length > 0) return false;
    this.past.push({ label, ...snapshotOf(snapshot) });
    this.future.length = 0;
    return true;
  }

  /**
   * Remember `before` as the state an edit is about to change.
   *
   * Call this *before* mutating. Recording after the fact would need the caller
   * to keep the previous state around anyway, and a caller that forgets yields
   * an undo that restores the state it just produced.
   */
  record(label: string, before: DraftSnapshot): void {
    this.past.push({ label, ...snapshotOf(before) });
    if (this.past.length > this.limit) this.past.shift();
    // A new edit forks history: the redo branch described a future that no
    // longer follows from the present.
    this.future.length = 0;
  }

  /**
   * Record a snapshot the caller has already detached from the live draft.
   *
   * `Workspace.edit` clones the draft once before mutating it. Cloning that
   * copy again here cost ~13 ms per edit at 1000 nodes. The clone is only
   * needed because a caller might keep mutating the object after `record`;
   * passing `alreadyOwned: true` says the object will never be touched again,
   * so the history can take ownership instead of copying it.
   */
  recordOwned(label: string, before: DraftSnapshot): void {
    this.past.push({ label, draft: before.draft, ...(before.selectedId === undefined ? {} : { selectedId: before.selectedId }) });
    if (this.past.length > this.limit) this.past.shift();
    this.future.length = 0;
  }

  /** State to restore for undo, or `undefined` when there is nothing to undo. */
  undo(current: DraftSnapshot): HistoryEntry | undefined {
    const entry = this.past.pop();
    if (!entry) return undefined;
    this.future.push({ label: entry.label, ...snapshotOf(current) });
    return entry;
  }

  /** State to restore for redo, or `undefined` when there is nothing to redo. */
  redo(current: DraftSnapshot): HistoryEntry | undefined {
    const entry = this.future.pop();
    if (!entry) return undefined;
    this.past.push({ label: entry.label, ...snapshotOf(current) });
    return entry;
  }
}
