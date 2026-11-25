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
import { luma, type Device } from '@luma.gl/core';
import {
  AnimationLoop,
  GroupNode,
  ModelNode,
  type AnimationProps,
  type ScenegraphNode,
} from '@luma.gl/engine';
import { createScenegraphsFromGLTF, type GLTFScenegraphs } from '@luma.gl/gltf';
import { webgl2Adapter } from '@luma.gl/webgl';
import { Matrix4 } from '@math.gl/core';
import type { DraftNode } from '@twinkit/authoring';
import { configureDraco } from './draco';
import { assetsBounds, boundsCenter, boundsRadius, findAssetNode, poseJointWithConstraint } from '@twinkit/core';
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

  private constructor(host: HTMLDivElement, device: Device) {
    this.host = host;
    this.device = device;
    this.element = host;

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

    const device = await luma.createDevice({
      adapters: [webgl2Adapter],
      createCanvasContext: { container: host, width, height },
    });

    const viewport = new StudioViewport(host, device);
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
    this.pose();
  }

  /** Names of draft nodes that could not be mounted (missing asset or part). */
  get skippedNodes(): string[] {
    return [...this.skipped];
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

    const { eye, target } = this.eye();
    // `lookAt` replaces the matrix it is called on, so the projection is built
    // first and the view is multiplied into it — never chained.
    const viewProjection = new Matrix4()
      .perspective({
        fovy: FOV,
        aspect: rect.width / Math.max(1, rect.height),
        near: Math.max(0.01, this.orbit.distance / 500),
        far: this.orbit.distance * 200 + 100,
      })
      .multiplyRight(new Matrix4().lookAt({ eye, center: target, up: [0, 1, 0] }));
    const inverse = viewProjection.invert();

    const nearPoint = unproject(inverse, ndcX, ndcY, -1);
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

  /** Frame every part, animated. */
  frameAll(animate = false): void {
    const bounds = assetsBounds([...this.assets.values()].map((asset) => asset.manifest));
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
    for (const { group, source } of this.mounted.values()) {
      group.remove(source);
      source.setMatrix(new Matrix4());
    }
    this.mounted.clear();
    this.groups.clear();
    this.root.removeAll();
    this.skipped.clear();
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
      group.setMatrix(new Matrix4(pose.localMatrix));
    }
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

    const { eye, target } = this.eye();
    const viewMatrix = new Matrix4().lookAt({ eye, center: target, up: [0, 1, 0] });
    const projectionMatrix = new Matrix4().perspective({
      fovy: FOV,
      aspect: width / Math.max(1, height),
      near: Math.max(0.01, this.orbit.distance / 500),
      far: this.orbit.distance * 200 + 100,
    });
    const viewProjection = projectionMatrix.clone().multiplyRight(viewMatrix);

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
    renderPass.end();
  }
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
