import { Buffer, type ComputePipeline, type Shader } from '@luma.gl/core';
import { webgpuAdapter, type WebGPUDevice } from '@luma.gl/webgpu';
import { interpolatePackedPressureAsync, packPressureField, PRESSURE_IDW_WGSL, type PressureChunkOptions, type PressureSample, type PressurePosition } from '@twinkit/core';

import type { PressureWorkerRequest, PressureWorkerResponse } from './pressure-worker.js';

export interface PressureResult {
  values: Float32Array;
  backend: 'cpu' | 'webgpu';
  fallbackReason?: string;
}

/** CPU 回退分块参数；WebGPU 路径忽略。 */
export type PressureComputeOptions = PressureChunkOptions;

/** 注入 Worker 工厂便于无浏览器环境测试；生产由 Vite 解析模块 Worker。 */
export type PressureWorkerFactory = () => Worker;

/** 独占计算设备，不与渲染器共享 error scope / command encoder。 */
export class PressureExecutor {
  private tail: Promise<unknown> = Promise.resolve();
  private closed = false;
  private failure?: string;
  private shader?: Shader;
  private pipeline?: ComputePipeline;
  private worker?: Worker;
  private workerFailed = false;
  private readonly onError = () => { this.failure = 'WebGPU 未捕获错误'; };

  private constructor(private device?: WebGPUDevice, reason?: string, private readonly workerFactory?: PressureWorkerFactory) {
    this.failure = reason;
    if (device) {
      device.handle.addEventListener('uncapturederror', this.onError);
      void device.handle.lost.then(() => { this.failure = 'WebGPU 设备丢失'; });
    }
  }

  static async create(options: { backend?: 'auto' | 'cpu'; createDevice?: () => Promise<WebGPUDevice>; workerFactory?: PressureWorkerFactory } = {}): Promise<PressureExecutor> {
    if (options.backend === 'cpu') return new PressureExecutor(undefined, '显式 CPU 模式', options.workerFactory);
    try {
      const device = await (options.createDevice?.() ?? webgpuAdapter.create({ id: 'pressure-compute', featureLevel: 'core', optionalFeatures: [] }));
      return new PressureExecutor(device, undefined, options.workerFactory);
    } catch (error) {
      return new PressureExecutor(undefined, `WebGPU 初始化失败: ${String(error)}`, options.workerFactory);
    }
  }

  /** 调用时验证并快照输入；FIFO 串行调度。destroy 前已接收的请求完成，之后拒绝。 */
  compute(samples: readonly PressureSample[], queries: readonly PressurePosition[], options: PressureComputeOptions = {}): Promise<PressureResult> {
    if (this.closed) return Promise.reject(new Error('PressureExecutor 已 destroy'));
    let packed: ReturnType<typeof packPressureField>;
    try { packed = packPressureField(samples, queries); } catch (error) { return Promise.reject(error); }
    const queryCount = packed.params[1]!;
    const task = this.tail.then(async (): Promise<PressureResult> => {
      // packPressureField 已复制并量化输入；CPU 路径直接消费该快照，不再回构对象数组。
      // 浏览器优先在 Worker 中计算；Node 或 Worker 失败时退回主线程分块。
      const cpu = async (reason: string): Promise<PressureResult> => {
        let values: Float32Array;
        if (this.workerFactory || typeof Worker !== 'undefined') {
          try {
            values = await this.computeOnWorker(packed);
          } catch {
            values = await interpolatePackedPressureAsync(packed, options);
          }
        } else {
          values = await interpolatePackedPressureAsync(packed, options);
        }
        return { values, backend: 'cpu', fallbackReason: reason };
      };
      if (!this.device || this.failure) { this.release(); return cpu(this.failure ?? 'WebGPU 不可用'); }
      if (!queryCount) return { values: new Float32Array(), backend: 'webgpu' };
      const d = this.device;
      const limits = d.handle.limits;
      const bytes = Math.max(packed.samples.byteLength, packed.queries.byteLength, queryCount * 4);
      if (!(limits.maxBindGroups >= 1 && limits.maxComputeInvocationsPerWorkgroup >= 64 && limits.maxComputeWorkgroupSizeX >= 64 && limits.maxComputeWorkgroupsPerDimension >= Math.ceil(queryCount / 64) && limits.maxStorageBuffersPerShaderStage >= 3 && limits.maxUniformBuffersPerShaderStage >= 1 && limits.maxUniformBufferBindingSize >= 16 && limits.maxBindingsPerBindGroup >= 4 && limits.maxBufferSize >= bytes && limits.maxStorageBufferBindingSize >= bytes)) return cpu('设备 limits 不足');
      const resources: { destroy(): void }[] = [];
      const own = <T extends { destroy(): void }>(resource: T): T => { resources.push(resource); return resource; };
      const gpu = d.handle;
      gpu.pushErrorScope('out-of-memory');
      gpu.pushErrorScope('internal');
      gpu.pushErrorScope('validation');
      let values: Float32Array | undefined;
      let error: unknown;
      try {
        if (!this.pipeline) {
          this.shader = d.createShader({ id: 'pressure-idw', stage: 'compute', source: PRESSURE_IDW_WGSL });
          this.pipeline = d.createComputePipeline({ id: 'pressure-idw-pipeline', shader: this.shader, entryPoint: 'main', shaderLayout: { bindings: [
            { name: 'samples', group: 0, location: 0, type: 'read-only-storage' },
            { name: 'queries', group: 0, location: 1, type: 'read-only-storage' },
            { name: 'result', group: 0, location: 2, type: 'storage' },
            { name: 'params', group: 0, location: 3, type: 'uniform' },
          ] } });
        }
        const input = (id: string, data: Float32Array | Uint32Array, usage: number) => own(d.createBuffer({ id, data, usage }));
        const a = input('pressure-samples', packed.samples, Buffer.STORAGE | Buffer.COPY_DST);
        const b = input('pressure-queries', packed.queries, Buffer.STORAGE | Buffer.COPY_DST);
        const p = input('pressure-params', packed.params, Buffer.UNIFORM | Buffer.COPY_DST);
        const output = own(d.createBuffer({ id: 'pressure-result', byteLength: queryCount * 4, usage: Buffer.STORAGE | Buffer.COPY_SRC }));
        const staging = own(d.createBuffer({ id: 'pressure-readback', byteLength: output.byteLength, usage: Buffer.MAP_READ | Buffer.COPY_DST }));
        this.pipeline.setBindings({ samples: a, queries: b, result: output, params: p });
        const encoder = own(d.createCommandEncoder({ id: 'pressure-encoder' }));
        const pass = encoder.beginComputePass({ id: 'pressure-pass' });
        try { pass.setPipeline(this.pipeline); pass.dispatch(Math.ceil(queryCount / 64)); } finally { pass.end(); pass.destroy(); }
        encoder.copyBufferToBuffer({ sourceBuffer: output, destinationBuffer: staging, size: output.byteLength });
        const command = own(encoder.finish());
        d.submit(command);
        // 显式 staging 避免 luma readAsync 的隐式临时缓冲和异步错误回调。
        await staging.handle.mapAsync(1);
        try { values = new Float32Array(staging.handle.getMappedRange().slice(0)); } finally { staging.handle.unmap(); }
      } catch (caught) { error = caught; }
      finally {
        try {
          const errors = await Promise.all([gpu.popErrorScope(), gpu.popErrorScope(), gpu.popErrorScope()]);
          error ??= errors.find(Boolean);
        } catch (caught) { error ??= caught; }
        for (const resource of resources.reverse()) resource.destroy();
      }
      if (error || this.failure || d.isLost || !values || !values.every(Number.isFinite)) {
        this.failure ??= `WebGPU 计算失败: ${String(error ?? '无效结果或设备丢失')}`;
        this.release();
        return cpu(this.failure);
      }
      return { values, backend: 'webgpu' };
    });
    this.tail = task.catch(() => {});
    return task;
  }

  /** 转移 f32 快照进出 Worker；任何失败都向上抛出，由调用方回退主线程分块。 */
  private computeOnWorker(packed: ReturnType<typeof packPressureField>): Promise<Float32Array> {
    return new Promise<Float32Array>((resolve, reject) => {
      if (this.workerFailed) { reject(new Error('压力 Worker 已失败')); return; }
      let worker = this.worker;
      if (!worker) {
        try {
          worker = this.workerFactory?.() ?? new Worker(new URL('./pressure-worker.js', import.meta.url), { type: 'module' });
        } catch (error) {
          this.workerFailed = true;
          reject(error);
          return;
        }
        this.worker = worker;
      }
      const samples = packed.samples.slice();
      const queries = packed.queries.slice();
      const params = packed.params.slice();
      const cleanup = (): void => {
        worker?.removeEventListener('message', onMessage as EventListener);
        worker?.removeEventListener('error', onError as EventListener);
      };
      const onMessage = (event: MessageEvent<PressureWorkerResponse>): void => {
        cleanup();
        const data = event.data;
        if (data.error) { reject(new Error(data.error)); return; }
        if (!data.values) { reject(new Error('压力 Worker 未返回结果')); return; }
        resolve(new Float32Array(data.values));
      };
      const onError = (event: ErrorEvent): void => {
        cleanup();
        this.workerFailed = true;
        worker?.terminate();
        this.worker = undefined;
        reject(new Error(event.message || '压力 Worker 错误'));
      };
      worker.addEventListener('message', onMessage as EventListener);
      worker.addEventListener('error', onError as EventListener);
      try {
        const request: PressureWorkerRequest = {
          samples: samples.buffer as ArrayBuffer,
          queries: queries.buffer as ArrayBuffer,
          params: params.buffer as ArrayBuffer,
        };
        worker.postMessage(request, [samples.buffer, queries.buffer, params.buffer]);
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }

  /** 幂等；立即关闭入口，等待已接收计算后释放自有设备。 */
  async destroy(): Promise<void> {
    this.closed = true;
    await this.tail;
    this.worker?.terminate();
    this.worker = undefined;
    this.release();
  }

  private release(): void {
    this.pipeline?.destroy(); this.pipeline = undefined;
    this.shader?.destroy(); this.shader = undefined;
    if (this.device) {
      this.device.handle.removeEventListener('uncapturederror', this.onError);
      this.device.destroy(); this.device = undefined;
    }
  }
}
