/**
 * Sub-view backdrop.
 *
 * A second viewport shares the canvas with the main one, and on WebGPU a clear
 * is whole-attachment: clearing the colour buffer for the sub view would erase
 * what the main pass just drew. WebGL can scope a clear with the scissor
 * rectangle, WebGPU cannot, so the portable answer is a triangle that covers
 * the sub rect in clip space and paints it opaque.
 *
 * The colour is a uniform rather than baked in, so the backdrop cannot drift
 * from `STAGE_CLEAR_COLOR`. The GLSL block is named `<module>Uniforms` — luma
 * binds that name by convention and fails silently otherwise.
 *
 * Shader source only — no luma.gl import — so `@twinkit/core` stays engine-free.
 */

const UNIFORM_WGSL = /* wgsl */ `
struct BackdropUniforms {
  color: vec4<f32>,
};

@group(0) @binding(auto) var<uniform> backdrop: BackdropUniforms;
`;

const UNIFORM_GLSL = /* glsl */ `
layout(std140) uniform backdropUniforms {
  vec4 color;
} backdrop;
`;

export const SUBVIEW_BACKDROP_MODULE = {
  name: 'backdrop',
  bindingLayout: [{ name: 'backdrop', group: 0 }],
  source: UNIFORM_WGSL,
  vs: UNIFORM_GLSL,
  fs: UNIFORM_GLSL,
  uniformTypes: { color: 'vec4<f32>' } as const,
  getUniforms: (props: Record<string, unknown>) => props,
};

export const SUBVIEW_BACKDROP_WGSL = /* wgsl */ `
struct VertexInputs {
  @location(0) positions: vec2<f32>,
};

struct VertexOutputs {
  @builtin(position) position: vec4<f32>,
};

@vertex
fn vertexMain(inputs: VertexInputs) -> VertexOutputs {
  var outputs: VertexOutputs;
  // Already clip-space: the pass viewport maps it onto the sub rectangle.
  outputs.position = vec4<f32>(inputs.positions, 0.0, 1.0);
  return outputs;
}

@fragment
fn fragmentMain() -> @location(0) vec4<f32> {
  return backdrop.color;
}
`;

export const SUBVIEW_BACKDROP_VS = /* glsl */ `#version 300 es
precision highp float;

in vec2 positions;

void main() {
  gl_Position = vec4(positions, 0.0, 1.0);
}
`;

export const SUBVIEW_BACKDROP_FS = /* glsl */ `#version 300 es
precision highp float;

out vec4 fragColor;

void main() {
  fragColor = backdrop.color;
}
`;

/** One triangle large enough to cover the whole clip square. */
export const SUBVIEW_BACKDROP_POSITIONS: readonly number[] = [-1, -1, 3, -1, -1, 3];
