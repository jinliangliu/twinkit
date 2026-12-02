/**
 * Which way is north, drawn on the floor.
 *
 * A site's heading is four numbers in a panel; on the plant floor it is the
 * direction a wall faces. The two are only connected once something in the
 * viewport points at north, and this is that something: one needle from the
 * assembly's centre, laid on the same floor the grid is on.
 *
 * It changes nothing about the model. Rotating the site rotates the needle and
 * leaves every part where it is — which is exactly the truth, because a heading
 * says where the assembly sits on the planet, not how its parts are arranged.
 *
 * The needle is line geometry rather than a shader trick on the grid because the
 * grid is symmetric: a square lattice has no north, and imposing one on it would
 * need a second visual language for the same surface.
 */
import { Buffer as GpuBuffer, type Device, type RenderPass } from '@luma.gl/core';
import { Model } from '@luma.gl/engine';
import type { Matrix4 } from '@math.gl/core';
import type { Box } from '@twinkit/core';
import type { Vec3 } from '@twinkit/protocol';

import { STAGE_NORTH_COLOR, stageLayout } from './look.js';

const UNIFORM_WGSL = /* wgsl */ `
struct NorthMarkerUniforms {
  mvp: mat4x4<f32>,
  color: vec4<f32>,
};

@group(0) @binding(auto) var<uniform> northMarker: NorthMarkerUniforms;
`;

const UNIFORM_GLSL = /* glsl */ `
layout(std140) uniform northMarkerUniforms {
  mat4 mvp;
  vec4 color;
} northMarker;
`;

const MODULE = {
  name: 'northMarker',
  bindingLayout: [{ name: 'northMarker', group: 0 }],
  source: UNIFORM_WGSL,
  vs: UNIFORM_GLSL,
  fs: UNIFORM_GLSL,
  uniformTypes: {
    mvp: 'mat4x4<f32>',
    color: 'vec4<f32>',
  } as const,
  getUniforms: (props: Record<string, unknown>) => props,
};

const WGSL = /* wgsl */ `
struct VertexInputs {
  @location(0) positions: vec3<f32>,
};

struct VertexOutputs {
  @builtin(position) position: vec4<f32>,
};

@vertex
fn vertexMain(inputs: VertexInputs) -> VertexOutputs {
  var outputs: VertexOutputs;
  outputs.position = northMarker.mvp * vec4<f32>(inputs.positions, 1.0);
  return outputs;
}

@fragment
fn fragmentMain() -> @location(0) vec4<f32> {
  return northMarker.color;
}
`;

const VS = /* glsl */ `#version 300 es
precision highp float;

in vec3 positions;

void main() {
  gl_Position = northMarker.mvp * vec4(positions, 1.0);
}
`;

const FS = /* glsl */ `#version 300 es
precision highp float;

out vec4 fragColor;

void main() {
  fragColor = northMarker.color;
}
`;

/** Nine vertices: two triangles for the shaft, one for the head. */
const VERTEX_COUNT = 9;
/**
 * Where the shaft starts, as a multiple of the model's horizontal half-extent.
 *
 * Just past the footprint, so the needle is not born inside the skid where the
 * depth test would eat it. Measuring from the model rather than from the floor
 * radius is what keeps it a needle instead of a line across the whole grid: the
 * floor is drawn many times wider than the equipment it carries.
 */
const INNER = 1.1;
/**
 * Where it ends, on the same scale.
 *
 * Tight enough that an isometric view of a model filling the viewport still
 * fits the whole needle: at 1.9 the tip left the canvas and the label was
 * clamped to the edge of a different panel.
 */
const OUTER = 1.55;
/** The floor never lets the needle run past this fraction of its own reach. */
const OUTER_LIMIT = 0.9;
/** Head length, as a fraction of the shaft. */
const HEAD = 0.34;
/**
 * Shaft and head half-widths, as fractions of the model's half-extent.
 *
 * Wider than a hairline on purpose: seen from an isometric camera the floor is
 * foreshortened, and a needle tuned to look right from directly above becomes a
 * two-pixel scratch from any other angle.
 */
const SHAFT_HALF = 0.018;
const HEAD_HALF = 0.065;
/**
 * Lifted this far above the floor, as a fraction of the model's half-extent.
 *
 * The grid writes depth at exactly the floor plane, so a needle laid on that
 * plane z-fights it into a dotted line. A hair above is enough, and it keeps
 * the needle occluded by the model — which is the truth: it is on the ground,
 * not pasted over the scene.
 */
const LIFT = 0.004;

/**
 * The needle as filled triangles.
 *
 * Line primitives were the first attempt and they cannot be widened: WebGPU's
 * line-list is one device pixel, and the arrowhead at the end of a one-pixel
 * shaft reads as a smudge. A quad plus a triangle costs three extra vertices
 * and can be as thick as the scene needs.
 *
 * `north` is already a unit vector in the scene's own frame — the site module
 * computes it, because it depends on the heading and nothing in the renderer
 * should be doing trigonometry about the Earth.
 */
export function needleTriangles(center: Vec3, extent: number, reach: number, north: Vec3): Float32Array {
  const y = center[1] + extent * LIFT;
  const at = (distance: number): Vec3 => [
    center[0] + north[0] * distance,
    y,
    center[2] + north[2] * distance,
  ];
  const across: Vec3 = [-north[2], 0, north[0]];
  const side = (point: Vec3, half: number): Vec3 => [
    point[0] + across[0] * extent * half,
    y,
    point[2] + across[2] * extent * half,
  ];

  const outer = Math.min(extent * OUTER, reach * OUTER_LIMIT);
  const inner = Math.min(extent * INNER, outer * 0.7);
  const headLength = (outer - inner) * HEAD;

  const tail = at(inner);
  const base = at(outer - headLength);
  const tip = at(outer);

  const tailL = side(tail, SHAFT_HALF);
  const tailR = side(tail, -SHAFT_HALF);
  const baseL = side(base, SHAFT_HALF);
  const baseR = side(base, -SHAFT_HALF);
  const headL = side(base, HEAD_HALF);
  const headR = side(base, -HEAD_HALF);

  return new Float32Array([
    ...tailL, ...tailR, ...baseR,
    ...tailL, ...baseR, ...baseL,
    ...headL, ...headR, ...tip,
  ]);
}

export class NorthMarker {
  private readonly buffer: GpuBuffer;
  private readonly model: Model;
  private signature = '';
  private extent = 0;
  private reach = 0;
  private center: Vec3 = [0, 0, 0];
  private visible = false;

  constructor(device: Device) {
    this.buffer = device.createBuffer({
      id: 'north-marker',
      data: new Float32Array(VERTEX_COUNT * 3),
      usage: GpuBuffer.VERTEX | GpuBuffer.COPY_DST,
    });

    this.model = new Model(device, {
      id: 'north-marker',
      modules: [MODULE],
      source: WGSL,
      vs: VS,
      fs: FS,
      topology: 'triangle-list',
      bufferLayout: [
        {
          name: 'positions',
          stepMode: 'vertex' as const,
          attributes: [{ attribute: 'positions', format: 'float32x3' as const, byteOffset: 0 }],
        },
      ],
      attributes: { positions: this.buffer },
      vertexCount: VERTEX_COUNT,
      parameters: {
        // Depth-tested, unlike the section plane: the needle is a mark on the
        // floor, so a part standing on that floor is in front of it. Drawing it
        // over the model made a line run straight through the skid.
        depthCompare: 'less-equal',
        depthWriteEnabled: false,
        depthFormat: 'depth24plus',
        // Both windings: the quad's facing depends on which way north happens
        // to point, and a needle that vanishes at one heading is worse than no
        // back-face culling.
        cullMode: 'none',
      },
    });
  }

  /**
   * Lay the needle out for these bounds and heading, or hide it.
   *
   * `north` is a unit vector in scene space. Passing it in rather than a heading
   * keeps the Earth maths in one place — the renderer knows about axes, not
   * about meridians.
   */
  set(bounds: Box | undefined, north: Vec3 | undefined): void {
    if (!bounds || !north) {
      this.visible = false;
      return;
    }
    const layout = stageLayout(bounds);
    this.center = [...layout.center] as Vec3;
    this.reach = layout.radius;
    // Half of the larger horizontal side: the needle is scaled to the equipment
    // it describes, not to the floor, which is drawn several times wider.
    this.extent = Math.max(
      Math.max(1e-6, bounds.max[0] - bounds.min[0]) / 2,
      Math.max(1e-6, bounds.max[2] - bounds.min[2]) / 2,
    );
    // Rebuilt only when the geometry actually changes: this is a per-frame
    // candidate but a per-edit fact.
    const key = `${this.center.map((value) => value.toFixed(4)).join(',')}:${this.extent.toFixed(4)}:${this.reach.toFixed(4)}:${north.map((value) => value.toFixed(5)).join(',')}`;
    if (key !== this.signature) {
      this.signature = key;
      this.buffer.write(needleTriangles(this.center, this.extent, this.reach, north));
    }
    this.visible = true;
  }

  update(viewProjection: Matrix4): void {
    if (!this.visible) return;
    this.model.shaderInputs.setProps({
      northMarker: {
        mvp: Array.from(viewProjection.toArray()),
        color: [...STAGE_NORTH_COLOR, 0.85],
      },
    });
  }

  /** Where the "N" label belongs, in world space: just past the tip. */
  labelPoint(north: Vec3 | undefined): Vec3 | undefined {
    if (!this.visible || !north) return undefined;
    // Just past the tip, and a little above it so the label sits over the
    // needle's last few pixels instead of being half-covered by them.
    const outer = Math.min(this.extent * OUTER, this.reach * OUTER_LIMIT);
    // Clear of the arrowhead, not on top of it: a label centred a few pixels
    // past the tip covers the one part of the needle that says which way it
    // points.
    const t = outer + this.extent * 0.22;
    return [this.center[0] + north[0] * t, this.center[1] + this.extent * 0.05, this.center[2] + north[2] * t];
  }

  draw(renderPass: RenderPass): void {
    if (this.visible) this.model.draw(renderPass);
  }

  destroy(): void {
    this.model.destroy();
    this.buffer.destroy();
  }
}
