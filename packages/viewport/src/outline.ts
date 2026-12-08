/**
 * Selection outline: the selected part, drawn again as an enlarged shell.
 *
 * The shell is built from the same interleaved vertex buffer as the real part,
 * one per mesh under the node, and drawn after the scene so it reads the depth
 * the models wrote — a part behind another is not outlined through it. The
 * buffers are shared with the real model; destroying a shell only releases its
 * pipeline and uniform buffer, never the geometry.
 */
import type { Buffer, Device, RenderPass } from '@luma.gl/core';
import { GroupNode, Model, ModelNode, type ScenegraphNode } from '@luma.gl/engine';
import { Matrix4 } from '@math.gl/core';
import {
  SELECTION_OUTLINE_COLOR,
  SELECTION_OUTLINE_FS,
  SELECTION_OUTLINE_MODULE,
  SELECTION_OUTLINE_VS,
  SELECTION_OUTLINE_WGSL,
} from '@twinkit/core';
import type { Vec3 } from '@twinkit/protocol';
import { getModelAttributes } from './assets.js';

/** Independent multi-part shell channel; selection keeps its own atomic lifecycle. */
export class HighlightSet {
  private entries = new Map<string, SelectionOutline>();
  constructor(private readonly device: Device) {}
  set(sources: ReadonlyMap<string, ScenegraphNode>): void {
    const next = new Map<string, SelectionOutline>();
    try {
      for (const [id, source] of sources) {
        const outline = new SelectionOutline(this.device);
        next.set(id, outline);
        outline.set(id, source);
      }
    } catch (error) { for (const outline of next.values()) outline.clear(); throw error; }
    this.clear(); this.entries = next;
  }
  clear(): void { for (const outline of this.entries.values()) outline.clear(); this.entries.clear(); }
  draw(pass: RenderPass, update: (id: string, outline: SelectionOutline) => boolean): void {
    for (const [id, outline] of this.entries) if (update(id, outline)) outline.draw(pass);
  }
}

export class SelectionOutline {
  private shells: { model: Model; local: Matrix4 }[] = [];
  private selected: string | undefined;

  constructor(private readonly device: Device) {}

  /** The node the shells belong to, whether or not one could be built. */
  get nodeId(): string | undefined {
    return this.selected;
  }

  /** How many shells were built. Zero means the caller needs a fallback cue. */
  get count(): number {
    return this.shells.length;
  }

  clear(): void {
    for (const shell of this.shells) {
      shell.model.destroy();
      shell.model.vertexArray.destroy();
    }
    this.shells = [];
    this.selected = undefined;
  }

  /**
   * Build the shells for `source` off-stage and return a commit closure.
   *
   * A scene replacement must not destroy the visible outline before it knows
   * the new one can be built: a pipeline failure would leave a scene with no
   * selection feedback. Preparation allocates the candidate shells into a
   * local array; the caller commits only after every fallible step succeeded.
   * A failed preparation destroys its own candidates and leaves `this` intact.
   */
  prepare(nodeId: string | undefined, source: ScenegraphNode | undefined): () => void {
    const shells: { model: Model; local: Matrix4 }[] = [];
    const destroyShells = (): void => {
      for (const shell of shells) {
        shell.model.destroy();
        shell.model.vertexArray.destroy();
      }
    };
    try {
      if (nodeId && source) {
        const visit = (current: ScenegraphNode, matrix: Matrix4): void => {
          const local = matrix.clone().multiplyRight(current.matrix);
          if (current instanceof ModelNode) {
            const shell = this.createShell(current, local);
            if (shell) shells.push(shell);
          }
          if (current instanceof GroupNode) {
            for (const child of current.children) visit(child, local);
          }
        };
        visit(source, new Matrix4());
      }
    } catch (error) {
      destroyShells();
      throw error;
    }
    return () => {
      this.clear();
      this.shells = shells;
      this.selected = nodeId;
    };
  }

  /** Build the shells for `source`, or clear with `undefined`. */
  set(nodeId: string | undefined, source: ScenegraphNode | undefined): void {
    this.prepare(nodeId, source)();
  }

  private createShell(node: ModelNode, local: Matrix4): { model: Model; local: Matrix4 } | undefined {
    const buffers = getModelAttributes(node.model);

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
      const buffer = buffers[group.name];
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
        // shell fills nothing inside the silhouette and survives only where it
        // extends past it. Drawing front faces too z-fights the plate.
        depthCompare: 'less',
        depthWriteEnabled: false,
        depthFormat: 'depth24plus',
        cullMode: 'front',
      },
    });
    return { model, local };
  }

  /** Feed the current camera and part centre to every shell, once per frame. */
  update(
    viewProjection: Matrix4,
    world: Matrix4,
    center: Vec3,
    width: number,
    height: number,
    pixelRatio: number,
  ): void {
    if (!this.selected || this.shells.length === 0) return;

    // Three CSS pixels reads as an outline at any DPR without swallowing small parts.
    const thickness = 3 * Math.max(1, pixelRatio);
    const worldViewProjection = viewProjection.clone().multiplyRight(world);

    for (const shell of this.shells) {
      const mvp = worldViewProjection.clone().multiplyRight(shell.local);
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

  draw(renderPass: RenderPass): void {
    for (const shell of this.shells) shell.model.draw(renderPass);
  }
}
