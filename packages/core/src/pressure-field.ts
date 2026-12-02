/** 局部右手 Y-up 坐标，长度米、压力 Pa；仅 IDW 插值，不是 CFD。 */
export interface PressureSample {
  position: readonly [number, number, number];
  pressure: number;
}
export type PressurePosition = readonly [number, number, number];
export const PRESSURE_FIELD_LIMITS = Object.freeze({ samples: 4096, queries: 65536, coordinate: 1e6, pressure: 1e9 });

/** packPressureField 的快照；CPU 分块与 GPU 上传共用同一份 f32 数据。 */
export interface PackedPressureField {
  readonly samples: Float32Array;
  readonly queries: Float32Array;
  readonly params: Uint32Array;
}

/** 异步 CPU 分块参数：限制单次同步片段的查询数与时限，避免长任务阻塞主线程。 */
export interface PressureChunkOptions {
  /** 每个同步片段最多处理的查询数；默认 256。 */
  chunkSize?: number;
  /** 连续片段累计超过该毫秒数后让出事件循环；默认 8。 */
  yieldEveryMs?: number;
  /** 注入计时与让出函数，供测试确定性验证；默认 performance.now 与 setTimeout(0)。 */
  now?: () => number;
  yieldToEventLoop?: () => Promise<void>;
}

function scalar(value: number, limit: number): number {
  if (!Number.isFinite(value) || Math.abs(value) > limit) throw new RangeError('数值超出有限范围');
  const rounded = Math.fround(value);
  // 避免 f32 次正规数在不同 GPU 上被冲为零而改变精确命中语义。
  return Math.abs(rounded) < 1.1754943508222875e-38 ? 0 : rounded;
}
function position(value: PressurePosition): PressurePosition {
  if (!value || value.length !== 3) throw new RangeError('位置必须为三维坐标');
  return [scalar(value[0], PRESSURE_FIELD_LIMITS.coordinate), scalar(value[1], PRESSURE_FIELD_LIMITS.coordinate), scalar(value[2], PRESSURE_FIELD_LIMITS.coordinate)];
}

/** storage: 样本 vec4(x,y,z,Pa)、查询 vec4(x,y,z,0)，stride/alignment 均为 16 字节。
 * uniform: 四个 u32，共 16 字节；输出 storage: f32 数组，stride 4 字节。
 * 所有输入先量化为 f32；量化后同位置同压力去重，冲突拒绝。
 */
export function packPressureField(samples: readonly PressureSample[], queries: readonly PressurePosition[]): PackedPressureField {
  if (!samples.length) throw new RangeError('至少需要一个压力样本');
  if (samples.length > PRESSURE_FIELD_LIMITS.samples || queries.length > PRESSURE_FIELD_LIMITS.queries) throw new RangeError('计算尺寸超过上限');
  const unique = new Map<string, readonly number[]>();
  for (const sample of samples) {
    const xyz = position(sample.position);
    const pressure = scalar(sample.pressure, PRESSURE_FIELD_LIMITS.pressure);
    const key = xyz.join(',');
    const previous = unique.get(key);
    if (previous && previous[3] !== pressure) throw new RangeError('相同位置的压力样本冲突');
    unique.set(key, [...xyz, pressure]);
  }
  const packedQueries = new Float32Array(queries.length * 4);
  queries.forEach((query, i) => packedQueries.set(position(query), i * 4));
  return {
    samples: new Float32Array([...unique.values()].flat()),
    queries: packedQueries,
    params: new Uint32Array([unique.size, queries.length, 0, 0]),
  };
}

/** 双精度累加的 CPU 基准；固定 power=2，无半径截断。距离平方下限 1e-12 m²。
 * 最近距离归一化权重避免直接 1/d² 溢出；精确命中优先于距离下限。
 */
function interpolatePackedRange(packed: PackedPressureField, start: number, end: number, values: Float32Array): void {
  const sampleCount = packed.params[0]!;
  const { samples, queries } = packed;
  for (let q = start; q < end; q++) {
    const qx = queries[q * 4]!;
    const qy = queries[q * 4 + 1]!;
    const qz = queries[q * 4 + 2]!;
    let minimum = Infinity;
    let exact: number | undefined;
    for (let s = 0; s < sampleCount; s++) {
      const dx = qx - samples[s * 4]!;
      const dy = qy - samples[s * 4 + 1]!;
      const dz = qz - samples[s * 4 + 2]!;
      if (dx === 0 && dy === 0 && dz === 0) { exact = samples[s * 4 + 3]!; break; }
      minimum = Math.min(minimum, Math.max(dx * dx + dy * dy + dz * dz, 1e-12));
    }
    if (exact !== undefined) { values[q] = exact; continue; }
    let numerator = 0;
    let denominator = 0;
    for (let s = 0; s < sampleCount; s++) {
      const dx = qx - samples[s * 4]!;
      const dy = qy - samples[s * 4 + 1]!;
      const dz = qz - samples[s * 4 + 2]!;
      const weight = minimum / Math.max(dx * dx + dy * dy + dz * dz, 1e-12);
      numerator += weight * samples[s * 4 + 3]!;
      denominator += weight;
    }
    values[q] = numerator / denominator;
  }
}

/** 对已验证并量化的快照做区间计算；用于同步基准与异步分块共享同一数值内核。 */
export function interpolatePackedPressure(packed: PackedPressureField, start = 0, end = packed.params[1]!, values = new Float32Array(packed.params[1]!)): Float32Array {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > packed.params[1]!) throw new RangeError('计算区间无效');
  if (values.length < end) throw new RangeError('输出缓冲不足');
  interpolatePackedRange(packed, start, end, values);
  return values;
}

/** 按查询块计算，并在时间预算耗尽时让出事件循环；结果与同步插值逐位一致。 */
export async function interpolatePackedPressureAsync(packed: PackedPressureField, options: PressureChunkOptions = {}): Promise<Float32Array> {
  const count = packed.params[1]!;
  const values = new Float32Array(count);
  const chunkSize = Math.max(1, Math.floor(options.chunkSize ?? 256));
  const yieldEveryMs = Math.max(0, options.yieldEveryMs ?? 8);
  const now = options.now ?? (() => (typeof performance === 'undefined' ? Date.now() : performance.now()));
  // scheduler.yield() keeps continuation priority; setTimeout is the documented
  // fallback for browsers without the Scheduler API (including workers).
  const yieldToEventLoop = options.yieldToEventLoop ?? (() => {
    const scheduler = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
    return scheduler?.yield ? scheduler.yield() : new Promise<void>(resolve => setTimeout(resolve, 0));
  });
  let query = 0;
  while (query < count) {
    const sliceStart = now();
    do {
      const next = Math.min(query + chunkSize, count);
      interpolatePackedRange(packed, query, next, values);
      query = next;
    } while (query < count && now() - sliceStart < yieldEveryMs);
    if (query < count) await yieldToEventLoop();
  }
  return values;
}

export function interpolatePressure(samples: readonly PressureSample[], queries: readonly PressurePosition[]): Float32Array {
  return interpolatePackedPressure(packPressureField(samples, queries));
}

export async function interpolatePressureAsync(samples: readonly PressureSample[], queries: readonly PressurePosition[], options: PressureChunkOptions = {}): Promise<Float32Array> {
  return interpolatePackedPressureAsync(packPressureField(samples, queries), options);
}

/** 当前只提供 CPU 回退，不创建或拥有外部 Device；destroy 后不可复用。 */
export class PressureField {
  readonly backend = 'cpu' as const;
  private destroyed = false;
  async compute(samples: readonly PressureSample[], queries: readonly PressurePosition[], options: PressureChunkOptions = {}): Promise<Float32Array> {
    if (this.destroyed) throw new Error('PressureField 已 destroy');
    return interpolatePressureAsync(samples, queries, options);
  }
  destroy(): void { this.destroyed = true; }
}

/** 由 viewport executor 提交计算；真实 WebGPU 编译与数值对照见 pressure-webgpu.browser.mjs。
 * group 0: 0 samples(read), 1 queries(read), 2 result(read_write), 3 params(uniform)。
 * 每个 invocation 独占一个输出；dispatch ceil(queryCount/64)，零查询禁止 dispatch。
 */
export const PRESSURE_IDW_WGSL = /* wgsl */ `
struct Params { sampleCount: u32, queryCount: u32, padding0: u32, padding1: u32 }
@group(0) @binding(0) var<storage, read> samples: array<vec4<f32>>;
@group(0) @binding(1) var<storage, read> queries: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read_write> result: array<f32>;
@group(0) @binding(3) var<uniform> params: Params;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let q = id.x;
  if (q >= params.queryCount) { return; }
  let point = queries[q].xyz;
  var minimum = 1e30;
  for (var s = 0u; s < params.sampleCount; s = s + 1u) {
    let delta = point - samples[s].xyz;
    if (all(point == samples[s].xyz)) { result[q] = samples[s].w; return; }
    minimum = min(minimum, max(dot(delta, delta), 1e-12));
  }
  var numerator = 0.0;
  var denominator = 0.0;
  for (var s = 0u; s < params.sampleCount; s = s + 1u) {
    let delta = point - samples[s].xyz;
    let weight = minimum / max(dot(delta, delta), 1e-12);
    numerator = numerator + weight * samples[s].w;
    denominator = denominator + weight;
  }
  result[q] = numerator / denominator;
}
`;
