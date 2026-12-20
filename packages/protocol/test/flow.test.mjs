import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  FLOW_CHANNEL_KEYS,
  FLOW_DEVICE_KEYS,
  FLOW_PATH_KEYS,
  FLOW_ROOT_KEYS,
  FLOW_SERIES_HEADER_BYTES,
  FLOW_SERIES_MAGIC,
  FLOW_VECTOR_KEYS,
  isFlowNetwork,
  parseFlowNetwork,
  parseFlowNetworkForDocument,
  parseFlowSeries,
  readFlowSeriesHeader,
  validateFlowNetwork,
} from '../dist/index.js';

/**
 * P0 of docs/guide/flow-replay-plan.md: the flow overlay is a read-only
 * sidecar, never part of Assembly_Definition.json. These tests pin the six
 * load-time rejections and the closed schema, DOM-free (no renderer, no GPU).
 * Error thresholds remain to be frozen against a real export; this suite only
 * fixes structure and semantics.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const schema = JSON.parse(readFileSync(path.join(root, 'packages/protocol/schemas/flow-network.schema.json'), 'utf8'));

const nodeIds = new Set(['pipe_in', 'pipe_out', 'meter_1', 'valve_1']);
const options = { definitionNodeIds: nodeIds, definitionVersion: '2.1.0' };

const network = (extra = {}) => ({
  schema: 'twinkit.flow-network.v1',
  assemblyId: 'station_01',
  definitionVersion: '2.1.0',
  sampleOffsets: [0, 3, 6],
  channels: [
    { name: 'p', kind: 'pressure', unit: 'Pa' },
    { name: 'vx', kind: 'velocity', unit: 'm/s', vector: { group: 'v', component: 'x' } },
    { name: 'vy', kind: 'velocity', unit: 'm/s', vector: { group: 'v', component: 'y' } },
    { name: 'vz', kind: 'velocity', unit: 'm/s', vector: { group: 'v', component: 'z' } },
  ],
  paths: [
    {
      id: 'line_a', nodeIds: ['pipe_in', 'pipe_out'],
      axis: [[0, 0, 0], [1, 0, 0], [2, 0, 0]], innerRadius: 0.05,
    },
    {
      id: 'line_b', nodeIds: ['valve_1', 'meter_1'],
      axis: [[2, 0, 0], [3, 0, 0], [4, 0, 0]], innerRadius: 0.04,
    },
  ],
  devices: [{ id: 'm1', nodeId: 'meter_1', kind: 'meter', channel: 'p', unit: 'Pa' }],
  ...extra,
});

const codes = (report) => report.issues.map((issue) => issue.code);

/** Build a valid binary stream: header + frameCount times + all channel values. */
function seriesBytes({ frames = 2, samples = 6, channels = 4, times = [0, 1], values } = {}) {
  const buffer = new ArrayBuffer(FLOW_SERIES_HEADER_BYTES + frames * 4 + frames * samples * channels * 4);
  const view = new DataView(buffer);
  for (let i = 0; i < 4; i += 1) view.setUint8(i, FLOW_SERIES_MAGIC.charCodeAt(i));
  view.setUint32(4, frames, true);
  view.setUint32(8, samples, true);
  view.setUint32(12, channels, true);
  let offset = FLOW_SERIES_HEADER_BYTES;
  for (const time of times) { view.setFloat32(offset, time, true); offset += 4; }
  if (values) {
    for (const value of values) { view.setFloat32(offset, value, true); offset += 4; }
  }
  return buffer;
}

test('a valid overlay and series round-trip without issues', () => {
  assert.deepEqual(validateFlowNetwork(network(), options).issues, []);
  assert.equal(isFlowNetwork(network(), options), true);
  assert.deepEqual(parseFlowNetwork(network(), options), network());

  const bytes = seriesBytes({ values: new Array(2 * 6 * 4).fill(1) });
  const series = parseFlowSeries(bytes, parseFlowNetwork(network(), options));
  assert.deepEqual(series.header, {
    magic: 'TKF1', frameCount: 2, sampleCount: 6, channelCount: 4,
  });
  assert.deepEqual(Array.from(series.times), [0, 1]);
  assert.equal(series.values.length, 48);
  assert.equal(readFlowSeriesHeader(bytes).magic, 'TKF1');
});

test('load-time rejections: version, node, radius, finite, monotonic, channel', () => {
  // 1. version mismatch
  assert.ok(codes(validateFlowNetwork(network(), options)).length === 0);
  assert.deepEqual(codes(validateFlowNetwork(network({ definitionVersion: '9.9.9' }), options)), ['version-mismatch']);

  // 2. an unknown node id in the referenced definition
  assert.deepEqual(
    codes(validateFlowNetwork(network({ paths: [{
      id: 'line_a', nodeIds: ['pipe_in', 'ghost'],
      axis: [[0, 0, 0], [1, 0, 0], [2, 0, 0]], innerRadius: 0.05,
    }, network().paths[1]] }), options)),
    ['unknown-node'],
  );

  // 3. missing or non-positive radius
  assert.deepEqual(
    codes(validateFlowNetwork(network({ paths: [
      { ...network().paths[0], innerRadius: 0 }, network().paths[1],
    ] }), options)),
    ['invalid-radius'],
  );

  // 4. non-finite axis coordinate
  assert.deepEqual(
    codes(validateFlowNetwork(network({ paths: [{
      ...network().paths[0], axis: [[0, 0, 0], [1, Number.POSITIVE_INFINITY, 0], [2, 0, 0]],
    }, network().paths[1]] }), options)),
    ['invalid-axis'],
  );

  // 5. non-monotonic frame times
  assert.throws(
    () => parseFlowSeries(seriesBytes({ times: [1, 0] }), parseFlowNetwork(network(), options)),
    /strictly increase/,
  );

  // 6. channel declared in the binary but not in the network
  assert.throws(
    () => parseFlowSeries(seriesBytes({ channels: 5 }), parseFlowNetwork(network(), options)),
    /network declares 4/,
  );
});

test('velocity group needs exactly three contiguous ordered columns', () => {
  const broken = network();
  broken.channels = [
    broken.channels[0],
    { name: 'vx', kind: 'velocity', unit: 'm/s', vector: { group: 'v', component: 'x' } },
    { name: 'vz', kind: 'velocity', unit: 'm/s', vector: { group: 'v', component: 'z' } },
    { name: 'vy', kind: 'velocity', unit: 'm/s', vector: { group: 'v', component: 'y' } },
  ];
  assert.ok(codes(validateFlowNetwork(broken, options)).includes('invalid-velocity-group'));

  const scalarDevice = network();
  scalarDevice.devices = [{ id: 'm1', nodeId: 'meter_1', kind: 'meter', channel: 'vx' }];
  assert.deepEqual(codes(validateFlowNetwork(scalarDevice, options)), ['non-scalar-channel']);
});

test('sample offsets must be a prefix-sum over the concatenated axes', () => {
  // [0,3,5] ends short of the 6 axis samples; [0,4,6] gives path 0 a span
  // of 4 although its axis has 3 points. Both must be rejected.
  assert.ok(codes(validateFlowNetwork(network({ sampleOffsets: [0, 3, 5] }), options)).includes('offset-mismatch'));
  assert.ok(codes(validateFlowNetwork(network({ sampleOffsets: [0, 4, 6] }), options)).includes('offset-mismatch'));
  assert.deepEqual(validateFlowNetwork(network(), options).issues, []);
});

test('multiple velocity groups and unknown channels are rejected', () => {
  const twoGroups = network();
  const extra = { name: 'w', kind: 'velocity', unit: 'm/s', vector: { group: 'w', component: 'x' } };
  twoGroups.channels = [...twoGroups.channels.slice(0, 3), extra];
  assert.ok(codes(validateFlowNetwork(twoGroups, options)).some((code) =>
    code === 'multiple-velocity-groups' || code === 'invalid-velocity-group'));

  const unknownChannel = network();
  unknownChannel.devices = [{ id: 'm1', nodeId: 'meter_1', kind: 'meter', channel: 'not_declared' }];
  assert.deepEqual(codes(validateFlowNetwork(unknownChannel, options)), ['unknown-channel']);
});

test('binary sample count and non-monotonic offsets are rejected', () => {
  // Header says 7 samples; network axes sum to 6.
  assert.throws(
    () => parseFlowSeries(seriesBytes({ samples: 7 }), parseFlowNetwork(network(), options)),
    /sampleCount|samples/,
  );
  assert.ok(codes(validateFlowNetwork(network({ sampleOffsets: [0, 3, 2] }), options))
    .includes('non-monotonic-offsets'));
});

test('a zero-frame series is rejected before any draw can index it', () => {
  assert.throws(
    () => parseFlowSeries(seriesBytes({ frames: 0, times: [] }), parseFlowNetwork(network(), options)),
    /at least one frame/,
  );
});

test('the binary header rejects bad magic and non-finite values', () => {
  const badMagic = seriesBytes();
  new Uint8Array(badMagic)[0] = 'X'.charCodeAt(0);
  assert.throws(() => parseFlowSeries(badMagic, parseFlowNetwork(network(), options)), /Expected magic/);
  assert.throws(
    () => parseFlowSeries(seriesBytes({ values: [Number.NaN, ...new Array(47).fill(1)] }), parseFlowNetwork(network(), options)),
    /must be finite/,
  );
  assert.equal(readFlowSeriesHeader(new ArrayBuffer(8)), undefined);
});

test('a rejected overlay never becomes a usable network', () => {
  const bad = network({ definitionVersion: '9.9.9' });
  assert.equal(isFlowNetwork(bad, options), false);
  assert.throws(() => parseFlowNetwork(bad, options), /Re-export the overlay/);
});

test('the production loader makes version and node checks mandatory', () => {
  const doc = { version: '2.1.0', nodeIds };
  assert.deepEqual(parseFlowNetworkForDocument(network(), doc), network());

  // Structural parse alone cannot check binding; the document loader can.
  assert.deepEqual(parseFlowNetwork(network({ definitionVersion: '9.9.9' })).definitionVersion, '9.9.9');
  assert.throws(() => parseFlowNetworkForDocument(network({ definitionVersion: '9.9.9' }), doc), /Re-export the overlay/);
  assert.throws(
    () => parseFlowNetworkForDocument(network({ paths: [{
      id: 'line_a', nodeIds: ['pipe_in', 'ghost'],
      axis: [[0, 0, 0], [1, 0, 0], [2, 0, 0]], innerRadius: 0.05,
    }, network().paths[1]] }), doc),
    /is not in the referenced definition/,
  );
});

test('the validator accepts exactly the fields the schema declares', () => {
  assert.deepEqual([...FLOW_ROOT_KEYS].sort(), Object.keys(schema.properties).sort());
  assert.deepEqual([...FLOW_PATH_KEYS].sort(), Object.keys(schema.properties.paths.items.properties).sort());
  assert.deepEqual([...FLOW_DEVICE_KEYS].sort(), Object.keys(schema.properties.devices.items.properties).sort());
  assert.deepEqual([...FLOW_CHANNEL_KEYS].sort(), Object.keys(schema.properties.channels.items.properties).sort());
  assert.deepEqual([...FLOW_VECTOR_KEYS].sort(), Object.keys(schema.properties.channels.items.properties.vector.properties).sort());
});

test('every closed object in the schema is closed in the validator too', () => {
  for (const [name, value] of [
    ['root', schema],
    ['path', schema.properties.paths.items],
    ['device', schema.properties.devices.items],
    ['channel', schema.properties.channels.items],
    ['vector', schema.properties.channels.items.properties.vector],
  ]) {
    assert.equal(value.additionalProperties, false, `${name} must stay a closed object in the schema`);
  }
  assert.deepEqual(codes(validateFlowNetwork(network({ bogus: 1 }), options)), ['unknown-field']);
  // Keep both paths so the offsets stay valid; only the injected field is wrong.
  assert.deepEqual(
    codes(validateFlowNetwork(network({ paths: [
      { ...network().paths[0], bogus: 1 }, network().paths[1],
    ] }), options)),
    ['unknown-field'],
  );
});
