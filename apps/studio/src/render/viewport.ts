/**
 * Studio viewport.
 *
 * One device, one scene graph, rebuilt on every structural edit. The graph is
 * assembled from the *draft*, not from the GLB's own hierarchy: an operator can
 * reparent a part in Studio, and the renderer must follow the draft or it would
 * disagree with the document it is helping to write.
 *
 * Everything a viewport has in common with the viewer — the device, the orbit
 * camera, picking, the section plane, the explosion, the floor and the lights —
 * is `@twinkit/viewport`'s `Stage`. What is left here is the Studio half:
 * posing draft nodes (including a joint the operator is previewing) and the
 * measurement overlay.
 */
import type { Device } from '@luma.gl/core';
import { poseJointWithConstraint } from '@twinkit/core';
import type { DraftNode } from '@twinkit/authoring';
import type { Constraint, Vec3 } from '@twinkit/protocol';
import {
  Stage,
  type Backend,
  type OverlayView,
  type StageNode,
  type ViewportAsset,
} from '@twinkit/viewport';

import { el } from '../ui/dom';

export type { SectionState, StandardView } from '@twinkit/viewport';

/** What the measurement overlay draws, in world space. */
export interface MeasureOverlay {
  from: Vec3;
  to: Vec3;
  /** Already formatted by the caller: millimetres, metres, whatever it chose. */
  label: string;
}

export class StudioViewport extends Stage {
  private readonly measureLayer: SVGSVGElement;
  private readonly measureLine: SVGLineElement;
  private readonly measureDots: [SVGCircleElement, SVGCircleElement];
  private readonly measureLabel: HTMLDivElement;
  private measure: MeasureOverlay | undefined;
  /** The draft the scene was built from, for posing animated nodes. */
  private draftById = new Map<string, DraftNode>();

  private constructor(host: HTMLDivElement, device: Device, backend: Backend) {
    super(host, device, backend, { label: 'Assembly viewport. Drag to orbit, scroll to zoom.' });

    const svg = 'http://www.w3.org/2000/svg';
    this.measureLayer = document.createElementNS(svg, 'svg') as SVGSVGElement;
    this.measureLayer.setAttribute('class', 'measure-layer');
    this.measureLayer.setAttribute('preserveAspectRatio', 'none');
    this.measureLine = document.createElementNS(svg, 'line') as SVGLineElement;
    this.measureLine.setAttribute('class', 'measure-line');
    this.measureDots = [0, 1].map(() => {
      const dot = document.createElementNS(svg, 'circle') as SVGCircleElement;
      dot.setAttribute('class', 'measure-dot');
      dot.setAttribute('r', '4.5');
      return dot;
    }) as [SVGCircleElement, SVGCircleElement];
    this.measureLayer.append(this.measureLine, ...this.measureDots);

    this.measureLabel = el('div', { class: 'measure-label' });
    host.append(this.measureLayer, this.measureLabel);
    this.hideMeasure();
  }

  static create(container: HTMLElement): Promise<StudioViewport> {
    return this.mount(container, {}, (host, device, backend) => new StudioViewport(host, device, backend));
  }

  override async loadAssets(assets: readonly ViewportAsset[]): Promise<string[]> {
    const failures = await super.loadAssets(assets, { dracoBase: import.meta.env.BASE_URL });
    // An empty draft still shows the parts it could use.
    this.frameAssets();
    return failures;
  }

  /**
   * Rebuild the scene graph from the draft. Cheap enough to run per edit.
   *
   * `previews` holds a joint value per node that the operator is dragging: the
   * part is posed at that value, from exactly where the designer placed it.
   */
  setScene(nodes: readonly DraftNode[], previews: Record<string, number> = {}): void {
    this.draftById = new Map(nodes.map((node) => [node.id, node]));
    this.setNodes(
      nodes.map(
        (node): StageNode => ({
          id: node.id,
          assetId: node.assetId,
          assetNodeId: node.assetNodeId,
          parentId: node.parentId,
          position: node.position,
          rotation: node.rotation,
          localMatrix: posedMatrix(node, previews[node.id] ?? 0),
        }),
      ),
    );
  }

  /**
   * Pose the nodes a motion clip drives, without rebuilding the scene.
   *
   * Playback runs at frame rate, so it must not pay for `setScene`: the graph
   * is rebuilt on edits, and a rebuild per animation frame would also drop the
   * GPU silhouette the selection borrows. Only the named nodes move, which is
   * exactly the set the clip animates.
   */
  setPoses(values: Record<string, number>): void {
    for (const [nodeId, value] of Object.entries(values)) {
      const node = this.draftById.get(nodeId);
      if (node) this.setNodeMatrix(nodeId, posedMatrix(node, value));
    }
  }

  /** Draw (or clear) the anchor measurement line. */
  setMeasure(measure: MeasureOverlay | undefined): void {
    this.measure = measure;
    this.updateMeasure();
  }

  protected override afterRender(): void {
    // Cheap: two projections and four attributes. Keeps the line glued while
    // the camera moves and while an edit rebuilds the scene.
    this.updateMeasure();
  }

  private hideMeasure(): void {
    this.measureLayer.style.display = 'none';
    this.measureLabel.hidden = true;
  }

  /** Project the two endpoints and lay the line over the canvas. */
  private updateMeasure(): void {
    const measure = this.measure;
    // The anchors are authored positions; during an explosion the parts are
    // somewhere else, so a line between the assembled points would be a lie.
    const view: OverlayView | undefined =
      measure && this.explode === 0 ? this.overlayView() : undefined;
    const a = measure && view ? this.project(view, measure.from) : undefined;
    const b = measure && view ? this.project(view, measure.to) : undefined;
    // An endpoint behind the camera: a line to it would be a mirror image.
    if (!measure || !view || !a || !b) {
      this.hideMeasure();
      return;
    }

    this.measureLayer.style.display = '';
    this.measureLayer.setAttribute('viewBox', `0 0 ${view.width} ${view.height}`);
    this.measureLayer.setAttribute('width', String(view.width));
    this.measureLayer.setAttribute('height', String(view.height));

    this.measureLine.setAttribute('x1', String(a.x));
    this.measureLine.setAttribute('y1', String(a.y));
    this.measureLine.setAttribute('x2', String(b.x));
    this.measureLine.setAttribute('y2', String(b.y));
    this.measureDots[0].setAttribute('cx', String(a.x));
    this.measureDots[0].setAttribute('cy', String(a.y));
    this.measureDots[1].setAttribute('cx', String(b.x));
    this.measureDots[1].setAttribute('cy', String(b.y));

    this.measureLabel.hidden = false;
    this.measureLabel.textContent = measure.label;
    this.measureLabel.style.left = `${(a.x + b.x) / 2}px`;
    this.measureLabel.style.top = `${(a.y + b.y) / 2}px`;
  }
}

/**
 * The local matrix of a draft node, at a joint value.
 *
 * The draft is the authored placement: previewing a prismatic joint must slide
 * the part, not rotate it, from exactly where the designer put it.
 */
function posedMatrix(node: DraftNode, value: number): number[] {
  const constraints: Constraint[] =
    node.constraint === 'fixed'
      ? [{ type: 'fixed', axis: node.axis }]
      : [
          {
            type: node.constraint,
            axis: node.axis,
            ...(node.pivot ? { pivot: [...node.pivot] as Vec3 } : {}),
            ...(node.limits ? { limits: [...node.limits] as [number, number] } : {}),
          },
        ];

  const pose = poseJointWithConstraint(
    { position: node.position, rotation: node.rotation, jointValue: 0, constraints },
    { position: node.position, rotation: node.rotation },
    constraints[0]!,
    value,
  );
  return pose.localMatrix;
}
