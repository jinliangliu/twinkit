import { Buffer, type ComputePipeline, type Shader } from '@luma.gl/core';
import { webgpuAdapter, type WebGPUDevice } from '@luma.gl/webgpu';
import { FLOW_IDW_WGSL, interpolatePackedFlowAsync, packFlowField, type FieldChunkOptions, type FlowPosition, type FlowSample } from '@twinkit/core';

import type { FlowWorkerRequest, FlowWorkerResponse } from './flow-worker.js';

export interface FlowResult {
  /** vec4 per query: vx, vy, vz, 0. */
  values: Float32Array;
  backend: 'cpu' | 'webgpu';
  fallbackReason?: string;
}

export type FlowComputeOptions = FieldChunkOptions;
export type FlowWorkerFactory = () => Worker;

/** Own device and Worker; never shares an error scope with the renderer. */
export class FlowExecutor {
  private tail: Promise<unknown> = Promise.resolve();
  private closed = false;
  private failure?: string;
  private shader?: Shader;
  private pipeline?: ComputePipeline;
  private worker?: Worker;
  private workerFailed = false;
  private readonly onError = () => { this.failure = 'WebGPU 未捕获错误'; };

  private constructor(private device?: WebGPUDevice, reason?: string, private readonly workerFactory?: FlowWorkerFactory) {
    this.failure = reason;
    if (device) {
      device.handle.addEventListener('uncapturederror', this.onError);
      void device.handle.lost.then(() => { this.failure = 'WebGPU 设备丢失'; });
    }
  }

  static async create(options: { backend?: 'auto' | 'cpu'; createDevice?: () => Promise<WebGPUDevice>; workerFactory?: FlowWorkerFactory } = {}): Promise<FlowExecutor> {
    if (options.backend === 'cpu') return new FlowExecutor(undefined, '显式 CPU 模式', options.workerFactory);
    try {
      const device = await (options.createDevice?.() ?? webgpuAdapter.create({ id: 'flow-compute', featureLevel: 'core', optionalFeatures: [] }));
      return new FlowExecutor(device, undefined, options.workerFactory);
    } catch (error) {
      return new FlowExecutor(undefined, `WebGPU 初始化失败: ${String(error)}`, options.workerFactory);
    }
  }

  /** Validate and snapshot inputs on call; FIFO scheduling. */
  compute(samples: readonly FlowSample[], queries: readonly FlowPosition[], options: FlowComputeOptions = {}): Promise<FlowResult> {
    if (this.closed) return Promise.reject(new Error('FlowExecutor 已 destroy'));
    let packed: ReturnType<typeof packFlowField>;
    try { packed = packFlowField(samples, queries); } catch (error) { return Promise.reject(error); }
    const queryCount = packed.params[1]!;
    const task = this.tail.then(async (): Promise<FlowResult> => {
      const cpu = async (reason: string): Promise<FlowResult> => {
        let values: Float32Array;
        if (this.workerFactory || typeof Worker !== 'undefined') {
          try { values = await this.computeOnWorker(packed); }
          catch { values = await interpolatePackedFlowAsync(packed, options); }
        } else {
          values = await interpolatePackedFlowAsync(packed, options);
        }
        return { values, backend: 'cpu', fallbackReason: reason };
      };
      if (!this.device || this.failure) { this.release(); return cpu(this.failure ?? 'WebGPU 不可用'); }
      if (!queryCount) return { values: new Float32Array(), backend: 'webgpu' };
      const d = this.device;
      const limits = d.handle.limits;
      const bytes = Math.max(packed.samples.byteLength, packed.queries.byteLength, queryCount * 16);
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
          this.shader = d.createShader({ id: 'flow-idw', stage: 'compute', source: FLOW_IDW_WGSL });
          this.pipeline = d.createComputePipeline({ id: 'flow-idw-pipeline', shader: this.shader, entryPoint: 'main', shaderLayout: { bindings: [
            { name: 'samples', group: 0, location: 0, type: 'read-only-storage' },
            { name: 'queries', group: 0, location: 1, type: 'read-only-storage' },
            { name: 'result', group: 0, location: 2, type: 'storage' },
            { name: 'params', group: 0, location: 3, type: 'uniform' },
          ] } });
        }
        const input = (id: string, data: Float32Array | Uint32Array, usage: number) => own(d.createBuffer({ id, data, usage }));
        const a = input('flow-samples', packed.samples, Buffer.STORAGE | Buffer.COPY_DST);
        const b = input('flow-queries', packed.queries, Buffer.STORAGE | Buffer.COPY_DST);
        const p = input('flow-params', packed.params, Buffer.UNIFORM | Buffer.COPY_DST);
        const output = own(d.createBuffer({ id: 'flow-result', byteLength: queryCount * 16, usage: Buffer.STORAGE | Buffer.COPY_SRC }));
        const staging = own(d.createBuffer({ id: 'flow-readback', byteLength: output.byteLength, usage: Buffer.MAP_READ | Buffer.COPY_DST }));
        this.pipeline.setBindings({ samples: a, queries: b, result: output, params: p });
        const encoder = own(d.createCommandEncoder({ id: 'flow-encoder' }));
        const pass = encoder.beginComputePass({ id: 'flow-pass' });
        try { pass.setPipeline(this.pipeline); pass.dispatch(Math.ceil(queryCount / 64)); } finally { pass.end(); pass.destroy(); }
        encoder.copyBufferToBuffer({ sourceBuffer: output, destinationBuffer: staging, size: output.byteLength });
        const command = own(encoder.finish());
        d.submit(command);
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

  private computeOnWorker(packed: ReturnType<typeof packFlowField>): Promise<Float32Array> {
    return new Promise<Float32Array>((resolve, reject) => {
      if (this.workerFailed) { reject(new Error('流速 Worker 已失败')); return; }
      let worker = this.worker;
      if (!worker) {
        try {
          worker = this.workerFactory?.() ?? new Worker(new URL('./flow-worker.js', import.meta.url), { type: 'module' });
        } catch (error) { this.workerFailed = true; reject(error); return; }
        this.worker = worker;
      }
      const samples = packed.samples.slice();
      const queries = packed.queries.slice();
      const params = packed.params.slice();
      const cleanup = (): void => {
        worker?.removeEventListener('message', onMessage as EventListener);
        worker?.removeEventListener('error', onError as EventListener);
      };
      const onMessage = (event: MessageEvent<FlowWorkerResponse>): void => {
        cleanup();
        const data = event.data;
        if (data.error) { reject(new Error(data.error)); return; }
        if (!data.values) { reject(new Error('流速 Worker 未返回结果')); return; }
        resolve(new Float32Array(data.values));
      };
      const onError = (event: ErrorEvent): void => {
        cleanup();
        this.workerFailed = true;
        worker?.terminate();
        this.worker = undefined;
        reject(new Error(event.message || '流速 Worker 错误'));
      };
      worker.addEventListener('message', onMessage as EventListener);
      worker.addEventListener('error', onError as EventListener);
      try {
        const request: FlowWorkerRequest = {
          samples: samples.buffer as ArrayBuffer,
          queries: queries.buffer as ArrayBuffer,
          params: params.buffer as ArrayBuffer,
        };
        worker.postMessage(request, [samples.buffer, queries.buffer, params.buffer]);
      } catch (error) { cleanup(); reject(error); }
    });
  }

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
