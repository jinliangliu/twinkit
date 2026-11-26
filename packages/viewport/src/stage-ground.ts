/**
 * The ground: one quad under the model, drawn with a procedural grid.
 *
 * A model floating in a flat colour has no depth cues — nothing says how far
 * away it is, where it stands, or how big it is. A floor with a readable grid
 * answers all three, and a soft pool under the footprint does the grounding a
 * contact shadow would.
 *
 * The grid is computed per fragment rather than built from line geometry: one
 * draw call, lines that stay one pixel wide at any distance, and lines that
 * dissolve before they get dense enough to shimmer. The quad dissolves into
 * the background colour at its edge, so there is no visible border however
 * far the camera zooms out. It is single-sided: orbiting below the floor culls
 * it instead of hiding the model behind it.
 */
import type { Device, RenderPass } from '@luma.gl/core';
import { Geometry, Model } from '@luma.gl/engine';
import { Matrix4 } from '@math.gl/core';
import type { Box } from '@twinkit/core';
import type { Vec3 } from '@twinkit/protocol';

import {
  pixelScale,
  STAGE_AXIS_X_COLOR,
  STAGE_AXIS_Z_COLOR,
  STAGE_CLEAR_COLOR,
  STAGE_GROUND_COLOR,
  STAGE_LINE_COLOR,
  stageLayout,
  type StageLayout,
} from './look.js';

const UNIFORM_WGSL = /* wgsl */ `
struct StageGroundUniforms {
  mvp: mat4x4<f32>,
  center: vec4<f32>,
  grid: vec4<f32>,
  eye: vec4<f32>,
  poolHalf: vec4<f32>,
  groundNear: vec4<f32>,
  groundFar: vec4<f32>,
  gridLine: vec4<f32>,
  axisX: vec4<f32>,
  axisZ: vec4<f32>,
};

@group(0) @binding(auto) var<uniform> stageGround: StageGroundUniforms;
`;

const UNIFORM_GLSL = /* glsl */ `
layout(std140) uniform stageGroundUniforms {
  mat4 mvp;
  vec4 center;
  vec4 grid;
  vec4 eye;
  vec4 poolHalf;
  vec4 groundNear;
  vec4 groundFar;
  vec4 gridLine;
  vec4 axisX;
  vec4 axisZ;
} stageGround;
`;

export const STAGE_GROUND_MODULE = {
  name: 'stageGround',
  bindingLayout: [{ name: 'stageGround', group: 0 }],
  source: UNIFORM_WGSL,
  vs: UNIFORM_GLSL,
  fs: UNIFORM_GLSL,
  uniformTypes: {
    mvp: 'mat4x4<f32>',
    center: 'vec4<f32>',
    grid: 'vec4<f32>',
    eye: 'vec4<f32>',
    poolHalf: 'vec4<f32>',
    groundNear: 'vec4<f32>',
    groundFar: 'vec4<f32>',
    gridLine: 'vec4<f32>',
    axisX: 'vec4<f32>',
    axisZ: 'vec4<f32>',
  } as const,
  getUniforms: (props: Record<string, unknown>) => props,
};

/** A unit quad in XZ: (x, 0, z) with x and z in -1..1, wound to face up. */
const QUAD_POSITIONS = new Float32Array([-1, 0, 1, 1, 0, 1, 1, 0, -1, -1, 0, -1]);
const QUAD_INDICES = new Uint16Array([0, 1, 2, 0, 2, 3]);

export const STAGE_GROUND_WGSL = /* wgsl */ `
struct VertexInputs {
  @location(0) positions: vec3<f32>,
};

struct VertexOutputs {
  @builtin(position) position: vec4<f32>,
  @location(0) world: vec3<f32>,
};

@vertex
fn vertexMain(inputs: VertexInputs) -> VertexOutputs {
  var outputs: VertexOutputs;
  let world = vec3<f32>(
    stageGround.center.x + inputs.positions.x * stageGround.center.w,
    stageGround.center.y,
    stageGround.center.z + inputs.positions.z * stageGround.center.w);
  outputs.position = stageGround.mvp * vec4<f32>(world, 1.0);
  outputs.world = world;
  return outputs;
}

// Distance from a value to the nearest multiple of the cell size.
fn axisDistance(value: f32, cell: f32) -> f32 {
  return abs(fract(value / cell + 0.5) - 0.5) * cell;
}

// Antialiased line: 1 on the line, 0 at the given half-width from it.
fn lineMask(distanceToLine: f32, halfWidth: f32) -> f32 {
  return 1.0 - smoothstep(halfWidth * 0.4, halfWidth, distanceToLine);
}

fn gridLine(point: vec2<f32>, cell: f32, halfWidth: f32) -> f32 {
  let distanceToLine = min(axisDistance(point.x, cell), axisDistance(point.y, cell));
  return lineMask(distanceToLine, halfWidth);
}

@fragment
fn fragmentMain(inputs: VertexOutputs) -> @location(0) vec4<f32> {
  let point = inputs.world.xz;
  let toEye = stageGround.eye.xyz - inputs.world;
  // World units per CSS pixel this far from the camera. WGSL has no
  // derivatives, so the footprint comes from the field of view instead.
  let pixel = stageGround.eye.w * length(toEye);
  // 0 at the centre of the stage, 1 where it has dissolved into the background.
  let outward = length(point - stageGround.center.xz) / max(stageGround.center.w, 1e-6);
  let presence = 1.0 - smoothstep(stageGround.grid.z, 1.0, outward);

  var color = mix(stageGround.groundFar.rgb, stageGround.groundNear.rgb, presence);

  // Minor lines fade out once a cell is only a few pixels wide: that is what
  // keeps the horizon from shimmering.
  let minorCell = stageGround.grid.x;
  let minorPresence = smoothstep(4.0, 16.0, minorCell / max(pixel, 1e-9));
  let minor = gridLine(point, minorCell, pixel * 0.75) * 0.22 * minorPresence;
  let major = gridLine(point, stageGround.grid.y, pixel * 1.25) * 0.5;
  let lines = max(minor, major) * presence * stageGround.gridLine.w;

  // The world axes through the origin.
  let axisX = lineMask(abs(point.y), pixel) * stageGround.axisX.w * presence;
  let axisZ = lineMask(abs(point.x), pixel) * stageGround.axisZ.w * presence;

  color = mix(color, stageGround.gridLine.rgb, lines);
  color = mix(color, stageGround.axisX.rgb, axisX);
  color = mix(color, stageGround.axisZ.rgb, axisZ);

  // A soft pool under the footprint. It grounds the parts the way a contact
  // shadow would. It is a stage cue, not a shadow map: it does not follow an
  // individual part's shape.
  let offset = (point - stageGround.center.xz) / max(stageGround.poolHalf.xy, vec2<f32>(1e-6));
  let pool = (1.0 - smoothstep(0.3, 1.2, length(offset))) * stageGround.poolHalf.z * presence;
  color = color * (1.0 - pool * 0.6);

  return vec4<f32>(color, 1.0);
}
`;

export const STAGE_GROUND_VS = /* glsl */ `#version 300 es
precision highp float;

in vec3 positions;
out vec3 vWorld;

void main() {
  vec3 world = vec3(
    stageGround.center.x + positions.x * stageGround.center.w,
    stageGround.center.y,
    stageGround.center.z + positions.z * stageGround.center.w);
  vWorld = world;
  gl_Position = stageGround.mvp * vec4(world, 1.0);
}
`;

export const STAGE_GROUND_FS = /* glsl */ `#version 300 es
precision highp float;

in vec3 vWorld;
out vec4 fragColor;

float axisDistance(float value, float cell) {
  return abs(fract(value / cell + 0.5) - 0.5) * cell;
}

float lineMask(float distanceToLine, float halfWidth) {
  return 1.0 - smoothstep(halfWidth * 0.4, halfWidth, distanceToLine);
}

float gridLine(vec2 point, float cell, float halfWidth) {
  float distanceToLine = min(axisDistance(point.x, cell), axisDistance(point.y, cell));
  return lineMask(distanceToLine, halfWidth);
}

void main() {
  vec2 point = vWorld.xz;
  vec3 toEye = stageGround.eye.xyz - vWorld;
  // World units per CSS pixel this far from the camera.
  float pixel = stageGround.eye.w * length(toEye);
  float outward = length(point - stageGround.center.xz) / max(stageGround.center.w, 1e-6);
  float presence = 1.0 - smoothstep(stageGround.grid.z, 1.0, outward);

  vec3 color = mix(stageGround.groundFar.rgb, stageGround.groundNear.rgb, presence);

  float minorCell = stageGround.grid.x;
  float minorPresence = smoothstep(4.0, 16.0, minorCell / max(pixel, 1e-9));
  float minor = gridLine(point, minorCell, pixel * 0.75) * 0.22 * minorPresence;
  float major = gridLine(point, stageGround.grid.y, pixel * 1.25) * 0.5;
  float lines = max(minor, major) * presence * stageGround.gridLine.w;

  float axisX = lineMask(abs(point.y), pixel) * stageGround.axisX.w * presence;
  float axisZ = lineMask(abs(point.x), pixel) * stageGround.axisZ.w * presence;

  color = mix(color, stageGround.gridLine.rgb, lines);
  color = mix(color, stageGround.axisX.rgb, axisX);
  color = mix(color, stageGround.axisZ.rgb, axisZ);

  vec2 offset = (point - stageGround.center.xz) / max(stageGround.poolHalf.xy, vec2(1e-6));
  float pool = (1.0 - smoothstep(0.3, 1.2, length(offset))) * stageGround.poolHalf.z * presence;
  color = color * (1.0 - pool * 0.6);

  fragColor = vec4(color, 1.0);
}
`;

/** How strongly the pool under the footprint darkens the floor, 0..1. */
const POOL_STRENGTH = 0.9;
/** The grid starts dissolving this far out, as a fraction of the patch radius. */
const FADE_START = 0.5;

/**
 * The floor, as one quad. `setBounds` places it for a model; `update` feeds it
 * the camera, once per frame; `draw` is skipped until there is a model.
 */
export class StageGround {
  private readonly model: Model;
  private layout: StageLayout | undefined;

  constructor(device: Device) {
    this.model = new Model(device, {
      id: 'stage-ground',
      modules: [STAGE_GROUND_MODULE],
      source: STAGE_GROUND_WGSL,
      vs: STAGE_GROUND_VS,
      fs: STAGE_GROUND_FS,
      // A CPU geometry: the model owns the GPU buffers it becomes, and
      // releases them with itself.
      geometry: new Geometry({
        id: 'stage-ground',
        topology: 'triangle-list',
        attributes: { positions: QUAD_POSITIONS },
        indices: QUAD_INDICES,
      }),
      parameters: {
        // Single-sided on purpose: from below, the floor is culled rather than
        // drawn between the camera and the model.
        cullMode: 'back',
        depthCompare: 'less',
        depthWriteEnabled: true,
        depthFormat: 'depth24plus',
      },
    });
  }

  /** Lay the floor out for a model with these bounds, or clear it. */
  setBounds(bounds: Box | undefined): void {
    this.layout = bounds ? stageLayout(bounds) : undefined;
  }

  /** True when there is a floor to draw. */
  get visible(): boolean {
    return this.layout !== undefined;
  }

  /**
   * Feed the camera. `pixel` is the world-space size of one CSS pixel at unit
   * distance, which is what keeps the lines one pixel wide.
   */
  update(viewProjection: Matrix4, eye: Vec3, pixel: number): void {
    const layout = this.layout;
    if (!layout) return;
    const { center, radius, cell, major, footprint } = layout;

    this.model.shaderInputs.setProps({
      stageGround: {
        mvp: Array.from(viewProjection.toArray()),
        center: [center[0], center[1], center[2], radius],
        grid: [cell, major, FADE_START, 0],
        eye: [eye[0], eye[1], eye[2], pixel],
        poolHalf: [footprint[0], footprint[1], POOL_STRENGTH, 0],
        groundNear: [...STAGE_GROUND_COLOR, 0],
        groundFar: [...STAGE_CLEAR_COLOR],
        gridLine: [...STAGE_LINE_COLOR, 1],
        axisX: [...STAGE_AXIS_X_COLOR, 0.55],
        axisZ: [...STAGE_AXIS_Z_COLOR, 0.55],
      },
    });
  }

  draw(renderPass: RenderPass): void {
    if (this.layout) this.model.draw(renderPass);
  }

  destroy(): void {
    this.model.destroy();
  }
}
