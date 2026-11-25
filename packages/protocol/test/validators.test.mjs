import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  isControlRequestPayload,
  isTelemetryPayload,
  parseAssemblyDefinition,
} from '../dist/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const example = JSON.parse(
  readFileSync(path.resolve(here, '../../../examples/valve-assembly/Assembly_Definition.json'), 'utf8'),
);

const clone = (value) => JSON.parse(JSON.stringify(value));

test('parseAssemblyDefinition accepts a conforming definition', () => {
  const parsed = parseAssemblyDefinition(clone(example));
  assert.equal(parsed.assemblyId, example.assemblyId);
  assert.equal(parsed.nodes.length, example.nodes.length);
});

test('parseAssemblyDefinition rejects dirty runtime input', () => {
  const badVersion = clone(example);
  badVersion.version = 'v1';
  assert.throws(() => parseAssemblyDefinition(badVersion), TypeError);

  const badQuat = clone(example);
  badQuat.nodes[0].transform.rotation = [0, 0, 1];
  assert.throws(() => parseAssemblyDefinition(badQuat), TypeError);

  const duplicateIds = clone(example);
  duplicateIds.nodes[1].id = duplicateIds.nodes[0].id;
  assert.throws(() => parseAssemblyDefinition(duplicateIds), TypeError);

  const badAxis = clone(example);
  badAxis.nodes[1].constraints[0].axis = [0, 1];
  assert.throws(() => parseAssemblyDefinition(badAxis), TypeError);
});

test('socket payload guards enforce the control boundary', () => {
  assert.equal(isTelemetryPayload({ type: 'telemetry', signal: 'PLC.valve_01_status', value: 12.5, ts: 1 }), true);
  assert.equal(isTelemetryPayload({ type: 'telemetry', signal: 'PLC.valve_01_status', value: '12.5', ts: 1 }), false);

  const command = { type: 'control.request', nodeId: 'valve_handwheel_01', command: 'setAngle', value: 45, nonce: 'abc' };
  assert.equal(isControlRequestPayload(command), true);
  assert.equal(isControlRequestPayload({ ...command, nonce: '' }), false);
});
