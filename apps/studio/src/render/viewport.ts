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
import { poseJointWithConstraint, type PressurePosition, type PressureSample } from '@twinkit/core';
import type { DraftNode } from '@twinkit/authoring';
import type { Constraint, Vec3 } from '@twinkit/protocol';
import {
  PRESSURE_GRID_DEFAULT,
  PressureExecutor,
  pressureColor,
  pressureGrid,
  pressureRange,
  Stage,
  type Backend,
  type OverlayView,
  type RailPressureTarget,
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

/** What the tool rail reads back from a pressure preview. */
export interface PressureViewportState {
  active: boolean;
  status: string;
  resolution: number;
}

export class StudioViewport extends Stage {
  private readonly measureLayer: SVGSVGElement;
  private readonly measureLine: SVGLineElement;
  private readonly measureDots: [SVGCircleElement, SVGCircleElement];
  private readonly measureLabel: HTMLDivElement;
  private measure: MeasureOverlay | undefined;
  /** The draft the scene was built from, for posing animated nodes. */
  private draftById = new Map<string, DraftNode>();

  private readonly pressureLayer: HTMLCanvasElement;
  private readonly pressureHud: HTMLDivElement;
  private readonly pressureHudSwatch: HTMLSpanElement;
  private readonly pressureHudText: HTMLSpanElement;
  private readonly pressureHudHide: HTMLButtonElement;
  private pressureClearNotice?: number;
  private pressureNoticeUntil = 0;
  private executor?: PressureExecutor;
  private pressurePoints: readonly PressurePosition[] = [];
  private pressureValues: Float32Array = new Float32Array();
  private pressureBounds: [number, number] = [0, 1];
  private pressureResolution = PRESSURE_GRID_DEFAULT;
  private pressureOpacity = 0.65;
  private pressureBusy = false;
  private pressureSummary = 'No field';
  private pressureBackend = '—';
  private pressureStateValue: PressureViewportState = { active: false, status: 'No field', resolution: PRESSURE_GRID_DEFAULT };
  private pressureRun = 0;
  private readonly pressureController: RailPressureTarget;
  /** Set by the rail so a computed field also updates its button and status text. */
  onPressureChange?: () => void;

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
    this.pressureLayer = document.createElement('canvas');
    this.pressureLayer.className = 'pressure-layer';
    this.pressureLayer.hidden = true;
    this.pressureHudSwatch = el('span', { class: 'pressure-hud-swatch' });
    this.pressureHudText = el('span', { class: 'pressure-hud-text' });
    this.pressureHudHide = el('button', { class: 'pressure-hud-hide', type: 'button', text: 'Hide field' });
    this.pressureHudHide.title = 'Hide the pressure overlay; click Field or press P to show it again';
    this.pressureHudHide.addEventListener('click', () => this.setPressureActive(false));
    this.pressureHud = el('div', { class: 'pressure-hud', hidden: true }, this.pressureHudSwatch, this.pressureHudText, this.pressureHudHide);
    host.append(this.pressureLayer, this.measureLayer, this.measureLabel, this.pressureHud);
    const self = this;
    this.pressureController = {
      get active() { return self.pressureStateValue.active; },
      get hasField() { return self.pressureValues.length > 0; },
      get busy() { return self.pressureBusy; },
      get status() { return self.pressureStateValue.status; },
      get resolution() { return self.pressureResolution; },
      get opacity() { return self.pressureOpacity; },
      get range() { return self.pressureValues.length ? self.pressureBounds : undefined; },
      setActive: (active) => self.setPressureActive(active),
      setResolution: (resolution) => self.setPressureResolution(resolution),
      setOpacity: (opacity) => self.setPressureOpacity(opacity),
      compute: (samples) => self.computePressure(samples),
      clear: () => self.clearPressure(),
      template: () => self.pressureTemplate(),
    };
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

  get pressure(): RailPressureTarget {
    return this.pressureController;
  }

  setPressureActive(active: boolean): void {
    if (active && !this.pressureValues.length) {
      this.setPressureStatus('No field — paste samples and Compute');
      return;
    }
    this.pressureStateValue = {
      ...this.pressureStateValue,
      active,
      status: active ? this.pressureSummary : 'Field hidden · P to show',
    };
    this.updatePressureLayer();
    this.onPressureChange?.();
  }

  setPressureOpacity(opacity: number): void {
    this.pressureOpacity = Math.max(0.15, Math.min(0.9, opacity));
    this.updatePressureLayer();
  }

  setPressureResolution(resolution: number): void {
    this.pressureResolution = Math.max(8, Math.min(32, Math.round(resolution)));
    this.pressureStateValue = {
      ...this.pressureStateValue,
      resolution: this.pressureResolution,
      status: this.pressureValues.length ? 'Resolution changed — recompute' : this.pressureStateValue.status,
    };
    this.onPressureChange?.();
  }

  /** A usable starting point derived from the assembled scene, not a fake sensor. */
  pressureTemplate(): string {
    const box = this.bounds ?? this.visibleBounds();
    if (!box) {
      return JSON.stringify([{ position: [0, 0, 0], pressure: 100 }], null, 2);
    }
    const [minX, minY, minZ] = box.min;
    const [maxX, maxY, maxZ] = box.max;
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    const cz = (minZ + maxZ) / 2;
    const round = (value: number): number => Number(value.toFixed(3));
    return JSON.stringify(
      [
        { position: [round(minX), round(cy), round(cz)], pressure: 100 },
        { position: [round(maxX), round(cy), round(cz)], pressure: 240 },
        { position: [round(cx), round(minY), round(cz)], pressure: 380 },
        { position: [round(cx), round(maxY), round(cz)], pressure: 520 },
      ],
      null,
      2,
    );
  }

  async computePressure(samples: readonly PressureSample[]): Promise<void> {
    const run = ++this.pressureRun;
    window.clearTimeout(this.pressureClearNotice);
    this.pressureNoticeUntil = 0;
    this.pressureBusy = true;
    this.setPressureStatus(`Computing ${samples.length} samples…`);
    this.updatePressureLayer();
    try {
      if (!samples.length) throw new Error('至少需要一个压力样本');
      const box = this.visibleBounds();
      if (!box) throw new Error('当前视口没有可见零件');
      const points = pressureGrid(box, this.pressureResolution);
      const executor = (this.executor ??= await PressureExecutor.create());
      const result = await executor.compute(samples, points, { chunkSize: 128, yieldEveryMs: 8 });
      if (run !== this.pressureRun) return;
      this.pressurePoints = points;
      this.pressureValues = result.values;
      this.pressureBounds = pressureRange(samples.map((sample) => sample.pressure));
      this.pressureBackend = result.backend === 'webgpu' ? 'WebGPU' : 'CPU fallback';
      this.pressureSummary = `${this.pressureBackend} · ${points.length} pts`;
      this.pressureStateValue = { active: true, status: this.pressureSummary, resolution: this.pressureResolution };
    } catch (error) {
      if (run !== this.pressureRun) return;
      this.setPressureStatus(`Failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (run === this.pressureRun) {
        this.pressureBusy = false;
        this.updatePressureLayer();
        this.onPressureChange?.();
      }
    }
  }

  clearPressure(): void {
    this.pressureRun++;
    window.clearTimeout(this.pressureClearNotice);
    this.pressureBusy = false;
    this.pressurePoints = [];
    this.pressureValues = new Float32Array();
    this.pressureSummary = 'No field';
    this.pressureBackend = '—';
    this.pressureStateValue = { active: false, status: 'Field cleared — paste samples or click Field', resolution: this.pressureResolution };
    this.updatePressureLayer();
    this.pressureNoticeUntil = performance.now() + 2200;
    this.pressureHudText.textContent = 'Field cleared — paste samples or click Field';
    this.pressureHudSwatch.hidden = true;
    this.pressureHudHide.hidden = true;
    this.pressureHud.hidden = false;
    this.pressureClearNotice = window.setTimeout(() => {
      if (!this.pressureValues.length) { this.pressureNoticeUntil = 0; this.pressureHud.hidden = true; }
    }, 2200);
    this.onPressureChange?.();
  }

  override destroy(): void {
    void this.executor?.destroy();
    this.executor = undefined;
    super.destroy();
  }

  protected override afterRender(): void {
    // Cheap: two projections and four attributes. Keeps the line glued while
    // the camera moves and while an edit rebuilds the scene.
    this.updateMeasure();
    this.updatePressureLayer();
  }

  private setPressureStatus(status: string): void {
    this.pressureStateValue = { ...this.pressureStateValue, status };
    this.onPressureChange?.();
  }

  private hideMeasure(): void {
    this.measureLayer.style.display = 'none';
    this.measureLabel.hidden = true;
  }

  /** Project the IDW grid into a 2D canvas; explode hides it like the measure line. */
  private updatePressureLayer(): void {
    const view: OverlayView | undefined =
      this.pressureStateValue.active && !this.pressureBusy && this.pressureValues.length > 0 && this.explode === 0
        ? this.overlayView()
        : undefined;
    if (!view || !this.pressurePoints.length) {
      this.pressureLayer.hidden = true;
      if (this.pressureNoticeUntil > performance.now() && !this.pressureValues.length) {
        this.pressureHudSwatch.hidden = true;
        this.pressureHudHide.hidden = true;
        this.pressureHud.hidden = false;
      } else {
        this.pressureHud.hidden = true;
      }
      return;
    }
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const pixelWidth = Math.max(1, Math.round(view.width * ratio));
    const pixelHeight = Math.max(1, Math.round(view.height * ratio));
    if (this.pressureLayer.width !== pixelWidth || this.pressureLayer.height !== pixelHeight) {
      this.pressureLayer.width = pixelWidth;
      this.pressureLayer.height = pixelHeight;
      this.pressureLayer.style.width = `${view.width}px`;
      this.pressureLayer.style.height = `${view.height}px`;
    }
    const context = this.pressureLayer.getContext('2d');
    if (!context) return;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, view.width, view.height);
    const [min, max] = this.pressureBounds;
    const count = this.pressurePoints.length;
    const dense = count > 10000;
    // Draw a readable subset of a dense grid; the computed values stay complete.
    const stride = count > 20000 ? 8 : dense ? 4 : count > 4000 ? 2 : 1;
    const radius = dense ? 1.3 : count > 4000 ? 1.9 : 2.4;
    context.globalAlpha = this.pressureOpacity;
    for (let i = 0; i < count; i += stride) {
      const point = this.pressurePoints[i]!;
      const projected = this.project(view, [point[0], point[1], point[2]]);
      if (!projected || projected.x < -4 || projected.y < -4 || projected.x > view.width + 4 || projected.y > view.height + 4) continue;
      context.fillStyle = pressureColor(this.pressureValues[i] ?? 0, min, max);
      context.beginPath();
      context.arc(projected.x, projected.y, radius, 0, Math.PI * 2);
      context.fill();
    }
    context.globalAlpha = 1;
    this.pressureLayer.hidden = false;
    this.pressureHudText.textContent = `${min.toFixed(1)} – ${max.toFixed(1)} Pa · ${count} pts · ${this.pressureBackend}`;
    this.pressureHudSwatch.hidden = false;
    this.pressureHudHide.hidden = false;
    this.pressureHud.hidden = false;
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
