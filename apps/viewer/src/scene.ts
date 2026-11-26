/**
 * Viewer scene.
 *
 * A read-only rendering of an assembly definition: one wrapper group per node,
 * built from the document rather than the GLB's own hierarchy, exactly like
 * Studio. The difference is who owns the pose: here the twin has already
 * computed it, so the viewer applies `localMatrix` verbatim and never re-derives
 * a joint.
 */
import { load } from '@loaders.gl/core';
import { GLTFLoader, postProcessGLTF } from '@loaders.gl/gltf';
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
import { createScenegraphsFromGLTF } from '@luma.gl/gltf';
import { Matrix4 } from '@math.gl/core';
import { configureDraco } from './draco';
import { createRenderDevice, type Backend } from './device';
import {
  assetsBounds,
  boundsCenter,
  boundsRadius,
  composeLocalMatrix,
  explodeOffsets,
  findAssetNode,
  obliqueNearPlane,
  sectionPlaneInView,
  SELECTION_OUTLINE_COLOR,
  SELECTION_OUTLINE_FS,
  SELECTION_OUTLINE_MODULE,
  SELECTION_OUTLINE_VS,
  SELECTION_OUTLINE_WGSL,
  toZeroToOneClip,
} from '@twinkit/core';
import type { AssemblyDefinition, AssetManifest, Vec3 } from '@twinkit/protocol';

const FOV = Math.PI / 4;
const LIGHTING = {
  lights: [
    { type: 'ambient' as const, color: [255, 255, 255], intensity: 0.8 },
    { type: 'directional' as const, direction: [0.55, -1, 0.4], color: [255, 255, 255], intensity: 1.15 },
    { type: 'directional' as const, direction: [-0.8, -0.2, -0.6], color: [200, 224, 255], intensity: 0.45 },
  ],
};

export interface ViewerAsset {
  assetId: string;
  glbUrl: string;
  manifest: AssetManifest;
}

interface LoadedAsset {
  manifest: AssetManifest;
  byNodeId: Map<string, ScenegraphNode>;
  parentOf: Map<ScenegraphNode, GroupNode>;
  destroy: () => void;
}

interface Orbit {
  target: Vec3;
  yaw: number;
  pitch: number;
  distance: number;
}

/** Named camera directions. `iso` is the true isometric angle (35.264° / 45°). */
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
  axis: 'x' | 'y' | 'z';
  /**
   * -1..1 across the model along `axis`: -1 leaves it intact, +1 cuts it away.
   * The half nearer the camera is what goes.
   */
  offset: number;
}

interface Transition {
  from: Orbit;
  to: Orbit;
  startedAt: number;
  duration: number;
}

export class ViewerScene {
  readonly element: HTMLDivElement;
  /** Which backend the device actually got, not which one was requested. */
  readonly backend: Backend;

  private readonly device: Device;
  private readonly loop: AnimationLoop;
  private readonly resizeObserver: ResizeObserver;
  private readonly root = new GroupNode({ id: 'assembly-root' });
  private readonly assets = new Map<string, LoadedAsset>();
  private readonly groups = new Map<string, GroupNode>();
  private readonly mounted = new Map<string, ScenegraphNode>();
  private readonly skipped: string[] = [];
  /** definition node id -> parent id, for composing world matrices without a render pass. */
  private readonly parentIdOf = new Map<string, string | undefined>();
  /** every scenegraph node -> the definition node that owns it, for visibility. */
  private readonly ownerOf = new Map<ScenegraphNode, string>();
  private readonly overlay: HTMLDivElement;

  private selected: string | undefined;
  private hiddenIds = new Set<string>();
  private isolatedId: string | undefined;
  /** Enlarged shells drawn after the scene, one per mesh under the selection. */
  private outline: { model: Model; local: Matrix4 }[] = [];
  private outlineNodeId: string | undefined;

  private orbit: Orbit = { target: [0, 0.4, 0], yaw: 45, pitch: 35.264, distance: 3.4 };
  private transition: Transition | undefined;
  private currentView: StandardView | undefined;
  private section: SectionState = { enabled: false, axis: 'y', offset: 0 };
  /** 0 = assembled, 1 = fully separated. */
  private explodeAmount = 0;
  /** Local matrix from the definition or the twin, before any explode offset. */
  private readonly baseLocal = new Map<string, Matrix4>();
  private readonly explodeOffset = new Map<string, Vec3>();
  /** World bounds of everything mounted, for mapping the section offset. */
  private modelBounds: { min: Vec3; max: Vec3 } | undefined;
  private dragging = false;
  private lastPointer = { x: 0, y: 0 };
  /** Where the pointer went down, to tell an orbit drag from a click. */
  private pressAt: { x: number; y: number } | undefined;
  private disposed = false;

  /** Called when the viewport itself changes the selection. */
  onSelect: ((nodeId: string | undefined) => void) | undefined;
  /** Called when a named view is entered, or left by taking over the camera. */
  onViewChange: ((view: StandardView | undefined) => void) | undefined;
  /** Called when the section plane changes. */
  onSectionChange: ((state: SectionState) => void) | undefined;
  /** Called when the explode amount changes. */
  onExplodeChange: ((amount: number) => void) | undefined;

  private constructor(host: HTMLDivElement, device: Device, backend: Backend) {
    this.device = device;
    this.backend = backend;
    this.element = host;
    this.element.dataset.backend = backend;
    this.overlay = document.createElement('div');
    this.overlay.className = 'selection-box';
    this.overlay.hidden = true;
    host.append(this.overlay);
    this.attachInput();

    this.resizeObserver = new ResizeObserver(() => this.syncDrawingBuffer());
    this.resizeObserver.observe(host);

    this.loop = new AnimationLoop({
      device,
      onRender: (props) => this.render(props),
      onError: (error) => {
        this.element.dataset.error = error.message;
      },
    });
  }

  static async create(container: HTMLElement): Promise<ViewerScene> {
    const host = document.createElement('div');
    host.className = 'viewer-host';
    container.append(host);

    const rect = container.getBoundingClientRect();
    const { device, backend } = await createRenderDevice(
      host,
      Math.max(320, Math.round(rect.width || 800)),
      Math.max(240, Math.round(rect.height || 520)),
    );

    const scene = new ViewerScene(host, device, backend);
    await scene.loop.start();
    scene.syncDrawingBuffer();
    return scene;
  }

  /** Names of definition nodes that could not be mounted. */
  get skippedNodes(): string[] {
    return [...this.skipped];
  }

  async loadAssets(assets: readonly ViewerAsset[]): Promise<string[]> {
    const failures: string[] = [];

    await Promise.all(
      assets.map(async (asset) => {
        if (this.assets.has(asset.assetId)) return;
        try {
          // Same decoder path as Studio: served from this origin, no CDN.
          await configureDraco();
          const container = await load(asset.glbUrl, GLTFLoader);
          const gltf = postProcessGLTF(container) as Parameters<typeof createScenegraphsFromGLTF>[1];
          const scenegraphs = createScenegraphsFromGLTF(this.device, gltf, { useByteColors: false });

          const byNodeId = new Map<string, ScenegraphNode>();
          const parentOf = new Map<ScenegraphNode, GroupNode>();
          const visit = (node: ScenegraphNode, parent: GroupNode): void => {
            if (node.id) byNodeId.set(node.id, node);
            parentOf.set(node, parent);
            if (node instanceof GroupNode) for (const child of node.children) visit(child, node);
          };
          for (const scene of scenegraphs.scenes) {
            for (const child of scene.children) visit(child, scene);
          }

          this.assets.set(asset.assetId, {
            manifest: asset.manifest,
            byNodeId,
            parentOf,
            destroy: () => scenegraphs.destroy(),
          });
        } catch (error) {
          failures.push(`${asset.assetId}: ${(error as Error).message}`);
        }
      }),
    );

    return failures;
  }

  setDefinition(definition: AssemblyDefinition): void {
    this.release();
    this.parentIdOf.clear();
    this.hiddenIds.clear();
    this.isolatedId = undefined;
    this.selected = undefined;

    const claimed = new Set<ScenegraphNode>();
    for (const node of definition.nodes) {
      const asset = this.assets.get(node.assetId);
      if (!asset) {
        this.skipped.push(node.id);
        continue;
      }

      const manifestNode = node.assetNodeId ? findAssetNode(asset.manifest, node.assetNodeId) : undefined;
      const key = manifestNode?.name ?? manifestNode?.id ?? node.assetNodeId;
      const source = key ? asset.byNodeId.get(key) : undefined;
      if (!source || claimed.has(source)) {
        this.skipped.push(node.id);
        continue;
      }
      claimed.add(source);

      const group = new GroupNode({ id: `view:${node.id}` });
      group.setMatrix(
        new Matrix4(composeLocalMatrix(node.transform.position, node.transform.rotation)),
      );
      asset.parentOf.get(source)?.remove(source);
      source.setMatrix(new Matrix4());
      group.add(source);

      const claim = (current: ScenegraphNode): void => {
        this.ownerOf.set(current, node.id);
        if (current instanceof GroupNode) for (const child of current.children) claim(child);
      };
      claim(source);

      this.groups.set(node.id, group);
      this.mounted.set(node.id, source);
      this.baseLocal.set(node.id, group.matrix.clone());
    }

    for (const node of definition.nodes) {
      this.parentIdOf.set(node.id, node.parentId);
      const group = this.groups.get(node.id);
      if (!group) continue;
      const parent = node.parentId ? this.groups.get(node.parentId) : undefined;
      (parent ?? this.root).add(group);
    }

    this.modelBounds = this.computeModelBounds();
    this.computeExplodeVectors(definition);
    this.frameAll();
  }

  /** Apply the twin's poses. Nodes without a matrix keep their authored one. */
  applyPose(joints: readonly { nodeId: string; localMatrix?: number[] }[]): void {
    for (const joint of joints) {
      if (!joint.localMatrix) continue;
      const matrix = new Matrix4(joint.localMatrix);
      this.baseLocal.set(joint.nodeId, matrix);
      this.place(joint.nodeId, matrix);
    }
  }

  /**
   * Separate the parts along the line from the assembly centre to each part,
   * 0..1. Presentation only: the document and the twin's poses are untouched.
   */
  setExplode(amount: number): void {
    this.explodeAmount = Math.min(1, Math.max(0, amount));
    for (const [nodeId, matrix] of this.baseLocal) this.place(nodeId, matrix);
    this.onExplodeChange?.(this.explodeAmount);
  }

  get explode(): number {
    return this.explodeAmount;
  }

  /** Apply a node's base pose plus its share of the explosion. */
  private place(nodeId: string, base: Matrix4): void {
    const group = this.groups.get(nodeId);
    if (!group) return;

    const offset = this.explodeOffset.get(nodeId);
    if (this.explodeAmount === 0 || !offset) {
      group.setMatrix(base);
      return;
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

  /**
   * Per-node offsets in the parent's frame, from the shared presentation maths.
   * The direction and the parent-relative conversion live in `@twinkit/core`
   * so Studio separates a model the same way.
   */
  private computeExplodeVectors(definition: AssemblyDefinition): void {
    this.explodeOffset.clear();
    const offsets = explodeOffsets(
      definition.nodes.map((node) => ({
        id: node.id,
        parentId: node.parentId,
        position: node.transform.position,
        rotation: node.transform.rotation,
      })),
      this.modelBounds,
    );
    for (const [nodeId, offset] of offsets) this.explodeOffset.set(nodeId, offset);
  }

  /** Current local matrix of a node, for debugging and tests. */
  nodeMatrix(nodeId: string): number[] | undefined {
    const group = this.groups.get(nodeId);
    return group ? [...group.matrix.toArray()] : undefined;
  }

  // ------------------------------------------------------------- selection --

  get selectedId(): string | undefined {
    return this.selected;
  }

  get isolated(): string | undefined {
    return this.isolatedId;
  }

  get hiddenCount(): number {
    return this.hiddenIds.size;
  }

  /** Node ids currently suppressed. Read-only view for the tree. */
  get hidden(): ReadonlySet<string> {
    return this.hiddenIds;
  }

  /** Mounted nodes, in definition order. */
  get nodeIds(): string[] {
    return [...this.groups.keys()];
  }

  /** Select a node, or clear with `undefined`. An unknown id is ignored. */
  select(nodeId: string | undefined): void {
    const next = nodeId && this.groups.has(nodeId) ? nodeId : undefined;
    if (next === this.selected) return;
    this.selected = next;
    this.rebuildOutline();
    this.renderSelectionBox();
  }

  /**
   * Build the enlarged shells for the selection.
   *
   * One shell per `ModelNode` under the selected part: a part that is a glTF
   * group can carry several meshes, and they need the same treatment. The
   * buffers are shared with the real model; `destroy()` only releases the
   * pipeline and uniform buffer, never the geometry.
   */
  private rebuildOutline(): void {
    this.disposeOutline();
    const nodeId = this.selected;
    if (!nodeId || this.hiddenIds.has(nodeId)) return;

    const source = this.mounted.get(nodeId);
    if (!source) return;
    this.outlineNodeId = nodeId;

    const visit = (node: ScenegraphNode, matrix: Matrix4): void => {
      const local = matrix.clone().multiplyRight(node.matrix);
      if (node instanceof ModelNode) {
        const shell = this.createOutlineShell(node, local);
        if (shell) this.outline.push(shell);
      }
      if (node instanceof GroupNode) {
        for (const child of node.children) visit(child, local);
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

    // The glTF loader interleaves position + normal in one buffer. Keep the
    // stride, drop every attribute the outline shader does not read.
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
        // Back faces only: they sit behind the part's own surface, so the
        // shell fills nothing inside the silhouette and survives only where
        // it extends past it. Drawing front faces too z-fights the plate.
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

  /** Feed the current camera and part centre to every shell, once per frame. */
  private updateOutline(viewProjection: Matrix4, width: number, height: number): void {
    const nodeId = this.outlineNodeId;
    if (!nodeId || this.outline.length === 0 || this.hiddenIds.has(nodeId)) return;

    const box = this.worldBox(nodeId);
    const center: Vec3 = box
      ? [(box.min[0] + box.max[0]) / 2, (box.min[1] + box.max[1]) / 2, (box.min[2] + box.max[2]) / 2]
      : [0, 0, 0];
    const world = this.worldMatrixOf(nodeId);

    const canvas = this.device.canvasContext?.canvas;
    const cssWidth = canvas instanceof HTMLCanvasElement ? canvas.clientWidth : width;
    const pixelRatio = cssWidth > 0 ? width / cssWidth : 1;
    // Three CSS pixels reads as an outline at any DPR without swallowing small parts.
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
    if (this.outlineNodeId && this.hiddenIds.has(this.outlineNodeId)) return;
    for (const shell of this.outline) shell.model.draw(renderPass);
  }

  /** Hide one node. The selection stays, so Show all can bring it back. */
  hide(nodeId: string): void {
    if (!this.groups.has(nodeId)) return;
    this.hiddenIds.add(nodeId);
    this.renderSelectionBox();
  }

  showAll(): void {
    this.hiddenIds.clear();
    this.isolatedId = undefined;
    this.renderSelectionBox();
  }

  /** Hide everything except `nodeId`. */
  isolate(nodeId: string): void {
    if (!this.groups.has(nodeId)) return;
    this.isolatedId = nodeId;
    this.hiddenIds = new Set(this.nodeIds.filter((id) => id !== nodeId));
    this.select(nodeId);
    this.renderSelectionBox();
  }

  /** Drop an isolation without touching individual hides. */
  clearIsolation(): void {
    if (!this.isolatedId) return;
    this.hiddenIds.clear();
    this.isolatedId = undefined;
    this.renderSelectionBox();
  }

  /** Point the camera at one node and frame it. */
  focus(nodeId: string): void {
    const box = this.worldBox(nodeId);
    if (!box) return;
    const center: Vec3 = [
      (box.min[0] + box.max[0]) / 2,
      (box.min[1] + box.max[1]) / 2,
      (box.min[2] + box.max[2]) / 2,
    ];
    const radius = Math.max(
      0.05,
      0.5 * Math.hypot(box.max[0] - box.min[0], box.max[1] - box.min[1], box.max[2] - box.min[2]),
    );
    this.orbit.target = center;
    this.orbit.distance = (radius / Math.tan(FOV / 2)) * 1.9;
  }

  /** Axis-aligned world box of one node, from its own geometry. */
  worldBox(nodeId: string): { min: Vec3; max: Vec3 } | undefined {
    const source = this.mounted.get(nodeId);
    if (!source) return undefined;
    const local = subtreeBounds(source);
    if (!local) return undefined;
    return transformBox(this.worldMatrixOf(nodeId), local);
  }

  /**
   * Ray pick against each visible node's world box. Returns the nearest hit.
   * Boxes are computed from the parts themselves, not from the asset manifest:
   * one manifest box per asset would select the whole valve wherever you click.
   */
  pick(clientX: number, clientY: number): string | undefined {
    const canvas = this.device.canvasContext?.canvas;
    if (!(canvas instanceof HTMLCanvasElement)) return undefined;
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return undefined;

    const ndcX = ((clientX - rect.left) / rect.width) * 2 - 1;
    const ndcY = 1 - ((clientY - rect.top) / rect.height) * 2;
    const inverse = this.cameraMatrices(rect.width, rect.height).viewProjection.invert();
    // Near plane is z = 0 in WebGPU clip space and z = -1 in OpenGL's.
    const near = unproject(inverse, ndcX, ndcY, this.backend === 'webgpu' ? 0 : -1);
    const far = unproject(inverse, ndcX, ndcY, 1);
    if (!near || !far) return undefined;

    const direction: Vec3 = [far[0] - near[0], far[1] - near[1], far[2] - near[2]];
    const length = Math.hypot(...direction) || 1;
    const unit: Vec3 = [direction[0] / length, direction[1] / length, direction[2] / length];

    let best: { id: string; distance: number } | undefined;
    for (const nodeId of this.groups.keys()) {
      if (this.hiddenIds.has(nodeId)) continue;
      const box = this.worldBox(nodeId);
      if (!box) continue;
      const distance = rayBox(near, unit, box.min, box.max);
      if (distance === undefined) continue;
      if (!best || distance < best.distance) best = { id: nodeId, distance };
    }
    return best?.id;
  }

  /** Compose the world matrix of a draft node from the definition's parent chain. */
  private worldMatrixOf(nodeId: string): Matrix4 {
    const chain: Matrix4[] = [];
    let current: string | undefined = nodeId;
    const guard = new Set<string>();
    while (current && !guard.has(current)) {
      guard.add(current);
      const group = this.groups.get(current);
      if (!group) break;
      chain.unshift(group.matrix);
      current = this.parentIdOf.get(current);
    }
    const matrix = new Matrix4();
    for (const local of chain) matrix.multiplyRight(local);
    return matrix;
  }

  /** True when at least one corner of `box` survives the section plane. */
  private anyCornerKept(box: { min: Vec3; max: Vec3 }): boolean {
    const bounds = this.modelBounds;
    if (!bounds) return true;

    const axis = this.section.axis === 'x' ? 0 : this.section.axis === 'y' ? 1 : 2;
    const center = (bounds.min[axis]! + bounds.max[axis]!) / 2;
    const half = Math.max(1e-3, (bounds.max[axis]! - bounds.min[axis]!) / 2);
    const position = center - this.section.offset * half * 1.15;
    const cameraSide = Math.sign(this.eye().eye[axis] - position) || 1;

    for (const x of [box.min[0], box.max[0]]) {
      for (const y of [box.min[1], box.max[1]]) {
        for (const z of [box.min[2], box.max[2]]) {
          const point: Vec3 = [x, y, z];
          // The kept half is the one the camera is *not* on.
          if (Math.sign(point[axis]! - position) !== cameraSide) return true;
        }
      }
    }
    return false;
  }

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
      // WebGL has no glClipPlane; moving the near plane onto the section plane
      // is the standard replacement and needs no shader edits. The x/y clip
      // coordinates are untouched, so picking and the selection box still match.
      const plane = this.sectionPlaneView(view);
      if (plane) projection.fromArray(obliqueNearPlane(Array.from(projection.toArray()), plane));
    }

    // WebGPU clips z to [0, 1]; the projection above is OpenGL-style [-1, 1].
    // Convert after the section edit so the plane lands on z = 0.
    if (this.backend === 'webgpu') {
      projection.fromArray(toZeroToOneClip(Array.from(projection.toArray())));
    }

    return { eye, viewProjection: projection.multiplyRight(view) };
  }

  /** World bounds of every mounted part. */
  private computeModelBounds(): { min: Vec3; max: Vec3 } | undefined {
    let min: Vec3 = [Infinity, Infinity, Infinity];
    let max: Vec3 = [-Infinity, -Infinity, -Infinity];
    let found = false;

    for (const nodeId of this.groups.keys()) {
      const box = this.worldBox(nodeId);
      if (!box) continue;
      min = [Math.min(min[0], box.min[0]), Math.min(min[1], box.min[1]), Math.min(min[2], box.min[2])];
      max = [Math.max(max[0], box.max[0]), Math.max(max[1], box.max[1]), Math.max(max[2], box.max[2])];
      found = true;
    }
    return found ? { min, max } : undefined;
  }

  /**
   * The section plane in view space, as `[nx, ny, nz, d]`, with the normal
   * facing away from the camera. The maths lives in `@twinkit/core` so Studio
   * cuts the same way.
   */
  private sectionPlaneView(view: Matrix4): [number, number, number, number] | undefined {
    return sectionPlaneInView(Array.from(view.toArray()), this.modelBounds, this.section.axis, this.section.offset);
  }

  /**
   * Screen-space selection brackets. A world-space wireframe would need its own
   * shader and a uniform per frame; projecting the box is a few multiplies and
   * stays visible when the part is behind something else.
   */
  private renderSelectionBox(): void {
    const nodeId = this.selected;
    // The GPU shell is the primary cue; the box is the fallback for a part
    // whose geometry could not produce one.
    if (this.outline.length > 0) {
      this.overlay.hidden = true;
      return;
    }
    if (!nodeId || this.hiddenIds.has(nodeId)) {
      this.overlay.hidden = true;
      return;
    }
    const box = this.worldBox(nodeId);
    if (!box) {
      this.overlay.hidden = true;
      return;
    }

    // A part the section plane removed from view must not keep its brackets:
    // an outline around empty space reads as a rendering bug.
    if (this.section.enabled && !this.anyCornerKept(box)) {
      this.overlay.hidden = true;
      return;
    }

    const canvas = this.device.canvasContext?.canvas;
    if (!(canvas instanceof HTMLCanvasElement)) return;
    const rect = canvas.getBoundingClientRect();
    const { viewProjection } = this.cameraMatrices(rect.width, rect.height);

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let corner = 0; corner < 8; corner += 1) {
      const point: Vec3 = [
        corner & 1 ? box.max[0] : box.min[0],
        corner & 2 ? box.max[1] : box.min[1],
        corner & 4 ? box.max[2] : box.min[2],
      ];
      const [x, y] = projectPoint(viewProjection, point, rect.width, rect.height);
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }

    const pad = 6;
    this.overlay.hidden = false;
    this.overlay.style.left = `${minX - pad}px`;
    this.overlay.style.top = `${minY - pad}px`;
    this.overlay.style.width = `${Math.max(12, maxX - minX + pad * 2)}px`;
    this.overlay.style.height = `${Math.max(12, maxY - minY + pad * 2)}px`;
  }

  /** Frame every visible part. Animated, so it reads as a camera move. */
  fit(animate = true): void {
    const target = this.fitOrbit();
    if (!target) return;
    this.moveTo({ ...this.orbit, target: target.target, distance: target.distance }, animate);
  }

  /** Jump to a named direction, keeping the current framing distance. */
  setView(view: StandardView, animate = true): void {
    const angle = VIEW_ANGLES[view];
    this.currentView = view;
    this.onViewChange?.(view);
    this.moveTo({ ...this.orbit, yaw: angle.yaw, pitch: angle.pitch }, animate);
  }

  get sectionState(): SectionState {
    return { ...this.section };
  }

  /** Turn the section plane on/off or move it. Clearing it restores the view. */
  setSection(patch: Partial<SectionState>): void {
    this.section = { ...this.section, ...patch };
    this.onSectionChange?.(this.sectionState);
  }

  /** The named view currently in effect, if the camera has not been moved since. */
  get view(): StandardView | undefined {
    return this.currentView;
  }

  /** Any manual camera move leaves the named view behind. */
  private releaseView(): void {
    if (!this.currentView) return;
    this.currentView = undefined;
    this.onViewChange?.(undefined);
  }

  /** Current orbit, for tests and the HUD. */
  get camera(): { target: Vec3; distance: number; yaw: number; pitch: number } {
    return { target: [...this.orbit.target] as Vec3, distance: this.orbit.distance, yaw: this.orbit.yaw, pitch: this.orbit.pitch };
  }

  /** Non-animated fit, for the first frame after a definition loads. */
  frameAll(): void {
    this.fit(false);
  }

  /** Union of the visible parts' boxes, as target + distance. */
  private fitOrbit(): { target: Vec3; distance: number } | undefined {
    let min: Vec3 = [Infinity, Infinity, Infinity];
    let max: Vec3 = [-Infinity, -Infinity, -Infinity];
    let found = false;

    for (const nodeId of this.groups.keys()) {
      if (this.hiddenIds.has(nodeId)) continue;
      const box = this.worldBox(nodeId);
      if (!box) continue;
      min = [Math.min(min[0], box.min[0]), Math.min(min[1], box.min[1]), Math.min(min[2], box.min[2])];
      max = [Math.max(max[0], box.max[0]), Math.max(max[1], box.max[1]), Math.max(max[2], box.max[2])];
      found = true;
    }

    if (!found) {
      // Nothing visible (everything hidden): keep the model in frame using the assets.
      const bounds = assetsBounds([...this.assets.values()].map((asset) => asset.manifest));
      if (!bounds) return undefined;
      return {
        target: boundsCenter(bounds),
        distance: (boundsRadius(bounds) / Math.tan(FOV / 2)) * 1.25,
      };
    }

    const center: Vec3 = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
    const radius = Math.max(0.05, 0.5 * Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]));
    return { target: center, distance: (radius / Math.tan(FOV / 2)) * 1.35 };
  }

  /**
   * Animate to an orbit. Yaw takes the short way round, so a move from 350° to
   * 10° turns 20° instead of 340°.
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

  /** Advance an in-flight camera move. Called once per frame. */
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

  destroy(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.resizeObserver.disconnect();
    void this.loop.stop();
    this.release();
    for (const asset of this.assets.values()) asset.destroy();
    this.assets.clear();
  }

  private release(): void {
    this.disposeOutline();
    for (const [nodeId, source] of this.mounted) {
      this.groups.get(nodeId)?.remove(source);
      source.setMatrix(new Matrix4());
    }
    this.mounted.clear();
    this.ownerOf.clear();
    this.groups.clear();
    this.root.removeAll();
    this.skipped.length = 0;
  }

  private eye(): { eye: Vec3; target: Vec3 } {
    const yaw = (this.orbit.yaw * Math.PI) / 180;
    const pitch = (this.orbit.pitch * Math.PI) / 180;
    const target = this.orbit.target;
    const horizontal = Math.cos(pitch);
    return {
      target,
      eye: [
        target[0] + Math.sin(yaw) * horizontal * this.orbit.distance,
        target[1] + Math.sin(pitch) * this.orbit.distance,
        target[2] + Math.cos(yaw) * horizontal * this.orbit.distance,
      ],
    };
  }

  private render({ device, canvasContext, width, height }: AnimationProps): void {
    if (this.disposed) return;

    this.stepTransition(performance.now());

    const { eye, viewProjection } = this.cameraMatrices(width, height, true);
    this.updateOutline(viewProjection, width, height);

    this.root.traverse((node, { worldMatrix }) => {
      if (!(node instanceof ModelNode)) return;
      if (this.isHidden(node)) return;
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
      if (node instanceof ModelNode && !this.isHidden(node)) node.draw(renderPass);
    });
    // After the scene: the shells read the depth the models just wrote.
    this.drawOutline(renderPass);
    renderPass.end();

    // Cheap enough per frame, and it keeps the brackets glued while orbiting.
    this.renderSelectionBox();
  }

  private isHidden(node: ScenegraphNode): boolean {
    const owner = this.ownerOf.get(node);
    return owner !== undefined && this.hiddenIds.has(owner);
  }

  private syncDrawingBuffer(): void {
    const rect = this.element.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4) return;
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    this.device.canvasContext?.setDrawingBufferSize(
      Math.round(rect.width * ratio),
      Math.round(rect.height * ratio),
    );
  }

  private attachInput(): void {
    const canvas = this.device.canvasContext?.canvas;
    if (!(canvas instanceof HTMLCanvasElement)) return;

    canvas.addEventListener('pointerdown', (event) => {
      // Taking over the camera mid-flight is what an operator expects; the
      // transition must not fight the pointer.
      this.transition = undefined;
      this.releaseView();
      this.dragging = true;
      this.lastPointer = { x: event.clientX, y: event.clientY };
      this.pressAt = { x: event.clientX, y: event.clientY };
      canvas.setPointerCapture(event.pointerId);
      canvas.classList.add('is-dragging');
    });

    canvas.addEventListener('pointermove', (event) => {
      if (!this.dragging) {
        // Hover feedback: a part under the pointer is clickable.
        canvas.classList.toggle('is-over-part', this.pick(event.clientX, event.clientY) !== undefined);
        return;
      }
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

      // An orbit ends with the pointer far from where it started; a click does not.
      const press = this.pressAt;
      this.pressAt = undefined;
      if (!press || Math.hypot(event.clientX - press.x, event.clientY - press.y) > 4) return;

      const hit = this.pick(event.clientX, event.clientY);
      this.select(hit);
      this.onSelect?.(hit);
    };
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', (event) => {
      this.dragging = false;
      this.pressAt = undefined;
      canvas.classList.remove('is-dragging');
      if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
    });
    canvas.addEventListener('pointerleave', () => canvas.classList.remove('is-over-part'));

    canvas.addEventListener(
      'wheel',
      (event) => {
        event.preventDefault();
        this.transition = undefined;
        this.releaseView();
        this.orbit.distance = Math.min(80, Math.max(0.25, this.orbit.distance * Math.exp(event.deltaY * 0.0015)));
      },
      { passive: false },
    );
  }
}

/** Union of every model bound under `node`, expressed in `node`'s own space. */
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
        min = [
          Math.min(min[0], box.min[0]),
          Math.min(min[1], box.min[1]),
          Math.min(min[2], box.min[2]),
        ];
        max = [
          Math.max(max[0], box.max[0]),
          Math.max(max[1], box.max[1]),
          Math.max(max[2], box.max[2]),
        ];
        found = true;
      }
    }
    if (current instanceof GroupNode) {
      for (const child of current.children) visit(child, world);
    }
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

/** NDC -> pixels, relative to the canvas. */
function projectPoint(viewProjection: Matrix4, point: Vec3, width: number, height: number): [number, number] {
  const [x, y] = viewProjection.transformAsPoint(point) as [number, number, number];
  return [(x * 0.5 + 0.5) * width, (0.5 - y * 0.5) * height];
}

/** Screen ray -> world point, or `undefined` when the matrix is degenerate. */
function unproject(inverse: Matrix4, x: number, y: number, z: number): Vec3 | undefined {
  const [px, py, pz] = inverse.transformAsPoint([x, y, z]) as [number, number, number];
  if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) return undefined;
  return [px, py, pz];
}

/** Slab test. Returns the entry distance, or `undefined` when the ray misses. */
function rayBox(origin: Vec3, direction: Vec3, min: Vec3, max: Vec3): number | undefined {
  let enter = -Infinity;
  let exit = Infinity;

  for (const axis of [0, 1, 2] as const) {
    const d = direction[axis]!;
    const o = origin[axis]!;
    const lo = min[axis]!;
    const hi = max[axis]!;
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
