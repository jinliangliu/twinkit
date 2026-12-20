import assert from 'node:assert/strict';
import test from 'node:test';

import {
  FLOW_SERIES_HEADER_BYTES,
  FLOW_SERIES_MAGIC,
  arrowRadialExtent,
  layoutFlowArrows,
  parseFlowNetwork,
  parseFlowSeries,
  speedRange,
  velocityChannels,
} from '../dist/index.js';

/**
 * L1 arrows are laid out by a pure function so the "arrow stays inside the
 * pipe" rule can be tested without a GPU or a browser.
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
  for (const frame of rows) {
    for (const [p, vx, vy, vz] of frame) {
      view.setFloat32(offset, p, true); offset += 4;
      view.setFloat32(offset, vx, true); offset += 4;
      view.setFloat32(offset, vy, true); offset += 4;
      view.setFloat32(offset, vz, true); offset += 4;
    }
  }
  return parseFlowSeries(buffer, network);
}

// sample 0: 2 m/s along the axis; sample 1: 3 m/s radial; sample 2: stopped.
const data = series([
  [[10, 0, 0, 2], [20, 3, 0, 0], [30, 0, 0, 0]],
  [[40, 0, 0, 4], [50, 4, 0, 0], [60, 0, 0, 0]],
]);

test('velocity channel indices are found and absent groups return undefined', () => {
  assert.deepEqual(velocityChannels(network), { x: 1, y: 2, z: 3 });
  const scalarOnly = parseFlowNetwork({
    ...network,
    channels: [{ name: 'p', kind: 'pressure', unit: 'Pa' }],
  });
  assert.equal(velocityChannels(scalarOnly), undefined);
  assert.deepEqual(layoutFlowArrows(scalarOnly, data, 0), []);
});

test('speed range spans all frames and samples', () => {
  assert.deepEqual(speedRange(network, data), [0, 4]);
});

test('zero-speed samples produce no arrow and directions are unit length', () => {
  const arrows = layoutFlowArrows(network, data, 0);
  assert.equal(arrows.length, 2);
  assert.deepEqual(arrows.map((arrow) => arrow.sampleIndex), [0, 1]);
  for (const arrow of arrows) {
    const length = Math.hypot(...arrow.direction);
    assert.ok(Math.abs(length - 1) < 1e-6, `direction length ${length}`);
    assert.ok(arrow.halfLength > 0);
  }
  assert.deepEqual(arrows[0].direction, [0, 0, 1]);
});

test('an arrow never pierces the pipe wall: halfLength * sin(theta) <= innerRadius', () => {
  const arrows = layoutFlowArrows(network, data, 0);
  const radial = arrows.find((arrow) => arrow.sampleIndex === 1);
  assert.ok(radial, 'radial arrow present');
  // Perpendicular velocity: sin(theta) = 1, so the half length is capped at r.
  assert.ok(radial.halfLength <= 0.05 + 1e-9, `halfLength ${radial.halfLength}`);
  assert.ok(Math.abs(radial.halfLength - 0.05) < 1e-9, 'radial arrow uses the full radius');

  for (const arrow of arrows) {
    const local = arrow.sampleIndex;
    assert.ok(arrowRadialExtent(arrow, axis, local) <= 0.05 + 1e-9);
  }
});

test('a parallel arrow may be longer than the radius and is still contained', () => {
  const arrows = layoutFlowArrows(network, data, 0);
  const parallel = arrows.find((arrow) => arrow.sampleIndex === 0);
  assert.ok(parallel.halfLength > 0.05, `parallel halfLength ${parallel.halfLength}`);
  assert.ok(arrowRadialExtent(parallel, axis, 0) < 1e-6);
});

test('radialFraction tightens the cap without touching the desired length', () => {
  const arrows = layoutFlowArrows(network, data, 0, { radialFraction: 0.5 });
  const radial = arrows.find((arrow) => arrow.sampleIndex === 1);
  assert.ok(Math.abs(radial.halfLength - 0.025) < 1e-9);
});

test('length and speed interpolate across frames', () => {
  const early = layoutFlowArrows(network, data, 0);
  const mid = layoutFlowArrows(network, data, 5);
  const late = layoutFlowArrows(network, data, 10);
  assert.ok(mid[0].speed > early[0].speed && late[0].speed > mid[0].speed);
  assert.ok(late[0].halfLength >= mid[0].halfLength);
});
