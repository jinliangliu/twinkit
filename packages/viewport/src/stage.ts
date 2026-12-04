/**
 * Stage: the viewport both front-ends render into.
 *
 * It owns everything that is the same in Studio and the viewer — the device,
 * the render loop, the orbit camera, picking, the selection silhouette, the
 * section plane, the explosion, the floor and the lights. An app hands it a
 * flat list of nodes with a local matrix each, and gets back a stage it can
 * orbit, cut and separate. Who computes those matrices is the app's business:
 * Studio poses joints from the draft, the viewer applies what the twin sends.
 *
 * The scene graph is rebuilt from the node list on every structural edit
 * rather than diffed. An assembly is tens to hundreds of parts, and a rebuild
 * is a few hundred group allocations; the simplicity is worth more than the
 * millisecond.
 *
 * Presentation state — section, explosion, hidden parts, part colours — lives
 * here and never leaves: it changes what an operator sees, never what the
 * document says.
 */
import type { Device, RenderPass } from '@luma.gl/core';
import {
  AnimationLoop,
  GroupNode,
  ModelNode,
  type AnimationProps,
  type ScenegraphNode,
} from '@luma.gl/engine';
import { Matrix4 } from '@math.gl/core';
import {
  assetsBounds,
  boundsCenter,
  boundsRadius,
  explodeOffsets,
  findAssetNode,
  obliqueNearPlane,
  sectionPlaneInView,
  sectionPlanePosition,
  toZeroToOneClip,
  unionBoxes,
  withDescendants,
  type ExplodeMode,
  type SectionAxis,
} from '@twinkit/core';
import type { AssetManifestNode, Quat, Vec3 } from '@twinkit/protocol';

import { loadViewportAsset, type LoadedAsset, type ViewportAsset } from './assets.js';
import {
  FOV,
  FIT_MARGIN,
  fitDistance,
  orbitFromPose,
  OrbitCamera,
  poseFromOrbit,
  type CameraPose,
  type OrbitState,
  type StandardView,
} from './camera.js';
import { createRenderDevice, type Backend } from './device.js';
import { partColor, partIndex, pixelScale, STAGE_CLEAR_COLOR, STAGE_LIGHTING } from './look.js';
import { SelectionOutline } from './outline.js';
import { SectionPlane } from './section-plane.js';
import { projectOnScreen, rayBox, subtreeBounds, viewRay, type WorldBox } from './picking.js';
import { PoseCache, type PoseSource } from './pose-cache.js';
import { StageGround } from './stage-ground.js';

/**
 * One thing to draw: a node of the document, with the local matrix the app
 * computed for it.
 *
 * `position` and `rotation` are the authored placement, which the explosion
 * and the section use; `localMatrix` is where the part is right now, which
 * may differ from it (a previewed joint, a live pose).
 */
export interface StageNode {
  id: string;
  assetId: string;
  assetNodeId?: string;
  parentId?: string;
  position: Vec3;
  rotation: Quat;
  /** Column-major, in the parent's frame. */
  localMatrix: number[];
}

/** A section plane: axis-aligned, moved by a normalised offset across the model. */
export interface SectionState {
  enabled: boolean;
  axis: SectionAxis;
  /**
   * -1..1 across the model along `axis`: -1 leaves it intact, +1 cuts it away.
   * The half nearer the camera is what goes.
   */
  offset: number;
}

/** What a subclass needs to draw an overlay that must line up with the scene. */
export interface OverlayView {
  /** View-projection *without* the section clip: x/y still match what is on screen. */
  viewProjection: Matrix4;
  /** Size in CSS pixels, the space DOM overlays are laid out in. */
  width: number;
  height: number;
}

export interface StageOptions {
  /** Extra class for the host element. */
  className?: string;
  /** How the canvas is described to assistive technology. */
  label?: string;
}

interface Mounted {
  group: GroupNode;
  source: ScenegraphNode;
  asset: LoadedAsset;
  sourceMatrix: Matrix4;
  /** The part's bounds in its own space; its geometry does not change. */
  localBounds: WorldBox | undefined;
  /** The palette colour, when the asset is offered one. */
  tint: readonly [number, number, number] | undefined;
}

/** A click is a press that moved less than this many CSS pixels. */
const CLICK_TOLERANCE = 4;

export class Stage {
  readonly element: HTMLDivElement;
  /** Which backend the device actually got, not which one was requested. */
  readonly backend: Backend;

  protected readonly device: Device;
  protected readonly root = new GroupNode({ id: 'stage-root' });

  private readonly loop: AnimationLoop;
  private readonly outline: SelectionOutline;
  private readonly sectionPlane: SectionPlane;
  private readonly ground: StageGround;
  private readonly camera = new OrbitCamera();
  private assets = new Map<string, LoadedAsset>();
  private assetKeys = new Map<string, string>();
  private readonly groups = new Map<string, GroupNode>();
  private readonly mounted = new Map<string, Mounted>();
  private readonly ownerOf = new Map<ScenegraphNode, string>();
  private readonly parentIdOf = new Map<string, string | undefined>();
  private readonly suppressed = new Set<string>();
  /**
   * `suppressed` plus every descendant of a suppressed node: what the draw
   * loop actually skips. Kept apart from the explicit set because a tree has to
   * show what the operator toggled, not what that toggled implied.
   */
  private readonly suppressedTree = new Set<string>();
  private readonly skipped = new Set<string>();
  private readonly baseLocal = new Map<string, Matrix4>();
  private readonly explodeOffset = new Map<string, Vec3>();

  private nodes: readonly StageNode[] = [];
  /** Bounds of the assembled scene, for mapping the section offset. */
  private modelBounds: WorldBox | undefined;
  private selection: string | undefined;
  private readonly selectionLayer: SVGSVGElement;
  private readonly selectionBox: SVGPathElement;
  private readonly selectionLeader: SVGPathElement;
  private readonly selectionLabel: HTMLDivElement;
  /**
   * The rotation centre of the selected joint, projected every frame.
   *
   * A pivot is a point in space and numbers in a panel do not show where it is;
   * without this marker "the part turns in place" and "the part turns about a
   * point 4 m away" look the same until something disappears.
   */
  private readonly pivotMarker: HTMLDivElement;
  private readonly pivotTag: HTMLDivElement;
  private readonly pivotRecover: HTMLButtonElement;
  /** Transient affordance text shown while the handle is hovered. */
  private readonly pivotHint: HTMLDivElement;
  /** Screen-space degree badge, deliberately a DOM label for legibility. */
  private readonly pivotDegreesBadge: HTMLDivElement;
  /** Pick-mode guidance, so an armed viewport says what the click will do. */
  private readonly pivotPickHint: HTMLDivElement;
  private pivotPoint?: Vec3;
  /** Screen-space gizmo: joint axis, its 0 degree ray and the current ray. */
  private readonly pivotGuide: SVGSVGElement;
  private readonly pivotAxisLine: SVGPathElement;
  private readonly pivotFromRay: SVGPathElement;
  private readonly pivotToRay: SVGPathElement;
  private readonly pivotArc: SVGPathElement;
  private readonly pivotDegrees: SVGTextElement;
  private pivotGuideWorld?: { axis: Vec3; from: Vec3; to: Vec3; degrees: number };
  private hoverId: string | undefined;
  private reportedView: StandardView | undefined;
  private section: SectionState = { enabled: false, axis: 'y', offset: 0 };
  /** 0 = assembled, 1 = fully separated. */
  private explodeAmount = 0;
  private explodeModeValue: ExplodeMode = 'parts';
  private usePartColors = true;
  private dragging = false;
  /** What the current drag is doing. A gesture picks its mode on pointerdown. */
  private dragMode: 'orbit' | 'pan' | 'place' | undefined;
  private lastPointer = { x: 0, y: 0 };
  /** Explicit move mode: a left-drag on the selected part translates it. */
  private nodePlacementArmed = false;
  private placement: { nodeId: string; planeY: number; start: Vec3 } | undefined;
  private pressAt: { x: number; y: number } | undefined;
  private pivotPickArmed = false;
  /** A completed pick must not leave a "drag" hint under the pointer. */
  private pivotHintSuppressed = false;
  /** Last projected state, used to suppress the AABB rays while the pivot is off-screen. */
  private pivotOffscreen = false;
  private pivotDragStart: { x: number; y: number; point: Vec3 } | undefined;
  private pivotPreview: Vec3 | undefined;
  private disposed = false;
  /**
   * World matrices and boxes, cached until a pose moves.
   *
   * Picking runs on every pointermove, and composing each node's world matrix
   * from its ancestors per call is `nodes × depth` matrix multiplies plus an
   * eight-corner transform — per event, not per frame.
   */
  private readonly poses = new PoseCache();
  /** What `PoseCache` reads: the live group matrices and measured bounds. */
  private readonly poseSource: PoseSource = {
    local: (nodeId) => this.groups.get(nodeId)?.matrix,
    parent: (nodeId) => this.parentIdOf.get(nodeId),
    bounds: (nodeId) => this.mounted.get(nodeId)?.localBounds,
  };
  /**
   * Inverse-transpose per rendered model, keyed on the pose epoch. The camera
   * moves every frame, so the model-view projection cannot be cached; the
   * normal matrix only changes when the node does.
   */
  private readonly normalMatrices = new Map<ScenegraphNode, { epoch: number; value: number[] }>();
  /** Boxes tested by the last `pick()`; a test can prove the pruning. */
  private lastPickTests = 0;

  /** Called when the viewport itself changes the selection (a click on the canvas). */
  onSelect: ((nodeId: string | undefined) => void) | undefined;
  /** Live translation while Move mode drags the selected part, in world metres. */
  onNodePlaceMove: ((nodeId: string, delta: Vec3) => void) | undefined;
  /** One final translation when the Move drag ends. */
  onNodePlaceEnd: ((nodeId: string, delta: Vec3) => void) | undefined;
  /** The gesture was cancelled, so any live preview must be rebuilt from the draft. */
  onNodePlaceCancel: ((nodeId: string) => void) | undefined;
  /** Dragging the pivot marker reports a new world position. */
  onPivotMove: ((point: Vec3) => void) | undefined;
  /** Fires once per drag, so an editor can write one undoable value. */
  onPivotMoveEnd: ((point: Vec3) => void) | undefined;
  /** The next canvas click while armed reports a world point on the pivot plane. */
  onPivotPick: ((point: Vec3) => void) | undefined;
  /** The edge button's "bring the part back into view" action. */
  onPivotRecover: (() => void) | undefined;
  /** Called when the part under the pointer changes. */
  onHover: ((nodeId: string | undefined) => void) | undefined;
  /** Called when a named view is entered, or left by taking over the camera. */
  onViewChange: ((view: StandardView | undefined) => void) | undefined;
  /** Called when the section plane changes. */
  onSectionChange: ((state: SectionState) => void) | undefined;
  /** Called when the explode amount changes. */
  onExplodeChange: ((amount: number) => void) | undefined;
  /** Called when the explosion switches between parts and modules. */
  onExplodeModeChange: ((mode: ExplodeMode) => void) | undefined;
  /** Called every frame with the orbit angles, for an orientation gizmo. */
  onCameraChange: ((camera: { yaw: number; pitch: number }) => void) | undefined;

  protected constructor(host: HTMLDivElement, device: Device, backend: Backend, options: StageOptions) {
    this.element = host;
    this.device = device;
    this.backend = backend;
    this.element.dataset.backend = backend;

    const canvas = device.canvasContext?.canvas;
    if (canvas instanceof HTMLCanvasElement && options.label) {
      canvas.setAttribute('aria-label', options.label);
    }

    this.outline = new SelectionOutline(device);
    this.sectionPlane = new SectionPlane(device);
    this.ground = new StageGround(device);

    // Screen-space, deliberately depth-independent: an occluded small part
    // must still be identifiable. This is a locator, not a geometry outline.
    const svg = 'http://www.w3.org/2000/svg';
    this.selectionLayer = document.createElementNS(svg, 'svg');
    this.selectionLayer.setAttribute('class', 'selection-locator');
    this.selectionLayer.style.cssText = 'position:absolute;inset:0;pointer-events:none;overflow:hidden;z-index:2;display:none';
    this.selectionBox = document.createElementNS(svg, 'path');
    this.selectionBox.setAttribute('fill', 'none');
    this.selectionBox.setAttribute('stroke', '#007f87');
    this.selectionBox.setAttribute('stroke-width', '2');
    this.selectionBox.style.filter = 'drop-shadow(0 0 1px white)';
    this.selectionLeader = document.createElementNS(svg, 'path');
    this.selectionLeader.setAttribute('fill', 'none');
    this.selectionLeader.setAttribute('stroke', '#007f87');
    this.selectionLeader.setAttribute('stroke-width', '1.5');
    this.selectionLayer.append(this.selectionBox, this.selectionLeader);
    this.selectionLabel = document.createElement('div');
    this.selectionLabel.className = 'selection-locator-label';
    this.selectionLabel.style.cssText = 'position:absolute;pointer-events:none;z-index:3;box-sizing:border-box;width:150px;padding:6px 8px;border:1px solid #007f87;border-radius:6px;background:#f0ffff;color:#123c40;font:12px/1.5 system-ui,sans-serif;box-shadow:0 2px 8px #123c4020;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;display:none';
    this.pivotMarker = document.createElement('div');
    this.pivotMarker.className = 'pivot-locator';
    this.pivotMarker.style.cssText = 'position:absolute;width:0;height:0;pointer-events:none;z-index:4;display:none';
    const ring = document.createElement('div');
    ring.style.cssText = 'position:absolute;left:-11px;top:-11px;width:22px;height:22px;border:2px solid #ffb454;border-radius:50%;background:rgba(255,180,84,.22);box-shadow:0 0 0 1px rgba(0,0,0,.55),0 0 10px rgba(255,180,84,.55);pointer-events:auto;cursor:grab;touch-action:none;-webkit-user-select:none;user-select:none';
    ring.setAttribute('role', 'button');
    ring.tabIndex = 0;
    ring.setAttribute('aria-label', 'Joint pivot. Drag, or use arrow keys to move it.');
    ring.title = 'Drag to move the joint pivot';
    const crossH = document.createElement('div');
    crossH.style.cssText = 'position:absolute;left:-19px;top:-1px;width:38px;height:2px;background:#ffb454;box-shadow:0 0 0 1px rgba(0,0,0,.45)';
    const crossV = document.createElement('div');
    crossV.style.cssText = 'position:absolute;left:-1px;top:-19px;width:2px;height:38px;background:#ffb454;box-shadow:0 0 0 1px rgba(0,0,0,.45)';
    const tag = document.createElement('div');
    tag.textContent = 'pivot';
    tag.style.cssText = 'position:absolute;left:16px;top:10px;padding:2px 5px;border-radius:3px;background:rgba(12,16,20,.85);font:10px/1.2 var(--mono,monospace);letter-spacing:.4px;color:#ffb454';
    this.pivotTag = tag;
    this.pivotHint = document.createElement('div');
    this.pivotHint.textContent = 'Drag to move · Shift locks an axis';
    this.pivotHint.style.cssText = 'position:absolute;left:26px;top:44px;padding:5px 8px;border-radius:4px;background:rgba(8,12,16,.96);border-left:2px solid #ffb454;color:#e6edf3;font:12px/1.2 system-ui,sans-serif;white-space:nowrap;display:none';
    this.pivotDegreesBadge = document.createElement('div');
    this.pivotDegreesBadge.style.cssText = 'position:absolute;left:28px;top:-36px;padding:3px 7px;border-radius:3px;background:rgba(8,20,24,.92);border:1px solid rgba(79,209,197,.55);color:#7ae0d5;font:12px/1.2 var(--mono,monospace);white-space:nowrap;display:none';
    this.pivotPickHint = document.createElement('div');
    this.pivotPickHint.textContent = 'Click the view to place the pivot · Esc to cancel';
    this.pivotPickHint.style.cssText = 'position:absolute;left:50%;top:14px;transform:translateX(-50%);z-index:7;padding:7px 12px;border-radius:5px;background:rgba(12,16,20,.94);border:1px solid #ffb454;color:#ffb454;font:12px/1.3 system-ui,sans-serif;pointer-events:none;display:none';
    // An SVG with a 2x2 box at the pivot: its paths use coordinates relative
    // to the marker, so negative sweep directions are free and the gizmo is
    // reprojected with the same camera as the model.
    this.pivotGuide = document.createElementNS(svg, 'svg');
    this.pivotGuide.style.cssText = 'position:absolute;left:-1px;top:-1px;width:2px;height:2px;overflow:visible;pointer-events:none';
    const ray = (stroke: string, width: number, dash = ''): SVGPathElement => {
      const path = document.createElementNS(svg, 'path');
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', stroke);
      path.setAttribute('stroke-width', String(width));
      path.setAttribute('stroke-linecap', 'round');
      if (dash) path.setAttribute('stroke-dasharray', dash);
      this.pivotGuide.append(path);
      return path;
    };
    this.pivotAxisLine = ray('#ffb454', 1.5, '4 3');
    this.pivotFromRay = ray('#8fa6b4', 1, '2 4');
    this.pivotToRay = ray('#4fd1c5', 2);
    this.pivotArc = ray('#4fd1c5', 2.5);
    this.pivotDegrees = document.createElementNS(svg, 'text');
    this.pivotDegrees.setAttribute('fill', '#4fd1c5');
    this.pivotDegrees.setAttribute('font-size', '11');
    this.pivotDegrees.setAttribute('font-family', 'var(--mono, monospace)');
    this.pivotDegrees.setAttribute('text-anchor', 'middle');
    this.pivotDegrees.setAttribute('paint-order', 'stroke');
    this.pivotDegrees.setAttribute('stroke', 'rgba(8,12,16,.85)');
    this.pivotDegrees.setAttribute('stroke-width', '3');
    this.pivotGuide.append(this.pivotDegrees);
    this.pivotRecover = document.createElement('button');
    this.pivotRecover.type = 'button';
    this.pivotRecover.className = 'pivot-recover';
    this.pivotRecover.textContent = 'Focus part';
    // The marker itself is pointer-events:none so it cannot steal part picks;
    // the recovery button has to opt back in explicitly.
    this.pivotRecover.style.cssText = 'position:absolute;display:none;z-index:6;padding:5px 9px;border:1px solid #ffb454;border-radius:4px;background:rgba(12,16,20,.92);color:#ffb454;font:11px/1.2 system-ui,sans-serif;cursor:pointer;pointer-events:auto';
    this.pivotRecover.addEventListener('click', (event) => {
      event.stopPropagation();
      this.onPivotRecover?.();
    });
    this.pivotMarker.append(this.pivotGuide, ring, crossH, crossV, tag, this.pivotHint, this.pivotDegreesBadge, this.pivotRecover);
    this.element.append(this.selectionLayer, this.selectionLabel, this.pivotMarker, this.pivotPickHint);
    this.attachInput();

    this.loop = new AnimationLoop({
      device,
      onRender: (props) => this.render(props),
      onError: (error) => {
        this.element.dataset.error = error.message;
        console.error('[viewport]', error);
      },
    });
  }

  /**
   * Create the host, the device and the loop.
   *
   * A stage is created once and re-parented between views: a GPU device and a
   * set of GLBs should not be rebuilt because someone opened another panel.
   */
  protected static async mount<T extends Stage>(
    container: HTMLElement,
    options: StageOptions,
    make: (host: HTMLDivElement, device: Device, backend: Backend) => T,
  ): Promise<T> {
    const host = document.createElement('div');
    host.className = ['viewport-host', options.className].filter(Boolean).join(' ');
    container.append(host);

    // No fixed size: the canvas fills its host, and luma.gl's own observer
    // keeps the drawing buffer at the host's device-pixel size as it changes.
    const { device, backend } = await createRenderDevice(host);
    const stage = make(host, device, backend);
    await stage.loop.start();
    return stage;
  }

  // ------------------------------------------------------------------ assets

  /** Load every asset the document might reference. Repeated calls are cheap. */
  async loadAssets(
    assets: readonly ViewportAsset[],
    options: { dracoBase: string },
  ): Promise<string[]> {
    const failures: string[] = [];

    await Promise.all(
      assets.map(async (asset) => {
        if (this.assets.has(asset.assetId)) return;
        try {
          this.assets.set(asset.assetId, await loadViewportAsset(this.device, asset, options));
        } catch (error) {
          failures.push(`${asset.assetId}: ${(error as Error).message}`);
        }
      }),
    );

    return failures;
  }

  /** Prepare without mutating the displayed graph. A candidate owns only newly loaded assets. */
  protected async prepareReplacement(
    nodes: readonly StageNode[], assets: readonly ViewportAsset[], dracoBase: string,
  ): Promise<{ commit(): void; discard(): void }> {
    const next = new Map<string, LoadedAsset>();
    const keys = new Map<string, string>();
    const owned = new Set<LoadedAsset>();
    const discard = (): void => {
      for (const asset of owned) asset.destroy();
      owned.clear();
    };
    try {
      for (const descriptor of assets) {
        const id = descriptor.assetId;
        if (next.has(id)) throw new Error(`Duplicate asset: ${id}`);
        const key = JSON.stringify([descriptor.glbUrl, descriptor.manifest]);
        let asset = this.assetKeys.get(id) === key ? this.assets.get(id) : undefined;
        if (!asset) {
          asset = await loadViewportAsset(this.device, descriptor, { dracoBase });
          owned.add(asset);
        }
        next.set(id, asset);
        keys.set(id, key);
      }
      const claimed = new Set<ScenegraphNode>();
      for (const node of nodes) {
        const resolved = this.sourceFor(node, next);
        if (!resolved || claimed.has(resolved.source)) {
          throw new Error(`Cannot mount part ${node.id} (${node.assetId}).`);
        }
        claimed.add(resolved.source);
      }
      return {
        discard,
        commit: () => {
          const old = this.assets;
          this.release();
          this.assets = next;
          this.assetKeys = keys;
          this.suppressed.clear();
          this.selection = undefined;
          this.hoverId = undefined;
          this.explodeAmount = 0;
          this.explodeModeValue = 'parts';
          this.section = { enabled: false, axis: 'y', offset: 0 };
          this.setNodes(nodes);
          owned.clear();
          for (const [id, asset] of old) if (next.get(id) !== asset) asset.destroy();
        },
      };
    } catch (error) {
      discard();
      throw error;
    }
  }

  /** Frame whatever has been loaded, for a document that is still empty. */
  protected frameAssets(): void {
    const bounds = assetsBounds([...this.assets.values()].map((asset) => asset.manifest));
    if (!bounds) return;
    this.camera.set({
      ...this.camera.current,
      target: boundsCenter(bounds),
      distance: fitDistance(boundsRadius(bounds), this.aspect()),
    });
  }

  // ------------------------------------------------------------------- scene

  /** True when some node is the parent of another: the only case the two explosion modes differ. */
  get hasModules(): boolean {
    return this.nodes.some((node) => node.parentId !== undefined);
  }

  /** Names of nodes that could not be mounted (missing asset or part). */
  get skippedNodes(): string[] {
    return [...this.skipped];
  }

  /** Mounted nodes, in document order. */
  get nodeIds(): string[] {
    return [...this.groups.keys()];
  }

  /** Replace the scene. Cheap enough to run per edit. */
  setNodes(nodes: readonly StageNode[]): void {
    this.nodes = nodes;
    this.release();
    this.build();
    this.refreshPresentation();
    this.placeAll();
    this.rebuildOutline();
  }

  /**
   * Move one node without rebuilding: the twin sends a pose, or an operator
   * drags a joint. The floor is deliberately *not* re-laid — it is laid out
   * from the assembly, and a reciprocating stem must not make it bob.
   */
  setNodeMatrix(nodeId: string, localMatrix: number[]): void {
    const group = this.groups.get(nodeId);
    if (!group) return;
    const base = new Matrix4(localMatrix);
    this.baseLocal.set(nodeId, base);
    this.place(nodeId, base);
    // One node moved; every ancestor chain through it is stale.
    this.poses.invalidate();
    this.normalMatrices.clear();
  }

  /** Explain when the authored scene cannot produce an internal explosion. */
  get explodeHint(): string | undefined {
    if (this.mounted.size < 2) {
      return 'This asset is one scene node. Use Add all parts in Assets to separate its internal parts.';
    }
    if (this.explodeModeValue === 'modules') {
      return this.hasModules
        ? 'Module interiors stay connected. Choose Parts to separate individual parts.'
        : 'No module hierarchy. Parent parts to form modules, or choose Parts.';
    }
    return undefined;
  }

  /** Current local matrix of a node, for debugging and tests. */
  nodeMatrix(nodeId: string): number[] | undefined {
    const group = this.groups.get(nodeId);
    return group ? [...group.matrix.toArray()] : undefined;
  }

  /** World-space boxes tested by the last `pick()`, for the pruning test. */
  get pickTests(): number {
    return this.lastPickTests;
  }

  /** Axis-aligned world box of one node, from its own geometry. */
  worldBox(nodeId: string): WorldBox | undefined {
    return this.poses.worldBox(nodeId, this.poseSource);
  }

  /** Union of the boxes of every part that is not hidden. */
  visibleBounds(): WorldBox | undefined {
    const boxes: WorldBox[] = [];
    for (const nodeId of this.groups.keys()) {
      // The expanded set, not the explicit one: a part hidden with its module
      // must not be framed, and "Fit" would otherwise include thin air.
      if (this.suppressedTree.has(nodeId)) continue;
      const box = this.worldBox(nodeId);
      if (box) boxes.push(box);
    }
    return unionBoxes(boxes);
  }

  /** Bounds of the assembled scene, as last measured. */
  get bounds(): WorldBox | undefined {
    return this.modelBounds;
  }

  // --------------------------------------------------------------- selection

  get selectedId(): string | undefined {
    return this.selection;
  }

  /**
   * Select a node, or clear with `undefined`. An id that is not mounted is
   * ignored, and the selection survives a rebuild: the silhouette is rebuilt
   * from the new scene.
   */
  setSelection(nodeId: string | undefined): void {
    const next = nodeId && this.mounted.has(nodeId) ? nodeId : undefined;
    if (next === this.selection) return;
    this.selection = next;
    this.rebuildOutline();
  }

  /**
   * Place the rotation-centre marker at a world point, or hide it with
   * `undefined`. The point is reprojected every frame, so orbiting the camera
   * keeps it on the geometry it describes.
   */
  setPivotMarker(
    point: Vec3 | undefined,
    guide?: { axis: Vec3; from: Vec3; to: Vec3; degrees: number },
  ): void {
    this.pivotPoint = point ? ([point[0], point[1], point[2]] as Vec3) : undefined;
    this.pivotPreview = undefined;
    this.pivotGuideWorld = guide
      ? {
          axis: [...guide.axis] as Vec3,
          from: [...guide.from] as Vec3,
          to: [...guide.to] as Vec3,
          degrees: guide.degrees,
        }
      : undefined;
    if (!this.pivotPoint) this.pivotMarker.style.display = 'none';
  }

  /** True while a left-drag on the selected part moves it instead of orbiting. */
  get isNodePlacementArmed(): boolean {
    return this.nodePlacementArmed;
  }

  /**
   * Arm Move mode. A left-drag that starts on the selected part translates it
   * on a horizontal plane through its world box; a drag anywhere else still
   * orbits, so the camera is never trapped.
   */
  armNodePlacement(armed: boolean): void {
    this.nodePlacementArmed = armed;
    this.element.classList.toggle('is-placing', armed);
    const canvas = this.device.canvasContext?.canvas;
    if (canvas instanceof HTMLCanvasElement && !this.pivotPickArmed) {
      canvas.style.cursor = armed ? 'move' : '';
    }
  }

  /** True while the next canvas click will place the pivot. */
  get isPivotPickArmed(): boolean {
    return this.pivotPickArmed;
  }

  /** Arm the next canvas click to place the pivot on the current view plane. */
  armPivotPick(armed: boolean): void {
    this.pivotPickArmed = armed && this.pivotPoint !== undefined;
    this.element.dataset.pivotPick = this.pivotPickArmed ? 'true' : 'false';
    this.pivotPickHint.style.display = this.pivotPickArmed ? '' : 'none';
    if (this.pivotPickArmed) this.pivotHint.style.display = 'none';
    const canvas = this.device.canvasContext?.canvas;
    if (canvas instanceof HTMLCanvasElement) canvas.style.cursor = this.pivotPickArmed ? 'crosshair' : '';
  }

  /** Camera basis and metres-per-pixel at the pivot's depth. */
  private pivotDragBasis(): { right: Vec3; up: Vec3; scale: number } {
    const { eye, target } = this.camera.eye();
    const forward: Vec3 = [
      target[0] - eye[0], target[1] - eye[1], target[2] - eye[2],
    ];
    const forwardLength = Math.hypot(...forward) || 1;
    const f: Vec3 = [forward[0] / forwardLength, forward[1] / forwardLength, forward[2] / forwardLength];
    let right: Vec3 = [f[2], 0, -f[0]];
    const rightLength = Math.hypot(...right) || 1;
    right = [right[0] / rightLength, right[1] / rightLength, right[2] / rightLength];
    const up: Vec3 = [
      right[1] * f[2] - right[2] * f[1],
      right[2] * f[0] - right[0] * f[2],
      right[0] * f[1] - right[1] * f[0],
    ];
    // Derive metres-per-pixel by projecting a short step on the camera plane:
    // the camera's distance is to its target, which may be far from the pivot
    // the operator is actually dragging.
    const view = this.overlayView();
    const anchor = this.pivotPreview ?? this.pivotPoint;
    const start = anchor && view ? this.project(view, anchor) : undefined;
    const end = anchor && view
      ? this.project(view, [anchor[0] + right[0] * 0.1, anchor[1] + right[1] * 0.1, anchor[2] + right[2] * 0.1])
      : undefined;
    const pixels = start && end ? Math.hypot(end.x - start.x, end.y - start.y) : 0;
    const scale = pixels > 1 ? 0.1 / pixels : 0.001;
    return { right, up, scale };
  }

  /** Bring the pivot marker up to date for this frame. */
  private updatePivotMarker(): void {
    const point = this.pivotPreview ?? this.pivotPoint;
    const view = point ? this.overlayView() : undefined;
    if (!point || !view) {
      this.pivotMarker.style.display = 'none';
      this.pivotOffscreen = false;
      return;
    }
    // A pivot flung 10 km away lands behind the eye, where the normal screen
    // projector refuses to give a point. Use clip space directly so the marker
    // can still point from the edge of the viewport toward the lost part.
    const clip = Array.from(view.viewProjection.toArray());
    const px = point[0] ?? 0;
    const py = point[1] ?? 0;
    const pz = point[2] ?? 0;
    const at = (index: number): number => clip[index] ?? 0;
    const cx = at(0) * px + at(4) * py + at(8) * pz + at(12);
    const cy = at(1) * px + at(5) * py + at(9) * pz + at(13);
    const cw = at(3) * px + at(7) * py + at(11) * pz + at(15);
    const behind = Number.isFinite(cw) && cw <= 0;
    let screen = this.project(view, point);
    if (!screen && behind) {
      const length = Math.max(1e-6, Math.hypot(cx, cy));
      screen = {
        x: view.width / 2 - (cx / length) * view.width,
        y: view.height / 2 + (cy / length) * view.height,
      };
    }
    if (!screen || !Number.isFinite(screen.x) || !Number.isFinite(screen.y)) {
      this.pivotMarker.style.display = 'none';
      this.pivotOffscreen = false;
      return;
    }
    const offscreen =
      screen.x < 12 || screen.y < 12 || screen.x > view.width - 12 || screen.y > view.height - 12;
    this.pivotOffscreen = offscreen;
    const ring = this.pivotMarker.querySelector('div') as HTMLDivElement | null;
    const clamped = {
      x: Math.max(12, Math.min(view.width - 12, screen.x)),
      y: Math.max(12, Math.min(view.height - 12, screen.y)),
    };
    this.pivotMarker.style.display = '';
    this.pivotMarker.style.left = `${clamped.x}px`;
    this.pivotMarker.style.top = `${clamped.y}px`;
    this.pivotMarker.dataset.offscreen = offscreen ? 'true' : 'false';
    this.pivotTag.textContent = offscreen ? 'pivot ↗ off-screen' : 'pivot';
    // At the right edge the tag would extend outside the viewport; flip it to
    // the other side of the crosshair so the indication stays readable.
    this.pivotTag.style.left = clamped.x > view.width - 180 ? '-150px' : '16px';
    this.pivotTag.style.top = clamped.y > view.height - 60 ? '-24px' : '10px';
    if (offscreen) {
      this.pivotGuide.style.display = 'none';
      this.pivotDegreesBadge.style.display = 'none';
      this.pivotHint.style.display = 'none';
      const dx = screen.x - view.width / 2;
      const dy = screen.y - view.height / 2;
      const heading = Math.atan2(dy, dx) * 180 / Math.PI + 90;
      if (ring) ring.style.transform = `rotate(${heading.toFixed(1)}deg)`;
      this.pivotRecover.style.display = '';
      this.pivotRecover.style.left = clamped.x > view.width - 180 ? '-104px' : '16px';
      this.pivotRecover.style.top = clamped.y > view.height - 70 ? '-34px' : '34px';
      return;
    }
    if (ring) ring.style.transform = '';
    this.pivotRecover.style.display = 'none';
    this.updatePivotGuide(view, clamped, point);
  }

  /** Draw the joint axis and the swept angle in the marker's own coordinates. */
  private updatePivotGuide(view: OverlayView, centre: { x: number; y: number }, point: Vec3): void {
    const guide = this.pivotGuideWorld;
    if (!guide || Math.abs(guide.degrees) < 0.05) {
      this.pivotGuide.style.display = 'none';
      this.pivotDegreesBadge.style.display = 'none';
      return;
    }
    const [ax, ay, az] = guide.axis;
    const axisEnd = this.project(view, [point[0] + ax * 0.5, point[1] + ay * 0.5, point[2] + az * 0.5]);
    const from = this.project(view, guide.from);
    const to = this.project(view, guide.to);
    // A ray crossing the eye plane has no screen direction; dropping the whole
    // gizmo is better than drawing an arc through infinity.
    if (!axisEnd || !from || !to) {
      this.pivotGuide.style.display = 'none';
      this.pivotDegreesBadge.style.display = 'none';
      return;
    }
    this.pivotGuide.style.display = '';
    this.pivotDegreesBadge.style.display = '';
    this.pivotDegreesBadge.textContent = `${guide.degrees.toFixed(1)}°`;

    const dx = axisEnd.x - centre.x;
    const dy = axisEnd.y - centre.y;
    const length = Math.max(1, Math.hypot(dx, dy));
    this.pivotAxisLine.setAttribute('d', `M0,0 L${((dx / length) * 54).toFixed(1)},${((dy / length) * 54).toFixed(1)} M0,0 L${((-dx / length) * 32).toFixed(1)},${((-dy / length) * 32).toFixed(1)}`);

    const f = { x: from.x - centre.x, y: from.y - centre.y };
    const t = { x: to.x - centre.x, y: to.y - centre.y };
    this.pivotFromRay.setAttribute('d', `M0,0 L${f.x.toFixed(1)},${f.y.toFixed(1)}`);
    this.pivotToRay.setAttribute('d', `M0,0 L${t.x.toFixed(1)},${t.y.toFixed(1)}`);

    const radius = Math.max(22, Math.min(70, (Math.hypot(f.x, f.y) + Math.hypot(t.x, t.y)) / 2));
    const angle = Math.atan2(f.x * t.y - f.y * t.x, f.x * t.x + f.y * t.y);
    const large = Math.abs(angle) > Math.PI ? 1 : 0;
    const sweep = angle >= 0 ? 1 : 0;
    this.pivotArc.setAttribute('d', `M${f.x.toFixed(1)},${f.y.toFixed(1)} A${radius.toFixed(1)},${radius.toFixed(1)} 0 ${large} ${sweep} ${t.x.toFixed(1)},${t.y.toFixed(1)}`);

    const middle = Math.atan2((f.y + t.y) / 2, (f.x + t.x) / 2);
    const labelRadius = radius + 13;
    // The DOM badge is the single readable label; the SVG text is kept out of
    // the way so two values cannot disagree by a rounding step.
    this.pivotDegrees.style.display = 'none';
    this.pivotDegrees.setAttribute('x', (Math.cos(middle) * labelRadius).toFixed(1));
    this.pivotDegrees.setAttribute('y', (Math.sin(middle) * labelRadius).toFixed(1));
    this.pivotDegrees.textContent = `${guide.degrees.toFixed(0)}°`;
  }

  /** True when the GPU silhouette is being drawn for the selection. */
  get hasOutline(): boolean {
    // A part flung kilometres away by a stray pivot projects its silhouette as
    // a line across the whole viewport. The edge marker already explains where
    // the pivot went; drawing that shell would look like a renderer fault.
    return (
      this.outline.count > 0 &&
      !this.pivotOffscreen &&
      !(this.selection && this.suppressed.has(this.selection))
    );
  }

  /** Node ids currently suppressed — the ones whose own eye is closed. */
  get hiddenIds(): ReadonlySet<string> {
    return this.suppressed;
  }

  get hiddenCount(): number {
    return this.suppressed.size;
  }

  /** Suppress or restore one node. An unknown id is ignored. */
  setNodeVisible(nodeId: string, visible: boolean): void {
    if (!this.groups.has(nodeId)) return;
    if (visible) this.suppressed.delete(nodeId);
    else this.suppressed.add(nodeId);
    this.resolveSuppressed();
  }

  /**
   * Replace the suppressed set in one call.
   *
   * A document can hold hundreds of rows and a tree toggles one at a time, so
   * the app owns the list and hands over the whole thing: expanding each id to
   * its subtree per toggle would walk the hierarchy once per click.
   */
  setHidden(ids: Iterable<string>): void {
    this.suppressed.clear();
    for (const id of ids) if (this.groups.has(id)) this.suppressed.add(id);
    this.resolveSuppressed();
  }

  /** Bring every node back. */
  showAllNodes(): void {
    if (this.suppressed.size === 0) return;
    this.suppressed.clear();
    this.suppressedTree.clear();
  }

  /** Explicit suppressions, expanded down the parent chain. */
  private resolveSuppressed(): void {
    const next = withDescendants(this.suppressed, this.parentIdOf);
    this.suppressedTree.clear();
    for (const id of next) this.suppressedTree.add(id);
  }

  /** True when no corner of `box` survives the section plane. */
  survivesSection(box: WorldBox): boolean {
    if (!this.section.enabled || !this.modelBounds) return true;

    const axis = this.section.axis === 'x' ? 0 : this.section.axis === 'y' ? 1 : 2;
    const bounds = this.modelBounds;
    const center = (bounds.min[axis]! + bounds.max[axis]!) / 2;
    const half = Math.max(1e-3, (bounds.max[axis]! - bounds.min[axis]!) / 2);
    const position = center - this.section.offset * half * 1.15;
    const cameraSide = Math.sign(this.camera.eye().eye[axis]! - position) || 1;

    // The kept half is the one the camera is *not* on.
    for (const x of [box.min[0], box.max[0]]) {
      for (const y of [box.min[1], box.max[1]]) {
        for (const z of [box.min[2], box.max[2]]) {
          const point: Vec3 = [x, y, z];
          if (Math.sign(point[axis]! - position) !== cameraSide) return true;
        }
      }
    }
    return false;
  }

  /**
   * Which node is under the pointer, if any.
   *
   * World matrices are composed from the node list rather than read back from
   * the last render, so a pick right after a rebuild is still correct.
   */
  pick(clientX: number, clientY: number): string | undefined {
    const rect = this.canvasRect();
    if (!rect) return undefined;

    const ndcX = ((clientX - rect.left) / rect.width) * 2 - 1;
    const ndcY = 1 - ((clientY - rect.top) / rect.height) * 2;
    // Near plane is z = 0 in WebGPU clip space and z = -1 in OpenGL's.
    const ray = viewRay(
      this.cameraMatrices(rect.width, rect.height).viewProjection,
      ndcX,
      ndcY,
      this.backend === 'webgpu' ? 0 : -1,
    );
    if (!ray) return undefined;

    let best: { id: string; distance: number } | undefined;
    let tested = 0;
    const consider = (nodeId: string): void => {
      const box = this.worldBox(nodeId);
      if (!box) return;
      tested += 1;
      const distance = rayBox(ray.origin, ray.direction, box.min, box.max);
      if (distance === undefined) return;
      if (!best || distance < best.distance) best = { id: nodeId, distance };
    };
    // Descend only through boxes the ray actually touches. A module's union box
    // misses the ray, so its four hundred parts are never transformed or tested
    // — and because the union is a superset, the winner is exactly the one the
    // flat scan would have chosen.
    const descend = (nodeId: string): void => {
      // The expanded set, not the explicit one: a part hidden with its module
      // must not be framed, and "Fit" would otherwise include thin air.
      if (this.suppressedTree.has(nodeId)) return;
      const union = this.poses.hierarchyBox(nodeId, this.poseSource);
      if (!union) return;
      if (rayBox(ray.origin, ray.direction, union.min, union.max) === undefined) return;
      consider(nodeId);
      for (const child of this.poses.children(nodeId)) descend(child);
    };
    for (const root of this.poses.roots()) descend(root);
    this.lastPickTests = tested;
    return best?.id;
  }

  // ------------------------------------------------------------------ camera

  /** Current orbit, for tests and the HUD. A copy. */
  get cameraState(): OrbitState {
    return this.camera.current;
  }

  /** The named view currently in effect, if the camera has not been moved since. */
  get view(): StandardView | undefined {
    return this.camera.view;
  }

  /** The current camera as an eye/target pair, for handing to a global view. */
  get cameraPose(): CameraPose {
    return poseFromOrbit(this.camera.current);
  }

  /**
   * Adopt a camera pose from another view without clamping its distance.
   *
   * The handoff camera can be kilometres away — that is the point of a globe —
   * and `zoomBy` would clamp it if we stored it through the normal orbit path.
   * Zooming in brings it back into `DISTANCE_RANGE` the usual way.
   */
  setCameraPose(pose: CameraPose): void {
    this.camera.set(orbitFromPose(pose));
  }

  /** Frame every part that is not hidden. */
  frameAll(animate = false): void {
    const bounds =
      this.visibleBounds() ?? assetsBounds([...this.assets.values()].map((asset) => asset.manifest));
    if (!bounds) return;
    this.camera.moveTo(
      { target: boundsCenter(bounds), distance: fitDistance(boundsRadius(bounds), this.aspect()) },
      animate,
    );
  }

  /**
   * Keep the look-at point near the assembly while panning.
   *
   * A free pan can park the camera in empty space, and "I cannot move the view"
   * then becomes "the parts disappeared" — with no landmark left, the only way
   * back is Fit. The look-at point stays within half the visible height, so the
   * centre of the assembly is always on screen even when its ends are not; the
   * floor keeps a small model pannable at close zoom, where half the visible
   * height is a few centimetres.
   */
  private clampPan(): void {
    const bounds =
      this.visibleBounds() ?? assetsBounds([...this.assets.values()].map((asset) => asset.manifest));
    if (!bounds) return;
    const centre = boundsCenter(bounds);
    const radius = Math.max(0.5, boundsRadius(bounds));
    const state = this.camera.current;
    const offset: Vec3 = [
      state.target[0] - centre[0],
      state.target[1] - centre[1],
      state.target[2] - centre[2],
    ];
    const distance = Math.hypot(offset[0], offset[1], offset[2]);
    // Half the visible height at the target's depth: past this the assembly's
    // centre is off screen and the drag stops telling the operator anything.
    const limit = Math.max(state.distance * Math.tan(FOV / 2), radius * 0.6);
    if (distance <= limit) return;
    const k = limit / distance;
    this.camera.set({
      ...state,
      target: [centre[0] + offset[0] * k, centre[1] + offset[1] * k, centre[2] + offset[2] * k],
    });
  }

  /** Jump to a named direction, keeping the framing distance. */
  setView(view: StandardView, animate = true): void {
    this.camera.moveView(view, animate);
    this.reportView();
  }

  /** Point the camera at one node and frame it. */
  focus(nodeId: string): void {
    const box = this.worldBox(nodeId);
    if (!box) return;
    const radius = Math.max(
      0.05,
      0.5 * Math.hypot(box.max[0] - box.min[0], box.max[1] - box.min[1], box.max[2] - box.min[2]),
    );
    const current = this.camera.current;
    this.camera.set({
      ...current,
      target: boundsCenter(box),
      distance: fitDistance(radius, this.aspect()) * (1.9 / FIT_MARGIN),
    });
    this.reportView();
  }

  /** Point the camera at a place, framed by a radius. Used by "focus an anchor". */
  focusPoint(position: Vec3, radius = 0.35): void {
    const current = this.camera.current;
    this.camera.set({ ...current, target: position, distance: Math.max(0.6, radius * 3.2) });
    this.reportView();
  }

  // ----------------------------------------------------------- presentation

  get explode(): number {
    return this.explodeAmount;
  }

  get explodeMode(): ExplodeMode {
    return this.explodeModeValue;
  }

  /** Separate the parts along the assembly's own axes. Presentation only. */
  setExplode(amount: number): void {
    this.explodeAmount = Math.min(1, Math.max(0, amount));
    this.placeAll();
    this.onExplodeChange?.(this.explodeAmount);
  }

  /**
   * Switch between separating every part and lifting whole modules.
   * Recomputes the offsets first: a module root's offset is the same either
   * way, but its children's offsets are zero in module mode.
   */
  setExplodeMode(mode: ExplodeMode): void {
    if (mode === this.explodeModeValue) return;
    this.explodeModeValue = mode;
    this.refreshPresentation();
    this.placeAll();
    this.onExplodeModeChange?.(mode);
  }

  get sectionState(): SectionState {
    return { ...this.section };
  }

  /**
   * Where the cut sits on its axis, in metres of the assembled model.
   *
   * The rail shows this instead of a bare 0–1 slider: an operator needs to know
   * *where* the plane is, and "0.2" of a normalised range means nothing.
   */
  get sectionPosition(): number | undefined {
    return sectionPlanePosition(this.modelBounds, this.section.axis, this.section.offset);
  }

  /** Turn the section plane on/off or move it. Clearing it restores the view. */
  setSection(patch: Partial<SectionState>): void {
    this.section = { ...this.section, ...patch };
    this.onSectionChange?.(this.sectionState);
  }

  /** Whether parts of a single-colour asset are told apart with the palette. */
  get partColors(): boolean {
    return this.usePartColors;
  }

  setPartColors(enabled: boolean): void {
    this.usePartColors = enabled;
    for (const { source, asset, tint } of this.mounted.values()) {
      if (tint) asset.tint(source, enabled ? tint : undefined);
    }
  }

  // ----------------------------------------------------------------- overlay

  /**
   * What an overlay needs to line up with the scene: the unclipped projection
   * and the CSS-pixel size of the canvas.
   */
  protected overlayView(): OverlayView | undefined {
    const rect = this.canvasRect();
    if (!rect) return undefined;
    return {
      viewProjection: this.cameraMatrices(rect.width, rect.height).viewProjection,
      width: rect.width,
      height: rect.height,
    };
  }

  /** Project a world point to CSS pixels, or `undefined` when it is behind the eye. */
  protected project(view: OverlayView, point: Vec3): { x: number; y: number } | undefined {
    return projectOnScreen(view.viewProjection, point, view.width, view.height);
  }

  /** Called after the frame is drawn, for overlays that must follow the camera. */
  protected afterRender(_frame: { width: number; height: number }): void {
    // Optional hook.
  }

  // ------------------------------------------------------------------ layout

  destroy(): void {
    if (this.disposed) return;
    this.disposed = true;
    void this.loop.stop();
    this.release();
    this.ground.destroy();
    this.sectionPlane.destroy();
    this.selectionLayer.remove();
    this.selectionLabel.remove();
    this.pivotMarker.remove();
    this.pivotRecover.remove();
    this.pivotPickHint.remove();
    this.pivotPickArmed = false;
    for (const asset of this.assets.values()) asset.destroy();
    this.assets.clear();
  }

  /** Width over height of the canvas; 1 before it has been laid out. */
  private aspect(): number {
    const rect = this.canvasRect();
    return rect ? rect.width / Math.max(1, rect.height) : 1;
  }

  private canvasRect(): DOMRect | undefined {
    const canvas = this.device.canvasContext?.canvas;
    if (!(canvas instanceof HTMLCanvasElement)) return undefined;
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return undefined;
    return rect;
  }

  private sourceFor(
    node: StageNode,
    assets = this.assets,
  ): { asset: LoadedAsset; source: ScenegraphNode; part: AssetManifestNode | undefined } | undefined {
    const asset = assets.get(node.assetId);
    if (!asset) return undefined;

    const id = node.assetNodeId ?? asset.manifest.rootId;
    const part = findAssetNode(asset.manifest, id);
    const source = asset.byNodeId.get(part?.id ?? id)
      ?? (part?.name ? asset.byNodeId.get(part.name) : undefined);
    return source ? { asset, source, part } : undefined;
  }

  private build(): void {
    const claimed = new Set<ScenegraphNode>();

    // Pass 1: one wrapper group per resolvable node.
    for (const node of this.nodes) {
      const resolved = this.sourceFor(node);
      if (!resolved || claimed.has(resolved.source)) {
        this.skipped.add(node.id);
        continue;
      }
      claimed.add(resolved.source);

      const group = new GroupNode({ id: `node:${node.id}` });
      this.groups.set(node.id, group);
      const base = new Matrix4(node.localMatrix);
      this.baseLocal.set(node.id, base);
      group.setMatrix(base);

      // Detach from the asset's own tree first: the document owns placement now.
      const sourceMatrix = new Matrix4(resolved.source.matrix);
      resolved.asset.parentOf.get(resolved.source)?.remove(resolved.source);
      resolved.source.setMatrix(new Matrix4());

      const tint =
        resolved.asset.tintable && this.usePartColors
          ? partColor(partIndex(resolved.asset.manifest, resolved.part?.id ?? resolved.source.id ?? node.id))
          : undefined;
      if (tint) resolved.asset.tint(resolved.source, tint);

      this.mounted.set(node.id, {
        group,
        source: resolved.source,
        asset: resolved.asset,
        sourceMatrix,
        localBounds: subtreeBounds(resolved.source),
        tint,
      });

      // Every scenegraph node under the part belongs to it, for visibility.
      const claim = (current: ScenegraphNode): void => {
        this.ownerOf.set(current, node.id);
        if (current instanceof GroupNode) for (const child of current.children) claim(child);
      };
      claim(resolved.source);
    }

    // Every independently mounted descendant is now detached. Measure only
    // the geometry that remains owned by each source, not its former subtree.
    for (const entry of this.mounted.values()) entry.localBounds = subtreeBounds(entry.source);

    // Pass 2: graft the wrappers onto each other, exactly like the document.
    for (const node of this.nodes) {
      const group = this.groups.get(node.id);
      if (!group) continue;
      this.parentIdOf.set(node.id, node.parentId);
      const entry = this.mounted.get(node.id);
      if (entry) group.add(entry.source);

      const parent = node.parentId ? this.groups.get(node.parentId) : undefined;
      (parent ?? this.root).add(group);
    }

    // A new node list is a new hierarchy: a hidden module's subtree is whatever
    // hangs under it now, not what hung there when the eye was clicked.
    this.resolveSuppressed();

    // The hierarchy and every group matrix were just replaced.
    this.poses.reset(this.poseSource, this.groups.keys());
    this.normalMatrices.clear();
  }

  /** Put every moved source node back where the file put it, and its colour back. */
  private release(): void {
    this.outline.clear();
    for (const { group, source, asset, tint, sourceMatrix } of this.mounted.values()) {
      group.remove(source);
      if (tint) asset.tint(source, undefined);
      source.setMatrix(sourceMatrix);
      asset.parentOf.get(source)?.add(source);
    }
    this.mounted.clear();
    this.ownerOf.clear();
    this.parentIdOf.clear();
    this.groups.clear();
    this.root.removeAll();
    this.skipped.clear();
    this.baseLocal.clear();
    this.explodeOffset.clear();
    this.modelBounds = undefined;
    // Nothing is mounted any more; a cached box would be a box of the last
    // assembly, waiting to be returned for an id the new one happens to reuse.
    this.poses.reset(this.poseSource, []);
    this.normalMatrices.clear();
  }

  private rebuildOutline(): void {
    const source = this.selection ? this.mounted.get(this.selection)?.source : undefined;
    this.outline.set(this.selection, source);
  }

  /**
   * Local matrices composed down the document's own parent chain.
   *
   * A copy is returned: callers invert and transpose it, and the cached matrix
   * must not be mutated by them.
   */
  private worldMatrixOf(nodeId: string): Matrix4 {
    const matrix = this.poses.worldMatrix(nodeId, this.poseSource);
    return matrix ? new Matrix4(matrix) : new Matrix4();
  }

  /**
   * Measure the assembled model and work out which way each part separates.
   *
   * Called after every rebuild and mode switch: reparenting a part changes
   * which way it separates, and a stale offset would push it along its old
   * axis. The bounds are taken at the assembled pose, not wherever the
   * explosion last left it, or toggling Parts/Modules would feed the moved
   * bounds back in and the offsets would drift.
   */
  private refreshPresentation(): void {
    for (const [nodeId, base] of this.baseLocal) this.groups.get(nodeId)?.setMatrix(base);
    // The matrices were just put back to the assembled pose, so every cached
    // world box is now the *exploded* one. Reading them here would compute the
    // new offsets from the previous separation — the drift this method exists
    // to avoid.
    this.poses.invalidate();
    this.normalMatrices.clear();

    const boxes: WorldBox[] = [];
    const geometry = new Map<string, WorldBox>();
    for (const nodeId of this.groups.keys()) {
      const box = this.worldBox(nodeId);
      if (box) {
        boxes.push(box);
        geometry.set(nodeId, box);
      }
    }
    this.modelBounds = unionBoxes(boxes);
    // Module centres include descendants. Use assembled boxes only: deriving
    // directions from an already exploded scene causes drift on mode switches.
    const subtree = new Map(geometry);
    for (const node of this.nodes) {
      const box = geometry.get(node.id);
      if (!box) continue;
      let parent = node.parentId;
      const seen = new Set<string>([node.id]);
      while (parent && !seen.has(parent)) {
        seen.add(parent);
        subtree.set(parent, unionBoxes([...(subtree.has(parent) ? [subtree.get(parent)!] : []), box])!);
        parent = this.parentIdOf.get(parent);
      }
    }

    this.explodeOffset.clear();
    const offsets = explodeOffsets(
      this.nodes.map((node) => ({
        id: node.id,
        parentId: node.parentId,
        position: node.position,
        rotation: node.rotation,
        parentWorldInverse: node.parentId
          ? Array.from(this.worldMatrixOf(node.parentId).invert().toArray()) : undefined,
        worldCenter: (() => {
          const box = this.explodeModeValue === 'modules' ? subtree.get(node.id) : geometry.get(node.id) ?? subtree.get(node.id);
          return box ? boundsCenter(box) : undefined;
        })(),
      })),
      this.modelBounds,
      undefined,
      this.explodeModeValue,
    );
    for (const [nodeId, offset] of offsets) this.explodeOffset.set(nodeId, offset);
  }

  /** Apply every node's base pose plus its share of the explosion. */
  private placeAll(): void {
    for (const nodeId of this.baseLocal.keys()) this.place(nodeId, this.baseLocal.get(nodeId)!);
    // Every node may have moved, but the hierarchy did not: one invalidation
    // for the batch, not one per node.
    this.poses.invalidate();
    this.normalMatrices.clear();
    // The floor follows the explosion — a part pushed down must not go through
    // it — but not a live pose; see `setNodeMatrix`.
    this.ground.setBounds(this.visibleBounds() ?? this.modelBounds);
  }

  private place(nodeId: string, base: Matrix4): void {
    const group = this.groups.get(nodeId);
    if (!group) return;

    const offset = this.explodeOffset.get(nodeId);
    if (this.explodeAmount === 0 || !offset) {
      group.setMatrix(base);
      return;
    }
    const matrix = base.clone();
    // Offsets are in the parent's frame. Postmultiplying a translation would
    // rotate/scale it by this node's own transform a second time.
    matrix[12] = matrix[12]! + offset[0] * this.explodeAmount;
    matrix[13] = matrix[13]! + offset[1] * this.explodeAmount;
    matrix[14] = matrix[14]! + offset[2] * this.explodeAmount;
    group.setMatrix(matrix);
  }

  private isHidden(node: ScenegraphNode): boolean {
    const owner = this.ownerOf.get(node);
    if (owner === undefined) return false;
    if (this.suppressedTree.has(owner)) return true;

    // A stray pivot can put a part kilometres outside the assembly. Such a
    // triangle still enters the rasteriser and its clipped edge paints a long
    // line across the viewport, which reads as a rendering fault. Skip models
    // that are absurdly far from the assembly; the pivot marker already tells
    // the operator where the part went.
    const posed = this.baseLocal.get(owner);
    const bounds = this.modelBounds;
    if (!posed || !bounds) return false;
    const centre = boundsCenter(bounds);
    const radius = Math.max(1, boundsRadius(bounds) * 50);
    return Math.hypot(
      (posed[12] ?? 0) - centre[0],
      (posed[13] ?? 0) - centre[1],
      (posed[14] ?? 0) - centre[2],
    ) > radius;
  }

  /**
   * View and projection for the current camera.
   *
   * With `section`, the near plane is swapped for the section plane when it
   * is on: WebGL has no `glClipPlane`, and an oblique frustum clips at the
   * plane without a shader edit. Picking and overlays call this *without* the
   * clip so their projection still matches the x/y the user sees.
   */
  private cameraMatrices(width: number, height: number, section = false): { eye: Vec3; viewProjection: Matrix4 } {
    const { eye, target } = this.camera.eye();
    const view = new Matrix4().lookAt({ eye, center: target, up: [0, 1, 0] });
    const distance = this.camera.current.distance;
    const projection = new Matrix4().perspective({
      fovy: FOV,
      aspect: width / Math.max(1, height),
      near: Math.max(0.01, distance / 500),
      far: distance * 200 + 100,
    });

    if (section && this.section.enabled) {
      const plane = sectionPlaneInView(
        Array.from(view.toArray()),
        this.modelBounds,
        this.section.axis,
        this.section.offset,
      );
      if (plane) projection.fromArray(obliqueNearPlane(Array.from(projection.toArray()), plane));
    }

    // WebGPU clips z to [0, 1]; the projection above is OpenGL-style [-1, 1].
    // Convert after the section edit so the plane lands on z = 0.
    if (this.backend === 'webgpu') {
      projection.fromArray(toZeroToOneClip(Array.from(projection.toArray())));
    }

    return { eye, viewProjection: projection.multiplyRight(view) };
  }

  private reportView(): void {
    const view = this.camera.view;
    if (view === this.reportedView) return;
    this.reportedView = view;
    this.onViewChange?.(view);
  }

  private setHover(nodeId: string | undefined): void {
    this.element.classList.toggle('is-over-part', nodeId !== undefined);
    if (nodeId === this.hoverId) return;
    this.hoverId = nodeId;
    this.onHover?.(nodeId);
  }

  /** Ray-cast a pointer onto a horizontal plane at `planeY`, in world metres. */
  private pointOnPlane(clientX: number, clientY: number, planeY: number): Vec3 | undefined {
    const canvas = this.device.canvasContext?.canvas;
    if (!(canvas instanceof HTMLCanvasElement)) return undefined;
    const rect = canvas.getBoundingClientRect();
    const { viewProjection } = this.cameraMatrices(rect.width, rect.height);
    const ray = viewRay(
      viewProjection,
      ((clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1,
      1 - ((clientY - rect.top) / Math.max(1, rect.height)) * 2,
      Math.max(0.01, this.camera.current.distance / 500),
    );
    if (!ray || Math.abs(ray.direction[1]) < 1e-6) return undefined;
    const t = (planeY - ray.origin[1]) / ray.direction[1];
    if (!Number.isFinite(t)) return undefined;
    return [
      ray.origin[0] + ray.direction[0] * t,
      ray.origin[1] + ray.direction[1] * t,
      ray.origin[2] + ray.direction[2] * t,
    ];
  }

  private attachInput(): void {
    const canvas = this.device.canvasContext?.canvas;
    if (!(canvas instanceof HTMLCanvasElement)) return;

    // A right-drag pans, so the browser menu must not open on the way out.
    canvas.addEventListener('contextmenu', (event) => event.preventDefault());

    canvas.addEventListener('pointerdown', (event) => {
      // Move mode is explicit: only a primary drag that starts on the selected
      // part translates it. Every other gesture keeps the camera contract.
      if (this.nodePlacementArmed && event.button === 0 && !event.shiftKey && this.selection) {
        const hit = this.pick(event.clientX, event.clientY);
        const box = hit && hit === this.selection ? this.worldBox(hit) : undefined;
        if (hit && box) {
          const planeY = (box.min[1] + box.max[1]) / 2;
          const start = this.pointOnPlane(event.clientX, event.clientY, planeY);
          if (start) {
            this.placement = { nodeId: hit, planeY, start };
            this.dragMode = 'place';
            this.dragging = true;
            this.lastPointer = { x: event.clientX, y: event.clientY };
            this.pressAt = { x: event.clientX, y: event.clientY };
            canvas.setPointerCapture(event.pointerId);
            canvas.classList.add('is-dragging');
            this.camera.interrupt();
            this.reportView();
            return;
          }
        }
      }

      // Taking over the camera mid-flight is what an operator expects; the
      // transition must not fight the pointer.
      // Middle and right drag pan, as in every CAD viewer; Shift+left does the
      // same for a trackpad without a middle button. Left alone orbits.
      this.dragMode = event.button === 1 || event.button === 2 || event.shiftKey ? 'pan' : 'orbit';
      this.dragging = true;
      this.lastPointer = { x: event.clientX, y: event.clientY };
      this.pressAt = { x: event.clientX, y: event.clientY };
      canvas.setPointerCapture(event.pointerId);
      canvas.classList.add('is-dragging');
      // Middle-drag would otherwise start the browser's autoscroll and swallow
      // every pointermove after the first.
      if (event.button === 1) event.preventDefault();
      this.camera.interrupt();
      this.reportView();
    });

    canvas.addEventListener('pointermove', (event) => {
      if (!this.dragging) {
        // Hover feedback: a part under the pointer is clickable.
        this.setHover(this.pick(event.clientX, event.clientY));
        return;
      }
      const dx = event.clientX - this.lastPointer.x;
      const dy = event.clientY - this.lastPointer.y;
      this.lastPointer = { x: event.clientX, y: event.clientY };
      if (this.dragMode === 'place' && this.placement) {
        const point = this.pointOnPlane(event.clientX, event.clientY, this.placement.planeY);
        if (point) {
          this.onNodePlaceMove?.(this.placement.nodeId, [
            point[0] - this.placement.start[0],
            point[1] - this.placement.start[1],
            point[2] - this.placement.start[2],
          ]);
        }
        return;
      }
      if (this.dragMode === 'pan') {
        const rect = canvas.getBoundingClientRect();
        // One pixel at the target's depth: the same projection the ground grid
        // and the measurement overlay use, so a pan tracks the pointer instead
        // of racing it when zoomed in.
        this.camera.panBy(dx, dy, this.camera.current.distance * pixelScale(FOV, rect.height));
        this.clampPan();
      } else {
        this.camera.orbitBy(dx, dy);
      }
      this.reportView();
    });

    const endDrag = (event: PointerEvent): void => {
      this.dragging = false;
      this.dragMode = undefined;
      canvas.classList.remove('is-dragging');
      if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
    };

    canvas.addEventListener('pointerup', (event) => {
      const mode = this.dragMode;
      const placement = this.placement;
      endDrag(event);
      this.placement = undefined;

      if (mode === 'place' && placement) {
        const point = this.pointOnPlane(event.clientX, event.clientY, placement.planeY);
        if (point) {
          this.onNodePlaceEnd?.(placement.nodeId, [
            point[0] - placement.start[0],
            point[1] - placement.start[1],
            point[2] - placement.start[2],
          ]);
        }
        return;
      }

      // An orbit ends with the pointer far from where it started; a click does not.
      const press = this.pressAt;
      this.pressAt = undefined;
      // Only a primary click selects. A right press is a pan that happened to
      // stay put; turning that into "select whatever is under the cursor" makes
      // the pan gesture unpredictable at its cheapest moment.
      if (mode === 'pan' || (event.button !== 0 && event.button !== -1)) return;
      if (!press || Math.hypot(event.clientX - press.x, event.clientY - press.y) > CLICK_TOLERANCE) return;

      if (this.pivotPickArmed && this.pivotPoint && this.onPivotPick) {
        const rect = canvas.getBoundingClientRect();
        const { viewProjection } = this.cameraMatrices(rect.width, rect.height);
        const ray = viewRay(
          viewProjection,
          (event.clientX - rect.left) / Math.max(1, rect.width) * 2 - 1,
          1 - (event.clientY - rect.top) / Math.max(1, rect.height) * 2,
          Math.max(0.01, this.camera.current.distance / 500),
        );
        const { eye, target } = this.camera.eye();
        const normal: Vec3 = [target[0] - eye[0], target[1] - eye[1], target[2] - eye[2]];
        const denominator = ray
          ? ray.direction[0] * normal[0] + ray.direction[1] * normal[1] + ray.direction[2] * normal[2]
          : 0;
        if (ray && Math.abs(denominator) > 1e-6) {
          const offset: Vec3 = [
            this.pivotPoint[0] - ray.origin[0],
            this.pivotPoint[1] - ray.origin[1],
            this.pivotPoint[2] - ray.origin[2],
          ];
          const t =
            (offset[0] * normal[0] + offset[1] * normal[1] + offset[2] * normal[2]) / denominator;
          this.onPivotPick([
            ray.origin[0] + ray.direction[0] * t,
            ray.origin[1] + ray.direction[1] * t,
            ray.origin[2] + ray.direction[2] * t,
          ]);
        }
        this.armPivotPick(false);
        this.pivotHint.style.display = 'none';
        this.pivotHintSuppressed = true;
        window.setTimeout(() => { this.pivotHintSuppressed = false; }, 1200);
        return;
      }

      const hit = this.pick(event.clientX, event.clientY);
      this.setSelection(hit);
      this.setHover(hit);
      this.onSelect?.(hit);
    });

    canvas.addEventListener('pointercancel', (event) => {
      this.pressAt = undefined;
      if (this.placement) this.onNodePlaceCancel?.(this.placement.nodeId);
      this.placement = undefined;
      endDrag(event);
    });

    // The pivot ring is a real handle: dragging it changes the document value
    // through onPivotMove, not a presentation-only offset.
    // The guide SVG was inserted first; the handle is the first div child.
    const ring = this.pivotMarker.querySelector('div') as HTMLDivElement | null;
    ring?.addEventListener('pointerenter', () => {
      if (!this.pivotHintSuppressed && this.pivotMarker.dataset.offscreen !== 'true' && !this.pivotDragStart) {
        this.pivotHint.style.display = '';
        ring.style.borderColor = '#ffd9a0';
        ring.style.background = 'rgba(255,180,84,.36)';
      }
    });
    ring?.addEventListener('pointerleave', () => {
      this.pivotHint.style.display = 'none';
      ring.style.borderColor = '#ffb454';
      ring.style.background = 'rgba(255,180,84,.22)';
    });
    ring?.addEventListener('pointerdown', (event: PointerEvent) => {
      // Only the primary button starts a document edit; a right-click belongs
      // to the orbit camera, not to the pivot.
      if (event.button !== 0 || !this.pivotPoint) return;
      event.stopPropagation();
      event.preventDefault();
      this.pivotPreview = undefined;
      this.pivotDragStart = {
        x: event.clientX,
        y: event.clientY,
        point: [...this.pivotPoint] as Vec3,
      };
      ring.style.cursor = 'grabbing';
      this.pivotHint.textContent = 'Release to place · Shift locks an axis';
      this.pivotHint.style.display = '';
      ring.setPointerCapture(event.pointerId);
    });
    ring?.addEventListener('pointermove', (event: PointerEvent) => {
      const start = this.pivotDragStart;
      if (!start || !ring.hasPointerCapture(event.pointerId)) return;
      const { right, up, scale } = this.pivotDragBasis();
      let dx = (event.clientX - start.x) * scale;
      let dy = -(event.clientY - start.y) * scale;
      if (event.shiftKey) {
        // Shift locks to the dominant screen direction, so a nudge along an
        // axis does not drift in the other two.
        if (Math.abs(dx) >= Math.abs(dy)) dy = 0;
        else dx = 0;
      }
      const next: Vec3 = [
        start.point[0] + right[0] * dx + up[0] * dy,
        start.point[1] + right[1] * dx + up[1] * dy,
        start.point[2] + right[2] * dx + up[2] * dy,
      ];
      this.pivotPreview = next;
      this.onPivotMove?.(next);
    });
    const endPivotDrag = (): void => {
      const preview = this.pivotPreview;
      this.pivotDragStart = undefined;
      this.pivotPreview = undefined;
      if (ring) ring.style.cursor = 'grab';
      this.pivotHint.textContent = 'Drag to move · Shift locks an axis';
      this.pivotHint.style.display = 'none';
      // One value, one undo record. Live movement only previews the marker.
      if (preview && this.onPivotMoveEnd) this.onPivotMoveEnd(preview);
    };
    ring?.addEventListener('lostpointercapture', endPivotDrag);
    ring?.addEventListener('pointercancel', endPivotDrag);

    window.addEventListener('keydown', (event: KeyboardEvent) => {
      if (event.key === 'Escape' && this.pivotPickArmed) this.armPivotPick(false);
    });

    // Pointer-only would leave the most precise control unreachable by
    // keyboard: the three Inspector inputs handle large moves, arrow keys
    // handle a nudge from the thing the operator is actually looking at.
    ring?.addEventListener('keydown', (event: KeyboardEvent) => {
      if (!this.pivotPoint) return;
      const step = (event.shiftKey ? 0.05 : 0.01) / Math.max(0.2, this.camera.current.distance);
      const delta: Record<string, Vec3> = {
        ArrowLeft: [-step, 0, 0],
        ArrowRight: [step, 0, 0],
        ArrowUp: [0, step, 0],
        ArrowDown: [0, -step, 0],
      };
      const move = delta[event.key];
      if (!move) return;
      event.preventDefault();
      const { right, up } = this.pivotDragBasis();
      this.onPivotMoveEnd?.([
        this.pivotPoint[0] + right[0] * move[0] + up[0] * move[1],
        this.pivotPoint[1] + right[1] * move[0] + up[1] * move[1],
        this.pivotPoint[2] + right[2] * move[0] + up[2] * move[1],
      ]);
    });

    canvas.addEventListener('pointerleave', () => this.setHover(undefined));

    canvas.addEventListener(
      'wheel',
      (event) => {
        event.preventDefault();
        // A trackpad swipes sideways far more than it does vertically, and on
        // one there is no middle button to pan with. Treating that gesture as a
        // pan is what the surface implies; everything else stays a zoom, which
        // is what a wheel is for.
        if (Math.abs(event.deltaX) > Math.abs(event.deltaY) * 1.5) {
          const rect = canvas.getBoundingClientRect();
          // Same sense as a pointer drag: the content follows the gesture.
          this.camera.panBy(
            event.deltaX,
            event.deltaY,
            this.camera.current.distance * pixelScale(FOV, rect.height),
          );
          this.clampPan();
        } else {
          this.camera.zoomBy(event.deltaY);
        }
        this.reportView();
      },
      { passive: false },
    );
  }

  private render({ device, canvasContext, width, height }: AnimationProps): void {
    if (this.disposed) return;

    this.camera.step(performance.now());
    this.onCameraChange?.({ yaw: this.camera.current.yaw, pitch: this.camera.current.pitch });

    const { eye, viewProjection } = this.cameraMatrices(width, height, true);
    this.updateOutline(viewProjection, width, height);

    // glTF materials read `pbrProjection`, not a generic projection uniform.
    const poseEpoch = this.poses.changes;
    this.root.traverse((node, { worldMatrix }) => {
      if (!(node instanceof ModelNode) || this.isHidden(node)) return;
      // The normal matrix is the inverse transpose of the model matrix, which
      // only changes when the node moves. Inverting a 4×4 per model per frame
      // was the single most expensive thing in this loop.
      const cached = this.normalMatrices.get(node);
      let normalMatrix: number[];
      if (cached && cached.epoch === poseEpoch) {
        normalMatrix = cached.value;
      } else {
        const computed = Array.from(worldMatrix.clone().invert().transpose().toArray());
        computed[12] = 0;
        computed[13] = 0;
        computed[14] = 0;
        this.normalMatrices.set(node, { epoch: poseEpoch, value: computed });
        normalMatrix = computed;
      }
      node.model.shaderInputs.setProps({
        pbrProjection: {
          modelViewProjectionMatrix: viewProjection.clone().multiplyRight(worldMatrix),
          modelMatrix: worldMatrix,
          normalMatrix,
          camera: eye,
        },
        lighting: STAGE_LIGHTING,
      });
    });

    // One CSS pixel, in world units at unit distance: what keeps the grid a pixel wide.
    const canvas = canvasContext.canvas;
    const cssHeight = canvas instanceof HTMLCanvasElement ? canvas.clientHeight : height;
    this.ground.update(viewProjection, eye, pixelScale(FOV, cssHeight));
    this.sectionPlane.update(viewProjection, this.modelBounds, this.section);

    const framebuffer = canvasContext.getCurrentFramebuffer({ depthStencilFormat: 'depth24plus' });
    const renderPass = device.beginRenderPass({ framebuffer, clearColor: [...STAGE_CLEAR_COLOR] });
    this.ground.draw(renderPass);
    this.root.traverse((node) => {
      if (node instanceof ModelNode && !this.isHidden(node)) node.draw(renderPass);
    });
    // After the scene: the shell reads the depth the models just wrote.
    if (this.hasOutline) this.outline.draw(renderPass);
    this.sectionPlane.draw(renderPass);
    renderPass.end();

    this.updatePivotMarker();
    this.updateSelectionLocator();
    this.afterRender({ width, height });
  }

  /** Project the twelve world-AABB edges using the same camera as the canvas. */
  private updateSelectionLocator(): void {
    // A flung part's AABB projects as a pair of long lines across the viewport.
    // The edge marker already says where the pivot went; those rays only add
    // noise and look like a rendering fault.
    if (this.pivotOffscreen) {
      this.selectionLayer.style.display = 'none';
      this.selectionLabel.style.display = 'none';
      return;
    }
    const id = this.selection;
    const box = id && !this.suppressed.has(id) ? this.worldBox(id) : undefined;
    const view = box ? this.overlayView() : undefined;
    const hide = (): void => {
      this.selectionLayer.style.display = 'none';
      this.selectionLabel.style.display = 'none';
    };
    if (!id || !box || !view || view.width < 80 || view.height < 80 ||
        !this.survivesSection(box) || ![...box.min, ...box.max].every(Number.isFinite)) {
      hide();
      return;
    }
    const points = Array.from({ length: 8 }, (_, index) => this.project(view, [
      index & 1 ? box.max[0] : box.min[0],
      index & 2 ? box.max[1] : box.min[1],
      index & 4 ? box.max[2] : box.min[2],
    ]));
    // Never connect an edge across the eye plane, which would create huge,
    // mirrored lines. Fully offscreen parts do not pin a misleading label.
    if (points.some((point) => !point || !Number.isFinite(point.x) || !Number.isFinite(point.y))) {
      hide();
      return;
    }
    const projected = points as { x: number; y: number }[];
    const xs = projected.map((point) => point.x);
    const ys = projected.map((point) => point.y);
    if (Math.max(...xs) < 0 || Math.min(...xs) > view.width ||
        Math.max(...ys) < 0 || Math.min(...ys) > view.height) {
      hide();
      return;
    }
    this.selectionLayer.style.display = '';
    this.selectionLayer.setAttribute('viewBox', `0 0 ${view.width} ${view.height}`);
    this.selectionLayer.setAttribute('width', String(view.width));
    this.selectionLayer.setAttribute('height', String(view.height));
    const edges: string[] = [];
    for (let index = 0; index < 8; index++) {
      for (const bit of [1, 2, 4]) {
        if (index & bit) continue;
        const a = projected[index]!;
        const b = projected[index | bit]!;
        edges.push(`M${a.x},${a.y}L${b.x},${b.y}`);
      }
    }
    this.selectionBox.setAttribute('d', edges.join(''));
    // While a joint pivot is being edited the Inspector already names the
    // part and the viewport draws a pivot gizmo; the floating name card would
    // sit on top of the angle readout it is meant to help interpret.
    if (this.pivotPoint) {
      this.selectionLabel.style.display = 'none';
      return;
    }
    const anchor = projected.reduce((best, point) => point.y < best.y ? point : best);
    // Sized to the name: a fixed 150 px cut every renamed part down to an
    // ellipsis while the viewport beside it was empty. 6.6 px per character is
    // the 12 px system font's average advance, and 240 px keeps the card from
    // covering the part it names.
    const labelWidth = Math.min(Math.max(150, id.length * 6.6 + 26), 240, view.width - 24);
    const x = Math.max(12, Math.min(view.width - labelWidth - 12, anchor.x + 24));
    const y = Math.max(12, Math.min(view.height - 72, anchor.y - 64));
    this.selectionLeader.setAttribute('d', `M${anchor.x},${anchor.y}L${x},${y + 26}`);
    this.selectionLabel.style.display = '';
    this.selectionLabel.style.width = `${labelWidth}px`;
    this.selectionLabel.style.left = `${x}px`;
    this.selectionLabel.style.top = `${y}px`;
    if (this.selectionLabel.dataset.nodeId !== id) {
      this.selectionLabel.dataset.nodeId = id;
      this.selectionLabel.replaceChildren();
      const name = document.createElement('div');
      name.style.cssText = 'font-weight:650;overflow:hidden;text-overflow:ellipsis';
      name.textContent = id;
      const hint = document.createElement('div');
      hint.style.cssText = 'font-size:10px;color:#48676a';
      hint.textContent = 'Selection';
      this.selectionLabel.append(name, hint);
      this.selectionLabel.title = `${id} — world-axis bounds, visible through geometry`;
    }
  }

  private updateOutline(viewProjection: Matrix4, width: number, height: number): void {
    const nodeId = this.selection;
    if (!nodeId || !this.hasOutline) return;

    const box = this.worldBox(nodeId);
    const center: Vec3 = box ? boundsCenter(box) : [0, 0, 0];

    const canvas = this.device.canvasContext?.canvas;
    const cssWidth = canvas instanceof HTMLCanvasElement ? canvas.clientWidth : width;
    const pixelRatio = cssWidth > 0 ? width / cssWidth : 1;

    this.outline.update(viewProjection, this.worldMatrixOf(nodeId), center, width, height, pixelRatio);
  }
}
