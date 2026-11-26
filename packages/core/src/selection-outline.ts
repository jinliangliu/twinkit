/**
 * Selection outline shader.
 *
 * The pass draws the selected part a second time as an enlarged back-face
 * shell. Depth stays on, so the shell only survives where it extends past the
 * part's own silhouette; everywhere inside the part it is behind (or equal to)
 * the real surface and loses the depth test. Parts in front of the selection
 * still occlude it, which a screen-space box cannot do.
 *
 * The shell is expanded in *screen* space from the part's centre, not along
 * vertex normals: glTF parts may have no normals, and a radial expansion gives
 * a consistent pixel width at any zoom. `depthCompare` is `less`, not
 * `less-equal`, so the original surface wins on the exact edge pixels and the
 * fill does not bleed inward.
 *
 * Shader source only — no luma.gl import — so both frontends can share the
 * same module without dragging the engine into `@twinkit/core`.
 */

export const SELECTION_OUTLINE_COLOR: readonly [number, number, number, number] = [
  0.37, 0.92, 0.83, 1,
];

/** Uniform block shared by the GLSL and WGSL versions. */
const UNIFORM_WGSL = /* wgsl */ `
struct OutlineUniforms {
  mvp: mat4x4<f32>,
  center: vec4<f32>,
  viewport: vec4<f32>,
  color: vec4<f32>,
};

@group(0) @binding(auto) var<uniform> outline: OutlineUniforms;
`;

const UNIFORM_GLSL = /* glsl */ `
layout(std140) uniform outlineUniforms {
  mat4 mvp;
  vec4 center;
  vec4 viewport;
  vec4 color;
} outline;
`;

export const SELECTION_OUTLINE_MODULE = {
  name: 'outline',
  bindingLayout: [{ name: 'outline', group: 0 }],
  source: UNIFORM_WGSL,
  vs: UNIFORM_GLSL,
  fs: UNIFORM_GLSL,
  uniformTypes: {
    mvp: 'mat4x4<f32>',
    center: 'vec4<f32>',
    viewport: 'vec4<f32>',
    color: 'vec4<f32>',
  } as const,
  getUniforms: (props: Record<string, unknown>) => props,
};

export const SELECTION_OUTLINE_WGSL = /* wgsl */ `
struct VertexInputs {
  @location(0) positions: vec3<f32>,
};

struct VertexOutputs {
  @builtin(position) position: vec4<f32>,
};

@vertex
fn vertexMain(inputs: VertexInputs) -> VertexOutputs {
  var outputs: VertexOutputs;
  var clip = outline.mvp * vec4<f32>(inputs.positions, 1.0);
  let centerClip = outline.mvp * vec4<f32>(outline.center.xyz, 1.0);

  // Expand away from the part's projected centre. w can be negative for a
  // vertex behind the eye; the ndc division is still the right direction after
  // the multiply below, because both sides share the same w.
  var direction = clip.xy / clip.w - centerClip.xy / centerClip.w;
  let length = length(direction);
  if (length > 0.0001) {
    direction = direction / length;
  } else {
    direction = vec2<f32>(0.0);
  }

  let width = outline.center.w * 2.0 / outline.viewport.xy * clip.w;
  outputs.position = vec4<f32>(clip.xy + direction * width, clip.z, clip.w);
  return outputs;
}

@fragment
fn fragmentMain() -> @location(0) vec4<f32> {
  return outline.color;
}
`;

export const SELECTION_OUTLINE_VS = /* glsl */ `#version 300 es
precision highp float;

in vec3 positions;

void main() {
  vec4 clip = outline.mvp * vec4(positions, 1.0);
  vec4 centerClip = outline.mvp * vec4(outline.center.xyz, 1.0);
  vec2 direction = clip.xy / clip.w - centerClip.xy / centerClip.w;
  float length_ = length(direction);
  direction = length_ > 0.0001 ? direction / length_ : vec2(0.0);
  vec2 width = outline.center.w * 2.0 / outline.viewport.xy * clip.w;
  gl_Position = vec4(clip.xy + direction * width, clip.z, clip.w);
}
`;

export const SELECTION_OUTLINE_FS = /* glsl */ `#version 300 es
precision highp float;

out vec4 fragColor;

void main() {
  fragColor = outline.color;
}
`;
