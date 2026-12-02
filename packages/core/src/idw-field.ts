/**
 * Shared primitives for the scalar (pressure) and vector (flow) IDW fields.
 * Local right-handed Y-up, metres. Nothing here reads a document or a device.
 */

/** 分块参数：限制单次同步片段的查询数与时限，避免长任务阻塞主线程。 */
export interface FieldChunkOptions {
  /** 每个同步片段最多处理的查询数；默认 256。 */
  chunkSize?: number;
  /** 连续片段累计超过该毫秒数后让出事件循环；默认 8。 */
  yieldEveryMs?: number;
  /** 注入计时与让出函数，供测试确定性验证。 */
  now?: () => number;
  yieldToEventLoop?: () => Promise<void>;
}

/** 距离平方下限：1e-12 m²，避免极近样本除零。 */
export const IDW_EPSILON = 1e-12;

/** 最近距离归一化权重；power 固定为 2，无半径截断。 */
export function idwWeight(minimum: number, distanceSquared: number): number {
  return minimum / Math.max(distanceSquared, IDW_EPSILON);
}

/** 量化为 f32；次正规数归零，避免不同 GPU 对精确命中的判断漂移。 */
export function fieldScalar(value: number, limit: number): number {
  if (!Number.isFinite(value) || Math.abs(value) > limit) throw new RangeError('数值超出有限范围');
  const rounded = Math.fround(value);
  return Math.abs(rounded) < 1.1754943508222875e-38 ? 0 : rounded;
}

export function fieldPosition(value: readonly [number, number, number], coordinateLimit: number): readonly [number, number, number] {
  if (!value || value.length !== 3) throw new RangeError('位置必须为三维坐标');
  return [
    fieldScalar(value[0], coordinateLimit),
    fieldScalar(value[1], coordinateLimit),
    fieldScalar(value[2], coordinateLimit),
  ];
}

/** 查询点统一为 vec4(x,y,z,0)，与 storage buffer 的 16 字节 stride 对齐。 */
export function packFieldQueries(queries: readonly (readonly [number, number, number])[], coordinateLimit: number): Float32Array {
  const packed = new Float32Array(queries.length * 4);
  queries.forEach((query, index) => packed.set(fieldPosition(query, coordinateLimit), index * 4));
  return packed;
}

/** scheduler.yield() keeps continuation priority; setTimeout is the documented fallback. */
export function defaultYieldToEventLoop(): Promise<void> {
  const scheduler = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  return scheduler?.yield ? scheduler.yield() : new Promise<void>(resolve => setTimeout(resolve, 0));
}

/** 时间预算内连续分块，预算耗尽后让出；结果与一次算完逐位一致。 */
export async function forEachFieldChunk(
  count: number,
  options: FieldChunkOptions,
  compute: (start: number, end: number) => void,
): Promise<void> {
  const chunkSize = Math.max(1, Math.floor(options.chunkSize ?? 256));
  const yieldEveryMs = Math.max(0, options.yieldEveryMs ?? 8);
  const now = options.now ?? (() => (typeof performance === 'undefined' ? Date.now() : performance.now()));
  const yieldToEventLoop = options.yieldToEventLoop ?? defaultYieldToEventLoop;
  let query = 0;
  while (query < count) {
    const sliceStart = now();
    do {
      const next = Math.min(query + chunkSize, count);
      compute(query, next);
      query = next;
    } while (query < count && now() - sliceStart < yieldEveryMs);
    if (query < count) await yieldToEventLoop();
  }
}
