import test from 'node:test';
import assert from 'node:assert/strict';
import { validateAssemblyDefinition } from '../dist/index.js';
test('inspection groups validate membership, roots and unique ids', () => {
  const node = (id, parentId) => ({ id, assetId: 'asset', ...(parentId ? { parentId } : {}), transform: { position: [0,0,0], rotation: [0,0,0,1] } });
  const value = { assemblyId: 'groups', version: '1.0.0', nodes: [node('root'), node('a','root'), node('b','root'), node('other')] };
  const valid = [{ id: 'group', nodeIds: ['root','a','b'] }];
  assert.equal(validateAssemblyDefinition({ ...value, viewGroups: valid }).ok, true);
  for (const groups of [[{ id: 'g', nodeIds: ['absent'] }], [{ id: 'g', nodeIds: ['a','other'] }], [{ id: 'g', nodeIds: ['a','a'] }], [...valid,...valid], [{ id: 'g', nodeIds: [] }]]) {
    assert.equal(validateAssemblyDefinition({ ...value, viewGroups: groups }).ok, false);
  }
});
const base = () => ({ assemblyId: 'views-test', version: '1.1.0', nodes: [] });
test('legacy definitions remain valid and unmodified', () => {
  const value = base(), bytes = JSON.stringify(value);
  assert.equal(validateAssemblyDefinition(value).ok, true);
  assert.equal(JSON.stringify(value), bytes);
});
test('missing target is a presentation empty state, not a document error', () => {
  const value = { ...base(), views: [{ id: 'pump', target: 'future-pump', camera: { yaw: 20, pitch: 30, framing: 1.16 } }] };
  assert.equal(validateAssemblyDefinition(value).ok, true);
});
for (const [name, views] of [
  ['invalid projection', [{ id: 'x', target: 'a', camera: { projection: 'panorama' } }]],
  ['not an array', {}], ['duplicate ids', [{ id: 'x', target: 'a' }, { id: 'x', target: 'b' }]],
  ['missing target', [{ id: 'x' }]], ['invalid pitch', [{ id: 'x', target: 'a', camera: { pitch: 90 } }]],
  ['invalid framing', [{ id: 'x', target: 'a', camera: { framing: 0 } }]],
  ['nonfinite yaw', [{ id: 'x', target: 'a', camera: { yaw: Infinity } }]],
  ['unknown field', [{ id: 'x', target: 'a', visible: true }]],
  ['unknown direction', [{ id: 'x', target: 'a', camera: { view: 'sideways' } }]],
]) test(`reject ${name}`, () => assert.equal(validateAssemblyDefinition({ ...base(), views }).ok, false));
