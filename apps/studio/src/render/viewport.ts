/**
 * Studio viewport.
 *
 * One device, one scene graph, rebuilt on every structural edit. The graph is
 * assembled from the *draft*, not from the GLB's own hierarchy: an operator can
 * reparent a part in Studio, and the renderer must follow the draft or it would
 * disagree with the document it is helping to write.
 *
 * The asset's own local transforms are lifted onto a wrapper group per draft
 * node, so the draft transform is the only transform in play. A part that is
 * not referenced by the draft is never attached, which is why an asset with
 * four parts can be instantiated one part at a time.
 */
import { GLTFLoader, postProcessGLTF } from '@loaders.gl/gltf';
import { load } from '@loaders.gl/core';
import type { Buffer, Device, RenderPass } from '@luma.gl/core';
import {
  AnimationLoop,
  GroupNode,
  Model,
  ModelNode,
  type AnimationProps,
  type GPUGeometry,
  type ScenegraphNode,
} from '@luma.gl/engine';
import { createScenegraphsFromGLTF, type GLTFScenegraphs } from '@luma.gl/gltf';
import { Matrix4 } from '@math.gl/core';
import type { DraftNode } from '@twinkit/authoring';
import { configureDraco } from './draco';
import { createRenderDevice, type Backend } from './device';
import {
  assetsBounds,
  boundsCenter,
  boundsRadius,
  explodeOffsets,
  findAssetNode,
  obliqueNearPlane,
  poseJointWithConstraint,
  sectionPlaneInView,
  SELECTION_OUTLINE_COLOR,
  SELECTION_OUTLINE_FS,
  SELECTION_OUTLINE_MODULE,
  SELECTION_OUTLINE_VS,
  SELECTION_OUTLINE_WGSL,
  toZeroToOneClip,
  unionBoxes,
  type ExplodeMode,
  type SectionAxis,
} from '@twinkit/core';
import type { AssetBounds, AssetManifest, Constraint, Vec3 } from '@twinkit/protocol';

import { el } from '../ui/dom';

export interface ViewportAsset {
  assetId: string;
  glbUrl: string;
  manifest: AssetManifest;
}

interface LoadedAsset {
  assetId: string;
  manifest: AssetManifest;
  scenes: GroupNode[];
  byNodeId: Map<string, ScenegraphNode>;
  parentOf: Map<ScenegraphNode, GroupNode>;
  destroy: () => void;
}

/** Named camera directions, shared with the viewer. */
export type StandardView = 'iso' | 'front' | 'back' | 'left' | 'right' | 'top' | 'bottom';

const VIEW_ANGLES: Record<StandardView, { yaw: number; pitch: number }> = {
  iso: { yaw: 45, pitch: 35.264 },
  front: { yaw: 0, pitch: 0 },
  back: { yaw: 180, pitch: 0 },
  right: { yaw: 90, pitch: 0 },
  left: { yaw: -90, pitch: 0 },
  // Straight down/up makes the up vector degenerate, so stop a tenth of a degree short.
  top: { yaw: 0, pitch: 89.9 },
  bottom: { yaw: 0, pitch: -89.9 },
};

/** A section plane: axis-aligned, moved by a normalised offset across the model. */
export interface SectionState {
  enabled: boolean;
  axis: SectionAxis;
  /** -1..1 across the model along `axis`: -1 leaves it intact, +1 cuts it away. */
  offset: number;
}

/** What the measurement overlay draws, in world space. */
export interface MeasureOverlay {
  from: Vec3;
  to: Vec3;
  /** Already formatted by the caller: millimetres, metres, whatever it chose. */
  label: string;
}

interface Transition {
  from: Orbit;
  to: Orbit;
  startedAt: number;
  duration: number;
}

interface Orbit {
  target: Vec3;
  yaw: number;
  pitch: number;
  distance: number;
}

const FOV = Math.PI / 4;
const LIGHTING = {
  lights: [
    { type: 'ambient' as const, color: [255, 255, 255], intensity: 0.8 },
    { type: 'directional' as const, direction: [0.55, -1, 0.4], color: [255, 255, 255], intensity: 1.15 },
    { type: 'directional' as const, direction: [-0.8, -0.2, -0.6], color: [200, 224, 255], intensity: 0.45 },
  ],
};

export class StudioViewport {
  readonly element: HTMLDivElement;
  /** Which backend the device actually got, not which one was requested. */
  readonly backend: Backend;

  private readonly host: HTMLDivElement;
  private readonly device: Device;
  private readonly loop: AnimationLoop;
  private readonly resizeObserver: ResizeObserver;
  private readonly root = new GroupNode({ id: 'assembly-root' });
  private readonly assets = new Map<string, LoadedAsset>();
  private readonly groups = new Map<string, GroupNode>();
  private readonly mounted = new Map<string, { group: GroupNode; source: ScenegraphNode }>();
  private readonly skipped = new Set<string>();

  private nodes: readonly DraftNode[] = [];
  private previews: Record<string, number> = {};
  private orbit: Orbit = { target: [0, 0.4, 0], yaw: 45, pitch: 35.264, distance: 3.4 };
  private transition: Transition | undefined;
  private dragging = false;
  private lastPointer = { x: 0, y: 0 };
  private disposed = false;

  private section: SectionState = { enabled: false, axis: 'y', offset: 0 };
  /** 0 = assembled, 1 = fully separated. */
  private explodeAmount = 0;
  /** Whether the explosion separates parts or whole top-level modules. */
  private explodeModeValue: ExplodeMode = 'parts';
  /** Authored/preview local matrix per node, before any explode offset. */
  private readonly baseLocal = new Map<string, Matrix4>();
  private readonly explodeOffset = new Map<string, Vec3>();
  /** Bounds of the assembled scene, for mapping the section offset. */
  private modelBounds: { min: Vec3; max: Vec3 } | undefined;

  private readonly measureLayer: SVGSVGElement;
  private readonly measureLine: SVGLineElement;
  private readonly measureDots: [SVGCircleElement, SVGCircleElement];
  private readonly measureLabel: HTMLDivElement;
  private measure: MeasureOverlay | undefined;

  /** Selected part, drawn again as an enlarged shell after the scene. */
  private outline: { model: Model; local: Matrix4 }[] = [];
  private outlineNodeId: string | undefined;

  /** Called when the section plane changes. */
  onSectionChange: ((state: SectionState) => void) | undefined;
  /** Called when the explode amount changes. */
  onExplodeChange: ((amount: number) => void) | undefined;
  /** Called when the explosion switches between parts and modules. */
  onExplodeModeChange: ((mode: ExplodeMode) => void) | undefined;
  /** Called every frame with the orbit angles, for an orientation gizmo. */
  onCameraChange: ((camera: { yaw: number; pitch: number }) => void) | undefined;

  private constructor(host: HTMLDivElement, device: Device, backend: Backend) {
    this.host = host;
    this.device = device;
    this.backend = backend;
    this.element = host;
    this.element.dataset.backend = backend;

    const svg = 'http://www.w3.org/2000/svg';
    this.measureLayer = document.createElementNS(svg, 'svg') as SVGSVGElement;
    this.measureLayer.setAttribute('class', 'measure-layer');
    this.measureLayer.setAttribute('preserveAspectRatio', 'none');
    this.measureLine = document.createElementNS(svg, 'line') as SVGLineElement;
    this.measureLine.setAttribute('class', 'measure-line');
    this.measureDots = [0, 1].map(() => {
      const dot = document.createElementNS(svg, 'circle') as SVGCircleElement;
      dot.setAttribute('class', 'measure-dot');
      dot.setAttribute('r', '3.5');
      return dot;
    }) as [SVGCircleElement, SVGCircleElement];
    this.measureLayer.append(this.measureLine, ...this.measureDots);

    this.measureLabel = el('div', { class: 'measure-label' });
    host.append(this.measureLayer, this.measureLabel);
    this.hideMeasure();

    this.attachInput();

    this.resizeObserver = new ResizeObserver(() => this.syncDrawingBuffer());
    this.resizeObserver.observe(host);

    this.loop = new AnimationLoop({
      device,
      onRender: (props) => this.render(props),
      onError: (error) => {
        this.element.dataset.error = error.message;
        console.error('studio viewport', error);
      },
    });
  }

  static async create(container: HTMLElement): Promise<StudioViewport> {
    const host = el('div', { class: 'viewport-host' });
    container.append(host);

    const rect = container.getBoundingClientRect();
    const width = Math.max(320, Math.round(rect.width || 800));
    const height = Math.max(240, Math.round(rect.height || 520));

    const { device, backend } = await createRenderDevice(host, width, height);
    const viewport = new StudioViewport(host, device, backend);
    await viewport.loop.start();
    viewport.syncDrawingBuffer();
    return viewport;
  }

  /** Load every asset the draft might reference. Repeated calls are cheap. */
  async loadAssets(assets: readonly ViewportAsset[]): Promise<string[]> {
    const failures: string[] = [];

    await Promise.all(
      assets.map(async (asset) => {
        if (this.assets.has(asset.assetId)) return;
        try {
          // Draco assets are the norm (step2glb always compresses), so the
          // decoder is wired in before the first load: no CDN, no worker.
          await configureDraco();
          const container = await load(asset.glbUrl, GLTFLoader);
          const gltf = postProcessGLTF(container) as Parameters<typeof createScenegraphsFromGLTF>[1];
          const scenegraphs: GLTFScenegraphs = createScenegraphsFromGLTF(this.device, gltf, { useByteColors: false });

          const byNodeId = new Map<string, ScenegraphNode>();
          const parentOf = new Map<ScenegraphNode, GroupNode>();
          for (const scene of scenegraphs.scenes) {
            this.indexScene(scene, byNodeId, parentOf);
          }

          this.assets.set(asset.assetId, {
            assetId: asset.assetId,
            manifest: asset.manifest,
            scenes: scenegraphs.scenes,
            byNodeId,
            parentOf,
            destroy: () => scenegraphs.destroy(),
          });
        } catch (error) {
          failures.push(`${asset.assetId}: ${(error as Error).message}`);
        }
      }),
    );

    this.frameAssets();
    return failures;
  }

  /** Rebuild the scene graph from the draft. Cheap enough to run per edit. */
  setScene(nodes: readonly DraftNode[], previews: Record<string, number> = {}): void {
    this.nodes = nodes;
    this.previews = previews;
    this.release();
    this.build();
    // Pose at the assembled position first: bounds and explode directions are
    // derived from the assembled model, not from wherever the slider left it.
    this.pose();
    this.refreshPresentation();
    this.placeAll();
  }

  /** Names of draft nodes that could not be mounted (missing asset or part). */
  get skippedNodes(): string[] {
    return [...this.skipped];
  }

  /**
   * Highlight one draft node with a GPU silhouette.
   *
   * The shell is built from the same interleaved vertex buffer as the real
   * part, one per mesh under the node, and drawn after the scene so it reads
   * the depth the models wrote — a part behind another is not outlined through
   * it. Passing `undefined` clears it.
   */
  setSelection(nodeId: string | undefined): void {
    if (nodeId === this.outlineNodeId) return;
    this.rebuildOutline(nodeId);
  }

  private rebuildOutline(nodeId: string | undefined): void {
    this.disposeOutline();
    if (!nodeId) return;

    const node = this.nodes.find((item) => item.id === nodeId);
    const source = this.mounted.get(nodeId)?.source;
    if (!node || !source) return;

    this.outlineNodeId = nodeId;
    const visit = (current: ScenegraphNode, matrix: Matrix4): void => {
      const local = matrix.clone().multiplyRight(current.matrix);
      if (current instanceof ModelNode) {
        const shell = this.createOutlineShell(current, local);
        if (shell) this.outline.push(shell);
      }
      if (current instanceof GroupNode) {
        for (const child of current.children) visit(child, local);
      }
    };
    visit(source, new Matrix4());
  }

  private createOutlineShell(
    node: ModelNode,
    local: Matrix4,
  ): { model: Model; local: Matrix4 } | undefined {
    const gpu = (node.model as unknown as { _gpuGeometry?: GPUGeometry })._gpuGeometry;
    if (!gpu) return undefined;

    // glTF interleaves position and normal; keep the stride, drop the normal.
    const bufferLayout = node.model.bufferLayout
      .map((group) => ({
        ...group,
        attributes: (group.attributes ?? []).filter((attribute) => attribute.attribute === 'positions'),
      }))
      .filter((group) => (group.attributes?.length ?? 0) > 0);
    if (bufferLayout.length === 0) return undefined;

    const attributes: Record<string, Buffer> = {};
    for (const group of bufferLayout) {
      const buffer = gpu.attributes[group.name];
      if (buffer) attributes[group.name] = buffer;
    }
    if (Object.keys(attributes).length === 0) return undefined;

    const model = new Model(this.device, {
      id: `outline:${node.id ?? 'part'}`,
      modules: [SELECTION_OUTLINE_MODULE],
      source: SELECTION_OUTLINE_WGSL,
      vs: SELECTION_OUTLINE_VS,
      fs: SELECTION_OUTLINE_FS,
      bufferLayout,
      attributes,
      indexBuffer: node.model.indexBuffer,
      vertexCount: node.model.vertexCount,
      topology: node.model.topology,
      parameters: {
        // Back faces sit behind the part's surface: no fill inside the
        // silhouette, only the rim that extends past it.
        depthCompare: 'less',
        depthWriteEnabled: false,
        depthFormat: 'depth24plus',
        cullMode: 'front',
      },
    });
    return { model, local };
  }

  private disposeOutline(): void {
    for (const shell of this.outline) shell.model.destroy();
    this.outline = [];
    this.outlineNodeId = undefined;
  }

  private updateOutline(viewProjection: Matrix4, width: number, height: number): void {
    const nodeId = this.outlineNodeId;
    if (!nodeId || this.outline.length === 0) return;

    const node = this.nodes.find((item) => item.id === nodeId);
    if (!node) return;
    const box = this.worldBox(nodeId);
    const center: Vec3 = box
      ? [(box.min[0] + box.max[0]) / 2, (box.min[1] + box.max[1]) / 2, (box.min[2] + box.max[2]) / 2]
      : [0, 0, 0];
    const world = this.worldMatrixOf(node);

    const canvas = this.device.canvasContext?.canvas;
    const cssWidth = canvas instanceof HTMLCanvasElement ? canvas.clientWidth : width;
    const pixelRatio = cssWidth > 0 ? width / cssWidth : 1;
    const thickness = 3 * Math.max(1, pixelRatio);

    for (const shell of this.outline) {
      const mvp = viewProjection.clone().multiplyRight(world).multiplyRight(shell.local);
      shell.model.shaderInputs.setProps({
        outline: {
          mvp: Array.from(mvp.toArray()),
          center: [center[0], center[1], center[2], thickness],
          viewport: [width, height, 0, 0],
          color: [...SELECTION_OUTLINE_COLOR],
        },
      });
    }
  }

  private drawOutline(renderPass: RenderPass): void {
    for (const shell of this.outline) shell.model.draw(renderPass);
  }

  /**
   * Which draft node is under the pointer, if any.
   *
   * A ray against each part's **world bounding box**, not its triangles: this
   * is a selection tool for an assembly editor, and reading geometry back from
   * the GPU would cost a framebuffer and a stall to answer a question the
   * bounds already answer. Nearest hit wins, so a part in front of another is
   * selected rather than the one behind it.
   */
  pick(clientX: number, clientY: number): string | undefined {
    const canvas = this.device.canvasContext?.canvas;
    if (!(canvas instanceof HTMLCanvasElement)) return undefined;
    const rect = canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return undefined;

    const ndcX = ((clientX - rect.left) / rect.width) * 2 - 1;
    const ndcY = 1 - ((clientY - rect.top) / rect.height) * 2;

    const inverse = this.cameraMatrices(rect.width, rect.height).viewProjection.invert();

    // Near plane is z = 0 in WebGPU clip space and z = -1 in OpenGL's.
    const nearZ = this.backend === 'webgpu' ? 0 : -1;
    const nearPoint = unproject(inverse, ndcX, ndcY, nearZ);
    const farPoint = unproject(inverse, ndcX, ndcY, 1);
    if (!nearPoint || !farPoint) return undefined;

    const direction = normalize([
      farPoint[0] - nearPoint[0],
      farPoint[1] - nearPoint[1],
      farPoint[2] - nearPoint[2],
    ]);

    // World matrices are refreshed by the render loop; composes them from the
    // draft instead so a pick right after a scene rebuild is still correct.
    // Per-part bounds, not the asset's: a manifest box covers the whole GLB, so
    // picking with it selects whichever part happens to be nearest, regardless of
    // what the pointer is over. `ModelNode.getBounds()` is the part itself.
    let best: { id: string; distance: number } | undefined;
    for (const node of this.nodes) {
      const source = this.mounted.get(node.id)?.source;
      if (!source) continue;

      const local = subtreeBounds(source);
      if (!local) continue;

      const box = transformBox(this.worldMatrixOf(node), local);
      const distance = rayBox(nearPoint, direction, box.min, box.max);
      if (distance === undefined) continue;
      if (!best || distance < best.distance) best = { id: node.id, distance };
    }
    return best?.id;
  }

  /** Local matrices composed down the draft's own parent chain. */
  private worldMatrixOf(node: DraftNode): Matrix4 {
    const chain: DraftNode[] = [];
    let current: DraftNode | undefined = node;
    while (current) {
      chain.unshift(current);
      const parent: string | undefined = current.parentId;
      current = parent ? this.nodes.find((item) => item.id === parent) : undefined;
    }

    const matrix = new Matrix4();
    for (const item of chain) {
      const group = this.groups.get(item.id);
      if (group) matrix.multiplyRight(group.matrix);
    }
    return matrix;
  }

  /** Axis-aligned world box of one node, from its own geometry. */
  worldBox(nodeId: string): { min: Vec3; max: Vec3 } | undefined {
    const node = this.nodes.find((item) => item.id === nodeId);
    const source = this.mounted.get(nodeId)?.source;
    if (!node || !source) return undefined;

    const local = subtreeBounds(source);
    if (!local) return undefined;
    return transformBox(this.worldMatrixOf(node), local);
  }

  /** Union of every mounted part's world box. */
  private visibleBounds(): { min: Vec3; max: Vec3 } | undefined {
    const boxes: { min: Vec3; max: Vec3 }[] = [];
    for (const nodeId of this.groups.keys()) {
      const box = this.worldBox(nodeId);
      if (box) boxes.push(box);
    }
    return unionBoxes(boxes);
  }

  /** Frame every part, animated. */
  frameAll(animate = false): void {
    const bounds =
      this.visibleBounds() ?? assetsBounds([...this.assets.values()].map((asset) => asset.manifest));
    if (!bounds) return;
    this.moveTo(
      {
        ...this.orbit,
        target: boundsCenter(bounds),
        distance: (boundsRadius(bounds) / Math.tan(FOV / 2)) * 1.25,
      },
      animate,
    );
  }

  /** Jump to a named direction, keeping the framing distance. */
  setView(view: StandardView, animate = true): void {
    this.moveTo({ ...this.orbit, ...VIEW_ANGLES[view] }, animate);
  }

  /**
   * Animate to an orbit. Yaw takes the short way round, so 350° -> 10° turns
   * 20° instead of 340°.
   */
  private moveTo(to: Orbit, animate: boolean): void {
    const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    const from = { ...this.orbit, target: [...this.orbit.target] as Vec3 };
    const yawDelta = ((to.yaw - from.yaw + 540) % 360) - 180;
    const goal: Orbit = { ...to, yaw: from.yaw + yawDelta };

    if (!animate || reduced) {
      this.orbit = goal;
      this.transition = undefined;
      return;
    }
    this.transition = { from, to: goal, startedAt: performance.now(), duration: 320 };
  }

  private stepTransition(now: number): void {
    const transition = this.transition;
    if (!transition) return;

    const t = Math.min(1, (now - transition.startedAt) / transition.duration);
    const eased = t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2;
    const { from, to } = transition;

    this.orbit = {
      yaw: from.yaw + (to.yaw - from.yaw) * eased,
      pitch: from.pitch + (to.pitch - from.pitch) * eased,
      distance: from.distance + (to.distance - from.distance) * eased,
      target: [
        from.target[0] + (to.target[0] - from.target[0]) * eased,
        from.target[1] + (to.target[1] - from.target[1]) * eased,
        from.target[2] + (to.target[2] - from.target[2]) * eased,
      ],
    };

    if (t >= 1) this.transition = undefined;
  }

  /** Current local matrix of a node, for debugging and tests. */
  nodeMatrix(nodeId: string): number[] | undefined {
    const group = this.groups.get(nodeId);
    return group ? Array.from(group.matrix.toArray()) : undefined;
  }

  /** Camera state, for the smoke test and DevTools. */
  get camera(): { target: Vec3; distance: number; yaw: number; pitch: number } {
    return { target: [...this.orbit.target] as Vec3, distance: this.orbit.distance, yaw: this.orbit.yaw, pitch: this.orbit.pitch };
  }

  focus(position: Vec3, radius = 0.35): void {
    this.orbit.target = [...position] as Vec3;
    this.orbit.distance = Math.max(0.6, radius * 3.2);
  }

  destroy(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.resizeObserver.disconnect();
    void this.loop.stop();
    this.release();
    for (const asset of this.assets.values()) asset.destroy();
    this.assets.clear();
  }

  private indexScene(
    scene: GroupNode,
    byNodeId: Map<string, ScenegraphNode>,
    parentOf: Map<ScenegraphNode, GroupNode>,
  ): void {
    const visit = (node: ScenegraphNode, parent: GroupNode): void => {
      if (node.id) byNodeId.set(node.id, node);
      parentOf.set(node, parent);
      if (node instanceof GroupNode) {
        for (const child of node.children) visit(child, node);
      }
    };
    for (const child of scene.children) visit(child, scene);
  }

  /** Put every moved source node back where the glTF put it. */
  private release(): void {
    this.disposeOutline();
    for (const { group, source } of this.mounted.values()) {
      group.remove(source);
      source.setMatrix(new Matrix4());
    }
    this.mounted.clear();
    this.groups.clear();
    this.root.removeAll();
    this.skipped.clear();
    this.baseLocal.clear();
    this.explodeOffset.clear();
    this.modelBounds = undefined;
  }

  private sourceFor(node: DraftNode): { asset: LoadedAsset; source: ScenegraphNode } | undefined {
    const asset = this.assets.get(node.assetId);
    if (!asset) return undefined;

    const manifestNode = node.assetNodeId ? findAssetNode(asset.manifest, node.assetNodeId) : undefined;
    const key = manifestNode?.name ?? manifestNode?.id ?? node.assetNodeId;
    if (!key) return undefined;

    const source = asset.byNodeId.get(key) ?? asset.byNodeId.get(manifestNode?.id ?? key);
    return source ? { asset, source } : undefined;
  }

  private build(): void {
    const claimed = new Set<ScenegraphNode>();

    // Pass 1: one wrapper group per resolvable draft node.
    for (const node of this.nodes) {
      const resolved = this.sourceFor(node);
      if (!resolved || claimed.has(resolved.source)) {
        this.skipped.add(node.id);
        continue;
      }
      claimed.add(resolved.source);

      const group = new GroupNode({ id: `draft:${node.id}` });
      this.groups.set(node.id, group);

      // Detach from the asset's own tree first: the draft owns placement now.
      const sourceParent = resolved.asset.parentOf.get(resolved.source);
      sourceParent?.remove(resolved.source);
      resolved.source.setMatrix(new Matrix4());

      this.mounted.set(node.id, { group, source: resolved.source });
    }

    // Pass 2: graft the wrappers onto each other, exactly like the draft.
    for (const node of this.nodes) {
      const group = this.groups.get(node.id);
      if (!group) continue;
      const entry = this.mounted.get(node.id);
      if (entry) group.add(entry.source);

      const parent = node.parentId ? this.groups.get(node.parentId) : undefined;
      (parent ?? this.root).add(group);
    }
  }

  private pose(): void {
    this.baseLocal.clear();
    for (const node of this.nodes) {
      const group = this.groups.get(node.id);
      if (!group) continue;

      const constraints: Constraint[] =
        node.constraint === 'fixed'
          ? [{ type: 'fixed', axis: node.axis }]
          : [
              {
                type: node.constraint,
                axis: node.axis,
                ...(node.limits ? { limits: [...node.limits] as [number, number] } : {}),
              },
            ];

      // The draft is the authored placement: previewing a prismatic joint must
      // slide the part, not rotate it, from exactly where the designer put it.
      const pose = poseJointWithConstraint(
        { position: node.position, rotation: node.rotation, jointValue: 0, constraints },
        { position: node.position, rotation: node.rotation },
        constraints[0],
        this.previews[node.id] ?? 0,
      );
      const matrix = new Matrix4(pose.localMatrix);
      this.baseLocal.set(node.id, matrix);
      // Assembled placement; `placeAll` adds the explosion on top.
      group.setMatrix(matrix);
    }
  }

  /**
   * Recompute the model bounds and the explode directions from the current
   * draft. Called after every rebuild: reparenting a part changes which way it
   * separates, and a stale offset would push it along its old axis.
   */
  private refreshPresentation(): void {
    // Measure against the assembled model, not whatever the previous explode
    // left on screen: otherwise toggling Parts/Modules while exploded feeds
    // the moved bounds back in and the offsets drift.
    for (const [nodeId, base] of this.baseLocal) this.groups.get(nodeId)?.setMatrix(base);

    const boxes: { min: Vec3; max: Vec3 }[] = [];
    for (const nodeId of this.groups.keys()) {
      const box = this.worldBox(nodeId);
      if (box) boxes.push(box);
    }
    this.modelBounds = unionBoxes(boxes);

    this.explodeOffset.clear();
    const offsets = explodeOffsets(
      this.nodes.map((node) => ({
        id: node.id,
        parentId: node.parentId,
        position: node.position,
        rotation: node.rotation,
      })),
      this.modelBounds,
      undefined,
      this.explodeModeValue,
    );
    for (const [nodeId, offset] of offsets) this.explodeOffset.set(nodeId, offset);
  }

  /** Apply each node's base pose plus its share of the explosion. */
  private placeAll(): void {
    for (const [nodeId, base] of this.baseLocal) {
      const group = this.groups.get(nodeId);
      if (!group) continue;

      const offset = this.explodeOffset.get(nodeId);
      if (this.explodeAmount === 0 || !offset) {
        group.setMatrix(base);
        continue;
      }
      const matrix = base.clone();
      matrix.multiplyRight(
        new Matrix4().translate([
          offset[0] * this.explodeAmount,
          offset[1] * this.explodeAmount,
          offset[2] * this.explodeAmount,
        ]),
      );
      group.setMatrix(matrix);
    }
  }

  get explode(): number {
    return this.explodeAmount;
  }

  get explodeMode(): ExplodeMode {
    return this.explodeModeValue;
  }

  /**
   * Switch between separating every part and lifting whole top-level modules.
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

  /** Separate the parts along the assembly's own axes. Presentation only. */
  setExplode(amount: number): void {
    this.explodeAmount = Math.min(1, Math.max(0, amount));
    this.placeAll();
    this.onExplodeChange?.(this.explodeAmount);
  }

  get sectionState(): SectionState {
    return { ...this.section };
  }

  /** Turn the section plane on/off or move it. */
  setSection(patch: Partial<SectionState>): void {
    this.section = { ...this.section, ...patch };
    this.onSectionChange?.(this.sectionState);
  }

  /** Draw (or clear) the anchor measurement line. */
  setMeasure(measure: MeasureOverlay | undefined): void {
    this.measure = measure;
    this.updateMeasure();
  }

  private hideMeasure(): void {
    this.measureLayer.style.display = 'none';
    this.measureLabel.hidden = true;
  }

  /**
   * Project the two endpoints and lay the line over the canvas. Re-run every
   * frame: the overlay has to stay glued while the camera moves.
   */
  private updateMeasure(): void {
    const measure = this.measure;
    // The anchors are authored positions; during an explosion the parts are
    // somewhere else, so a line between the assembled points would be a lie.
    if (!measure || this.explodeAmount > 0) {
      this.hideMeasure();
      return;
    }

    const canvas = this.device.canvasContext?.canvas;
    if (!(canvas instanceof HTMLCanvasElement)) {
      this.hideMeasure();
      return;
    }
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) {
      this.hideMeasure();
      return;
    }

    const { viewProjection } = this.cameraMatrices(rect.width, rect.height);
    const a = projectOnScreen(viewProjection, measure.from, rect.width, rect.height);
    const b = projectOnScreen(viewProjection, measure.to, rect.width, rect.height);
    if (!a || !b) {
      // An endpoint behind the camera: a line to it would be a mirror image.
      this.hideMeasure();
      return;
    }

    this.measureLayer.style.display = '';
    this.measureLayer.setAttribute('viewBox', `0 0 ${rect.width} ${rect.height}`);
    this.measureLayer.setAttribute('width', String(rect.width));
    this.measureLayer.setAttribute('height', String(rect.height));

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

  private frameAssets(): void {
    const bounds = assetsBounds([...this.assets.values()].map((asset) => asset.manifest));
    this.frameBounds(bounds);
  }

  private frameBounds(bounds: AssetBounds | undefined): void {
    if (!bounds) {
      this.orbit = { target: [0, 0.4, 0], yaw: 38, pitch: 20, distance: 3.4 };
      return;
    }
    this.orbit.target = boundsCenter(bounds);
    this.orbit.distance = (boundsRadius(bounds) / Math.tan(FOV / 2)) * 1.25;
  }

  private eye(): { eye: Vec3; target: Vec3 } {
    const yaw = (this.orbit.yaw * Math.PI) / 180;
    const pitch = (this.orbit.pitch * Math.PI) / 180;
    const horizontal = Math.cos(pitch);
    const target = this.orbit.target;
    return {
      target,
      eye: [
        target[0] + Math.sin(yaw) * horizontal * this.orbit.distance,
        target[1] + Math.sin(pitch) * this.orbit.distance,
        target[2] + Math.cos(yaw) * horizontal * this.orbit.distance,
      ],
    };
  }

  /**
   * View and projection for the current camera.
   *
   * `section` swaps the near plane for the section plane when it is on: WebGL
   * has no `glClipPlane`, and an oblique frustum clips at the plane without a
   * shader edit. Picking and the measurement overlay call this *without* the
   * clip so their projection still matches the x/y the user sees.
   */
  private cameraMatrices(
    width: number,
    height: number,
    section = false,
  ): { eye: Vec3; viewProjection: Matrix4 } {
    const { eye, target } = this.eye();
    const view = new Matrix4().lookAt({ eye, center: target, up: [0, 1, 0] });
    const projection = new Matrix4().perspective({
      fovy: FOV,
      aspect: width / Math.max(1, height),
      near: Math.max(0.01, this.orbit.distance / 500),
      far: this.orbit.distance * 200 + 100,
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

  private attachInput(): void {
    const canvas = this.device.canvasContext?.canvas;
    if (!(canvas instanceof HTMLCanvasElement)) return;

    canvas.addEventListener('pointerdown', (event) => {
      this.transition = undefined;
      this.dragging = true;
      this.lastPointer = { x: event.clientX, y: event.clientY };
      canvas.setPointerCapture(event.pointerId);
      canvas.classList.add('is-dragging');
    });

    canvas.addEventListener('pointermove', (event) => {
      if (!this.dragging) return;
      const dx = event.clientX - this.lastPointer.x;
      const dy = event.clientY - this.lastPointer.y;
      this.lastPointer = { x: event.clientX, y: event.clientY };
      this.orbit.yaw -= dx * 0.35;
      this.orbit.pitch = Math.min(85, Math.max(-15, this.orbit.pitch + dy * 0.3));
    });

    const endDrag = (event: PointerEvent): void => {
      this.dragging = false;
      canvas.classList.remove('is-dragging');
      if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
    };
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);

    canvas.addEventListener(
      'wheel',
      (event) => {
        event.preventDefault();
        this.transition = undefined;
        this.orbit.distance = Math.min(80, Math.max(0.25, this.orbit.distance * Math.exp(event.deltaY * 0.0015)));
      },
      { passive: false },
    );
  }

  private syncDrawingBuffer(): void {
    const rect = this.host.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4) return;
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    this.device.canvasContext?.setDrawingBufferSize(
      Math.round(rect.width * ratio),
      Math.round(rect.height * ratio),
    );
  }

  private render({ device, canvasContext, width, height }: AnimationProps): void {
    if (this.disposed) return;

    this.stepTransition(performance.now());
    this.onCameraChange?.({
      yaw: this.orbit.yaw,
      pitch: this.orbit.pitch,
    });

    const { eye, viewProjection } = this.cameraMatrices(width, height, true);
    this.updateOutline(viewProjection, width, height);

    // glTF materials read `pbrProjection`, not a generic projection uniform.
    this.root.traverse((node, { worldMatrix }) => {
      if (!(node instanceof ModelNode)) return;
      const normalMatrix = worldMatrix.clone().invert().transpose().toArray();
      normalMatrix[12] = 0;
      normalMatrix[13] = 0;
      normalMatrix[14] = 0;
      node.model.shaderInputs.setProps({
        pbrProjection: {
          modelViewProjectionMatrix: viewProjection.clone().multiplyRight(worldMatrix),
          modelMatrix: worldMatrix,
          normalMatrix,
          camera: eye,
        },
        lighting: LIGHTING,
      });
    });

    const framebuffer = canvasContext.getCurrentFramebuffer({ depthStencilFormat: 'depth24plus' });
    const renderPass = device.beginRenderPass({ framebuffer, clearColor: [0.043, 0.055, 0.071, 1] });
    this.root.traverse((node) => {
      if (node instanceof ModelNode) node.draw(renderPass);
    });
    // After the scene: the shell reads the depth the models just wrote.
    this.drawOutline(renderPass);
    renderPass.end();

    // Cheap: two projections and four attributes. Keeps the line glued while
    // the camera moves and while an edit rebuilds the scene.
    this.updateMeasure();
  }
}

/**
 * World -> CSS pixels, or `undefined` when the point is behind the camera.
 * `Matrix4.transformAsPoint` divides by w without telling the caller it was
 * negative, which would mirror a point behind the eye into view.
 */
function projectOnScreen(
  viewProjection: Matrix4,
  point: Vec3,
  width: number,
  height: number,
): { x: number; y: number } | undefined {
  const m = viewProjection.toArray();
  const w = m[3]! * point[0] + m[7]! * point[1] + m[11]! * point[2] + m[15]!;
  if (!Number.isFinite(w) || w <= 1e-6) return undefined;
  const x = (m[0]! * point[0] + m[4]! * point[1] + m[8]! * point[2] + m[12]!) / w;
  const y = (m[1]! * point[0] + m[5]! * point[1] + m[9]! * point[2] + m[13]!) / w;
  return { x: (x * 0.5 + 0.5) * width, y: (0.5 - y * 0.5) * height };
}

// --------------------------------------------------------------- picking math

/** Unproject a clip-space point through the inverse view-projection. */
function unproject(inverse: Matrix4, x: number, y: number, z: number): Vec3 | undefined {
  const m = inverse.toArray();
  const w = m[3]! * x + m[7]! * y + m[11]! * z + m[15]!;
  if (!Number.isFinite(w) || Math.abs(w) < 1e-9) return undefined;
  return [
    (m[0]! * x + m[4]! * y + m[8]! * z + m[12]!) / w,
    (m[1]! * x + m[5]! * y + m[9]! * z + m[13]!) / w,
    (m[2]! * x + m[6]! * y + m[10]! * z + m[14]!) / w,
  ];
}

function normalize(vector: Vec3): Vec3 {
  const length = Math.hypot(vector[0], vector[1], vector[2]) || 1;
  return [vector[0] / length, vector[1] / length, vector[2] / length];
}

/** Union of every model bound under `node`, in `node`'s own space. */
function subtreeBounds(node: ScenegraphNode): { min: Vec3; max: Vec3 } | undefined {
  let min: Vec3 = [Infinity, Infinity, Infinity];
  let max: Vec3 = [-Infinity, -Infinity, -Infinity];
  let found = false;

  const visit = (current: ScenegraphNode, matrix: Matrix4): void => {
    const world = matrix.clone().multiplyRight(current.matrix);
    if (current instanceof ModelNode) {
      const bounds = current.getBounds();
      if (bounds) {
        const box = transformBox(world, { min: bounds[0] as Vec3, max: bounds[1] as Vec3 });
        min = [Math.min(min[0], box.min[0]), Math.min(min[1], box.min[1]), Math.min(min[2], box.min[2])];
        max = [Math.max(max[0], box.max[0]), Math.max(max[1], box.max[1]), Math.max(max[2], box.max[2])];
        found = true;
      }
    }
    if (current instanceof GroupNode) for (const child of current.children) visit(child, world);
  };

  visit(node, new Matrix4());
  return found ? { min, max } : undefined;
}

/** The eight corners of an AABB, transformed. */
function transformBox(matrix: Matrix4, box: { min: Vec3; max: Vec3 }): { min: Vec3; max: Vec3 } {
  let min: Vec3 = [Infinity, Infinity, Infinity];
  let max: Vec3 = [-Infinity, -Infinity, -Infinity];

  for (const x of [box.min[0], box.max[0]]) {
    for (const y of [box.min[1], box.max[1]]) {
      for (const z of [box.min[2], box.max[2]]) {
        const [px, py, pz] = matrix.transformAsPoint([x, y, z]) as [number, number, number];
        min = [Math.min(min[0], px), Math.min(min[1], py), Math.min(min[2], pz)];
        max = [Math.max(max[0], px), Math.max(max[1], py), Math.max(max[2], pz)];
      }
    }
  }
  return { min, max };
}

/** Slab test. Returns the entry distance, or `undefined` when the ray misses. */
function rayBox(origin: Vec3, direction: Vec3, min: Vec3, max: Vec3): number | undefined {
  const axes: [number, number, number, number][] = [
    [origin[0], direction[0], min[0], max[0]],
    [origin[1], direction[1], min[1], max[1]],
    [origin[2], direction[2], min[2], max[2]],
  ];

  let enter = -Infinity;
  let exit = Infinity;

  for (const [o, d, lo, hi] of axes) {
    if (Math.abs(d) < 1e-9) {
      if (o < lo || o > hi) return undefined;
      continue;
    }
    const t1 = (lo - o) / d;
    const t2 = (hi - o) / d;
    enter = Math.max(enter, Math.min(t1, t2));
    exit = Math.min(exit, Math.max(t1, t2));
    if (enter > exit) return undefined;
  }

  if (exit < 0) return undefined;
  return enter >= 0 ? enter : 0;
}
