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
import { poseJointWithConstraint, type FlowPosition, type FlowSample, type PressurePosition, type PressureSample } from '@twinkit/core';
import type { DraftNode } from '@twinkit/authoring';
import type { Constraint, Vec3 } from '@twinkit/protocol';
import {
  FLOW_GRID_MAX,
  FlowExecutor,
  flowGrid,
  flowSpeeds,
  PRESSURE_GRID_DEFAULT,
  PressureExecutor,
  pressureColor,
  pressureGrid,
  pressureRange,
  Stage,
  type Backend,
  type OverlayView,
  type PressureFieldMode,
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
  /** Persistent marker for a computed field that is hidden or not drawn. */
  private readonly pressureHiddenBadge: HTMLButtonElement;
  private readonly pressureHudSwatch: HTMLSpanElement;
  private readonly pressureHudScale: HTMLSpanElement;
  private readonly pressureHudMin: HTMLSpanElement;
  private readonly pressureHudMax: HTMLSpanElement;
  private readonly pressureHudText: HTMLSpanElement;
  private readonly pressureHudHide: HTMLButtonElement;
  private readonly pressureHudAdjust: HTMLButtonElement;
  private readonly pressureHudDensity: HTMLButtonElement;
  private lastFieldSamples: readonly PressureSample[] | readonly FlowSample[] = [];
  private pressureClearNotice?: number;
  /** Set by the workspace so the HUD can reveal the rail panel. */
  onPressureAdjust?: () => void;
  private pressureNoticeUntil = 0;
  private executor?: PressureExecutor;
  private flowExecutor?: FlowExecutor;
  private pressureMode: PressureFieldMode = 'pressure';
  private pressurePoints: readonly PressurePosition[] = [];
  private pressureValues: Float32Array = new Float32Array();
  private flowPoints: readonly FlowPosition[] = [];
  private flowValues: Float32Array = new Float32Array();
  private flowMagnitudes: Float32Array = new Float32Array();
  private pressureBounds: [number, number] = [0, 1];
  private pressureResolution = PRESSURE_GRID_DEFAULT;
  private pressureOpacity = 0.55;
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
    // The numbers belong to the two ends of the ramp, not to a sentence beside
    // it: a colour nobody can convert to pascals is decoration.
    this.pressureHudMin = el('span', { class: 'pressure-hud-tick', text: '—' });
    this.pressureHudMax = el('span', { class: 'pressure-hud-tick', text: '—' });
    this.pressureHudScale = el('span', { class: 'pressure-hud-scale' }, this.pressureHudMin, this.pressureHudSwatch, this.pressureHudMax);
    this.pressureHudText = el('span', { class: 'pressure-hud-text' });
    this.pressureHudHide = el('button', { class: 'pressure-hud-hide', type: 'button', text: 'Hide field' });
    this.pressureHudHide.title = 'Hide the overlay; click Field or press P to show it again';
    this.pressureHudHide.addEventListener('click', () => this.setPressureActive(false));
    this.pressureHudAdjust = el('button', { class: 'pressure-hud-adjust', type: 'button', text: 'Adjust' });
    this.pressureHudAdjust.title = 'Open the Field panel';
    this.pressureHudAdjust.addEventListener('click', () => this.onPressureAdjust?.());
    this.pressureHudDensity = el('button', { class: 'pressure-hud-density', type: 'button', text: 'Reduce density' });
    this.pressureHudDensity.title = 'Halve the grid resolution and recompute the current samples';
    this.pressureHudDensity.addEventListener('click', () => {
      if (this.pressureBusy || !this.lastFieldSamples.length) return;
      // Both directions, because "Reduce density" alone was a one-way door:
      // one click too many and the only way back was to close and redo it.
      const ceiling = this.pressureMode === 'flow' ? FLOW_GRID_MAX : 32;
      const next = this.pressureResolution <= 8
        ? Math.min(ceiling, this.pressureResolution * 2)
        : this.pressureResolution >= 32 ? 16 : this.pressureResolution >= 16 ? 8 : 8;
      this.setPressureResolution(next);
      void this.computePressure(this.lastFieldSamples);
    });
    this.pressureHud = el('div', { class: 'pressure-hud', hidden: true }, this.pressureHudScale, this.pressureHudText, this.pressureHudDensity, this.pressureHudAdjust, this.pressureHudHide);
    // Hiding the overlay and clearing it looked identical once the HUD was
    // gone: one line that survives both says the field is still here, how big
    // it is, and that it is not part of the document.
    this.pressureHiddenBadge = el('button', { class: 'pressure-hidden-badge', type: 'button', hidden: true });
    this.pressureHiddenBadge.title = 'The computed field is not drawn. Click to show it again.';
    this.pressureHiddenBadge.addEventListener('click', () => this.setPressureActive(true));
    host.append(this.pressureLayer, this.measureLayer, this.measureLabel, this.pressureHud, this.pressureHiddenBadge);
    const self = this;
    this.pressureController = {
      get mode() { return self.pressureMode; },
      get unit() { return self.pressureMode === 'flow' ? 'm/s' : 'Pa'; },
      get active() { return self.pressureStateValue.active; },
      get hasField() { return self.pressureMode === 'flow' ? self.flowValues.length > 0 : self.pressureValues.length > 0; },
      get busy() { return self.pressureBusy; },
      get status() { return self.pressureStateValue.status; },
      get resolution() { return self.pressureResolution; },
      get opacity() { return self.pressureOpacity; },
      get range() {
        return self.pressureMode === 'flow'
          ? (self.flowValues.length ? self.pressureBounds : undefined)
          : (self.pressureValues.length ? self.pressureBounds : undefined);
      },
      setMode: (mode) => self.setPressureMode(mode),
      setActive: (active) => self.setPressureActive(active),
      setResolution: (resolution) => self.setPressureResolution(resolution),
      setOpacity: (opacity) => self.setPressureOpacity(opacity),
      compute: (samples) => self.computePressure(samples),
      clear: () => self.clearPressure(),
      template: () => self.pressureTemplate(),
      dismissNotice: () => self.dismissPressureNotice(),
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

  private get hasPressureField(): boolean {
    return this.pressureMode === 'flow' ? this.flowValues.length > 0 : this.pressureValues.length > 0;
  }

  /** Switching scalar/vector clears the previous field; the two cannot be mixed. */
  setPressureMode(mode: PressureFieldMode): void {
    if (mode === this.pressureMode) return;
    this.pressureMode = mode;
    this.pressureResolution = mode === 'flow' ? 8 : PRESSURE_GRID_DEFAULT;
    this.pressureRun++;
    this.pressureBusy = false;
    this.pressurePoints = [];
    this.pressureValues = new Float32Array();
    this.lastFieldSamples = [];
    this.flowPoints = [];
    this.flowValues = new Float32Array();
    this.flowMagnitudes = new Float32Array();
    this.pressureSummary = 'No field';
    this.pressureBackend = '—';
    this.pressureStateValue = { active: false, status: 'No field', resolution: this.pressureResolution };
    this.updatePressureLayer();
    this.onPressureChange?.();
  }

  setPressureActive(active: boolean): void {
    if (active && !this.hasPressureField) {
      this.setPressureStatus('No field — paste samples and Compute');
      return;
    }
    this.pressureStateValue = {
      ...this.pressureStateValue,
      active,
      // A status chip has room for a state, not a sentence: the instruction
      // lives in the note under the controls, which has the width for it.
      status: active ? this.pressureSummary : 'Hidden',
    };
    this.updatePressureLayer();
    this.onPressureChange?.();
  }

  setPressureOpacity(opacity: number): void {
    this.pressureOpacity = Math.max(0.15, Math.min(0.9, opacity));
    this.updatePressureLayer();
  }

  setPressureResolution(resolution: number): void {
    // The rail disables >16 for the vector field; enforce it here too so any
    // other caller cannot request a 32³ arrow wall.
    const ceiling = this.pressureMode === 'flow' ? FLOW_GRID_MAX : 32;
    this.pressureResolution = Math.max(8, Math.min(ceiling, Math.round(resolution)));
    this.pressureStateValue = {
      ...this.pressureStateValue,
      resolution: this.pressureResolution,
      status: this.hasPressureField ? 'Resolution changed — recompute' : this.pressureStateValue.status,
    };
    this.onPressureChange?.();
  }

  /** A usable starting point derived from the assembled scene, not a fake sensor. */
  pressureTemplate(): string {
    const box = this.bounds ?? this.visibleBounds();
    const round = (value: number): number => Number(value.toFixed(3));
    if (this.pressureMode === 'flow') {
      if (!box) return JSON.stringify([{ position: [0, 0, 0], velocity: [1, 0, 0] }], null, 2);
      const [minX, minY, minZ] = box.min;
      const [maxX, maxY, maxZ] = box.max;
      const cx = (minX + maxX) / 2;
      const cy = (minY + maxY) / 2;
      const cz = (minZ + maxZ) / 2;
      return JSON.stringify(
        [
          { position: [round(minX), round(cy), round(cz)], velocity: [5, 0, 0] },
          { position: [round(maxX), round(cy), round(cz)], velocity: [-5, 0, 0] },
          { position: [round(cx), round(minY), round(cz)], velocity: [0, 8, 0] },
          { position: [round(cx), round(maxY), round(cz)], velocity: [0, -8, 0] },
        ],
        null,
        2,
      );
    }
    if (!box) {
      return JSON.stringify([{ position: [0, 0, 0], pressure: 100 }], null, 2);
    }
    const [minX, minY, minZ] = box.min;
    const [maxX, maxY, maxZ] = box.max;
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    const cz = (minZ + maxZ) / 2;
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

  async computePressure(samples: readonly PressureSample[] | readonly FlowSample[]): Promise<void> {
    const run = ++this.pressureRun;
    window.clearTimeout(this.pressureClearNotice);
    this.pressureNoticeUntil = 0;
    this.pressureBusy = true;
    this.setPressureStatus(`Computing ${samples.length} samples…`);
    this.updatePressureLayer();
    try {
      if (!samples.length) throw new Error('At least one sample is required.');
      const box = this.visibleBounds();
      if (!box) throw new Error('There are no visible parts in this viewport.');
      const chunkOptions = { chunkSize: 128, yieldEveryMs: 8 };
      if (this.pressureMode === 'flow') {
        const points = flowGrid(box, this.pressureResolution);
        const executor = (this.flowExecutor ??= await FlowExecutor.create());
        const result = await executor.compute(samples as readonly FlowSample[], points as readonly FlowPosition[], chunkOptions);
        if (run !== this.pressureRun) return;
        this.flowPoints = points;
        this.flowValues = result.values;
        this.flowMagnitudes = flowSpeeds(result.values);
        this.pressureBounds = pressureRange(this.flowMagnitudes);
        this.pressureBackend = result.backend === 'webgpu' ? 'WebGPU' : 'CPU fallback';
      } else {
        const points = pressureGrid(box, this.pressureResolution);
        const executor = (this.executor ??= await PressureExecutor.create());
        const result = await executor.compute(samples as readonly PressureSample[], points, chunkOptions);
        if (run !== this.pressureRun) return;
        this.pressurePoints = points;
        this.pressureValues = result.values;
        this.pressureBounds = pressureRange((samples as readonly PressureSample[]).map((sample) => sample.pressure));
        this.pressureBackend = result.backend === 'webgpu' ? 'WebGPU' : 'CPU fallback';
      }
      // Remember what is actually drawn. A failed run must not replace these:
      // the density button recomputes the field on screen, not the rejected one.
      this.lastFieldSamples = samples;
      // Count the active mode's grid: the other one is always empty here, but
      // summing both would silently drift if that ever changes.
      const pointCount = this.pressureMode === 'flow' ? this.flowPoints.length : this.pressurePoints.length;
      this.pressureSummary = `${this.pressureBackend} · ${pointCount} pts`;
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

  /**
   * Withdraw the transient "Field cleared" notice.
   *
   * It explains an empty box; the moment the operator types or pastes a
   * sample it is describing a state that no longer exists.
   */
  dismissPressureNotice(): void {
    if (this.hasPressureField) return;
    window.clearTimeout(this.pressureClearNotice);
    this.pressureNoticeUntil = 0;
    this.pressureHud.hidden = true;
  }

  /**
   * Drop the field. `notice` is for the Clear button, which has to explain an
   * empty overlay; a document switch needs no such sentence, the new assembly
   * is the explanation.
   */
  clearPressure(notice = true): void {
    this.pressureRun++;
    window.clearTimeout(this.pressureClearNotice);
    this.pressureBusy = false;
    this.pressurePoints = [];
    this.pressureValues = new Float32Array();
    this.lastFieldSamples = [];
    this.flowPoints = [];
    this.flowValues = new Float32Array();
    this.flowMagnitudes = new Float32Array();
    this.pressureSummary = 'No field';
    this.pressureBackend = '—';
    this.pressureStateValue = { active: false, status: 'No field', resolution: this.pressureResolution };
    this.updatePressureLayer();
    if (!notice) {
      this.pressureNoticeUntil = 0;
      this.pressureHud.hidden = true;
      this.onPressureChange?.();
      return;
    }
    this.pressureNoticeUntil = performance.now() + 2200;
    this.pressureHudText.textContent = 'Field cleared — open Field to compute again';
    this.pressureHudScale.hidden = true;
    this.pressureHudHide.hidden = true;
    this.pressureHud.hidden = false;
    this.pressureClearNotice = window.setTimeout(() => {
      if (!this.hasPressureField) { this.pressureNoticeUntil = 0; this.pressureHud.hidden = true; }
    }, 2200);
    this.onPressureChange?.();
  }

  override destroy(): void {
    void this.executor?.destroy();
    void this.flowExecutor?.destroy();
    this.executor = undefined;
    this.flowExecutor = undefined;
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
    const flow = this.pressureMode === 'flow';
    const hasValues = flow ? this.flowValues.length > 0 : this.pressureValues.length > 0;
    const view: OverlayView | undefined =
      this.pressureStateValue.active && !this.pressureBusy && hasValues && this.explode === 0
        ? this.overlayView()
        : undefined;
    const points: readonly (readonly [number, number, number])[] = flow ? this.flowPoints : this.pressurePoints;
    if (hasValues && !this.pressureStateValue.active && points.length > 0) {
      this.pressureHiddenBadge.textContent = `Field hidden · ${points.length} pts · not saved`;
      this.pressureHiddenBadge.hidden = false;
    } else {
      this.pressureHiddenBadge.hidden = true;
    }
    if (!view || !points.length) {
      this.pressureLayer.hidden = true;
      if (this.pressureNoticeUntil > performance.now() && !hasValues) {
        this.pressureHudScale.hidden = true;
        this.pressureHudHide.hidden = true;
        this.pressureHudAdjust.hidden = true;
        this.pressureHudDensity.hidden = true;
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
    const count = points.length;
    const dense = count > 10000;
    // Draw a readable subset of a dense grid; the computed values stay complete.
    const stride = count > 20000 ? 8 : dense ? 4 : count > 4000 ? 2 : 1;
    // Dense grids draw smaller dots: at 32³ the dots used to fuse into a wall
    // that hid the assembly the field is supposed to annotate.
    const radius = dense ? 1 : count > 4000 ? 1.6 : 2.2;
    const box = this.bounds ?? this.visibleBounds();
    const arrowWorld = box
      ? Math.max(Math.abs(box.max[0] - box.min[0]), Math.abs(box.max[1] - box.min[1]), Math.abs(box.max[2] - box.min[2]), 1e-6) * 0.08
      : 1;
    context.globalAlpha = this.pressureOpacity;
    for (let i = 0; i < count; i += stride) {
      const point = points[i]!;
      const projected = this.project(view, [point[0], point[1], point[2]]);
      if (!projected || projected.x < -4 || projected.y < -4 || projected.x > view.width + 4 || projected.y > view.height + 4) continue;
      const magnitude = flow ? (this.flowMagnitudes[i] ?? 0) : (this.pressureValues[i] ?? 0);
      const color = pressureColor(magnitude, min, max);
      if (!flow) {
        context.fillStyle = color;
        context.beginPath();
        context.arc(projected.x, projected.y, radius, 0, Math.PI * 2);
        context.fill();
        continue;
      }
      const vx = this.flowValues[i * 4]!;
      const vy = this.flowValues[i * 4 + 1]!;
      const vz = this.flowValues[i * 4 + 2]!;
      const speed = magnitude;
      if (!(speed > 0)) {
        context.fillStyle = color;
        context.beginPath();
        context.arc(projected.x, projected.y, radius, 0, Math.PI * 2);
        context.fill();
        continue;
      }
      const tip = this.project(view, [point[0] + (vx / speed) * arrowWorld, point[1] + (vy / speed) * arrowWorld, point[2] + (vz / speed) * arrowWorld]);
      if (!tip) continue;
      const dx = tip.x - projected.x;
      const dy = tip.y - projected.y;
      const projectedLength = Math.hypot(dx, dy);
      if (projectedLength < 1) continue;
      const ux = dx / projectedLength;
      const uy = dy / projectedLength;
      const nx = -uy;
      const ny = ux;
      // Arrow length encodes speed on a fixed 7–20 px ramp rather than the
      // world-space offset: at 8 m/s the old arrows were 100 px of "rain" that
      // hid the geometry and made every direction look vertical.
      const span = max > min ? (speed - min) / (max - min) : 0.5;
      const length = 7 + 13 * Math.max(0, Math.min(1, span));
      const endX = projected.x + ux * length;
      const endY = projected.y + uy * length;
      const head = Math.max(3, Math.min(5.5, length * 0.42));
      context.strokeStyle = color;
      context.lineWidth = 1.4;
      context.beginPath();
      context.moveTo(projected.x, projected.y);
      context.lineTo(endX, endY);
      context.stroke();
      context.fillStyle = color;
      context.beginPath();
      context.moveTo(endX, endY);
      context.lineTo(endX - ux * head + nx * head * 0.55, endY - uy * head + ny * head * 0.55);
      context.lineTo(endX - ux * head - nx * head * 0.55, endY - uy * head - ny * head * 0.55);
      context.closePath();
      context.fill();
    }
    context.globalAlpha = 1;
    this.pressureLayer.hidden = false;
    const unit = flow ? 'm/s' : 'Pa';
    this.pressureHudMin.textContent = `${min.toFixed(1)} ${unit}`;
    this.pressureHudMax.textContent = `${max.toFixed(1)} ${unit}`;
    this.pressureHudText.textContent = `${stride > 1 ? `${Math.ceil(count / stride)} of ${count}` : count} pts · ${this.pressureBackend}`;
    this.pressureHudText.title = stride > 1
      ? `Drawing every ${stride}th point so the assembly stays readable; all ${count} computed values are kept.`
      : `All ${count} computed points are drawn.`;
    // The density control says which way it will go, so one click too many is
    // recoverable without closing the panel.
    this.pressureHudDensity.textContent = this.pressureResolution <= 8 ? 'More density' : 'Less density';
    this.pressureHudDensity.title = this.pressureResolution <= 8
      ? `Double the grid (${this.pressureResolution}³ now) and recompute`
      : `Halve the grid (${this.pressureResolution}³ now) and recompute`;
    this.pressureHudScale.hidden = false;
    this.pressureHudHide.hidden = false;
    this.pressureHudAdjust.hidden = false;
    this.pressureHudDensity.hidden = false;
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
