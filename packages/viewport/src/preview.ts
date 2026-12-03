/**
 * Part preview: one part, one frame, into a small canvas.
 *
 * The library lists parts by label and occurrence id, and CAD labels repeat —
 * a skid can carry thirty rows that all read `unnamed`, told apart only by a
 * hash. A picture of the geometry is what answers "which one is this", which
 * is why this exists at all.
 *
 * It is deliberately *not* a `Stage`. A stage owns a floor, a grid, a view
 * cube, a silhouette pass, an animation loop and a pointer rig; a 200 px card
 * wants none of that and cannot pay for it. This draws exactly one node, with
 * the viewport's own lights and palette so the card and the assembly agree,
 * and then stops. It renders on demand rather than on a loop: an idle
 * thumbnail must not hold a frame.
 *
 * It runs on its own device because the library page has no stage, and the
 * asset it draws is cached one at a time — a skid is 1.4 MB of GPU buffers,
 * and a second one buys nothing while the operator is looking at one table.
 */
import type { Device } from '@luma.gl/core';
import { GroupNode, ModelNode, type ScenegraphNode } from '@luma.gl/engine';
import { Matrix4 } from '@math.gl/core';
import { toZeroToOneClip } from '@twinkit/core';

import { loadViewportAsset, type LoadedAsset, type ViewportAsset } from './assets.js';
import { FOV, OrbitCamera, thumbnailOrbit } from './camera.js';
import { createRenderDevice } from './device.js';
import { partColor, partIndex, STAGE_CLEAR_COLOR, STAGE_LIGHTING } from './look.js';
import { subtreeBounds, type WorldBox } from './picking.js';

export interface PartPreviewOptions {
  /** Where the Draco decoder lives — the app's own origin, never a CDN. */
  dracoBase: string;
}

/**
 * `unavailable` means this browser will not give a device at all, which no
 * later attempt can fix. `empty` means the node has no drawable geometry —
 * a different answer, and one the next part may not share.
 */
export type PreviewResult = 'rendered' | 'unavailable' | 'empty';

interface Mounted {
  asset: LoadedAsset;
  source: ScenegraphNode;
  /** The group the node sat in inside the file, so it can be put back. */
  parent: GroupNode | undefined;
  matrix: Matrix4;
  tinted: boolean;
}

/** A box measured from positions that are not finite cannot be framed. */
function isFiniteBox(bounds: WorldBox): boolean {
  return [...bounds.min, ...bounds.max].every((value) => Number.isFinite(value));
}

export class PartPreview {
  /** The canvas host. The app gives it a size; this class fills it. */
  readonly element: HTMLDivElement;

  private readonly dracoBase: string;
  private device?: Device;
  private starting?: Promise<boolean>;
  private lost = false;
  private disposed = false;
  private readonly root = new GroupNode({ id: 'part-preview-root' });
  private readonly assets = new Map<string, Promise<LoadedAsset>>();
  private mounted?: Mounted;
  private size?: [number, number, number];
  private readonly camera = new OrbitCamera();
  /** Guards out-of-order replies: a slow render must not overwrite a newer one. */
  private token = 0;

  constructor(options: PartPreviewOptions) {
    this.dracoBase = options.dracoBase;
    this.element = document.createElement('div');
    this.element.className = 'part-preview-canvas';
  }

  /**
   * Bring up the device. `false` if the browser gives none, and that answer is
   * cached: retrying a refused context on every hover would make the card
   * flicker instead of simply not appearing.
   */
  async start(): Promise<boolean> {
    if (this.lost) return false;
    if (this.device) return true;
    this.starting ??= createRenderDevice(this.element).then(
      ({ device }) => {
        if (this.disposed) {
          device.destroy();
          return false;
        }
        this.device = device;
        void device.lost.then(() => {
          this.lost = true;
        });
        return true;
      },
      () => false,
    );
    return this.starting;
  }

  /** Draw one node of `asset`. Safe to call repeatedly with the same part. */
  async show(asset: ViewportAsset, nodeId: string): Promise<PreviewResult> {
    if (this.disposed || this.lost) return 'unavailable';
    if (!(await this.start())) return 'unavailable';
    if (this.disposed) return 'unavailable';

    const token = ++this.token;
    const loaded = await this.load(asset).catch(() => undefined);
    if (!loaded || this.disposed || token !== this.token) return 'empty';

    const source = loaded.byNodeId.get(nodeId);
    if (!source) return 'empty';
    if (this.mounted?.source !== source) this.mount(loaded, source, nodeId);

    const mounted = this.mounted;
    // Measured after the node is at the origin: its own translation belongs to
    // the asset's layout, and keeping it would frame empty space next to a part
    // that ended up 4 m off centre.
    const bounds = mounted ? subtreeBounds(mounted.source) : undefined;
    if (!bounds || !isFiniteBox(bounds)) return 'empty';
    this.size = [
      bounds.max[0] - bounds.min[0],
      bounds.max[1] - bounds.min[1],
      bounds.max[2] - bounds.min[2],
    ];
    return this.draw(bounds) ? 'rendered' : 'empty';
  }

  /**
   * Bounding size of the part the last render framed, in the asset's units.
   *
   * Two standard-part rows can share a shape and differ only in size, and the
   * picture alone cannot say which is the 2-inch flange. The caller prints the
   * number next to the drawing.
   */
  get lastSize(): [number, number, number] | undefined {
    return this.size ? [...this.size] : undefined;
  }

  destroy(): void {
    this.disposed = true;
    this.token += 1;
    this.unmount();
    for (const pending of this.assets.values()) void pending.then((asset) => asset.destroy(), () => {});
    this.assets.clear();
    this.device?.destroy();
    this.device = undefined;
    this.element.remove();
  }

  private load(asset: ViewportAsset): Promise<LoadedAsset> {
    const key = `${asset.assetId}@${asset.manifest.version ?? ''}`;
    const cached = this.assets.get(key);
    if (cached) return cached;

    // One asset at a time: switching tables is rare, and holding two skids of
    // buffers to save a decode is the wrong trade on a plant desktop.
    for (const [otherKey, pending] of this.assets) {
      if (otherKey === key) continue;
      this.assets.delete(otherKey);
      void pending.then(
        (old) => {
          if (this.mounted?.asset === old) this.unmount();
          old.destroy();
        },
        () => {},
      );
    }

    const pending = loadViewportAsset(this.device!, asset, { dracoBase: this.dracoBase });
    this.assets.set(key, pending);
    // A failed load must not be remembered: the file may have been replaced by
    // a re-conversion, and the next hover should try again.
    pending.catch(() => {
      if (this.assets.get(key) === pending) this.assets.delete(key);
    });
    return pending;
  }

  private mount(asset: LoadedAsset, source: ScenegraphNode, nodeId: string): void {
    this.unmount();
    const parent = asset.parentOf.get(source);
    const matrix = new Matrix4(source.matrix);
    parent?.remove(source);
    source.setMatrix(new Matrix4());

    // The same palette the assembly uses, so a part does not change colour
    // between the card and the document it is about to join.
    const tint = asset.tintable ? partColor(partIndex(asset.manifest, nodeId)) : undefined;
    if (tint) asset.tint(source, tint);

    this.root.add(source);
    this.mounted = { asset, source, parent, matrix, tinted: tint !== undefined };
  }

  private unmount(): void {
    const mounted = this.mounted;
    if (!mounted) return;
    this.root.remove(mounted.source);
    if (mounted.tinted) mounted.asset.tint(mounted.source, undefined);
    mounted.source.setMatrix(mounted.matrix);
    mounted.parent?.add(mounted.source);
    this.mounted = undefined;
  }

  private draw(bounds: WorldBox): boolean {
    const device = this.device;
    const canvasContext = device?.canvasContext;
    if (!device || !canvasContext) return false;

    const canvas = canvasContext.canvas;
    if (!(canvas instanceof HTMLCanvasElement)) return false;

    // The renderer owns its drawing buffer rather than trusting the resize
    // observer. A card that is not painted — hidden behind `visibility`, or not
    // yet laid out — reports a 1 x 1 buffer, and one render into that is a
    // blank card that never recovers because the CSS size does not change.
    const [cssWidth, cssHeight] = canvasContext.getCSSSize();
    if (cssWidth < 8 || cssHeight < 8) return false;
    // Cap the ratio, as the main viewport already does. A thumbnail is a
    // 300 x 300 card; at devicePixelRatio 3 that is a 900 x 900 framebuffer and
    // a depth buffer to match, per mounted card, for a picture the operator
    // reads at a glance. Past 2 the extra pixels are not visible and the memory
    // is: a shelf of cards multiplies the difference.
    const ratio = Math.min(canvasContext.getDevicePixelRatio() || 1, 2);
    const width = Math.max(1, Math.round(cssWidth * ratio));
    const height = Math.max(1, Math.round(cssHeight * ratio));
    const [bufferWidth, bufferHeight] = canvasContext.getDrawingBufferSize();
    if (bufferWidth !== width || bufferHeight !== height) {
      canvasContext.setDrawingBufferSize(width, height);
    }

    this.camera.set(thumbnailOrbit(bounds, width / height));
    const { eye, target } = this.camera.eye();
    const view = new Matrix4().lookAt({ eye, center: target, up: [0, 1, 0] });
    const distance = this.camera.current.distance;
    const projection = new Matrix4().perspective({
      fovy: FOV,
      aspect: width / height,
      // Tied to the framed distance, so a millimetre-scale part does not fall
      // through the near plane and a 5 m skid does not clip its far end.
      near: Math.max(0.002, distance / 500),
      far: distance * 100 + 10,
    });
    // WebGPU clips z to [0, 1]; the projection above is OpenGL-style [-1, 1].
    if (device.info.type === 'webgpu') {
      projection.fromArray(toZeroToOneClip(Array.from(projection.toArray())));
    }
    const viewProjection = projection.multiplyRight(view);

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
        lighting: STAGE_LIGHTING,
      });
    });

    const framebuffer = canvasContext.getCurrentFramebuffer({ depthStencilFormat: 'depth24plus' });
    const renderPass = device.beginRenderPass({ framebuffer, clearColor: [...STAGE_CLEAR_COLOR] });
    this.root.traverse((node) => {
      if (node instanceof ModelNode) node.draw(renderPass);
    });
    renderPass.end();
    // One frame, submitted by hand: there is no animation loop to do it.
    device.submit();
    return true;
  }
}
