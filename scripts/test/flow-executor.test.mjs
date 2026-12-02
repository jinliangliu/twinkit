import test from 'node:test';
import assert from 'node:assert/strict';
import { interpolatePackedFlow } from '../../packages/core/dist/index.js';
import { FlowExecutor } from '../../packages/viewport/dist/index.js';

const samples = [{ position: [0, 0, 0], velocity: [1, 2, 3] }];
const queries = [[0, 0, 0]];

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
      getMappedRange: () => new Float32Array([1, 2, 3, 0]).buffer,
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

test('显式 CPU、初始化失败与输入验证', async () => {
  for (const options of [{ backend: 'cpu' }, { createDevice: async () => { throw Error('无 adapter'); } }]) {
    const executor = await FlowExecutor.create(options);
    const result = await executor.compute(samples, queries);
    assert.equal(result.backend, 'cpu');
    assert.deepEqual([...result.values], [1, 2, 3, 0]);
    assert.ok(result.fallbackReason);
    await assert.rejects(executor.compute([], []), /样本/);
    await executor.destroy(); await executor.destroy();
    await assert.rejects(executor.compute(samples, queries), /destroy/);
  }
});

test('mock GPU 调度、空查询不分配、资源释放', async () => {
  const m = mock();
  const executor = await FlowExecutor.create({ createDevice: async () => m.device });
  assert.equal((await executor.compute(samples, [])).values.length, 0);
  assert.deepEqual(m.events, []);
  assert.equal((await executor.compute(samples, queries)).backend, 'webgpu');
  assert.ok(m.events.includes('dispatch:1'));
  assert.ok(m.events.includes('unmap'));
  assert.equal(m.events.filter(x => x.startsWith('destroy:flow-')).length, 5);
  await executor.destroy();
  assert.equal(m.events.filter(x => x === 'destroy:device').length, 1);
});

test('并发 FIFO、destroy 排空已接收请求', async () => {
  let resume; const gate = new Promise(r => { resume = r; });
  const m = mock({ gate });
  const executor = await FlowExecutor.create({ createDevice: async () => m.device });
  const a = executor.compute(samples, queries);
  const b = executor.compute(samples, queries);
  const closing = executor.destroy();
  await assert.rejects(executor.compute(samples, queries), /destroy/);
  assert.ok(!m.events.includes('destroy:device'));
  resume(); await Promise.all([a, b, closing]);
  assert.equal(m.events.filter(x => x === 'submit').length, 2);
  assert.equal(m.events.at(-1), 'destroy:device');
});

test('limits 不足与 validation 错误回退 CPU', async () => {
  for (const options of [{ limited: true }, { fail: true }]) {
    const m = mock(options);
    const executor = await FlowExecutor.create({ createDevice: async () => m.device });
    const result = await executor.compute(samples, queries);
    assert.equal(result.backend, 'cpu');
    assert.deepEqual([...result.values], [1, 2, 3, 0]);
    assert.equal(m.events.filter(x => x === 'submit').length, options.limited ? 0 : 1);
    await executor.destroy();
  }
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
    const values = interpolatePackedFlow(packed);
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

test('CPU 回退走 Worker、复用、destroy 终止', async () => {
  FakeWorker.created = [];
  const executor = await FlowExecutor.create({ backend: 'cpu', workerFactory: () => new FakeWorker() });
  const first = await executor.compute(samples, queries);
  const second = await executor.compute(samples, queries);
  assert.equal(first.backend, 'cpu');
  assert.deepEqual([...first.values], [1, 2, 3, 0]);
  assert.deepEqual([...second.values], [1, 2, 3, 0]);
  assert.equal(FakeWorker.created.length, 1);
  assert.equal(FakeWorker.created[0].requests[0].transfer.length, 3);
  await executor.destroy();
  assert.equal(FakeWorker.created[0].terminated, true);
});

test('Worker 失败回退主线程分块', async () => {
  for (const factory of [() => new FailingWorker(), () => { throw Error('no worker'); }]) {
    const executor = await FlowExecutor.create({ backend: 'cpu', workerFactory: factory });
    const result = await executor.compute(samples, queries);
    assert.deepEqual([...result.values], [1, 2, 3, 0]);
    await executor.destroy();
  }
});

test('网格与速度大小派生', async () => {
  const { flowGrid, flowSpeeds, pressureGrid } = await import('../../packages/viewport/dist/index.js');
  const box = { min: [0, 0, 0], max: [2, 4, 6] };
  assert.equal(flowGrid(box, 3, 0).length, 27);
  assert.equal(pressureGrid(box, 2, 0).length, 8);
  assert.deepEqual([...flowSpeeds(new Float32Array([3, 4, 0, 0]))], [5]);
});
