/**
 * The section plane, drawn as an oversized rectangle outline.
 *
 * A cut with no plane in the scene is a magic trick: parts vanish and the
 * operator has to infer where the knife is from the damage. The outline is
 * cheap (one line-list draw), orientation is unambiguous, and it is drawn over
 * the model so a plane inside the geometry is still visible.
 */
import { Buffer as GpuBuffer, type Device, type RenderPass } from '@luma.gl/core';
import { Model } from '@luma.gl/engine';
import type { Matrix4 } from '@math.gl/core';
import { sectionPlanePosition, type Box } from '@twinkit/core';

import type { SectionState } from './stage.js';

const UNIFORM_WGSL = /* wgsl */ `
struct SectionPlaneUniforms {
  mvp: mat4x4<f32>,
  color: vec4<f32>,
};

@group(0) @binding(auto) var<uniform> sectionPlane: SectionPlaneUniforms;
`;

const UNIFORM_GLSL = /* glsl */ `
layout(std140) uniform sectionPlaneUniforms {
  mat4 mvp;
  vec4 color;
} sectionPlane;
`;

const MODULE = {
  name: 'sectionPlane',
  bindingLayout: [{ name: 'sectionPlane', group: 0 }],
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
  outputs.position = sectionPlane.mvp * vec4<f32>(inputs.positions, 1.0);
  return outputs;
}

@fragment
fn fragmentMain() -> @location(0) vec4<f32> {
  return sectionPlane.color;
}
`;

const VS = /* glsl */ `#version 300 es
precision highp float;

in vec3 positions;

void main() {
  gl_Position = sectionPlane.mvp * vec4(positions, 1.0);
}
`;

const FS = /* glsl */ `#version 300 es
precision highp float;

out vec4 fragColor;

void main() {
  fragColor = sectionPlane.color;
}
`;

const BORDER_COLOR: [number, number, number, number] = [0.66, 0.55, 0.98, 0.95];
/** A faint wash, so the plane reads as a surface without hiding the part. */
const FILL_COLOR: [number, number, number, number] = [0.66, 0.55, 0.98, 0.12];
/** A hair outside the model so the frame does not z-fight its surface. */
const MARGIN = 1.03;

export class SectionPlane {
  private readonly borderBuffer: GpuBuffer;
  private readonly fillBuffer: GpuBuffer;
  private readonly border: Model;
  private readonly fill: Model;
  private signature = '';
  private visible = false;

  constructor(device: Device) {
    this.borderBuffer = device.createBuffer({
      id: 'section-plane-border',
      data: new Float32Array(24),
      usage: GpuBuffer.VERTEX | GpuBuffer.COPY_DST,
    });
    this.fillBuffer = device.createBuffer({
      id: 'section-plane-fill',
      data: new Float32Array(18),
      usage: GpuBuffer.VERTEX | GpuBuffer.COPY_DST,
    });

    const layout = [
      {
        name: 'positions',
        stepMode: 'vertex' as const,
        attributes: [{ attribute: 'positions', format: 'float32x3' as const, byteOffset: 0 }],
      },
    ];

    this.border = new Model(device, {
      id: 'section-plane-border',
      modules: [MODULE],
      source: WGSL,
      vs: VS,
      fs: FS,
      topology: 'line-list',
      bufferLayout: layout,
      attributes: { positions: this.borderBuffer },
      vertexCount: 8,
      parameters: {
        // An indicator, not geometry: it draws over the model and writes no
        // depth, so it never hides a part.
        depthCompare: 'always',
        depthWriteEnabled: false,
        depthFormat: 'depth24plus',
        cullMode: 'none',
      },
    });

    this.fill = new Model(device, {
      id: 'section-plane-fill',
      modules: [MODULE],
      source: WGSL,
      vs: VS,
      fs: FS,
      topology: 'triangle-list',
      bufferLayout: layout,
      attributes: { positions: this.fillBuffer },
      vertexCount: 6,
      parameters: {
        depthCompare: 'less',
        depthWriteEnabled: false,
        depthFormat: 'depth24plus',
        cullMode: 'none',
        // luma's defaults are one/zero, which make a transparent fragment
        // opaque; the factors have to be stated for a wash to look like one.
        blend: true,
        blendColorOperation: 'add',
        blendColorSrcFactor: 'src-alpha',
        blendColorDstFactor: 'one-minus-src-alpha',
        blendAlphaOperation: 'add',
        blendAlphaSrcFactor: 'one',
        blendAlphaDstFactor: 'one-minus-src-alpha',
      },
    });
  }

  update(viewProjection: Matrix4, bounds: Box | undefined, section: SectionState): void {
    // A turned-off cut must not leave the last rectangle on screen — the
    // signature would still be set after the tool is disabled.
    this.visible = false;
    if (!bounds || !section.enabled) return;
    const position = sectionPlanePosition(bounds, section.axis, section.offset);
    if (position === undefined) return;

    const mvp = Array.from(viewProjection.toArray());
    const key = `${section.axis}:${position.toFixed(4)}:${bounds.min.join(',')}:${bounds.max.join(',')}`;
    if (key !== this.signature) {
      this.signature = key;
      const corners = rectangle(bounds, section.axis, position);
      this.borderBuffer.write(borderVertices(corners));
      this.fillBuffer.write(fillVertices(corners));
    }

    this.border.shaderInputs.setProps({ sectionPlane: { mvp, color: [...BORDER_COLOR] } });
    this.fill.shaderInputs.setProps({ sectionPlane: { mvp, color: [...FILL_COLOR] } });
    this.visible = true;
  }

  draw(renderPass: RenderPass): void {
    if (!this.visible) return;
    this.fill.draw(renderPass);
    this.border.draw(renderPass);
  }

  destroy(): void {
    this.border.destroy();
    this.fill.destroy();
    this.borderBuffer.destroy();
    this.fillBuffer.destroy();
  }
}

/** Triangle-list: the same quad, for the faint wash. */
function fillVertices([c0, c1, c2, c3]: [number, number, number][]): Float32Array {
  return new Float32Array([...c0!, ...c1!, ...c2!, ...c0!, ...c2!, ...c3!]);
}

/**
 * The four corners of the cut, in world space. The two in-plane axes are
 * widened by MARGIN so the frame reads as a plane rather than a part edge.
 */
function rectangle(
  bounds: Box,
  axis: SectionState['axis'],
  position: number,
): [number, number, number][] {
  const min: [number, number, number] = [...bounds.min];
  const max: [number, number, number] = [...bounds.max];
  const index = axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
  min[index] = position;
  max[index] = position;

  const other = [0, 1, 2].filter((item) => item !== index);
  for (const item of other) {
    const center = (min[item]! + max[item]!) / 2;
    const half = ((max[item]! - min[item]!) / 2) * MARGIN;
    min[item] = center - half;
    max[item] = center + half;
  }

  const corner = (a: number, b: number): [number, number, number] => {
    const point: [number, number, number] = [0, 0, 0];
    point[index] = position;
    point[other[0]!] = a === 0 ? min[other[0]!]! : max[other[0]!]!;
    point[other[1]!] = b === 0 ? min[other[1]!]! : max[other[1]!]!;
    return point;
  };

  return [corner(0, 0), corner(1, 0), corner(1, 1), corner(0, 1)];
}

/** Line-list: four edges, each as a separate segment. */
function borderVertices([c0, c1, c2, c3]: [number, number, number][]): Float32Array {
  return new Float32Array([
    ...c0!, ...c1!,
    ...c1!, ...c2!,
    ...c2!, ...c3!,
    ...c3!, ...c0!,
  ]);
}
