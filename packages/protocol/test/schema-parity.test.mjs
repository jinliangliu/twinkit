import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ASSEMBLY_CONSTRAINT_KEYS,
  ASSEMBLY_NODE_KEYS,
  ASSEMBLY_ROOT_KEYS,
  ASSEMBLY_TRANSFORM_KEYS,
  validateAssemblyDefinition,
} from '../dist/index.js';

/**
 * The schema is described as *authoritative* in `ARCHITECTURE.md` §6 and the
 * README, but nothing executes it: `validateAssemblyDefinition` is a hand-written
 * second implementation. These tests pin the two together at the only place they
 * can silently drift — the set of fields each one accepts — and prove the
 * validator is closed wherever the schema says `additionalProperties: false`.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const schema = JSON.parse(
  readFileSync(path.join(root, 'packages/protocol/schemas/assembly-definition.schema.json'), 'utf8'),
);
const defs = schema.$defs;

const node = (extra = {}) => ({
  id: 'n1',
  assetId: 'lib_a',
  transform: { position: [0, 0, 0], rotation: [0, 0, 0, 1] },
  ...extra,
});
const definition = (extra = {}) => ({ assemblyId: 'a', version: '1.0.0', nodes: [node()], ...extra });
const issues = (value) => validateAssemblyDefinition(value).issues.map((issue) => [issue.path, issue.code]);

test('the validator accepts exactly the fields the schema declares', () => {
  assert.deepEqual([...ASSEMBLY_ROOT_KEYS].sort(), Object.keys(schema.properties).sort());
  assert.deepEqual([...ASSEMBLY_NODE_KEYS].sort(), Object.keys(defs.node.properties).sort());
  assert.deepEqual([...ASSEMBLY_TRANSFORM_KEYS].sort(), Object.keys(defs.transform.properties).sort());
  assert.deepEqual([...ASSEMBLY_CONSTRAINT_KEYS].sort(), Object.keys(defs.constraint.properties).sort());
});

test('every closed object in the schema is closed in the validator too', () => {
  for (const [name, value] of [
    ['root', schema],
    ['node', defs.node],
    ['transform', defs.transform],
    ['constraint', defs.constraint],
  ]) {
    assert.equal(value.additionalProperties, false, `${name} must stay a closed object in the schema`);
  }

  assert.deepEqual(issues(definition({ bogus: 42 })), [['bogus', 'unknown-field']]);
  assert.deepEqual(
    issues(definition({ nodes: [node({ bogus: 1 })] })),
    [['nodes[0].bogus', 'unknown-field']],
  );
  assert.deepEqual(
    issues(definition({ nodes: [node({ transform: { position: [0, 0, 0], rotation: [0, 0, 0, 1], bogus: 1 } })] })),
    [['nodes[0].transform.bogus', 'unknown-field']],
  );
  assert.deepEqual(
    issues(definition({ nodes: [node({ constraints: [{ type: 'fixed', axis: [0, 1, 0], bogus: 1 }] })] })),
    [['nodes[0].constraints[0].bogus', 'unknown-field']],
  );
});

test('a motion clip is part of the contract in both places', () => {
  assert.ok(schema.properties.motion, 'the schema must describe motion; the runtime already accepts it');
  assert.deepEqual(schema.properties.motion, { $ref: '#/$defs/motion' });

  const motion = {
    id: 'clip',
    duration: 2,
    loop: 'once',
    tracks: [{ nodeId: 'n1', keys: [{ time: 0, value: 0 }, { time: 2, value: 90, ease: 'ease-in-out' }] }],
  };
  assert.deepEqual(validateAssemblyDefinition(definition({ motion })).issues, []);
  assert.deepEqual(
    issues(definition({ motion: { ...motion, bogus: 1 } })),
    [['motion.bogus', 'unknown-field']],
  );
});

test('a node may declare only one non-fixed constraint', () => {
  // `findJointConstraint` returns the first match, so a second one would be
  // silently ignored: the document would claim a joint the runtime never moves.
  const twoJoints = definition({
    nodes: [
      node({
        constraints: [
          { type: 'revolute', axis: [0, 1, 0], limits: [0, 90] },
          { type: 'prismatic', axis: [1, 0, 0], limits: [0, 1] },
        ],
      }),
    ],
  });
  assert.deepEqual(issues(twoJoints), [['nodes[0].constraints', 'multiple-active-constraints']]);

  // One fixed plus one moving constraint is fine: `fixed` drives nothing.
  const fixedAndMoving = definition({
    nodes: [
      node({
        constraints: [
          { type: 'fixed', axis: [0, 1, 0] },
          { type: 'revolute', axis: [0, 1, 0], limits: [0, 90] },
        ],
      }),
    ],
  });
  assert.deepEqual(validateAssemblyDefinition(fixedAndMoving).issues, []);
});
