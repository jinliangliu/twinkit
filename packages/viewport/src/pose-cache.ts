/**
 * Cached world poses and boxes for a mounted assembly.
 *
 * The stage needs three derived things constantly and they all depend on the
 * same small input — the per-node local matrix and the parent chain:
 *
 * - a node's **world matrix**, for the outline and the ground,
 * - a node's **world box**, for picking, framing and the selection locator,
 * - the **union box of a subtree**, so a ray that misses a module need not be
 *   tested against the four hundred parts inside it.
 *
 * Composing those from scratch per call is what made a pick on pointermove cost
 * `nodes × ancestors` matrix multiplies plus an eight-corner transform per
 * node. They are cached here and dropped whenever a pose moves. Drafts are
 * mutated in place, so there is no object identity to watch: the only reliable
 * signal is an explicit `invalidate()`, and `changes` is the epoch a caller can
 * key its own caches on.
 *
 * DOM-, GPU- and luma-free on purpose: this is arithmetic over matrices, and it
 * is tested as such.
 */
import { Matrix4 } from '@math.gl/core';

import { transformBox, type WorldBox } from './picking.js';

/** Everything the cache reads. Implemented by the stage over its own maps. */
export interface PoseSource {
  /** Current local matrix of a node (authored pose plus any explosion). */
  local(nodeId: string): Matrix4 | undefined;
  parent(nodeId: string): string | undefined;
  /** Local-space bounds of the geometry this node owns, without descendants. */
  bounds(nodeId: string): WorldBox | undefined;
}

export class PoseCache {
  private epoch = 0;
  private readonly matrices = new Map<string, Matrix4>();
  private readonly boxes = new Map<string, WorldBox>();
  private readonly unions = new Map<string, WorldBox>();
  private childrenOf = new Map<string, string[]>();
  private rootIds: string[] = [];

  /** Monotonic; bump on every invalidation. Callers may key caches on it. */
  get changes(): number {
    return this.epoch;
  }

  /** Number of entries held, for tests and diagnostics. */
  get size(): number {
    return this.boxes.size;
  }

  /**
   * The node set or its hierarchy changed: rebuild the child index and drop
   * every derived value. Called from the stage's `build()`.
   */
  reset(source: PoseSource, ids: Iterable<string>): void {
    const all = [...ids];
    const children = new Map<string, string[]>();
    const roots: string[] = [];
    for (const id of all) {
      const parent = source.parent(id);
      // A parent without a wrapper — its asset failed to resolve, or the draft
      // points at something unmounted — must not hide the child from picking.
      if (parent === undefined || !source.local(parent)) {
        roots.push(id);
        continue;
      }
      const siblings = children.get(parent);
      if (siblings) siblings.push(id);
      else children.set(parent, [id]);
    }

    // Anything unreachable from a root would silently stop being selectable,
    // and a malformed parent cycle produces exactly that. Promote the strays
    // to roots instead of trusting the shape of the input.
    const reachable = new Set<string>();
    const walk = (id: string): void => {
      if (reachable.has(id)) return;
      reachable.add(id);
      for (const child of children.get(id) ?? []) walk(child);
    };
    for (const root of roots) walk(root);
    for (const id of all) {
      if (reachable.has(id)) continue;
      roots.push(id);
      walk(id);
    }

    this.childrenOf = children;
    this.rootIds = roots;
    this.invalidate();
  }

  /** A pose moved. Keeps the hierarchy, drops every derived matrix and box. */
  invalidate(): void {
    this.matrices.clear();
    this.boxes.clear();
    this.unions.clear();
    this.epoch += 1;
  }

  roots(): readonly string[] {
    return this.rootIds;
  }

  children(nodeId: string): readonly string[] {
    return this.childrenOf.get(nodeId) ?? EMPTY;
  }

  /** World matrix of a node, or `undefined` when it is not in the tree. */
  worldMatrix(nodeId: string, source: PoseSource): Matrix4 | undefined {
    const cached = this.matrices.get(nodeId);
    if (cached) return cached;
    return this.compose(nodeId, source, new Set());
  }

  /** World-space box of one node's own geometry. */
  worldBox(nodeId: string, source: PoseSource): WorldBox | undefined {
    const cached = this.boxes.get(nodeId);
    if (cached) return cached;
    const local = source.bounds(nodeId);
    const matrix = this.worldMatrix(nodeId, source);
    if (!local || !matrix) return undefined;
    const box = transformBox(matrix, local);
    this.boxes.set(nodeId, box);
    return box;
  }

  /**
   * Union of this node's box and every descendant's.
   *
   * A superset by construction, which is the whole point: a miss on it is
   * proof that no part below it can be hit, so `pick` can skip the subtree
   * without changing which part wins.
   */
  hierarchyBox(nodeId: string, source: PoseSource): WorldBox | undefined {
    return this.unionOf(nodeId, source, new Set());
  }

  private unionOf(nodeId: string, source: PoseSource, seen: Set<string>): WorldBox | undefined {
    const cached = this.unions.get(nodeId);
    if (cached) return cached;
    // A malformed draft could make the parent chain a cycle; a union is not
    // worth hanging the render loop over.
    if (seen.has(nodeId)) return undefined;
    seen.add(nodeId);

    let min: [number, number, number] | undefined;
    let max: [number, number, number] | undefined;
    const include = (box: WorldBox | undefined): void => {
      if (!box) return;
      if (!min || !max) {
        min = [...box.min] as [number, number, number];
        max = [...box.max] as [number, number, number];
        return;
      }
      min = [Math.min(min[0], box.min[0]), Math.min(min[1], box.min[1]), Math.min(min[2], box.min[2])];
      max = [Math.max(max[0], box.max[0]), Math.max(max[1], box.max[1]), Math.max(max[2], box.max[2])];
    };

    include(this.worldBox(nodeId, source));
    for (const child of this.children(nodeId)) include(this.unionOf(child, source, seen));

    if (!min || !max) return undefined;
    const box: WorldBox = { min, max };
    this.unions.set(nodeId, box);
    return box;
  }

  /** Compose a world matrix from the parent chain, memoising the ancestors. */
  private compose(nodeId: string, source: PoseSource, seen: Set<string>): Matrix4 | undefined {
    const cached = this.matrices.get(nodeId);
    if (cached) return cached;
    if (seen.has(nodeId)) return undefined;
    const local = source.local(nodeId);
    if (!local) return undefined;
    seen.add(nodeId);

    const parent = source.parent(nodeId);
    const parentMatrix = parent === undefined ? undefined : this.compose(parent, source, seen);
    const matrix = parentMatrix ? new Matrix4(parentMatrix).multiplyRight(local) : new Matrix4(local);
    this.matrices.set(nodeId, matrix);
    return matrix;
  }
}

const EMPTY: readonly string[] = [];
