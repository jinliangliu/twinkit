import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const glb = readFileSync(path.join(root, 'examples/joint-animation/valve.glb'));

function readGlbJson(buffer) {
  assert.equal(buffer.toString('ascii', 0, 4), 'glTF');
  const chunkLength = buffer.readUInt32LE(12);
  const chunkType = buffer.toString('ascii', 16, 20);
  assert.equal(chunkType, 'JSON');
  return JSON.parse(buffer.toString('utf8', 20, 20 + chunkLength));
}

test('demo GLB exposes the node names used by the assembly definition', () => {
  const json = readGlbJson(glb);
  const names = json.nodes.map((node) => node.name);
  for (const expected of [
    'valve_body_01',
    'valve_stem_01',
    'valve_handwheel_01',
    'pressure_sensor_01',
  ]) {
    assert.ok(names.includes(expected), `missing node ${expected}`);
  }
});
