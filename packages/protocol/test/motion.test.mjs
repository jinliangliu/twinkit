import assert from 'node:assert/strict';
import test from 'node:test';

import { validateAssemblyDefinition } from '../dist/index.js';

const base = (motion) => ({
  assemblyId: 'tyz_station_001',
  version: '1.0.0',
  nodes: [
    {
      id: 'valve_handwheel_01',
      assetId: 'lib_valve_demo_v1',
      transform: { position: [0, 0, 0], rotation: [0, 0, 0, 1] },
      constraints: [{ type: 'revolute', axis: [0, 1, 0], limits: [0, 90] }],
    },
  ],
  ...(motion === undefined ? {} : { motion }),
});

const clip = (overrides = {}) => ({
  id: 'motion_1',
  duration: 4,
  loop: 'loop',
  tracks: [
    {
      nodeId: 'valve_handwheel_01',
      keys: [
        { time: 0, value: 0 },
        { time: 2, value: 90, ease: 'ease-in-out' },
      ],
    },
  ],
  ...overrides,
});

const codes = (motion) => validateAssemblyDefinition(base(motion)).issues.map((issue) => issue.code);

test('a definition without motion stays valid', () => {
  assert.equal(validateAssemblyDefinition(base()).ok, true);
});

test('a well-formed clip validates', () => {
  const report = validateAssemblyDefinition(base(clip()));
  assert.deepEqual(report.issues, []);
});

test('duration must be positive', () => {
  assert.deepEqual(codes(clip({ duration: 0 })), ['invalid-duration']);
});

test('a track may only drive a node that exists', () => {
  const report = validateAssemblyDefinition(
    base(clip({ tracks: [{ nodeId: 'ghost', keys: [{ time: 0, value: 0 }] }] })),
  );
  assert.equal(report.ok, false);
  assert.equal(report.issues[0].code, 'unknown-node');
  assert.match(report.issues[0].message, /ghost/);
});

test('two tracks for one node are ambiguous', () => {
  const keys = [{ time: 0, value: 0 }];
  assert.ok(codes(clip({ tracks: [{ nodeId: 'valve_handwheel_01', keys }, { nodeId: 'valve_handwheel_01', keys }] }))
    .includes('duplicate-motion-node'));
});

test('keys must be strictly ordered and inside the clip', () => {
  assert.ok(codes(clip({ tracks: [{ nodeId: 'valve_handwheel_01', keys: [{ time: 1, value: 0 }, { time: 1, value: 5 }] }] }))
    .includes('unordered-key'));
  assert.ok(codes(clip({ tracks: [{ nodeId: 'valve_handwheel_01', keys: [{ time: 9, value: 0 }] }] }))
    .includes('time-outside-clip'));
});

test('a track needs at least one key and a numeric value', () => {
  assert.ok(codes(clip({ tracks: [{ nodeId: 'valve_handwheel_01', keys: [] }] })).includes('empty-keys'));
  assert.ok(codes(clip({ tracks: [{ nodeId: 'valve_handwheel_01', keys: [{ time: 0, value: 'open' }] }] }))
    .includes('invalid-value'));
});

test('loop and easing are enumerations', () => {
  assert.ok(codes(clip({ loop: 'forever' })).includes('invalid-loop'));
  assert.ok(codes(clip({ tracks: [{ nodeId: 'valve_handwheel_01', keys: [{ time: 0, value: 0, ease: 'bounce' }] }] }))
    .includes('invalid-easing'));
});

test('an empty clip is structurally valid; the preflight is what calls it useless', () => {
  assert.equal(validateAssemblyDefinition(base(clip({ tracks: [] }))).ok, true);
});
