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

function asset(id, triangles = 0) {
  return catalogEntry({
    assetId: id, version: '1.0.0', units: 'm', rootId: 'root',
    source: { type: 'step', name: `${id}.step` },
    glb: { uri: `${id}.glb`, bytes: 10, sha256: 'a'.repeat(64) },
    nodes: [
      { id: 'root', name: 'root', meshIndex: null, triangles, transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] },
      { id: 'child', name: 'child', parentId: 'root', meshIndex: 0, triangles, transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] },
    ],
  });
}

/** A localStorage stub that records writes, so persistence can be counted. */
function recordingStorage() {
  const writes = [];
  return {
    writes,
    getItem: () => null,
    setItem: (key, value) => writes.push({ key, value }),
  };
}

function store(catalog = [asset('first')]) {
  const storage = recordingStorage();
  const s = new StudioStore(catalog, [], storage);
  // Land the constructor's own write, so each test starts from "nothing
  // pending" and cannot be confused by a previous test's timer.
  s.flush();
  return { store: s, storage };
}

test('preflight 对未变的草稿只算一次，编辑后重算', () => {
  const { store: s } = store();
  const first = s.preflight();
  assert.equal(s.preflight(), first, '同一份草稿返回同一个对象');
  assert.ok(first.stats.nodes >= 0);

  s.setMeta({ version: '0.2.0' });
  const after = s.preflight();
  assert.notEqual(after, first, '编辑后是新的结果');
  assert.equal(after.definition.version, '0.2.0');
  assert.equal(s.preflight(), after, '新 revision 上同样只算一次');
});

test('catalog 变了，preflight 也重算', () => {
  const { store: s } = store();
  s.createDocumentFromAssets(['first']);
  const before = s.preflight();
  assert.equal(before.unresolved.length, 0);

  s.setCatalog([asset('other')]);
  const after = s.preflight();
  assert.notEqual(after, before, '资产目录换了，解析结果必须重算');
  assert.equal(after.unresolved.length, before.definition.nodes.length);
});

test('持久化不在每次同步时写盘，flush 才落盘', () => {
  const { store: s, storage } = store();
  s.flush(); // constructor 那次写入已经落地
  const baseline = storage.writes.length;

  s.setMeta({ version: '0.3.0' });
  s.setMeta({ version: '0.4.0' });

  assert.equal(storage.writes.length, baseline, '两次编辑都不该立即写盘');

  s.flush();
  assert.equal(storage.writes.length, baseline + 1, 'flush 只写一次');
  const payload = JSON.parse(storage.writes.at(-1).value);
  assert.equal(payload.documents[0].draft.version, '0.4.0', '写进去的是最新状态');
});

test('没有待写内容时 flush 不产生写入', () => {
  const { store: s, storage } = store();
  s.flush();
  const after = storage.writes.length;
  s.flush();
  assert.equal(storage.writes.length, after);
});

test('待写内容会在间隔之后自动落盘', async () => {
  const { store: s, storage } = store();
  s.flush();
  const baseline = storage.writes.length;

  s.setMeta({ version: '0.5.0' });
  assert.equal(storage.writes.length, baseline, '同步路径不写盘');

  await new Promise((resolve) => setTimeout(resolve, 320));
  assert.equal(storage.writes.length, baseline + 1, '250ms 后自动写一次');
  assert.equal(JSON.parse(storage.writes.at(-1).value).documents[0].draft.version, '0.5.0');
});

test('脏标记跟着 revision 失效，切换文档后不会读到旧值', () => {
  const { store: s } = store();
  const id = s.state.activeId;
  assert.equal(s.state.dirty, false, '新建文档的 baseline 就是它自己');

  s.setMeta({ version: '0.6.0' });
  assert.equal(s.state.dirty, true);

  s.undo();
  assert.equal(s.state.draft.version, '0.1.0', 'undo 回到原版本');
  assert.equal(s.state.dirty, false, 'undo 之后 dirty 必须重新计算');
  assert.equal(s.state.documents.find((document) => document.id === id).dirty, false);
});
