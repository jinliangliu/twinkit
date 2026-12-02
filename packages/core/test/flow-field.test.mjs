import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FlowField,
  FLOW_FIELD_LIMITS,
  FLOW_IDW_WGSL,
  interpolateFlow,
  interpolateFlowAsync,
  interpolatePackedFlow,
  packFlowField,
} from '@twinkit/core';

const sample = (x, vx, vy = 0, vz = 0) => ({ position: [x, 0, 0], velocity: [vx, vy, vz] });

test('精确命中返回样本速度，输出为 vec4 stride', () => {
  const values = interpolateFlow([sample(0, 3, -1, 0.5)], [[0, 0, 0]]);
  assert.equal(values.length, 4);
  assert.deepEqual([...values], [3, -1, 0.5, 0]);
});

test('中点插值为速度分量的 IDW 均值', () => {
  const values = interpolateFlow([sample(0, 0, 2), sample(2, 4, -2)], [[1, 0, 0]]);
  assert.deepEqual([...values.slice(0, 3)], [2, 0, 0]);
});

test('打包布局为每样本两个 vec4，查询为 vec4', () => {
  const packed = packFlowField([sample(1, 2, 3, 4)], [[1, 1, 1]]);
  assert.equal(packed.samples.length, 8);
  assert.deepEqual([...packed.samples], [1, 0, 0, 0, 2, 3, 4, 0]);
  assert.deepEqual([...packed.queries], [1, 1, 1, 0]);
  assert.deepEqual([...packed.params], [1, 1, 0, 0]);
  assert.equal(FLOW_FIELD_LIMITS.samples, 4096);
});

test('重复位置冲突与边界校验在分配之前', () => {
  assert.throws(() => packFlowField([sample(0, 1), sample(0, 2)], []), /冲突/);
  assert.throws(() => packFlowField([], [[0, 0, 0]]), /至少/);
  assert.throws(() => interpolatePackedFlow(packFlowField([sample(0, 1)], [[0, 0, 0]]), -1, 1), /区间/);
  assert.throws(() => packFlowField([sample(0, Number.NaN)], []), /有限/);
});

test('异步分块与同步插值逐位一致', async () => {
  const samples = Array.from({ length: 9 }, (_, i) => sample(i, i - 4, (i % 3) * 0.5, -i * 0.125));
  const queries = Array.from({ length: 71 }, (_, i) => [i % 5, (i * 7) % 13, i * 0.03125]);
  const expected = interpolateFlow(samples, queries);
  let yields = 0;
  const actual = await interpolateFlowAsync(samples, queries, {
    chunkSize: 7,
    yieldEveryMs: 0,
    now: () => yields,
    yieldToEventLoop: async () => { yields++; await Promise.resolve(); },
  });
  assert.deepEqual([...actual], [...expected]);
  assert.equal(yields, Math.ceil(queries.length / 7) - 1);
});

test('CPU 生命周期与 WGSL 输出为 vec4 速度', async () => {
  const field = new FlowField();
  assert.equal(field.backend, 'cpu');
  assert.deepEqual([...(await field.compute([sample(0, 5)], [[0, 0, 0]]))], [5, 0, 0, 0]);
  field.destroy();
  await assert.rejects(field.compute([sample(0, 5)], []), /destroy/);
  assert.match(FLOW_IDW_WGSL, /array<vec4<f32>>/);
  assert.match(FLOW_IDW_WGSL, /vec4<f32>\(numerator \/ denominator, 0\.0\)/);
});
