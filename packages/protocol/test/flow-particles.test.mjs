import assert from 'node:assert/strict';
import test from 'node:test';

import {
  FLOW_SERIES_HEADER_BYTES,
  FLOW_SERIES_MAGIC,
  flowPhaseAt,
  layoutParticles,
  meanSpeedAt,
  parseFlowNetwork,
  parseFlowSeries,
  pathArcLengths,
  pointAtArc,
} from '../dist/index.js';

/**
 * L2 particle layout is a pure function of absolute time. The phase must be
 * the integral of speed, so scrubbing back and forth lands particles on the
 * exact same spots — never an accumulator.
 */
const axis = [[0, 0, 0], [0, 0, 1], [0, 0, 2]];
const network = parseFlowNetwork({
  schema: 'twinkit.flow-network.v1',
  assemblyId: 'station_01',
  definitionVersion: '1.0.0',
  sampleOffsets: [0, 3],
  channels: [
    { name: 'p', kind: 'pressure', unit: 'Pa' },
    { name: 'vx', kind: 'velocity', unit: 'm/s', vector: { group: 'v', component: 'x' } },
    { name: 'vy', kind: 'velocity', unit: 'm/s', vector: { group: 'v', component: 'y' } },
    { name: 'vz', kind: 'velocity', unit: 'm/s', vector: { group: 'v', component: 'z' } },
  ],
  paths: [{ id: 'line', nodeIds: ['a', 'b', 'c'], axis, innerRadius: 0.05 }],
  devices: [],
});

function series(rows) {
  const frames = rows.length;
  const samples = 3;
  const channels = 4;
  const buffer = new ArrayBuffer(FLOW_SERIES_HEADER_BYTES + frames * 4 + frames * samples * channels * 4);
  const view = new DataView(buffer);
  for (let i = 0; i < 4; i += 1) view.setUint8(i, FLOW_SERIES_MAGIC.charCodeAt(i));
  view.setUint32(4, frames, true);
  view.setUint32(8, samples, true);
  view.setUint32(12, channels, true);
  let offset = FLOW_SERIES_HEADER_BYTES;
  rows.forEach((_, frame) => { view.setFloat32(offset, frame * 10, true); offset += 4; });
  for (const [p, vx, vy, vz] of rows) {
    for (let sample = 0; sample < samples; sample += 1) {
      for (const value of [p, vx, vy, vz]) {
        view.setFloat32(offset, value, true); offset += 4;
      }
    }
  }
  return parseFlowSeries(buffer, network);
}

// t=0: speed 1 m/s; t=10: speed 3 m/s -> linear 1 + 0.2 t.
const data = series([[10, 0, 0, 1], [20, 0, 0, 3]]);

test('arc lengths and point-at-arc follow the polyline', () => {
  assert.deepEqual(pathArcLengths(axis), [0, 1, 2]);
  assert.deepEqual(pointAtArc(axis, [0, 1, 2], 0.5), [0, 0, 0.5]);
  assert.deepEqual(pointAtArc(axis, [0, 1, 2], 1.5), [0, 0, 1.5]);
  assert.deepEqual(pointAtArc(axis, [0, 1, 2], 99), [0, 0, 2]);
});

test('mean speed is the sample average at time t', () => {
  assert.ok(Math.abs(meanSpeedAt(network, data, 0, 0) - 1) < 1e-6);
  assert.ok(Math.abs(meanSpeedAt(network, data, 0, 5) - 2) < 1e-6);
  assert.ok(Math.abs(meanSpeedAt(network, data, 0, 10) - 3) < 1e-6);
});

test('phase is the exact integral of piecewise-linear speed', () => {
  assert.equal(flowPhaseAt(network, data, 0, 0), 0);
  // ∫0..5 (1 + 0.2t) = 5 + 2.5 = 7.5
  assert.ok(Math.abs(flowPhaseAt(network, data, 0, 5) - 7.5) < 1e-5);
  // Full interval average 2 * 10 = 20
  assert.ok(Math.abs(flowPhaseAt(network, data, 0, 10) - 20) < 1e-5);
  // Clamped: never extrapolates past the last frame.
  assert.ok(Math.abs(flowPhaseAt(network, data, 0, 40) - 20) < 1e-5);
  // Before t0 is zero, never negative.
  assert.equal(flowPhaseAt(network, data, 0, -5), 0);
});

test('particles are evenly spaced on the axis and inside the pipe', () => {
  const particles = layoutParticles(network, data, 0, { spacing: 0.5 });
  assert.equal(particles.length, 4);
  assert.deepEqual(particles.map((particle) => particle.arc).map((v) => +v.toFixed(4)), [0, 0.5, 1, 1.5]);
  for (const particle of particles) {
    // All on the straight Z axis.
    assert.equal(particle.position[0], 0);
    assert.equal(particle.position[1], 0);
    assert.ok(particle.position[2] >= 0 && particle.position[2] <= 2);
    assert.ok(particle.arc >= 0 && particle.arc < 2);
  }
});

test('phase shifts particles without changing their count', () => {
  const before = layoutParticles(network, data, 0, { spacing: 0.5 }).map((p) => p.arc);
  const later = layoutParticles(network, data, 1, { spacing: 0.5 }).map((p) => p.arc);
  assert.equal(later.length, before.length);
  assert.ok(Math.abs(later[0] - before[0] - 0.1) < 1e-4, `expected 0.1 m shift, got ${later[0]}`);
});

test('time travel gives identical particles: phase is a pure function of t', () => {
  const first = layoutParticles(network, data, 3.7, { spacing: 0.5 });
  layoutParticles(network, data, 8.2, { spacing: 0.5 });
  layoutParticles(network, data, 0, { spacing: 0.5 });
  const again = layoutParticles(network, data, 3.7, { spacing: 0.5 });
  assert.deepEqual(again, first);
});

test('a network without velocity channels has no particles', () => {
  const scalarOnly = parseFlowNetwork({
    ...network,
    channels: [{ name: 'p', kind: 'pressure', unit: 'Pa' }],
  });
  assert.deepEqual(layoutParticles(scalarOnly, data, 0), []);
});

test('particle layout has no time-dependent accumulation and is cheap', () => {
  const start = performance.now();
  for (let i = 0; i < 500; i += 1) layoutParticles(network, data, i * 0.02, { spacing: 0.15 });
  const elapsed = performance.now() - start;
  // A loose upper bound: 500 layouts well under a frame.
  assert.ok(elapsed < 500, `500 layouts took ${elapsed.toFixed(2)} ms`);
});
