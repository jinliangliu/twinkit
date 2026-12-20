import assert from 'node:assert/strict';
import test from 'node:test';

import {
  channelRange,
  deviceReading,
  deviceSampleIndex,
  FLOW_SERIES_HEADER_BYTES,
  FLOW_SERIES_MAGIC,
  frameIndexAt,
  parseFlowNetwork,
  parseFlowSeries,
  sampleRow,
  sampleValue,
} from '../dist/index.js';

/**
 * P1's correctness kernel: replay sampling is a pure function of (series, t).
 * No DOM, no renderer, no wall clock — so time travel is exactly reversible.
 */
const network = parseFlowNetwork({
  schema: 'twinkit.flow-network.v1',
  assemblyId: 'station_01',
  definitionVersion: '1.0.0',
  sampleOffsets: [0, 3],
  channels: [
    { name: 'p', kind: 'pressure', unit: 'Pa' },
    { name: 't', kind: 'temperature', unit: 'C' },
  ],
  paths: [{
    id: 'line_a', nodeIds: ['p_in', 'valve', 'p_out'],
    axis: [[0, 0, 0], [1, 0, 0], [2, 0, 0]], innerRadius: 0.05,
  }],
  devices: [
    { id: 'm1', nodeId: 'p_in', kind: 'meter', channel: 'p' },
    { id: 'v1', nodeId: 'valve', kind: 'regulator', channel: 't', unit: '°C' },
  ],
});

/** Two frames: pressure [0,10,20] -> [100,110,120]; temp [1,2,3] -> [4,5,6]. */
function series() {
  const frames = 2;
  const samples = 3;
  const channels = 2;
  const buffer = new ArrayBuffer(FLOW_SERIES_HEADER_BYTES + frames * 4 + frames * samples * channels * 4);
  const view = new DataView(buffer);
  for (let i = 0; i < 4; i += 1) view.setUint8(i, FLOW_SERIES_MAGIC.charCodeAt(i));
  view.setUint32(4, frames, true);
  view.setUint32(8, samples, true);
  view.setUint32(12, channels, true);
  let offset = FLOW_SERIES_HEADER_BYTES;
  for (const time of [10, 20]) { view.setFloat32(offset, time, true); offset += 4; }
  for (const value of [0, 1, 10, 2, 20, 3, 100, 4, 110, 5, 120, 6]) {
    view.setFloat32(offset, value, true);
    offset += 4;
  }
  return parseFlowSeries(buffer, network);
}

test('frame lookup clamps outside the range and finds exact frames', () => {
  const times = series().times;
  assert.deepEqual(frameIndexAt(times, 0), { left: 0, right: 0, mix: 0 });
  assert.deepEqual(frameIndexAt(times, 10), { left: 0, right: 0, mix: 0 });
  assert.deepEqual(frameIndexAt(times, 20), { left: 1, right: 1, mix: 0 });
  assert.deepEqual(frameIndexAt(times, 30), { left: 1, right: 1, mix: 0 });
  const mid = frameIndexAt(times, 15);
  assert.equal(mid.left, 0);
  assert.equal(mid.right, 1);
  assert.ok(Math.abs(mid.mix - 0.5) < 1e-6);
});

test('sampling is a linear interpolation of the same float columns', () => {
  const s = series();
  assert.equal(sampleValue(s, 0, 0, 10), 0);
  assert.equal(sampleValue(s, 0, 0, 20), 100);
  assert.ok(Math.abs(sampleValue(s, 0, 0, 15) - 50) < 1e-3);
  assert.deepEqual(sampleRow(s, 2, 10).map((v) => Math.round(v)), [20, 3]);
  // At t0+1 the pressure is 10 per second; no extrapolation past tN.
  assert.equal(sampleValue(s, 0, 1, 99), 110);
});

test('replay is time-travel invariant: same t gives bitwise equal values', () => {
  const s = series();
  const forward = sampleRow(s, 1, 17.5);
  sampleRow(s, 2, 10);
  sampleRow(s, 0, 20);
  const backward = sampleRow(s, 1, 17.5);
  assert.deepEqual(forward, backward);
});

test('device readings bind scalar channels at the node-aligned axis sample', () => {
  const s = series();
  const m1 = network.devices[0];
  const v1 = network.devices[1];
  assert.equal(deviceSampleIndex(network, m1), 0);
  assert.equal(deviceSampleIndex(network, v1), 1);
  assert.deepEqual(deviceReading(network, s, m1, 10), { channel: 'p', unit: 'Pa', value: 0 });
  assert.deepEqual(deviceReading(network, s, v1, 20), { channel: 't', unit: '°C', value: 5 });
});

test('channel range is stable and finite for the colour scale', () => {
  const s = series();
  assert.deepEqual(channelRange(s, 0), [0, 120]);
  assert.deepEqual(channelRange(s, 1), [1, 6]);
});

test('device readings resolve across multiple paths via sample offsets', () => {
  const two = parseFlowNetwork({
    ...network,
    sampleOffsets: [0, 3, 5],
    paths: [
      { id: 'line_a', nodeIds: ['p_in', 'valve', 'p_out'], axis: [[0, 0, 0], [1, 0, 0], [2, 0, 0]], innerRadius: 0.05 },
      { id: 'line_b', nodeIds: ['meter_2'], axis: [[3, 0, 0], [4, 0, 0]], innerRadius: 0.04 },
    ],
    devices: [{ id: 'm2', nodeId: 'meter_2', kind: 'meter', channel: 'p' }],
  });
  // The device sits in the second path, so its sample index starts at offset 3.
  assert.equal(deviceSampleIndex(two, two.devices[0]), 3);
});

test('malformed time input is rejected rather than producing NaN', () => {
  const s = series();
  assert.throws(() => frameIndexAt(s.times, Number.NaN), /finite/);
  assert.throws(() => frameIndexAt(new Float32Array(), 0), /no frames/);
});
