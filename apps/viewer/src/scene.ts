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
import { luma, type Device } from '@luma.gl/core';
import {
  AnimationLoop,
  GroupNode,
  ModelNode,
  type AnimationProps,
  type ScenegraphNode,
} from '@luma.gl/engine';
import { createScenegraphsFromGLTF } from '@luma.gl/gltf';
import { webgl2Adapter } from '@luma.gl/webgl';
import { Matrix4 } from '@math.gl/core';
import { configureDraco } from './draco';
import { assetsBounds, boundsCenter, boundsRadius, composeLocalMatrix, findAssetNode } from '@twinkit/core';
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

export class ViewerScene {
  readonly element: HTMLDivElement;

  private readonly device: Device;
  private readonly loop: AnimationLoop;
  private readonly resizeObserver: ResizeObserver;
  private readonly root = new GroupNode({ id: 'assembly-root' });
  private readonly assets = new Map<string, LoadedAsset>();
  private readonly groups = new Map<string, GroupNode>();
  private readonly mounted = new Map<string, ScenegraphNode>();
  private readonly skipped: string[] = [];

  private orbit: Orbit = { target: [0, 0.4, 0], yaw: 38, pitch: 20, distance: 3.4 };
  private dragging = false;
  private lastPointer = { x: 0, y: 0 };
  private disposed = false;

  private constructor(host: HTMLDivElement, device: Device) {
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
      },
    });
  }

  static async create(container: HTMLElement): Promise<ViewerScene> {
    const host = document.createElement('div');
    host.className = 'viewer-host';
    container.append(host);

    const rect = container.getBoundingClientRect();
    const device = await luma.createDevice({
      adapters: [webgl2Adapter],
      createCanvasContext: {
        container: host,
        width: Math.max(320, Math.round(rect.width || 800)),
        height: Math.max(240, Math.round(rect.height || 520)),
      },
    });

    const scene = new ViewerScene(host, device);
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

      this.groups.set(node.id, group);
      this.mounted.set(node.id, source);
    }

    for (const node of definition.nodes) {
      const group = this.groups.get(node.id);
      if (!group) continue;
      const parent = node.parentId ? this.groups.get(node.parentId) : undefined;
      (parent ?? this.root).add(group);
    }

    this.frameAll();
  }

  /** Apply the twin's poses. Nodes without a matrix keep their authored one. */
  applyPose(joints: readonly { nodeId: string; localMatrix?: number[] }[]): void {
    for (const joint of joints) {
      const group = this.groups.get(joint.nodeId);
      if (group && joint.localMatrix) group.setMatrix(new Matrix4(joint.localMatrix));
    }
  }

  /** Current local matrix of a node, for debugging and tests. */
  nodeMatrix(nodeId: string): number[] | undefined {
    const group = this.groups.get(nodeId);
    return group ? [...group.matrix.toArray()] : undefined;
  }

  frameAll(): void {
    const bounds = assetsBounds([...this.assets.values()].map((asset) => asset.manifest));
    if (!bounds) {
      this.orbit = { target: [0, 0.4, 0], yaw: 38, pitch: 20, distance: 3.4 };
      return;
    }
    this.orbit.target = boundsCenter(bounds);
    this.orbit.distance = (boundsRadius(bounds) / Math.tan(FOV / 2)) * 1.25;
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
    for (const [nodeId, source] of this.mounted) {
      this.groups.get(nodeId)?.remove(source);
      source.setMatrix(new Matrix4());
    }
    this.mounted.clear();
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

    const { eye, target } = this.eye();
    const viewMatrix = new Matrix4().lookAt({ eye, center: target, up: [0, 1, 0] });
    const projectionMatrix = new Matrix4().perspective({
      fovy: FOV,
      aspect: width / Math.max(1, height),
      near: Math.max(0.01, this.orbit.distance / 500),
      far: this.orbit.distance * 200 + 100,
    });
    const viewProjection = projectionMatrix.clone().multiplyRight(viewMatrix);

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
        this.orbit.distance = Math.min(80, Math.max(0.25, this.orbit.distance * Math.exp(event.deltaY * 0.0015)));
      },
      { passive: false },
    );
  }
}
