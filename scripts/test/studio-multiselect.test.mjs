import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

const packageUrl = (name) => new URL(`../../packages/${name.replace('@twinkit/', '')}/dist/index.js`, import.meta.url).href;
const source = await readFile(new URL('../../apps/studio/src/store.ts', import.meta.url), 'utf8');
let code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
for (const name of ['@twinkit/authoring', '@twinkit/core', '@twinkit/protocol']) {
  code = code.replaceAll(`from '${name}'`, `from '${packageUrl(name)}'`);
}
const { StudioStore } = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
const { catalogEntry } = await import(packageUrl('@twinkit/authoring'));

function asset(id) {
  return catalogEntry({
    assetId: id, version: '1.0.0', units: 'm', rootId: 'root',
    source: { type: 'step', name: `${id}.step` },
    glb: { uri: `${id}.glb`, bytes: 10, sha256: 'a'.repeat(64) },
    nodes: [
      { id: 'root', name: 'same-root', meshIndex: null, transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] },
      { id: 'child', name: 'same-child', parentId: 'root', meshIndex: 0, transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 1] },
    ],
  });
}

function store() {
  globalThis.localStorage = { getItem: () => null, setItem: () => {} };
  return new StudioStore([asset('first'), asset('second')]);
}

test('multi-asset document keeps trees, deduplicates assets and preserves prior document', () => {
  const s = store();
  const oldId = s.state.activeId;
  const oldDraft = structuredClone(s.state.draft);
  s.createDocumentFromAssets(['first', 'second', 'first']);
  assert.equal(s.state.documents.length, 2);
  assert.equal(s.state.draft.nodes.length, 4);
  assert.equal(new Set(s.state.draft.nodes.map(n => n.id)).size, 4);
  for (const id of ['first', 'second']) {
    const nodes = s.state.draft.nodes.filter(n => n.assetId === id);
    const root = nodes.find(n => !n.parentId);
    assert.ok(root);
    assert.equal(nodes.find(n => n.parentId)?.parentId, root.id);
  }
  const firstName = s.state.draft.assemblyId;
  s.createDocumentFromAssets(['first']);
  assert.notEqual(s.state.draft.assemblyId, firstName);
  s.activate(oldId);
  assert.deepEqual(s.state.draft, oldDraft);
});

test('unordered hierarchy is imported parent-first and broken hierarchy is atomic', () => {
  const s = store();
  s.state.catalog[0].manifest.nodes.reverse();
  s.createDocumentFromAssets(['first']);
  const root = s.state.draft.nodes.find(n => !n.parentId);
  assert.equal(s.state.draft.nodes.find(n => n.parentId).parentId, root.id);
  const before = structuredClone(s.state);
  s.state.catalog[1].manifest.nodes[1].parentId = 'missing';
  assert.throws(() => s.createDocumentFromAssets(['first', 'second']), /Invalid asset hierarchy/);
  assert.equal(s.state.activeId, before.activeId);
  assert.deepEqual(s.state.draft, before.draft);
  assert.deepEqual(s.state.documents, before.documents);
});

test('invalid and empty selections never create a partial document', () => {
  const s = store();
  const before = structuredClone(s.state);
  assert.throws(() => s.createDocumentFromAssets([]), /Select at least/);
  assert.throws(() => s.createDocumentFromAssets(['first', 'missing']), /no longer available/);
  assert.deepEqual(s.state, before);
});
