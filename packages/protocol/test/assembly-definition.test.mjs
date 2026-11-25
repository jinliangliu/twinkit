import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const readJson = (relativePath) =>
  JSON.parse(readFileSync(path.join(root, relativePath), 'utf8'));

const schema = readJson('packages/protocol/schemas/assembly-definition.schema.json');
const example = readJson('examples/valve-assembly/Assembly_Definition.json');

test('schema describes the assembly contract', () => {
  assert.deepEqual(schema.required, ['assemblyId', 'version', 'nodes']);
  assert.deepEqual(schema.$defs.constraint.properties.type.enum, ['fixed', 'revolute', 'prismatic']);
  assert.equal(schema.$defs.transform.properties.position.$ref, '#/$defs/vec3');
  assert.equal(schema.$defs.transform.properties.rotation.$ref, '#/$defs/quat');
  assert.match(schema.properties.version.pattern, /^\^\[0-9\]/);
});

test('reference assembly satisfies the declared field contract', () => {
  for (const key of schema.required) assert.ok(example[key], `missing ${key}`);
  assert.match(example.version, /^[0-9]+[.][0-9]+[.][0-9]+$/);

  const ids = new Set();
  for (const node of example.nodes) {
    for (const key of ['id', 'assetId', 'transform']) assert.ok(node[key], `node missing ${key}`);
    assert.equal(node.transform.position.length, 3);
    assert.equal(node.transform.rotation.length, 4);
    assert.ok(!ids.has(node.id), `duplicate node id: ${node.id}`);
    ids.add(node.id);

    for (const constraint of node.constraints ?? []) {
      assert.ok(schema.$defs.constraint.properties.type.enum.includes(constraint.type));
      assert.equal(constraint.axis.length, 3);
      if (constraint.limits) assert.equal(constraint.limits.length, 2);
      if (constraint.dataBinding) assert.ok(constraint.dataBinding.length > 0);
    }
  }
});
