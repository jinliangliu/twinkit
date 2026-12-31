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
import type { Device, Framebuffer, RenderPass } from '@luma.gl/core';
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
  axisAngleToQuaternion,
  boundsCenter,
  boundsRadius,
  explodeOffsets,
  findAssetNode,
  obliqueNearPlane,
  rotateVectorByQuaternion,
  sectionPlaneInView,
  sectionPlanePosition,
  toZeroToOneClip,
  unionBoxes,
  withDescendants,
  type ExplodeMode,
  type SectionAxis,
} from '@twinkit/core';
import type { AssetManifestNode, Quat, Vec3 } from '@twinkit/protocol';

import { loadViewportAsset, type AssetInstance, type LoadedAsset, type ViewportAsset } from './assets.js';
import {
  FOV,
  FIT_MARGIN,
  eyeFromOrbit,
  fitDistance,
  orthographicHalfHeight,
  orbitFromPose,
  OrbitCamera,
  poseFromOrbit,
  type CameraPose,
  type OrbitState,
  type StandardView,
  VIEW_ANGLES,
} from './camera.js';
import { createRenderDevice, type Backend } from './device.js';
import { partColor, partIndex, pixelScale, STAGE_CLEAR_COLOR, STAGE_LIGHTING } from './look.js';
import { HighlightSet, SelectionOutline } from './outline.js';
import { SectionPlane } from './section-plane.js';
import { projectOnScreen, rayBox, subtreeBounds, viewRay, type WorldBox } from './picking.js';
import { PoseCache, type PoseSource } from './pose-cache.js';
import { StageGround } from './stage-ground.js';
import { SubViewBackdrop } from './subview-backdrop.js';
import { subViewOrbit, subtreeIds } from './subview.js';
import {
  collapsedRect,
  rectContains,
  splitLayout,
  SUB_VIEW_LIMITS,
  type Rect,
  type SubViewSide,
} from './viewport-split.js';
import { cardToDevice, toBackendRect, yOriginFor, type YOrigin } from './view-rect.js';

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

/** The sub view window: off by default, and it never changes the main camera. */
export interface SubViewState {
  enabled: boolean;
  /** Which corner the window sits in. */
  side: SubViewSide;
  /** Preferred width in CSS pixels; clamped by `SUB_VIEW_LIMITS`. */
  widthPx: number;
}

/** What the sub view is currently showing, for the DOM frame and the HUD. */
export interface SubViewStatus extends SubViewState {
  targetId: string | undefined;
  /** Mounted nodes in the target's subtree, including the target. */
  partCount: number;
  /** Why the window has nothing to draw, when it does not. */
  reason: 'disabled' | 'too-small' | 'no-selection' | 'no-geometry' | undefined;
}

/**
 * A fixed-view card: one frozen camera, one subtree, one rectangle.
 *
 * Cards are pure view state. They never enter the definition, and the twin
 * never hears about them.
 */
export interface CardViewSpec {
  /** Stable id; the shell uses it to remember which cards an operator opened. */
  id: string;
  /** Node id whose subtree the card shows. */
  target: string | undefined;
  /** Canvas-local CSS rectangle. Omit only for the auto-laid-out legacy window. */
  rect?: Rect;
  /** True for the legacy single window, whose rectangle the stage lays out. */
  auto?: boolean;
  /** Fixed orientation in degrees. Defaults to the standard isometric angle. */
  yaw?: number;
  pitch?: number;
  /** Breathing room as a multiplier on the target box; 1.16 is the default. */
  framing?: number;
  projection?: 'perspective' | 'orthographic';
  /** Repeat the selection silhouette. On unless explicitly off. */
  outline?: boolean;
}

/** What a card is showing, for its DOM frame. */
export interface CardStatus {
  id: string;
  targetId: string | undefined;
  /** Mounted nodes in the target's subtree, including the target. */
  partCount: number;
  /** Canvas-local CSS rectangle, or `undefined` when nothing can be shown. */
  rect: Rect | undefined;
  reason: 'no-target' | 'no-geometry' | 'too-small' | undefined;
}

interface CardState {
  spec: CardViewSpec;
  targetId: string | undefined;
  orbit: OrbitState;
  halfHeight?: number;
  ids: ReadonlySet<string>;
  path: ReadonlySet<string>;
  /** Draw order; a node drawn by this card has bit `index + 1` set. */
  index: number;
}

/** One traversed model, with everything a pass needs except the projection. */
interface DrawEntry {
  node: ModelNode;
  worldMatrix: Matrix4;
  normalMatrix: number[];
  /** Bit 0 = main view; bit `i + 1` = card `i`. */
  mask: number;
}

/** What a projection needs from a camera: an eye and an orbit state. */
interface CameraLike {
  eye(): { eye: Vec3; target: Vec3 };
  current: OrbitState;
  halfHeight?: number;
}

/** One bit per card: a 32-bit mask leaves room for the main view and 30 cards. */
export const CARD_LIMITS = { maxCards: 8 } as const;

/** The legacy single window's card id, so the shell can find it after a rewrite. */
export const LEGACY_SUB_ID = 'sub';

/** Breathing room around a card's target box. */
const CARD_FRAMING = 1.16;

function specAngles(spec: CardViewSpec): { yaw: number; pitch: number } {
  return {
    yaw: Number.isFinite(spec.yaw) ? (spec.yaw as number) : VIEW_ANGLES.iso.yaw,
    pitch: Number.isFinite(spec.pitch) ? (spec.pitch as number) : VIEW_ANGLES.iso.pitch,
  };
}

function sameRect(a: Rect | undefined, b: Rect | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/** A frozen camera: an orbit state and the eye it implies, nothing else. */
function frozenCamera(orbit: OrbitState, halfHeight?: number): CameraLike {
  return { current: orbit, halfHeight, eye: () => eyeFromOrbit(orbit) };
}

/** One camera, one rectangle, one set of nodes: a single pass of the frame. */
interface ViewPass {
  /** Top-left rectangle in device pixels, for the projection's aspect. */
  rect: Rect;
  /** The same rectangle in the backend's own origin, for viewport and scissor. */
  gl: Rect;
  camera: CameraLike;
  /** Bit in a node's mask that selects this pass. 0 is the main view. */
  bit: number;
  /** The floor belongs to the main view; the sub view frames parts only. */
  ground: boolean;
  /** Selection silhouette: main view only. */
  outline: boolean;
  /** Section clip: main view only (a cut inside a 320 px window reads as a bug). */
  section: boolean;
  /** Opaque backdrop first: only the sub view needs it. */
  backdrop: boolean;
}

/**
 * What an instance is made of, excluding anything a pose edit can change.
 * `source` and `cut` hold template nodes, which are stable for a loaded asset;
 * instances are per-node even when their identity is identical.
 */
interface InstanceIdentity {
  asset: LoadedAsset;
  source: ScenegraphNode;
  cut: ReadonlySet<ScenegraphNode>;
}

function sameIdentity(a: InstanceIdentity, b: InstanceIdentity): boolean {
  return a.asset === b.asset && a.source === b.source &&
    a.cut.size === b.cut.size && [...a.cut].every((node) => b.cut.has(node));
}

interface InstancePlan {
  instance: AssetInstance;
  identity: InstanceIdentity;
}

interface Mounted {
  group: GroupNode;
  source: ScenegraphNode;
  asset: LoadedAsset;
  instance: AssetInstance;
  /** The part's bounds in its own space; its geometry does not change. */
  localBounds: WorldBox | undefined;
  /** The palette colour, when the asset is offered one. */
  tint: readonly [number, number, number] | undefined;
  identity: InstanceIdentity;
}

/** A click is a press that moved less than this many CSS pixels. */
const CLICK_TOLERANCE = 4;

export class Stage {
  readonly element: HTMLDivElement;
  /** Which backend the device actually got, not which one was requested. */
  readonly backend: Backend;
  /**
   * Where this backend measures `viewport` / `scissorRect` from. A single value
   * per stage: the backend never changes after the device is up.
   */
  private readonly yOrigin: YOrigin;

  protected readonly device: Device;
  protected readonly root = new GroupNode({ id: 'stage-root' });

  private readonly loop: AnimationLoop;
  private readonly outline: SelectionOutline;
  private readonly highlights: HighlightSet;
  private readonly highlightIds = new Set<string>();
  private readonly sectionPlane: SectionPlane;
  private readonly ground: StageGround;
  private readonly camera = new OrbitCamera();
  private readonly backdrop: SubViewBackdrop;
  /**
   * Scratch matrix for per-model view-projection composition. Reused across
   * every model and every pass so a 1000-node frame allocates no Matrix4.
   * `ShaderInputs.setProps` resolves module uniforms immediately and does not
   * retain the matrix reference.
   */
  private readonly mvpScratch = new Matrix4();
  /**
   * Fixed-view cards, by id, in draw order.
   *
   * A card holds an `OrbitState`, not an `OrbitCamera`: there is no step, no
   * transition and no gesture path, which is what "static display" means here.
   */
  private readonly cardStates = new Map<string, CardState>();
  private cardMaskKey = '';
  private visibilityRevision = 0;
  private drawEntryCache?: { pose: number; structure: number; visibility: number; masks: string; entries: DrawEntry[] };
  private readonly cardMasks = new Map<string, number>();
  private readonly cardProjectionCache = new WeakMap<OrbitState, Map<string, { eye: Vec3; viewProjection: Matrix4 }>>();
  private subViewState: SubViewState = { enabled: false, side: 'bottom-right', widthPx: 320 };
  /** The legacy window's target, mirrored into its card. */
  private subTarget: string | undefined;
  /** Which surface the gesture in flight started on. */
  private gestureSurface: 'main' | 'sub' = 'main';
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
  private reportedSubCamera: { yaw: number; pitch: number } | undefined;
  private section: SectionState = { enabled: false, axis: 'y', offset: 0 };
  /** 0 = assembled, 1 = fully separated. */
  private explodeAmount = 0;
  private explodeModeValue: ExplodeMode = 'parts';
  private usePartColors = true;
  private dragging = false;
  /** What the current drag is doing. A gesture picks its mode on pointerdown. */
  private dragMode: 'orbit' | 'pan' | 'place' | 'none' | undefined;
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
  private structureVersion = 0;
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
  /** Called when the sub view is enabled, retargeted or resized. */
  onSubViewChange: ((status: SubViewStatus) => void) | undefined;
  /** Called when the card set, a target or a rectangle changes. */
  onCardsChange: ((cards: readonly CardStatus[]) => void) | undefined;
  /** Called every frame the sub view's orbit changes, for an axis triad. */
  onSubCameraChange: ((camera: { yaw: number; pitch: number }) => void) | undefined;

  protected constructor(host: HTMLDivElement, device: Device, backend: Backend, options: StageOptions) {
    this.element = host;
    this.device = device;
    this.backend = backend;
    this.yOrigin = yOriginFor(backend);
    this.element.dataset.backend = backend;

    const canvas = device.canvasContext?.canvas;
    if (canvas instanceof HTMLCanvasElement && options.label) {
      canvas.setAttribute('aria-label', options.label);
    }

    this.outline = new SelectionOutline(device);
    this.highlights = new HighlightSet(device);
    this.sectionPlane = new SectionPlane(device);
    this.ground = new StageGround(device);
    this.backdrop = new SubViewBackdrop(device);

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
          const loaded = await loadViewportAsset(this.device, asset, options);
          if (this.disposed) { loaded.destroy(); return; }
          this.assets.set(asset.assetId, loaded);
          this.assetKeys.set(asset.assetId, JSON.stringify([asset.glbUrl, asset.manifest]));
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
    const version = this.structureVersion;
    const next = new Map<string, LoadedAsset>();
    const keys = new Map<string, string>();
    const owned = new Set<LoadedAsset>();
    let prepared: Map<string, InstancePlan> | undefined;
    let state: 'pending' | 'committed' | 'discarded' = 'pending';
    const discard = (): void => {
      if (state !== 'pending') return;
      state = 'discarded';
      // A replacement never reuses instances: its assets may be different.
      // Every prepared instance therefore belongs to the candidate.
      for (const plan of prepared?.values() ?? []) plan.instance.destroy();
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
      for (const node of nodes) {
        if (!this.sourceFor(node, next)) throw new Error(`Cannot mount part ${node.id} (${node.assetId}).`);
      }
      prepared = this.instantiateNodes(nodes, next);
      const attach = this.build(nodes, prepared, next);
      // A replacement clears selection, so its outline is always empty. Build
      // that state off-stage for symmetry with setNodes; no shell can throw.
      const commitOutline = this.outline.prepare(undefined, undefined);
      return {
        discard,
        commit: () => {
          if (state === 'committed') return;
          if (state === 'discarded' || this.disposed || version !== this.structureVersion) {
            discard(); throw new Error('Replacement is discarded or stale.');
          }
          const old = this.assets;
          this.release();
          state = 'committed';
          this.structureVersion += 1;
          this.nodes = nodes;
          this.assets = next;
          this.assetKeys = keys;
          this.suppressed.clear();
          this.selection = undefined;
          this.hoverId = undefined;
          // The window pointed at a node of the previous document; that node
          // is gone, so the window empties rather than framing a stale id.
          this.subTarget = undefined;
          for (const card of this.cardStates.values()) {
            card.targetId = undefined;
            card.ids = new Set<string>();
            card.path = new Set<string>();
          }
          this.explodeAmount = 0;
          this.explodeModeValue = 'parts';
          this.section = { enabled: false, axis: 'y', offset: 0 };
          attach();
          commitOutline();
          this.refreshPresentation();
          this.placeAll();
          prepared = undefined;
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

  /**
   * Replace the scene. Instances whose identity is unchanged are reused, so a
   * pose edit does not rebuild every Model and pipeline in the assembly.
   */
  setNodes(nodes: readonly StageNode[]): void {
    this.replaceNodes(nodes, this.instantiateNodes(nodes, this.assets, this.mounted));
  }

  private replaceNodes(
    nodes: readonly StageNode[],
    plans: Map<string, InstancePlan>,
    assets = this.assets,
  ): void {
    let attach: () => void;
    let commitOutline: () => void;
    try {
      attach = this.build(nodes, plans, assets);
      // Build the new selection shell off-stage too. A pipeline failure here
      // must not destroy a visible scene that was working a moment ago.
      const selected = this.selection ? plans.get(this.selection)?.instance : undefined;
      commitOutline = this.outline.prepare(this.selection, selected?.source);
    } catch (error) {
      // release() has not run: the visible scene is still intact. Only the
      // candidates prepared by instantiateNodes/build need releasing.
      for (const plan of plans.values()) {
        if (![...this.mounted.values()].some((mounted) => mounted.instance === plan.instance)) {
          plan.instance.destroy();
        }
      }
      throw error;
    }
    // Instances carried from the old scene survive release and are reattached.
    const keep = new Set<AssetInstance>();
    for (const plan of plans.values()) {
      if ([...this.mounted.values()].some((mounted) => mounted.instance === plan.instance)) {
        keep.add(plan.instance);
      }
    }
    this.release(keep);
    this.structureVersion += 1;
    this.nodes = nodes;
    this.assets = assets;
    attach();
    commitOutline();
    this.refreshPresentation();
    this.placeAll();
    // The hierarchy may have changed under the window (a reparent, a deleted
    // part): re-derive its subtree, and empty it if the target is gone.
    this.syncSubView();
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
    // Keep the degrees text on the same tick as the caller's readout; the arc
    // path itself is reprojected by the render loop.
    if (guide) this.pivotDegreesBadge.textContent = `${guide.degrees.toFixed(1)}°`;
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

    // The sweep is the real 3D arc in the joint's rotation plane, projected
    // like the model. A screen-space circle between the two ray ends is not a
    // protractor: its centre leaves the pivot, its radius drifts with the
    // viewing angle, and a vertical-axis joint (a horizontal sweep) ends up
    // drawn as a hoop standing out of the part.
    const arm: Vec3 = [guide.from[0] - point[0], guide.from[1] - point[1], guide.from[2] - point[2]];
    const steps = Math.max(8, Math.min(72, Math.ceil(Math.abs(guide.degrees) / 3)));
    let path = '';
    let middle: { x: number; y: number } | undefined;
    for (let step = 0; step <= steps; step += 1) {
      const degrees = (guide.degrees * step) / steps;
      const turned = rotateVectorByQuaternion(axisAngleToQuaternion(guide.axis, degrees), arm);
      const sample = this.project(view, [point[0] + turned[0], point[1] + turned[1], point[2] + turned[2]]);
      if (!sample) {
        this.pivotGuide.style.display = 'none';
        this.pivotDegreesBadge.style.display = 'none';
        return;
      }
      const rel = { x: sample.x - centre.x, y: sample.y - centre.y };
      path += `${step === 0 ? 'M' : 'L'}${rel.x.toFixed(1)},${rel.y.toFixed(1)}`;
      if (step === Math.floor(steps / 2)) middle = rel;
    }
    this.pivotArc.setAttribute('d', path);

    if (middle) {
      const radius = Math.max(1, Math.hypot(middle.x, middle.y));
      // Sit the badge just outside the arc midpoint, along its radius, so it
      // clears the handle root instead of sitting on top of the pivot.
      this.pivotDegreesBadge.style.left = `${(middle.x + (middle.x / radius) * 30 - 20).toFixed(1)}px`;
      this.pivotDegreesBadge.style.top = `${(middle.y + (middle.y / radius) * 30 - 9).toFixed(1)}px`;
    }
    // The DOM badge is the single readable label; the SVG text is kept out of
    // the way so two values cannot disagree by a rounding step.
    this.pivotDegrees.style.display = 'none';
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
      !(this.selection && this.suppressedTree.has(this.selection))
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
    this.visibilityRevision += 1;
  }

  /** Explicit suppressions, expanded down the parent chain. */
  private resolveSuppressed(): void {
    const next = withDescendants(this.suppressed, this.parentIdOf);
    this.suppressedTree.clear();
    for (const id of next) this.suppressedTree.add(id);
    this.visibilityRevision += 1;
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
    const frame = this.frameAt(clientX, clientY);
    if (!frame) return undefined;

    const ndcX = ((clientX - frame.left) / Math.max(1, frame.width)) * 2 - 1;
    const ndcY = 1 - ((clientY - frame.top) / Math.max(1, frame.height)) * 2;
    // Near plane is z = 0 in WebGPU clip space and z = -1 in OpenGL's.
    const ray = viewRay(
      this.cameraMatrices(frame.width, frame.height, frame.camera).viewProjection,
      ndcX,
      ndcY,
      this.backend === 'webgpu' ? 0 : -1,
    );
    if (!ray) return undefined;

    let best: { id: string; distance: number } | undefined;
    let tested = 0;
    const consider = (nodeId: string): void => {
      // A part the sub view does not draw must not win its pick: the ray would
      // select something the operator cannot see.
      if (frame.filter && !frame.filter.has(nodeId)) return;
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
      // Inside the window, only the target's subtree and its ancestor chain
      // can hold a hit; everything else is not drawn there.
      if (frame.filter && !frame.filter.has(nodeId) && !frame.path.has(nodeId)) return;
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
    for (const { instance, tint } of this.mounted.values()) {
      if (tint) instance.tint(enabled ? tint : undefined);
    }
  }

  // -------------------------------------------------------------- card views

  /**
   * Replace the card set. Declarative on purpose: the shell owns the list, and
   * a diff by id is easier to reason about than a stream of add/remove calls
   * that can disagree with what is on screen.
   */
  setCards(specs: readonly CardViewSpec[]): void {
    const next: CardViewSpec[] = [];
    const seen = new Set<string>();
    for (const spec of specs) {
      if (!spec || !spec.id || seen.has(spec.id)) continue;
      if (next.length >= CARD_LIMITS.maxCards) break;
      seen.add(spec.id);
      next.push({ ...spec });
    }

    const keep = new Set(next.map((spec) => spec.id));
    for (const id of [...this.cardStates.keys()]) if (!keep.has(id)) this.cardStates.delete(id);

    let reframe = false;
    next.forEach((spec, index) => {
      const state = this.cardStates.get(spec.id);
      if (!state) {
        this.cardStates.set(spec.id, this.createCard(spec, index));
        reframe = true;
        return;
      }
      state.index = index;
      if (this.applyCardSpec(state, spec)) reframe = true;
    });
    if (reframe) this.frameCards();
    this.onCardsChange?.(this.cardsStatus());
  }

  /** What each card is showing, in draw order. */
  get cards(): readonly CardStatus[] {
    return this.cardsStatus();
  }

  /** Point one card at a node, or empty it with `undefined`. */
  setCardTarget(id: string, nodeId: string | undefined): void {
    const state = this.cardStates.get(id);
    if (!state) return;
    const next = nodeId && this.mounted.has(nodeId) ? nodeId : undefined;
    if (next === state.targetId) return;
    state.targetId = next;
    this.rebuildCard(state);
    this.frameCard(state);
    this.onCardsChange?.(this.cardsStatus());
  }

  /**
   * Move or resize one card from the DOM.
   *
   * The card layer owns its layout; this records the rectangle the browser
   * already gave it. Re-framing keeps the angles and re-solves the distance, so
   * a wider card shows the part bigger instead of showing more empty space.
   */
  setCardRect(id: string, rect: Rect | undefined): void {
    const state = this.cardStates.get(id);
    if (!state) return;
    if (!state.spec.auto && sameRect(state.spec.rect, rect)) return;
    state.spec = { ...state.spec, rect, auto: false };
    this.frameCard(state);
    this.onCardsChange?.(this.cardsStatus());
  }

  /** A card's rectangle, canvas-local CSS pixels. */
  cardRect(id: string): Rect | undefined {
    const state = this.cardStates.get(id);
    return state ? this.rectOfCard(state) : undefined;
  }

  // legacy ---------------------------------------------------------------
  // P0 shipped one window with a corner layout. The members below are a thin
  // spelling of "one card, id `sub`", kept so the shell and the tests that
  // predate cards keep working while the card layer is adopted.

  /** The window settings, as they are. A copy: callers cannot mutate them. */
  get subView(): SubViewState {
    return { ...this.subViewState };
  }

  /** Everything a DOM frame needs to show the right thing. */
  get subViewStatus(): SubViewStatus {
    const state = this.subViewState;
    const card = this.cardStates.get(LEGACY_SUB_ID);
    const status = {
      ...state,
      targetId: card?.targetId,
      partCount: card?.ids.size ?? 0,
    };
    if (!state.enabled) return { ...status, reason: 'disabled' };
    if (!card || card.targetId === undefined) return { ...status, reason: 'no-selection' };
    if (card.ids.size === 0) return { ...status, reason: 'no-geometry' };
    if (!this.subViewRect()) return { ...status, reason: 'too-small' };
    return { ...status, reason: undefined };
  }

  /**
   * Enable, move or resize the legacy window.
   *
   * Resizing does not re-frame by itself: the operator picked a width, not a
   * new camera. The shell asks for a re-frame when the drag ends.
   */
  setSubView(patch: Partial<SubViewState>): void {
    const next: SubViewState = {
      enabled: patch.enabled ?? this.subViewState.enabled,
      side: patch.side ?? this.subViewState.side,
      widthPx: patch.widthPx ?? this.subViewState.widthPx,
    };
    const changed = next.enabled !== this.subViewState.enabled
      || next.side !== this.subViewState.side
      || next.widthPx !== this.subViewState.widthPx;
    this.subViewState = next;
    if (!changed) return;
    if (next.enabled) this.upsertCard(this.legacySpec());
    else this.dropCard(LEGACY_SUB_ID);
    this.onSubViewChange?.(this.subViewStatus);
  }

  /**
   * Point the window at one node's subtree, or empty it with `undefined`.
   *
   * The target is view state, not document state: it never touches the
   * definition, and the twin does not know it exists.
   */
  setSubViewTarget(nodeId: string | undefined, _animate = true): void {
    const next = nodeId && this.mounted.has(nodeId) ? nodeId : undefined;
    if (next === this.subTarget) return;
    this.subTarget = next;
    if (this.subViewState.enabled) this.upsertCard(this.legacySpec());
    this.onSubViewChange?.(this.subViewStatus);
  }

  get subViewTarget(): string | undefined {
    return this.cardStates.get(LEGACY_SUB_ID)?.targetId;
  }

  /** The window's orbit, for tests and a HUD. A copy. */
  get subCameraState(): OrbitState {
    const orbit = this.cardStates.get(LEGACY_SUB_ID)?.orbit;
    return orbit
      ? { ...orbit, target: [...orbit.target] as Vec3 }
      : { target: [0, 0, 0], yaw: VIEW_ANGLES.iso.yaw, pitch: VIEW_ANGLES.iso.pitch, distance: 1 };
  }

  /**
   * The legacy window's rectangle in CSS pixels, or `undefined` when the canvas
   * is too small to hold it. The DOM frame and the render pass both read this,
   * so the border cannot drift from the pixels behind it.
   */
  subViewRect(): Rect | undefined {
    return this.cardRect(LEGACY_SUB_ID);
  }

  /** The corner strip shown instead of a window when the canvas is too small. */
  subViewStripRect(): Rect | undefined {
    const rect = this.canvasRect();
    if (!rect) return undefined;
    const dpr = Math.max(0.1, window.devicePixelRatio || 1);
    const strip = collapsedRect({
      width: Math.round(rect.width * dpr),
      height: Math.round(rect.height * dpr),
      dpr,
      side: this.subViewState.side,
    });
    // `collapsedRect` works in device pixels like the render path; the frame is
    // DOM and must be placed in CSS pixels.
    return {
      x: Math.round(strip.x / dpr),
      y: Math.round(strip.y / dpr),
      width: Math.max(1, Math.round(strip.width / dpr)),
      height: Math.max(1, Math.round(strip.height / dpr)),
    };
  }

  /** Re-frame the legacy window, for a resize that changed its shape. */
  refitSubView(_animate = true): void {
    const state = this.cardStates.get(LEGACY_SUB_ID);
    if (state) this.frameCard(state);
    this.onSubViewChange?.(this.subViewStatus);
  }

  /** Revalidate cards after the scene changed under them. */
  private syncSubView(): void {
    let changed = false;
    for (const state of this.orderCards()) {
      state.targetId = state.spec.target && this.mounted.has(state.spec.target) ? state.spec.target : undefined;
      if (state.targetId === undefined) { state.ids = new Set(); state.path = new Set(); continue; }
      if (!this.mounted.has(state.targetId)) {
        state.targetId = undefined;
        state.ids = new Set<string>();
        state.path = new Set<string>();
      } else {
        this.rebuildCard(state);
        this.frameCard(state);
      }
      changed = true;
    }
    if (this.subTarget !== undefined && !this.mounted.has(this.subTarget)) this.subTarget = undefined;
    if (changed) this.onCardsChange?.(this.cardsStatus());
  }

  private legacySpec(): CardViewSpec {
    return { id: LEGACY_SUB_ID, target: this.subTarget, auto: true };
  }

  private upsertCard(spec: CardViewSpec): CardState {
    const existing = this.cardStates.get(spec.id);
    if (!existing) {
      const state = this.createCard(spec, this.nextCardIndex());
      this.cardStates.set(spec.id, state);
      this.frameCard(state);
      this.onCardsChange?.(this.cardsStatus());
      return state;
    }
    if (this.applyCardSpec(existing, spec)) this.frameCard(existing);
    this.onCardsChange?.(this.cardsStatus());
    return existing;
  }

  private dropCard(id: string): void {
    if (this.cardStates.delete(id)) this.onCardsChange?.(this.cardsStatus());
  }

  private nextCardIndex(): number {
    let next = 0;
    for (const state of this.cardStates.values()) next = Math.max(next, state.index + 1);
    return next;
  }

  private orderCards(): CardState[] {
    return [...this.cardStates.values()].sort((a, b) => a.index - b.index);
  }

  private createCard(spec: CardViewSpec, index: number): CardState {
    const targetId = spec.target && this.mounted.has(spec.target) ? spec.target : undefined;
    const angles = specAngles(spec);
    const state: CardState = {
      spec,
      targetId,
      orbit: { target: [0, 0, 0], yaw: angles.yaw, pitch: angles.pitch, distance: 1 },
      ids: new Set<string>(),
      path: new Set<string>(),
      index,
    };
    this.rebuildCard(state);
    this.frameCard(state);
    return state;
  }

  /** Apply a new spec. Returns true when the camera has to be re-solved. */
  private applyCardSpec(state: CardState, spec: CardViewSpec): boolean {
    const before = state.spec;
    const targetChanged = before.target !== spec.target;
    const sizeChanged = before.rect?.width !== spec.rect?.width || before.rect?.height !== spec.rect?.height;
    const angles = specAngles(spec);
    const cameraChanged = before.projection !== spec.projection || angles.yaw !== state.orbit.yaw
      || angles.pitch !== state.orbit.pitch
      || (spec.framing ?? CARD_FRAMING) !== (before.framing ?? CARD_FRAMING);
    state.spec = spec;
    if (targetChanged) {
      state.targetId = spec.target && this.mounted.has(spec.target) ? spec.target : undefined;
      this.rebuildCard(state);
    }
    if (targetChanged || cameraChanged || sizeChanged) {
      state.orbit = { ...state.orbit, ...angles };
      return true;
    }
    return false;
  }

  /**
   * Recompute what a card may draw.
   *
   * `ids` is the set its pass may draw; `path` is the target plus its
   * ancestors, which lets a pick skip the rest of the assembly instead of
   * walking every subtree to find the one it wants.
   */
  private rebuildCard(state: CardState): void {
    const target = state.targetId;
    if (!target) {
      state.ids = new Set<string>();
      state.path = new Set<string>();
      return;
    }
    state.ids = subtreeIds(target, (id) => this.poses.children(id));
    const path = new Set<string>();
    const guard = new Set<string>();
    let current: string | undefined = target;
    while (current && !guard.has(current)) {
      guard.add(current);
      if (!this.mounted.has(current)) break;
      path.add(current);
      current = this.parentIdOf.get(current);
    }
    state.path = path;
  }

  /** Solve one card's distance on its target box, keeping its angles. */
  private frameCard(state: CardState): void {
    const target = state.targetId;
    if (!target) return;
    const rect = this.rectOfCard(state);
    const aspect = rect && rect.height > 0 ? rect.width / rect.height : SUB_VIEW_LIMITS.defaultAspect;
    const box = this.poses.hierarchyBox(target, this.poseSource);
    state.halfHeight = box && state.spec.projection === 'orthographic'
      ? orthographicHalfHeight(box, aspect, state.orbit.yaw, state.orbit.pitch, state.spec.framing ?? CARD_FRAMING) : undefined;
    const orbit = subViewOrbit(
      box,
      aspect,
      state.orbit.yaw,
      state.orbit.pitch,
      state.spec.framing ?? CARD_FRAMING,
    );
    if (orbit) {
      state.orbit = {
        ...state.orbit,
        target: orbit.target,
        distance: orbit.distance ?? state.orbit.distance,
      };
    }
  }

  private frameCards(): void {
    for (const state of this.cardStates.values()) this.frameCard(state);
  }

  private rectOfCard(state: CardState): Rect | undefined {
    if (state.spec.auto) return this.autoRect();
    const rect = state.spec.rect;
    if (!rect || rect.width < 2 || rect.height < 2) return undefined;
    return {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
  }

  /** The corner layout the legacy window uses when it has no rectangle of its own. */
  private autoRect(): Rect | undefined {
    const rect = this.canvasRect();
    if (!rect) return undefined;
    // Device pixels per CSS pixel is a property of the display, not of the
    // drawing buffer: the buffer lags a resize by a frame, and measuring the
    // DOM frame against it puts the border in the wrong place for that frame.
    const dpr = Math.max(0.1, window.devicePixelRatio || 1);
    const layout = splitLayout({
      width: Math.round(rect.width * dpr),
      height: Math.round(rect.height * dpr),
      dpr,
      widthPx: this.subViewState.widthPx,
      side: this.subViewState.side,
    });
    return layout.fits ? layout.subCss : undefined;
  }

  private cardsStatus(): CardStatus[] {
    return this.orderCards().map((state) => {
      const rect = this.rectOfCard(state);
      let reason: CardStatus['reason'];
      if (state.targetId === undefined) reason = 'no-target';
      else if (state.ids.size === 0) reason = 'no-geometry';
      else if (!rect) reason = 'too-small';
      return {
        id: state.spec.id,
        targetId: state.targetId,
        partCount: state.ids.size,
        rect,
        reason,
      };
    });
  }

  /**
   * The surface under a pointer, in canvas-local CSS pixels.
   *
   * A pointer inside a card belongs to that card: its ray and its node filter.
   * Without this, clicking a part in a card would test the main camera's ray
   * and select whatever sat behind it.
   */
  private frameAt(
    clientX: number,
    clientY: number,
  ):
    | { camera: CameraLike; left: number; top: number; width: number; height: number;
        sub: boolean; filter: ReadonlySet<string> | undefined; path: ReadonlySet<string> }
    | undefined {
    const rect = this.canvasRect();
    if (!rect) return undefined;
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    for (const state of this.orderCards()) {
      const port = this.rectOfCard(state);
      if (!port || !rectContains(port, x, y)) continue;
      return {
        camera: frozenCamera(state.orbit, state.halfHeight),
        left: rect.left + port.x,
        top: rect.top + port.y,
        width: port.width,
        height: port.height,
        sub: true,
        filter: state.ids,
        path: state.path,
      };
    }
    return {
      camera: this.camera,
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      sub: false,
      filter: undefined,
      path: new Set<string>(),
    };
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

  // ------------------------------------------------------------------ lifecycle

  /**
   * Stop drawing while no route owns this stage.
   *
   * The renderer is a singleton re-parented between views: rebuilding the GPU
   * device and decoding every GLB on each tab switch is not acceptable. But a
   * detached canvas still has a live `requestAnimationFrame` loop, which keeps
   * walking the scene graph and submitting draws nobody can see. Suspending is
   * deliberately not `destroy()` — the scene, assets and device all survive —
   * and is idempotent so repeated route changes cannot start two loops.
   */
  suspend(): void {
    if (this.disposed) return;
    this.loop.stop();
  }

  /** Resume a suspended stage. Safe to call on a running stage. */
  resume(): void {
    if (this.disposed) return;
    void this.loop.start();
  }

  // ------------------------------------------------------------------ layout

  destroy(): void {
    if (this.disposed) return;
    this.disposed = true;
    void this.loop.stop();
    this.release();
    this.ground.destroy();
    this.sectionPlane.destroy();
    this.backdrop.destroy();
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

  /**
   * Prepare instances off-stage. `reuse` maps a node id to a mounted instance
   * from the previous scene: when its identity is unchanged the whole Model
   * (pipeline, buffers, material) is carried over, so a pose edit costs only
   * the wrapper transforms, not a rebuild of every part.
   */
  private instantiateNodes(
    nodes: readonly StageNode[],
    assets = this.assets,
    reuse: ReadonlyMap<string, Mounted> = new Map(),
  ): Map<string, InstancePlan> {
    const resolvedNodes = new Map(nodes.map((node) => [node.id, this.sourceFor(node, assets)]));
    const parents = new Map(nodes.map((node) => [node.id, node.parentId]));
    if (parents.size !== nodes.length) throw new Error('Duplicate node id.');
    for (const node of nodes) {
      const seen = new Set<string>([node.id]);
      let parent = node.parentId;
      while (parent !== undefined && parents.has(parent)) {
        if (seen.has(parent)) throw new Error(`Cyclic node hierarchy: ${node.id}`);
        seen.add(parent);
        parent = parents.get(parent);
      }
      if (node.localMatrix.length !== 16 || !node.localMatrix.every(Number.isFinite)) {
        throw new Error(`Invalid local matrix: ${node.id}`);
      }
    }

    // 先按装配祖先关系计算裁剪，不依赖文档节点的排列顺序。
    const exclusions = new Map<string, Set<ScenegraphNode>>();
    for (const node of nodes) {
      const resolved = resolvedNodes.get(node.id);
      if (!resolved) continue;
      const seen = new Set<string>([node.id]);
      let parent = node.parentId;
      while (parent && !seen.has(parent)) {
        seen.add(parent);
        const ancestor = resolvedNodes.get(parent);
        if (ancestor?.asset === resolved.asset && ancestor.source !== resolved.source) {
          const cut = exclusions.get(parent) ?? new Set<ScenegraphNode>();
          cut.add(resolved.source);
          exclusions.set(parent, cut);
        }
        parent = parents.get(parent);
      }
    }

    const plans = new Map<string, InstancePlan>();
    const created: AssetInstance[] = [];
    try {
      for (const node of nodes) {
        if (plans.has(node.id)) throw new Error(`Duplicate node: ${node.id}`);
        const resolved = resolvedNodes.get(node.id);
        if (!resolved) continue;
        const cut = exclusions.get(node.id) ?? new Set<ScenegraphNode>();
        const identity: InstanceIdentity = { asset: resolved.asset, source: resolved.source, cut };
        const previous = reuse.get(node.id);
        let instance: AssetInstance;
        if (previous && sameIdentity(previous.identity, identity)) {
          instance = previous.instance;
        } else {
          // Pass the tint at instantiation so same-colour parts share one
          // Model/pipeline instead of cloning it per node.
          const tint = resolved.asset.tintable && this.usePartColors
            ? partColor(partIndex(resolved.asset.manifest, resolved.part?.id ?? resolved.source.id ?? node.id))
            : undefined;
          instance = resolved.asset.instantiate(resolved.source, cut, tint);
          created.push(instance);
        }
        plans.set(node.id, { instance, identity });
      }
      return plans;
    } catch (error) {
      // Only instances created in this pass are ours to release. A reused one
      // still belongs to the visible scene and stays alive on failure.
      for (const instance of created) instance.destroy();
      throw error;
    }
  }

  /** Set the stage's fixed lighting on every model under an instance once. */
  private applyLighting(source: ScenegraphNode): void {
    const visit = (node: ScenegraphNode): void => {
      if (node instanceof ModelNode) node.model.shaderInputs?.setProps({ lighting: STAGE_LIGHTING });
      if (node instanceof GroupNode) for (const child of node.children) visit(child);
    };
    visit(source);
  }

  private build(nodes: readonly StageNode[], plans: ReadonlyMap<string, InstancePlan>, assets: Map<string, LoadedAsset>): () => void {
    const groups = new Map<string, GroupNode>();
    const mounted = new Map<string, Mounted>();
    const ownerOf = new Map<ScenegraphNode, string>();
    const parentIdOf = new Map<string, string | undefined>();
    const baseLocal = new Map<string, Matrix4>();
    const skipped = new Set<string>();
    const roots: GroupNode[] = [];
    // 在离屏图上完成可失败的分配、着色和包围盒计算。
    for (const node of nodes) {
      const resolved = this.sourceFor(node, assets);
      const plan = plans.get(node.id);
      if (!resolved || !plan) {
        skipped.add(node.id);
        continue;
      }
      const instance = plan.instance;
      const source = instance.source;
      // Lighting is constant for the lifetime of the stage. Setting it on the
      // model once at mount avoids re-resolving four lights per model per pass.
      this.applyLighting(source);

      const group = new GroupNode({ id: `node:${node.id}` });
      groups.set(node.id, group);
      const base = new Matrix4(node.localMatrix);
      baseLocal.set(node.id, base);
      group.setMatrix(base);

      // The tint was already applied in instantiateNodes; mounted.tint keeps
      // the part's colour for setPartColors() toggles.
      const tint =
        resolved.asset.tintable && this.usePartColors
          ? partColor(partIndex(resolved.asset.manifest, resolved.part?.id ?? resolved.source.id ?? node.id))
          : undefined;

      mounted.set(node.id, {
        group,
        source,
        asset: resolved.asset,
        instance,
        localBounds: subtreeBounds(source),
        tint,
        identity: plan.identity,
      });

      // Every scenegraph node under the part belongs to it, for visibility.
      const claim = (current: ScenegraphNode): void => {
        ownerOf.set(current, node.id);
        if (current instanceof GroupNode) for (const child of current.children) claim(child);
      };
      claim(source);
    }

    for (const node of nodes) {
      const group = groups.get(node.id);
      if (!group) continue;
      parentIdOf.set(node.id, node.parentId);
      const entry = mounted.get(node.id);
      if (entry) group.add(entry.source);
      const parent = node.parentId ? groups.get(node.parentId) : undefined;
      if (parent) parent.add(group);
      else roots.push(group);
    }

    return () => {
      for (const [id, group] of groups) this.groups.set(id, group);
      for (const [id, entry] of mounted) this.mounted.set(id, entry);
      for (const [source, id] of ownerOf) this.ownerOf.set(source, id);
      for (const [id, parent] of parentIdOf) this.parentIdOf.set(id, parent);
      for (const [id, base] of baseLocal) this.baseLocal.set(id, base);
      for (const id of skipped) this.skipped.add(id);
      this.root.add(roots);
      this.resolveSuppressed();
      this.poses.reset(this.poseSource, this.groups.keys());
      this.normalMatrices.clear();
    };
  }

  /**
   * Detach the displayed scene. Instances in `keep` are carried into the next
   * scene and must stay alive; everything else is released. An outline created
   * off-stage during a replacement is submitted by the caller after this.
   */
  private release(keep: ReadonlySet<AssetInstance> = new Set()): void {
    this.drawEntryCache = undefined;
    this.outline.clear();
    this.highlights?.clear();
    this.highlightIds?.clear();
    for (const { group, source, instance } of this.mounted.values()) {
      group.remove(source);
      if (!keep.has(instance)) instance.destroy();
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
    // What the cards showed belonged to the scene being detached.
    for (const card of this.cardStates.values()) {
      card.targetId = undefined;
      card.ids = new Set<string>();
      card.path = new Set<string>();
    }
    // Nothing is mounted any more; a cached box would be a box of the last
    // assembly, waiting to be returned for an id the new one happens to reuse.
    this.poses.reset(this.poseSource, []);
    this.normalMatrices.clear();
  }

  /** Replace the inspection group atomically, without changing active selection. */
  setHighlights(ids: readonly string[]): void {
    const sources = new Map<string, ScenegraphNode>();
    for (const id of new Set(ids)) {
      const source = this.mounted.get(id)?.source;
      if (source) sources.set(id, source);
    }
    this.highlights.set(sources);
    this.highlightIds.clear();
    for (const id of sources.keys()) this.highlightIds.add(id);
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
  private cameraMatrices(
    width: number,
    height: number,
    orbit: CameraLike = this.camera,
    section = false,
  ): { eye: Vec3; viewProjection: Matrix4 } {
    const { eye, target } = orbit.eye();
    const view = new Matrix4().lookAt({ eye, center: target, up: [0, 1, 0] });
    const distance = orbit.current.distance;
    const halfHeight = orbit.halfHeight;
    const projection = halfHeight !== undefined ? new Matrix4().ortho({
      left: -halfHeight * width / Math.max(1, height), right: halfHeight * width / Math.max(1, height),
      bottom: -halfHeight, top: halfHeight,
      near: Math.max(0.01, distance / 500), far: distance * 200 + 100,
    }) : new Matrix4().perspective({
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
      // A gesture belongs to the surface it started on. A card is a fixed
      // display: a drag that begins inside one moves nothing (no camera, no
      // part). A click still selects, because "which part is this" is a
      // question the card exists to answer.
      const frame = this.frameAt(event.clientX, event.clientY);
      this.gestureSurface = frame?.sub ? 'sub' : 'main';
      if (frame?.sub) {
        this.dragMode = 'none';
        this.dragging = false;
        this.pressAt = { x: event.clientX, y: event.clientY };
        return;
      }

      // Move mode is explicit: only a primary drag that starts on the selected
      // part translates it. Every other gesture keeps the camera contract.
      if (!frame?.sub && this.nodePlacementArmed && event.button === 0 && !event.shiftKey && this.selection) {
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
      this.gestureCamera.interrupt();
      if (!frame?.sub) this.reportView();
    });

    canvas.addEventListener('pointermove', (event) => {
      if (!this.dragging) {
        // Hover feedback: a part under the pointer is clickable, in either view.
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
      if (this.gestureSurface === 'sub' || mode === 'pan' || (event.button !== 0 && event.button !== -1)) return;
      if (!press || Math.hypot(event.clientX - press.x, event.clientY - press.y) > CLICK_TOLERANCE) return;

      // Pivot placement is an edit, so it only makes sense from the main view:
      // the window has its own camera and cannot map a click onto the pivot
      // plane the operator is looking at.
      if (this.gestureSurface === 'main' && this.pivotPickArmed && this.pivotPoint && this.onPivotPick) {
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
        const frame = this.frameAt(event.clientX, event.clientY);
        // A card is a static display; scrolling over it must not zoom it (and
        // must not be swallowed either, so a page can still scroll).
        if (frame?.sub) return;
        event.preventDefault();
        const camera = this.camera;
        const surfaceHeight = canvas.getBoundingClientRect().height;
        // A trackpad swipes sideways far more than it does vertically, and on
        // one there is no middle button to pan with. Treating that gesture as a
        // pan is what the surface implies; everything else stays a zoom, which
        // is what a wheel is for.
        if (Math.abs(event.deltaX) > Math.abs(event.deltaY) * 1.5) {
          // Same sense as a pointer drag: the content follows the gesture.
          camera.panBy(
            event.deltaX,
            event.deltaY,
            camera.current.distance * pixelScale(FOV, surfaceHeight),
          );
          if (!frame?.sub) this.clampPan();
        } else {
          camera.zoomBy(event.deltaY);
        }
        if (!frame?.sub) this.reportView();
      },
      { passive: false },
    );
  }

  /** The camera the gesture in flight is driving. Cards never move, so it is the main one. */
  private get gestureCamera(): OrbitCamera {
    return this.camera;
  }

  private render({ device, canvasContext, width, height }: AnimationProps): void {
    if (this.disposed) return;

    this.camera.step(performance.now());
    this.onCameraChange?.({ yaw: this.camera.current.yaw, pitch: this.camera.current.pitch });
    this.reportCardCamera();

    // One traversal for the whole frame. The entries carry what a pass needs
    // besides the projection, and a bitmask of the views that may draw them, so
    // N cards cost N bit tests rather than N tree walks.
    const entries = this.collectEntries();

    const mainRect: Rect = { x: 0, y: 0, width, height };
    const views: ViewPass[] = [{
      rect: mainRect,
      gl: toBackendRect(mainRect, height, this.yOrigin),
      camera: this.camera,
      bit: 0,
      ground: true,
      outline: true,
      section: true,
      backdrop: false,
    }];

    const dpr = Math.max(0.1, window.devicePixelRatio || 1);
    for (const state of this.orderCards()) {
      if (state.targetId === undefined || state.ids.size === 0) continue;
      const css = this.rectOfCard(state);
      if (!css) continue;
      // The card layer owns the layout; the renderer maps what the DOM already
      // decided. This is the only place CSS pixels become device pixels.
      const rect = cardToDevice(
        { left: css.x, top: css.y, width: css.width, height: css.height },
        { left: 0, top: 0, width: 0, height: 0 },
        dpr,
        { width, height },
      );
      // A zero-area scissor is a validation error in WebGPU, not an empty
      // draw: a card that cannot be shown is skipped, not submitted.
      if (rect.width < 2 || rect.height < 2) continue;
      views.push({
        rect,
        gl: toBackendRect(rect, height, this.yOrigin),
        camera: frozenCamera(state.orbit, state.halfHeight),
        bit: 1 << (state.index + 1),
        // The floor belongs to the assembly view; a card frames one subtree.
        ground: false,
        // The silhouette answers "which part am I looking at" without a legend.
        outline: state.spec.outline !== false,
        // A cut inside a 320 px card reads as a rendering fault.
        section: false,
        backdrop: true,
      });
    }

    if (views[0]?.bit !== 0) throw new Error('The main pass must run first.');
    const framebuffer = canvasContext.getCurrentFramebuffer({ depthStencilFormat: 'depth24plus' });
    for (const [index, view] of views.entries()) {
      this.drawView(device, framebuffer, view, entries, index === 0, height, canvasContext.canvas);
      // A submission boundary between passes, WebGPU only.
      //
      // Uniform writes are immediate (`queue.writeBuffer`) but draws are
      // deferred into the frame's single command encoder. The same model drawn
      // by two passes therefore reads, when the queue finally runs, the *last*
      // pass's camera for both draws: the main view renders the card's zoomed
      // subassembly inside its own frame. One submit per pass orders the writes
      // the way the passes are ordered. WebGL applies uniforms per draw call and
      // needs nothing here.
      if (this.backend === 'webgpu' && index < views.length - 1) device.submit();
    }

    this.updatePivotMarker();
    this.updateSelectionLocator();
    this.afterRender({ width, height });
  }

  /**
   * One traversal, every drawable model, with the views that may draw it.
   *
   * The normal matrix is the inverse transpose of the model matrix, which only
   * changes when the node moves; inverting a 4×4 per model per pass was the
   * single most expensive thing in the loop, so it is computed once here and
   * shared by every pass.
   */
  private updateCardMasks(): string {
    const cards = this.orderCards().filter((state) => state.ids.size > 0);
    const maskKey = JSON.stringify([this.structureVersion, cards.map((card) => [card.index, card.targetId])]);
    if (maskKey !== this.cardMaskKey) {
      this.cardMasks.clear();
      for (const card of cards) for (const id of card.ids) {
        this.cardMasks.set(id, (this.cardMasks.get(id) ?? 0) | (1 << (card.index + 1)));
      }
      this.cardMaskKey = maskKey;
    }
    return maskKey;
  }

  private collectEntries(): DrawEntry[] {
    const entries: DrawEntry[] = [];
    const poseEpoch = this.poses.changes;
    const maskKey = this.updateCardMasks();
    const cachedEntries = this.drawEntryCache;
    if (cachedEntries && cachedEntries.pose === poseEpoch && cachedEntries.structure === this.structureVersion
      && cachedEntries.visibility === this.visibilityRevision && cachedEntries.masks === maskKey) {
      return cachedEntries.entries;
    }

    this.root.traverse((node, { worldMatrix }) => {
      if (!(node instanceof ModelNode) || this.isHidden(node)) return;
      const owner = this.ownerOf.get(node);
      // Bit 0 is the main view: every visible model is in it. A card only adds
      // its own bit, which is why closing one never changes any node's state.
      let mask = 1;
      if (owner !== undefined) mask |= this.cardMasks.get(owner) ?? 0;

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
      entries.push({ node, worldMatrix, normalMatrix, mask });
    });

    this.drawEntryCache = { pose: poseEpoch, structure: this.structureVersion,
      visibility: this.visibilityRevision, masks: maskKey, entries };
    return entries;
  }

  /** Tell a HUD when the legacy card's fixed angle changed (retarget, refit). */
  private reportCardCamera(): void {
    const orbit = this.cardStates.get(LEGACY_SUB_ID)?.orbit;
    if (!orbit) return;
    if (orbit.yaw === this.reportedSubCamera?.yaw && orbit.pitch === this.reportedSubCamera?.pitch) return;
    this.reportedSubCamera = { yaw: orbit.yaw, pitch: orbit.pitch };
    this.onSubCameraChange?.({ yaw: orbit.yaw, pitch: orbit.pitch });
  }

  /**
   * One pass: set the viewport and scissor, feed this camera to the scene, draw.
   *
   * Order matters and is fixed at "main, then sub". The sub pass clears the
   * depth attachment for its own camera; on WebGPU that clear is
   * whole-attachment, so anything drawn into the main view *after* it would
   * lose its depth test. Nothing does today, and nothing may start.
   */
  private drawView(
    device: Device,
    framebuffer: Framebuffer,
    view: ViewPass,
    entries: readonly DrawEntry[],
    first: boolean,
    height: number,
    canvas: unknown,
  ): void {
    const projectionKey = `${view.rect.width}:${view.rect.height}:${view.camera.halfHeight ?? 'perspective'}`;
    let cache = view.bit === 0 ? undefined : this.cardProjectionCache.get(view.camera.current);
    if (view.bit !== 0 && !cache) {
      cache = new Map();
      this.cardProjectionCache.set(view.camera.current, cache);
    }
    let projection = cache?.get(projectionKey);
    if (!projection) {
      projection = this.cameraMatrices(view.rect.width, view.rect.height, view.camera, view.section);
      cache?.set(projectionKey, projection);
    }
    const { eye, viewProjection } = projection;

    if (view.outline) this.updateOutline(viewProjection, view.rect.width, view.rect.height);
    if (view.ground) {
      // One CSS pixel, in world units at unit distance: what keeps the grid a
      // pixel wide. Cards never draw the floor, so this stays keyed to the
      // canvas height.
      const cssHeight = canvas instanceof HTMLCanvasElement ? canvas.clientHeight : height;
      this.ground.update(viewProjection, eye, pixelScale(FOV, cssHeight));
    }
    if (view.section) this.sectionPlane.update(viewProjection, this.modelBounds, this.section);

    const pass = device.beginRenderPass({
      framebuffer,
      // The first pass owns the colour clear. A second one would erase the main
      // view on WebGPU, where a clear cannot be scissored.
      clearColor: first ? [...STAGE_CLEAR_COLOR] : false,
      // Depth is cleared for every pass. That is an attachment-wide clear on
      // WebGPU, which is only harmless because the main pass runs first and
      // nothing reads depth after the cards. The order is an invariant, not a
      // preference: see the check in `render`.
      clearDepth: 1,
    });

    // Applied imperatively, not through `parameters` in the descriptor: the
    // WebGL backend applies `props.parameters` while opening the pass, but the
    // WebGPU backend never does (`setParameters()` only runs when called). A
    // pass that relied on the descriptor therefore got a full-canvas viewport
    // and no scissor on WebGPU, and the card's geometry escaped its rectangle
    // across the whole frame. One explicit call is correct on both backends.
    pass.setParameters({
      // Both are always given: luma enables SCISSOR_TEST only when a rect is
      // supplied on WebGL, and has no path to disable it again. A pass that
      // omitted the rect would inherit the previous pass's rectangle.
      viewport: [view.gl.x, view.gl.y, view.gl.width, view.gl.height],
      scissorRect: [view.gl.x, view.gl.y, view.gl.width, view.gl.height],
    });

    // Cad's own floor: an opaque plate under the grid, so a card's backdrop and
    // the main view's colour never disagree in the middle of the floor.
    if (view.backdrop) this.backdrop.draw(pass);
    if (view.ground) this.ground.draw(pass);

    // glTF materials read `pbrProjection`, not a generic projection uniform.
    // The scratch matrix is safe to reuse: setProps resolves the module's
    // uniforms synchronously and never stores the input object.
    const bit = view.bit === 0 ? 1 : view.bit;
    for (const entry of entries) {
      if ((entry.mask & bit) === 0) continue;
      entry.node.model.shaderInputs.setProps({
        pbrProjection: {
          modelViewProjectionMatrix: this.mvpScratch.copy(viewProjection).multiplyRight(entry.worldMatrix),
          modelMatrix: entry.worldMatrix,
          normalMatrix: entry.normalMatrix,
          camera: eye,
        },
      });
      entry.node.draw(pass);
    }

    // After the scene: the shell reads the depth the models just wrote.
    if (view.bit === 0) this.highlights.draw(pass, (id, outline) => {
      if (id === this.selection || this.suppressedTree.has(id)) return false;
      const box = this.worldBox(id);
      if (!box) return false;
      outline.update(viewProjection, this.worldMatrixOf(id), boundsCenter(box), view.rect.width, view.rect.height, window.devicePixelRatio || 1);
      return true;
    });
    if (view.outline && this.hasOutline) this.outline.draw(pass);
    if (view.section) this.sectionPlane.draw(pass);
    pass.end();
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
    const box = id && !this.suppressedTree.has(id) ? this.worldBox(id) : undefined;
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
