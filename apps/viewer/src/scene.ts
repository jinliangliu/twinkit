/**
 * Viewer scene.
 *
 * A read-only rendering of an assembly definition: one wrapper group per node,
 * built from the document rather than the GLB's own hierarchy, exactly like
 * Studio. The difference is who owns the pose: here the twin has already
 * computed it, so the viewer applies `localMatrix` verbatim and never
 * re-derives a joint.
 *
 * The stage underneath — device, camera, picking, section, explosion, floor —
 * is shared with Studio through `@twinkit/viewport`. What is left here is what
 * only a viewer needs: hide, isolate, and the screen-space brackets that stand
 * in for a selection whose geometry could not produce a silhouette.
 */
import type { Device } from '@luma.gl/core';
import { composeLocalMatrix } from '@twinkit/core';
import type { AssemblyDefinition, Vec3 } from '@twinkit/protocol';
import {
  Stage,
  type Backend,
  type StageNode,
  type ViewportAsset,
  type WorldBox,
} from '@twinkit/viewport';

export type { SectionState, StandardView } from '@twinkit/viewport';

/** Padding around the brackets, in CSS pixels. */
const BRACKET_PADDING = 6;

export class ViewerScene extends Stage {
  private readonly overlay: HTMLDivElement;
  private isolation: string | undefined;
  private authored = new Map<string, number[]>();
  private moved = new Set<string>();

  private constructor(host: HTMLDivElement, device: Device, backend: Backend) {
    super(host, device, backend, { label: 'Assembly viewport. Drag to orbit, scroll to zoom.' });
    this.overlay = document.createElement('div');
    this.overlay.className = 'selection-box';
    this.overlay.hidden = true;
    host.append(this.overlay);
  }

  static create(container: HTMLElement): Promise<ViewerScene> {
    return this.mount(container, {}, (host, device, backend) => new ViewerScene(host, device, backend));
  }

  async prepareScene(definition: AssemblyDefinition, assets: readonly ViewportAsset[]): Promise<{ commit(): void; discard(): void }> {
    const nodes = definition.nodes.map((node): StageNode => ({
      id: node.id,
      assetId: node.assetId,
      assetNodeId: node.assetNodeId,
      parentId: node.parentId,
      position: node.transform.position,
      rotation: node.transform.rotation,
      localMatrix: composeLocalMatrix(node.transform.position, node.transform.rotation),
    }));
    const replacement = await this.prepareReplacement(nodes, assets, import.meta.env.BASE_URL);
    return {
      discard: replacement.discard,
      commit: () => {
        replacement.commit();
        this.authored = new Map(nodes.map((node) => [node.id, node.localMatrix]));
        this.moved.clear();
        this.isolation = undefined;
        this.renderSelectionBox();
        this.frameAll();
      },
    };
  }

  /**
   * Project a world point into CSS pixels of this stage's canvas, for
   * screen-space overlays that must follow the camera. `undefined` when the
   * point is behind the eye or no frame has been drawn yet.
   */
  projectPoint(point: Vec3): { x: number; y: number } | undefined {
    const view = this.overlayView();
    return view ? this.project(view, point) : undefined;
  }

  /** Apply a full pose snapshot, including a reset to authored transforms after restart. */
  applyPose(joints: readonly { nodeId: string; localMatrix?: number[] }[]): void {
    const next = new Set<string>();
    for (const joint of joints) {
      if (!joint.localMatrix) continue;
      this.setNodeMatrix(joint.nodeId, joint.localMatrix);
      next.add(joint.nodeId);
    }
    for (const id of this.moved) {
      const matrix = this.authored.get(id);
      if (!next.has(id) && matrix) this.setNodeMatrix(id, matrix);
    }
    this.moved = next;
  }

  // ------------------------------------------------------------- visibility

  /** The node everything else is hidden for, if any. */
  get isolated(): string | undefined {
    return this.isolation;
  }

  get hiddenCount(): number {
    return this.hiddenIds.size;
  }

  /** Node ids currently suppressed. Read-only view for the tree. */
  get hidden(): ReadonlySet<string> {
    return this.hiddenIds;
  }

  /** Select a node, or clear with `undefined`. An unknown id is ignored. */
  select(nodeId: string | undefined): void {
    this.setSelection(nodeId);
    this.renderSelectionBox();
  }

  /** Hide one node. The selection stays, so Show all can bring it back. */
  hide(nodeId: string): void {
    this.setNodeVisible(nodeId, false);
    this.renderSelectionBox();
  }

  showAll(): void {
    this.showEveryNode();
    this.renderSelectionBox();
  }

  /** Hide everything except `nodeId`. */
  isolate(nodeId: string): void {
    if (!this.nodeIds.includes(nodeId)) return;
    this.isolation = nodeId;
    for (const id of this.nodeIds) this.setNodeVisible(id, id === nodeId);
    this.select(nodeId);
    this.renderSelectionBox();
  }

  /** Drop an isolation. */
  clearIsolation(): void {
    if (!this.isolation) return;
    this.showAll();
  }

  /** Frame every visible part. Animated, so it reads as a camera move. */
  fit(animate = true): void {
    this.frameAll(animate);
  }

  protected override afterRender(): void {
    // Cheap enough per frame, and it keeps the brackets glued while orbiting.
    this.renderSelectionBox();
  }

  private showEveryNode(): void {
    this.isolation = undefined;
    for (const id of this.nodeIds) this.setNodeVisible(id, true);
  }

  /**
   * Screen-space selection brackets. A world-space wireframe would need its
   * own shader and a uniform per frame; projecting the box is a few
   * multiplies and stays visible when the part is behind something else.
   */
  private renderSelectionBox(): void {
    const nodeId = this.selectedId;
    // The GPU shell is the primary cue; the box is the fallback for a part
    // whose geometry could not produce one.
    const box: WorldBox | undefined =
      nodeId && !this.hasOutline ? this.worldBox(nodeId) : undefined;
    const view = box ? this.overlayView() : undefined;
    // A part the section plane removed from view must not keep its brackets:
    // an outline around empty space reads as a rendering bug.
    if (!box || !view || !this.survivesSection(box)) {
      this.overlay.hidden = true;
      return;
    }

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let corner = 0; corner < 8; corner += 1) {
      const point: Vec3 = [
        corner & 1 ? box.max[0] : box.min[0],
        corner & 2 ? box.max[1] : box.min[1],
        corner & 4 ? box.max[2] : box.min[2],
      ];
      const projected = this.project(view, point);
      // A corner behind the eye has no honest place on screen.
      if (!projected) {
        this.overlay.hidden = true;
        return;
      }
      minX = Math.min(minX, projected.x);
      minY = Math.min(minY, projected.y);
      maxX = Math.max(maxX, projected.x);
      maxY = Math.max(maxY, projected.y);
    }

    this.overlay.hidden = false;
    this.overlay.style.left = `${minX - BRACKET_PADDING}px`;
    this.overlay.style.top = `${minY - BRACKET_PADDING}px`;
    this.overlay.style.width = `${Math.max(12, maxX - minX + BRACKET_PADDING * 2)}px`;
    this.overlay.style.height = `${Math.max(12, maxY - minY + BRACKET_PADDING * 2)}px`;
  }
}
