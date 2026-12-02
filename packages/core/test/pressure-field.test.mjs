import assert from 'node:assert/strict';
import test from 'node:test';
import { PressureField, interpolatePressure, interpolatePressureAsync, interpolatePackedPressure, packPressureField, PRESSURE_IDW_WGSL } from '@twinkit/core';
const sample = (x, pressure) => ({ position: [x, 0, 0], pressure });

test('精确位置、中点、负压力与常量场', () => {
  assert.deepEqual([...interpolatePressure([sample(0, -10), sample(2, 30)], [[0, 0, 0], [1, 0, 0], [2, 0, 0]])], [-10, 10, 30]);
  assert.deepEqual([...interpolatePressure([sample(0, 7)], [[100, 1, -5]])], [7]);
  assert.ok(Math.abs(interpolatePressure([sample(0, 0), sample(3, 100)], [[1, 0, 0]])[0] - 20) < 1e-5);
});
test('重复位置去重，冲突拒绝，f32 量化冲突拒绝', () => {
  assert.equal(interpolatePressure([sample(0, 10), sample(0, 10), sample(2, 30)], [[1, 0, 0]])[0], 20);
  assert.throws(() => interpolatePressure([sample(0, 1), sample(0, 2)], []), /冲突/);
  assert.throws(() => interpolatePressure([sample(1, 1), sample(1 + 1e-9, 2)], []), /冲突/);
});
test('边界校验在分配与计算之前执行', () => {
  assert.throws(() => interpolatePressure([], []), /样本/);
  for (const value of [NaN, Infinity, -Infinity, 1e30]) {
    assert.throws(() => interpolatePressure([sample(value, 1)], []), /范围/);
    assert.throws(() => interpolatePressure([sample(0, value)], []), /范围/);
  }
  assert.throws(() => interpolatePressure([sample(0, 1)], [[0, 0]]), /三维/);
  assert.throws(() => interpolatePressure(Array(4097).fill(sample(0, 1)), []), /上限/);
  assert.throws(() => interpolatePressure([sample(0, 1)], Array(65537).fill([0, 0, 0])), /上限/);
  assert.deepEqual([...interpolatePressure([sample(0, 1)], [])], []);
});
test('三维距离与极近位置保持有限', () => {
  assert.equal(interpolatePressure([{ position: [0, 2, 0], pressure: 20 }, sample(0, 0)], [[0, 1, 0]])[0], 10);
  assert.ok(Number.isFinite(interpolatePressure([sample(0, 5), sample(1, 10)], [[1e-20, 0, 0]])[0]));
});
test('GPU 打包为 16 字节 stride，参数为四个 u32', () => {
  const packed = packPressureField([sample(2, 10)], [[1, 2, 3]]);
  assert.deepEqual([...packed.samples], [2, 0, 0, 10]);
  assert.deepEqual([...packed.queries], [1, 2, 3, 0]);
  assert.deepEqual([...packed.params], [1, 1, 0, 0]);
  assert.match(PRESSURE_IDW_WGSL, /@workgroup_size\(64\)/);
  for (let binding = 0; binding < 4; binding++) assert.ok(PRESSURE_IDW_WGSL.includes(`@binding(${binding})`));
});
test('CPU 回退显式标记，destroy 幂等且禁止后续计算', async () => {
  const field = new PressureField();
  assert.equal(field.backend, 'cpu');
  assert.deepEqual([...await field.compute([sample(0, 3)], [[0, 0, 0]])], [3]);
  field.destroy(); field.destroy();
  await assert.rejects(field.compute([sample(0, 3)], []), /destroy/);
});
test('打包区间与同步基准逐位一致，非法区间被拒绝', () => {
  const samples = Array.from({ length: 9 }, (_, i) => ({ position: [i % 4, (i * 3) % 5, i * 0.125], pressure: -20 + i * 13 }));
  const queries = Array.from({ length: 37 }, (_, i) => [i % 4, (i * 7) % 11, (i % 3) * 0.25]);
  const packed = packPressureField(samples, queries);
  const expected = interpolatePressure(samples, queries);
  const values = new Float32Array(queries.length);
  for (let start = 0; start < queries.length; start += 6) interpolatePackedPressure(packed, start, Math.min(start + 6, queries.length), values);
  assert.deepEqual([...values], [...expected]);
  assert.throws(() => interpolatePackedPressure(packed, -1, 1), /区间/);
  assert.throws(() => interpolatePackedPressure(packed, 2, queries.length, new Float32Array(3)), /缓冲/);
});
test('异步 CPU 分块逐位一致，并在每个片段后让出事件循环', async () => {
  const samples = Array.from({ length: 11 }, (_, i) => ({ position: [i, (i % 3) * 0.5, -i * 0.25], pressure: 3 - i * 7 }));
  const queries = Array.from({ length: 139 }, (_, i) => i === 0 ? samples[0].position : [i % 11, (i * 5) % 13, i * 0.03125]);
  const expected = interpolatePressure(samples, queries);
  let yields = 0;
  const clock = () => yields;
  const yieldToEventLoop = async () => { yields++; await Promise.resolve(); };
  const actual = await interpolatePressureAsync(samples, queries, { chunkSize: 7, yieldEveryMs: 0, now: clock, yieldToEventLoop });
  assert.deepEqual([...actual], [...expected]);
  assert.equal(yields, Math.ceil(queries.length / 7) - 1);
  const field = new PressureField();
  const pending = field.compute(samples, queries, { chunkSize: 7, yieldEveryMs: 0, now: clock, yieldToEventLoop });
  field.destroy();
  assert.deepEqual([...(await pending)], [...expected]);
});
