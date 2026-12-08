/**
 * Opaque backdrop for the sub view.
 *
 * The sub pass does not clear the colour attachment: on WebGPU that clear is
 * whole-attachment and would wipe the main view. Painting a clip-space
 * triangle under the sub camera's viewport gives both backends the same
 * picture — a window that is opaque behind whatever it frames, instead of a
 * double exposure of the main scene.
 */
import type { RenderPass, Device } from '@luma.gl/core';
import { Geometry, Model } from '@luma.gl/engine';
import {
  SUBVIEW_BACKDROP_FS,
  SUBVIEW_BACKDROP_MODULE,
  SUBVIEW_BACKDROP_POSITIONS,
  SUBVIEW_BACKDROP_VS,
  SUBVIEW_BACKDROP_WGSL,
} from '@twinkit/core';

import { STAGE_CLEAR_COLOR } from './look.js';

export class SubViewBackdrop {
  private readonly model: Model;

  constructor(device: Device) {
    this.model = new Model(device, {
      id: 'subview-backdrop',
      modules: [SUBVIEW_BACKDROP_MODULE],
      source: SUBVIEW_BACKDROP_WGSL,
      vs: SUBVIEW_BACKDROP_VS,
      fs: SUBVIEW_BACKDROP_FS,
      geometry: new Geometry({
        id: 'subview-backdrop',
        topology: 'triangle-list',
        attributes: {
          positions: { value: new Float32Array(SUBVIEW_BACKDROP_POSITIONS), size: 2 },
        },
      }),
      parameters: {
        // Draw behind everything: no depth write, no depth test, no culling —
        // the triangle's winding is irrelevant at this size.
        depthCompare: 'always',
        depthWriteEnabled: false,
        cullMode: 'none',
        depthFormat: 'depth24plus',
      },
    });
    this.model.shaderInputs.setProps({ backdrop: { color: [...STAGE_CLEAR_COLOR] } });
  }

  draw(renderPass: RenderPass): void {
    this.model.draw(renderPass);
  }

  destroy(): void {
    this.model.destroy();
  }
}
