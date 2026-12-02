import test from 'node:test';
import assert from 'node:assert/strict';
import { interpolatePackedPressure } from '../../packages/core/dist/index.js';
import { PressureExecutor } from '../../packages/viewport/dist/index.js';
const samples = [{ position: [0, 0, 0], pressure: 7 }];
const queries = [[0, 0, 0]];
// 只验证调度与生命周期；固定输出不是 GPU 数值验证。
function mock({ fail = false, limited = false, gate } = {}) {
  const events = [];
  let lost;
  const resource = (name, extra = {}) => ({ destroy() { events.push(`destroy:${name}`); }, ...extra });
  const device = {
    isLost: false,
    handle: {
      limits: { maxBindGroups: 4, maxComputeInvocationsPerWorkgroup: limited ? 0 : 256, maxComputeWorkgroupSizeX: 256, maxComputeWorkgroupsPerDimension: 65535, maxStorageBuffersPerShaderStage: 8, maxUniformBuffersPerShaderStage: 12, maxUniformBufferBindingSize: 65536, maxBindingsPerBindGroup: 1000, maxBufferSize: 1e8, maxStorageBufferBindingSize: 1e8 },
      lost: new Promise(resolve => { lost = resolve; }),
      addEventListener() {}, removeEventListener() {},
      pushErrorScope() {}, async popErrorScope() { return fail ? new Error('validation') : null; },
    },
    createShader: () => resource('shader'),
    createComputePipeline: () => resource('pipeline', { setBindings() {} }),
    createBuffer: props => resource(props.id, { byteLength: props.byteLength ?? props.data.byteLength, handle: {
      async mapAsync() { events.push('map'); await gate; },
      getMappedRange: () => new Float32Array([7]).buffer,
      unmap() { events.push('unmap'); },
    } }),
    createCommandEncoder: () => resource('encoder', {
      beginComputePass: () => resource('pass', { setPipeline() {}, dispatch(n) { events.push(`dispatch:${n}`); }, end() {} }),
      copyBufferToBuffer() {}, finish: () => resource('command'),
    }),
    submit() { events.push('submit'); },
    destroy() { events.push('destroy:device'); },
  };
  return { device, events, lose: () => lost({}) };
}
test('显式 CPU、初始化失败及输入验证', async () => {
  for (const options of [{ backend: 'cpu' }, { createDevice: async () => { throw Error('无 adapter'); } }]) {
    const executor = await PressureExecutor.create(options);
    const result = await executor.compute(samples, queries);
    assert.equal(result.backend, 'cpu'); assert.equal(result.values[0], 7); assert.ok(result.fallbackReason);
    await assert.rejects(executor.compute([], []), /样本/);
    await executor.destroy(); await executor.destroy();
    await assert.rejects(executor.compute(samples, queries), /destroy/);
  }
});
test('mock GPU 调度、空查询不分配、资源释放', async () => {
  const m = mock(); const executor = await PressureExecutor.create({ createDevice: async () => m.device });
  assert.equal((await executor.compute(samples, [])).values.length, 0); assert.deepEqual(m.events, []);
  assert.equal((await executor.compute(samples, queries)).backend, 'webgpu');
  assert.ok(m.events.includes('dispatch:1')); assert.ok(m.events.includes('unmap'));
  assert.equal(m.events.filter(x => x.startsWith('destroy:pressure-')).length, 5);
  await executor.destroy(); assert.equal(m.events.filter(x => x === 'destroy:device').length, 1);
});
test('并发 FIFO、输入快照、destroy 排空已接收请求', async () => {
  let resume; const gate = new Promise(r => { resume = r; }); const m = mock({ gate });
  const executor = await PressureExecutor.create({ createDevice: async () => m.device });
  const a = executor.compute(samples, queries); const b = executor.compute(samples, queries);
  const closing = executor.destroy();
  await assert.rejects(executor.compute(samples, queries), /destroy/);
  assert.ok(!m.events.includes('destroy:device')); resume(); await Promise.all([a, b, closing]);
  assert.equal(m.events.filter(x => x === 'submit').length, 2);
  assert.equal(m.events.at(-1), 'destroy:device');
});
test('limits 不足不调度；validation 错误永久回退', async () => {
  for (const options of [{ limited: true }, { fail: true }]) {
    const m = mock(options); const executor = await PressureExecutor.create({ createDevice: async () => m.device });
    assert.equal((await executor.compute(samples, queries)).backend, 'cpu');
    assert.equal((await executor.compute(samples, queries)).values[0], 7);
    assert.equal(m.events.filter(x => x === 'submit').length, options.limited ? 0 : 1);
    await executor.destroy();
  }
});
test('CPU 排队输入为调用时快照，验证失败不污染队列', async () => {
  const executor = await PressureExecutor.create({ backend: 'cpu' });
  const input = [{ position: [0, 0, 0], pressure: 19 }];
  const pending = executor.compute(input, queries);
  input[0].pressure = 999;
  assert.equal((await pending).values[0], 19);
  await assert.rejects(executor.compute([], []));
  assert.equal((await executor.compute(samples, queries)).values[0], 7);
  await executor.destroy();
});
test('map 拒绝时清理已创建资源并回退', async () => {
  const m = mock();
  const createBuffer = m.device.createBuffer;
  m.device.createBuffer = props => {
    const buffer = createBuffer(props);
    if (props.id === 'pressure-readback') buffer.handle.mapAsync = async () => { throw Error('map failed'); };
    return buffer;
  };
  const executor = await PressureExecutor.create({ createDevice: async () => m.device });
  assert.equal((await executor.compute(samples, queries)).backend, 'cpu');
  assert.equal(m.events.filter(x => x.startsWith('destroy:pressure-')).length, 5);
  await executor.destroy();
});
test('设备丢失后不提交 GPU 命令', async () => {
  const m = mock(); const executor = await PressureExecutor.create({ createDevice: async () => m.device });
  m.lose(); await Promise.resolve();
  assert.equal((await executor.compute(samples, queries)).backend, 'cpu');
  assert.ok(!m.events.includes('submit')); await executor.destroy();
});
test('CPU 回退按查询块让出事件循环，仍使用调用时快照', async () => {
  const executor = await PressureExecutor.create({ backend: 'cpu' });
  const input = [{ position: [0, 0, 0], pressure: 19 }];
  const points = Array.from({ length: 7 }, (_, i) => [i, 0, 0]);
  let yields = 0;
  const options = { chunkSize: 2, yieldEveryMs: 0, now: () => yields, yieldToEventLoop: async () => { yields++; await Promise.resolve(); } };
  const pending = executor.compute(input, points, options);
  input[0].pressure = 999;
  const result = await pending;
  assert.equal(result.backend, 'cpu');
  assert.equal(yields, Math.ceil(points.length / 2) - 1);
  assert.equal(result.values[0], 19);
  assert.ok([...result.values].every(Number.isFinite));
  await executor.destroy();
});

class FakeWorker {
  static created = [];
  listeners = new Map();
  terminated = false;
  requests = [];
  constructor() { FakeWorker.created.push(this); }
  addEventListener(type, fn) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(fn); this.listeners.set(type, set);
  }
  removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
  emit(type, event) { for (const fn of this.listeners.get(type) ?? []) fn(event); }
  postMessage(request, transfer) {
    this.requests.push({ request, transfer });
    const packed = {
      samples: new Float32Array(request.samples),
      queries: new Float32Array(request.queries),
      params: new Uint32Array(request.params),
    };
    const values = interpolatePackedPressure(packed);
    setTimeout(() => this.emit('message', { data: { values: values.buffer } }), 0);
  }
  terminate() { this.terminated = true; }
}

class FailingWorker extends FakeWorker {
  postMessage(request, transfer) {
    this.requests.push({ request, transfer });
    setTimeout(() => this.emit('message', { data: { error: 'worker broke' } }), 0);
  }
}

test('CPU 回退走 Worker 并转移 f32 快照，复用 Worker，destroy 终止', async () => {
  FakeWorker.created = [];
  const executor = await PressureExecutor.create({ backend: 'cpu', workerFactory: () => new FakeWorker() });
  const first = await executor.compute(samples, queries);
  const second = await executor.compute(samples, queries);
  assert.equal(first.backend, 'cpu');
  assert.equal(first.values[0], 7);
  assert.equal(second.values[0], 7);
  assert.equal(FakeWorker.created.length, 1, 'Worker 应复用');
  assert.equal(FakeWorker.created[0].requests.length, 2);
  assert.equal(FakeWorker.created[0].requests[0].transfer.length, 3, '三个 f32/u32 缓冲应转移而非复制');
  await executor.destroy();
  assert.equal(FakeWorker.created[0].terminated, true);
});

test('Worker 报错或创建失败时回退主线程分块', async () => {
  for (const factory of [() => new FailingWorker(), () => { throw Error('no worker'); }]) {
    const executor = await PressureExecutor.create({ backend: 'cpu', workerFactory: factory });
    const result = await executor.compute(samples, queries);
    assert.equal(result.backend, 'cpu');
    assert.equal(result.values[0], 7);
    await executor.destroy();
  }
});
