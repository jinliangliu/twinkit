/**
 * Vector field: IDW interpolation of a velocity samples.
 * Local right-handed Y-up, position in metres, velocity in m/s.
 * This is interpolation for visualisation, not CFD.
 */
import { fieldPosition, fieldScalar, forEachFieldChunk, idwWeight, packFieldQueries, type FieldChunkOptions } from './idw-field.js';

export interface FlowSample {
  position: readonly [number, number, number];
  /** Velocity (vx, vy, vz) in m/s. */
  velocity: readonly [number, number, number];
}
export type FlowPosition = readonly [number, number, number];

export const FLOW_FIELD_LIMITS = Object.freeze({ samples: 4096, queries: 65536, coordinate: 1e6, velocity: 1e6 });

/** storage samples: two vec4 per sample — position.xyz + velocity.xyz, stride 32.
 * queries: vec4(x,y,z,0), stride 16. result: vec4(vx,vy,vz,0), stride 16.
 * params: four u32, 16 bytes.
 */
export interface PackedFlowField {
  readonly samples: Float32Array;
  readonly queries: Float32Array;
  readonly params: Uint32Array;
}

export function packFlowField(samples: readonly FlowSample[], queries: readonly FlowPosition[]): PackedFlowField {
  if (!samples.length) throw new RangeError('至少需要一个流速样本');
  if (samples.length > FLOW_FIELD_LIMITS.samples || queries.length > FLOW_FIELD_LIMITS.queries) throw new RangeError('计算尺寸超过上限');
  const unique = new Map<string, readonly number[]>();
  for (const sample of samples) {
    const xyz = fieldPosition(sample.position, FLOW_FIELD_LIMITS.coordinate);
    if (!sample.velocity || sample.velocity.length !== 3) throw new RangeError('流速必须为三维矢量');
    const velocity = sample.velocity.map((value) => fieldScalar(value, FLOW_FIELD_LIMITS.velocity));
    const key = xyz.join(',');
    const previous = unique.get(key);
    const row = [...xyz, 0, ...velocity, 0];
    if (previous && previous.some((value, index) => value !== row[index])) throw new RangeError('相同位置的流速样本冲突');
    unique.set(key, row);
  }
  return {
    samples: new Float32Array([...unique.values()].flat()),
    queries: packFieldQueries(queries, FLOW_FIELD_LIMITS.coordinate),
    params: new Uint32Array([unique.size, queries.length, 0, 0]),
  };
}

/** 双精度累加；固定 power=2，无半径截断，距离平方下限 1e-12 m²。
 * 输出 stride 4：每个查询写 vec4(vx,vy,vz,0)，与 GPU storage 布局一致。
 */
function interpolatePackedFlowRange(packed: PackedFlowField, start: number, end: number, values: Float32Array): void {
  const sampleCount = packed.params[0]!;
  const { samples, queries } = packed;
  for (let q = start; q < end; q++) {
    const qx = queries[q * 4]!;
    const qy = queries[q * 4 + 1]!;
    const qz = queries[q * 4 + 2]!;
    let minimum = Infinity;
    let exact = -1;
    for (let s = 0; s < sampleCount; s++) {
      const dx = qx - samples[s * 8]!;
      const dy = qy - samples[s * 8 + 1]!;
      const dz = qz - samples[s * 8 + 2]!;
      if (dx === 0 && dy === 0 && dz === 0) { exact = s; break; }
      minimum = Math.min(minimum, Math.max(dx * dx + dy * dy + dz * dz, 1e-12));
    }
    const out = q * 4;
    if (exact >= 0) {
      values[out] = samples[exact * 8 + 4]!;
      values[out + 1] = samples[exact * 8 + 5]!;
      values[out + 2] = samples[exact * 8 + 6]!;
      values[out + 3] = 0;
      continue;
    }
    let nx = 0;
    let ny = 0;
    let nz = 0;
    let denominator = 0;
    for (let s = 0; s < sampleCount; s++) {
      const dx = qx - samples[s * 8]!;
      const dy = qy - samples[s * 8 + 1]!;
      const dz = qz - samples[s * 8 + 2]!;
      const weight = idwWeight(minimum, dx * dx + dy * dy + dz * dz);
      nx += weight * samples[s * 8 + 4]!;
      ny += weight * samples[s * 8 + 5]!;
      nz += weight * samples[s * 8 + 6]!;
      denominator += weight;
    }
    values[out] = nx / denominator;
    values[out + 1] = ny / denominator;
    values[out + 2] = nz / denominator;
    values[out + 3] = 0;
  }
}

export function interpolatePackedFlow(packed: PackedFlowField, start = 0, end = packed.params[1]!, values = new Float32Array(packed.params[1]! * 4)): Float32Array {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > packed.params[1]!) throw new RangeError('计算区间无效');
  if (values.length < end * 4) throw new RangeError('输出缓冲不足');
  interpolatePackedFlowRange(packed, start, end, values);
  return values;
}

export async function interpolatePackedFlowAsync(packed: PackedFlowField, options: FieldChunkOptions = {}): Promise<Float32Array> {
  const values = new Float32Array(packed.params[1]! * 4);
  await forEachFieldChunk(packed.params[1]!, options, (start, end) => interpolatePackedFlowRange(packed, start, end, values));
  return values;
}

export function interpolateFlow(samples: readonly FlowSample[], queries: readonly FlowPosition[]): Float32Array {
  return interpolatePackedFlow(packFlowField(samples, queries));
}

export async function interpolateFlowAsync(samples: readonly FlowSample[], queries: readonly FlowPosition[], options: FieldChunkOptions = {}): Promise<Float32Array> {
  return interpolatePackedFlowAsync(packFlowField(samples, queries), options);
}

/** 当前只提供 CPU 回退；设备由 viewport 执行器拥有。 */
export class FlowField {
  readonly backend = 'cpu' as const;
  private destroyed = false;
  async compute(samples: readonly FlowSample[], queries: readonly FlowPosition[], options: FieldChunkOptions = {}): Promise<Float32Array> {
    if (this.destroyed) throw new Error('FlowField 已 destroy');
    return interpolateFlowAsync(samples, queries, options);
  }
  destroy(): void { this.destroyed = true; }
}

/** group 0: 0 samples(read, 2 vec4/sample), 1 queries(read), 2 result(read_write vec4), 3 params(uniform). */
export const FLOW_IDW_WGSL = /* wgsl */ `
struct Params { sampleCount: u32, queryCount: u32, padding0: u32, padding1: u32 }
@group(0) @binding(0) var<storage, read> samples: array<vec4<f32>>;
@group(0) @binding(1) var<storage, read> queries: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read_write> result: array<vec4<f32>>;
@group(0) @binding(3) var<uniform> params: Params;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let q = id.x;
  if (q >= params.queryCount) { return; }
  let point = queries[q].xyz;
  var minimum = 1e30;
  for (var s = 0u; s < params.sampleCount; s = s + 1u) {
    let base = s * 2u;
    let delta = point - samples[base].xyz;
    if (all(point == samples[base].xyz)) { result[q] = vec4<f32>(samples[base + 1u].xyz, 0.0); return; }
    minimum = min(minimum, max(dot(delta, delta), 1e-12));
  }
  var numerator = vec3<f32>(0.0);
  var denominator = 0.0;
  for (var s = 0u; s < params.sampleCount; s = s + 1u) {
    let base = s * 2u;
    let delta = point - samples[base].xyz;
    let weight = minimum / max(dot(delta, delta), 1e-12);
    numerator = numerator + weight * samples[base + 1u].xyz;
    denominator = denominator + weight;
  }
  result[q] = vec4<f32>(numerator / denominator, 0.0);
}
`;
