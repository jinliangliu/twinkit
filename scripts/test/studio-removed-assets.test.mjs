import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

async function moduleUrl(path, imports = {}) {
  const source = await readFile(new URL(path, import.meta.url), 'utf8');
  let code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
  for (const [name, url] of Object.entries(imports)) code = code.replaceAll(`from '${name}'`, `from '${url}'`);
  return `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
}
const storageUrl = await moduleUrl('../../apps/studio/src/removed-assets.ts');
const { REMOVED_ASSETS_KEY, readRemovedAssets, writeRemovedAssets } = await import(storageUrl);

function memoryStorage(raw = null) {
  return {
    raw, failRead: false, failWrite: false,
    getItem(key) { assert.equal(key, REMOVED_ASSETS_KEY); if (this.failRead) throw Error('blocked'); return this.raw; },
    setItem(key, value) { assert.equal(key, REMOVED_ASSETS_KEY); if (this.failWrite) throw Error('quota'); this.raw = value; },
  };
}

test('存储使用指定版本键，缺省不移除 demo 或任何资产', () => {
  assert.equal(REMOVED_ASSETS_KEY, 'twinkit.studio.removedAssets.v1');
  assert.deepEqual([...readRemovedAssets(memoryStorage())], []);
});

test('读取去重但保留过期 ID，恢复全部可清空过期 ID', () => {
  const storage = memoryStorage('["demo","stale","demo"]');
  assert.deepEqual([...readRemovedAssets(storage)], ['demo', 'stale']);
  writeRemovedAssets(new Set(['demo', 'stale']), storage);
  assert.deepEqual([...readRemovedAssets(storage)], ['demo', 'stale']);
  writeRemovedAssets(new Set(), storage);
  assert.deepEqual([...readRemovedAssets(storage)], []);
});

test('损坏 JSON、错误结构、空 ID 均拒绝而不覆盖保存值', () => {
  for (const raw of ['{', 'null', '{}', '"asset"', '[1]', '[null]', '["a",false]', '[""]', '["  "]']) {
    const storage = memoryStorage(raw);
    assert.throws(() => readRemovedAssets(storage));
    assert.equal(storage.raw, raw);
  }
});

test('读取、写入、访问 localStorage 的异常向调用方传播', () => {
  const storage = memoryStorage('["first"]');
  storage.failRead = true;
  assert.throws(() => readRemovedAssets(storage), /blocked/);
  storage.failWrite = true;
  assert.throws(() => writeRemovedAssets(new Set(['second']), storage), /quota/);
  assert.equal(storage.raw, '["first"]');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw Error('denied'); } });
  assert.throws(() => readRemovedAssets(), /denied/);
  assert.throws(() => writeRemovedAssets(new Set()), /denied/);
  delete globalThis.localStorage;
});

// 仅模拟本视图用到的 DOM；交互执行真实视图、DOM 工厂与公共确认组件，不启动 GPU。
class TestElement extends EventTarget {
  constructor(tag = '') { super(); this.tagName = tag; this.children = []; this.attrs = {}; this.dataset = {}; this.style = {}; this.hidden = false; this.disabled = false; this.text = ''; }
  append(...nodes) { for (let node of nodes) { if (!(node instanceof TestElement)) { const text = new TestElement(); text.text = String(node); node = text; } node.parentElement = this; this.children.push(node); } }
  get firstChild() { return this.children[0]; }
  removeChild(node) { this.children.splice(this.children.indexOf(node), 1); node.parentElement = undefined; }
  remove() { this.parentElement?.removeChild(this); }
  set textContent(text) { for (const child of this.children) child.parentElement = undefined; this.children = []; this.text = text; }
  get textContent() { return this.text + this.children.map(child => child.textContent).join(''); }
  set className(value) { this.attrs.class = value; }
  get className() { return this.attrs.class ?? ''; }
  get classList() { return { add: name => this.classList.toggle(name, true), toggle: (name, on) => { const names = new Set(this.className.split(' ').filter(Boolean)); if (on) names.add(name); else names.delete(name); this.className = [...names].join(' '); } }; }
  setAttribute(key, value) { this.attrs[key] = value; if (key.startsWith('data-')) this.dataset[key.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = value; }
  getAttribute(key) { return this.attrs[key] ?? null; }
  matches(selector) { return selector.startsWith('.') ? this.className.split(' ').includes(selector.slice(1)) : this.tagName === selector; }
  querySelectorAll(selector) { return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]); }
  closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector); }
  contains(node) { return this === node || this.children.some(child => child.contains(node)); }
  get isConnected() { return document.body.contains(this); }
  focus() { document.activeElement = this; }
  click() {
    if (this.disabled) return;
    this.focus();
    this.dispatchEvent(new Event('click'));
    if (this.tagName === 'button' && this.getAttribute('type') === 'submit') {
      const form = this.closest('form');
      if (form?.getAttribute('method') === 'dialog') this.closest('dialog')?.close(this.getAttribute('value') ?? '');
    }
  }
  // Minimal native-dialog contract for this DOM double. Actual modality,
  // keyboard containment and focus return are covered by real Edge QA.
  showModal() {
    assert.equal(this.tagName, 'dialog');
    this.open = true;
    this.returnValue = '';
    this.invoker = document.activeElement;
    this.querySelectorAll('button').find(button => button.getAttribute('autofocus') !== null)?.focus();
  }
  close(value = '') {
    if (!this.open) return;
    this.open = false;
    this.returnValue = value;
    if (this.invoker?.isConnected) this.invoker.focus();
    this.dispatchEvent(new Event('close'));
  }
  getBoundingClientRect() { return { top: 0, bottom: 20, right: 300, width: 268, height: 150 }; }
  // The collapse rail's icon is built with `createElementNS`; the double only
  // needs to survive that, so every namespace returns the same stub element.
  createElementNS(_namespace, tag) { return new TestElement(tag); }
}
class TestInput extends TestElement { constructor() { super('input'); this.value = ''; } }
const domUrl = await moduleUrl('../../apps/studio/src/ui/dom.ts');
const confirmUrl = await moduleUrl('../../apps/studio/src/ui/confirm.ts', { './dom': domUrl });
const previewUrl = `data:text/javascript;base64,${Buffer.from('export class PartPreviewCard { hide() {} destroy() {} }').toString('base64')}`;
const authoringUrl = new URL('../../packages/authoring/dist/index.js', import.meta.url).href;
const collapseUrl = await moduleUrl('../../apps/studio/src/ui/panel-collapse.ts');
const viewUrl = await moduleUrl('../../apps/studio/src/views/asset-library.ts', {
  '@twinkit/authoring': authoringUrl,
  '../removed-assets': storageUrl,
  '../ui/confirm': confirmUrl,
  '../ui/dom': domUrl,
  '../ui/part-preview': previewUrl,
  '../ui/panel-collapse': collapseUrl,
});
const { mountAssetLibrary } = await import(viewUrl);

function fixture(raw = null, ids = ['first', 'second']) {
  globalThis.Node = globalThis.Element = TestElement;
  globalThis.HTMLInputElement = TestInput;
  globalThis.document = { body: new TestElement('body'), createElement: tag => tag === 'input' ? new TestInput() : new TestElement(tag), createElementNS: (_ns, tag) => new TestElement(tag), createTextNode: text => { const node = new TestElement(); node.text = text; return node; } };
  globalThis.window = Object.assign(new EventTarget(), { innerWidth: 1000, innerHeight: 800 });
  const storage = memoryStorage(raw);
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
  const catalog = ids.map(assetId => ({ assetId, displayName: `Asset ${assetId}`, version: '1', units: 'm', triangleCount: 1, glb: { bytes: 10 }, parts: [], manifest: { rootId: 'root', nodes: [], source: { type: 'step', name: `${assetId}.step` } } }));
  const state = { catalog, draft: { nodes: [{ assetId: 'first', id: 'placed' }] }, catalogIssues: [] };
  const before = structuredClone(state);
  let listener;
  const toasts = [];
  const root = new TestElement('main'); document.body.append(root);
  const store = { state, subscribe(fn) { listener = fn; return () => { listener = undefined; }; } };
  const unmount = mountAssetLibrary(root, { store, toast: text => toasts.push(text) });
  const all = selector => root.querySelectorAll(selector);
  const one = selector => all(selector)[0];
  const confirm = () => document.body.querySelectorAll('.confirm-actions')[0].children[1].click();
  const remove = () => one('.asset-remove').click();
  const sync = () => { const event = new Event('storage'); Object.assign(event, { key: REMOVED_ASSETS_KEY, storageArea: storage }); window.dispatchEvent(event); };
  return { root, state, before, storage, toasts, all, one, confirm, remove, sync, unmount, notify: () => listener?.() };
}

test('Remove 是独立原生按钮且名称可区分；Cancel 默认焦点、取消无副作用', () => {
  const f = fixture();
  const remove = f.one('.asset-remove');
  assert.equal(remove.tagName, 'button');
  assert.equal(remove.getAttribute('type'), 'button');
  assert.equal(remove.textContent, 'Remove');
  assert.match(remove.getAttribute('aria-label'), /Asset first.*first/);
  assert.equal(remove.parentElement, f.one('.asset-card').parentElement);
  assert.ok(!f.one('.asset-card').contains(remove));
  f.remove();
  assert.equal(document.activeElement.textContent, 'Cancel');
  const dialog = document.body.querySelectorAll('.confirm-popover')[0];
  assert.match(dialog.textContent, /this browser on this device only/);
  assert.match(dialog.textContent, /Files and existing assemblies stay unchanged/);
  assert.match(dialog.textContent, /Restore removed/);
  document.activeElement.click();
  assert.equal(document.activeElement, remove);
  assert.equal(f.storage.raw, null);
  assert.deepEqual(f.state, f.before);
  f.unmount();
});

test('成功移除清理勾选、详情回落、重置零件过滤、聚焦下一行，catalog 与装配不变', () => {
  const f = fixture();
  const check = f.one('.asset-check'); check.checked = true; check.dispatchEvent(new Event('change'));
  const partsFilter = f.all('input').find(input => input.getAttribute('aria-label') === 'Filter parts by name or occurrence id');
  partsFilter.value = 'old-query'; partsFilter.dispatchEvent(new Event('input'));
  f.remove(); f.confirm();
  assert.equal(f.storage.raw, '["first"]');
  assert.equal(f.all('.asset-card').length, 1);
  assert.equal(f.one('.badge-accent').textContent, '1');
  assert.equal(f.one('.asset-selection-count').textContent, '0 selected');
  assert.equal(f.one('.asset-details').querySelectorAll('h2')[0].textContent, 'Asset second');
  assert.equal(f.all('input').find(input => input.getAttribute('aria-label') === 'Filter parts by name or occurrence id').value, '');
  assert.equal(document.activeElement, f.one('.asset-card'));
  assert.deepEqual(f.state, f.before);
  f.unmount();
});

test('写入失败不移除、不恢复、不显示成功，焦点和勾选保持', () => {
  const f = fixture();
  const check = f.one('.asset-check'); check.checked = true; check.dispatchEvent(new Event('change'));
  f.storage.failWrite = true;
  const remove = f.one('.asset-remove'); f.remove(); f.confirm();
  assert.equal(f.all('.asset-card').length, 2);
  assert.equal(f.one('.asset-check').checked, true);
  assert.equal(document.activeElement, remove);
  assert.equal(f.one('.asset-storage-error').hidden, false);
  assert.equal(f.toasts.length, 0);
  f.storage.failWrite = false; f.remove(); f.confirm();
  f.storage.failWrite = true; f.one('.asset-restore').click();
  assert.equal(f.all('.asset-card').length, 1);
  assert.equal(f.storage.raw, '["first"]');
  assert.equal(f.toasts.length, 1);
  f.unmount();
});

test('持久隐藏和过期 ID 保留，Restore removed 常驻于列表外且恢复全部后聚焦搜索', () => {
  const f = fixture('["first","stale"]');
  assert.equal(f.all('.asset-card').length, 1);
  assert.equal(f.one('.asset-restore').textContent, 'Restore removed (2)');
  const search = f.one('input'); search.value = 'no-match'; search.dispatchEvent(new Event('input'));
  assert.match(f.one('.asset-list').textContent, /No assets match/);
  assert.equal(f.one('.asset-restore').hidden, false);
  f.one('.asset-restore').click();
  assert.equal(f.storage.raw, '[]');
  assert.equal(f.one('.asset-restore').hidden, true);
  assert.equal(document.activeElement, search);
  search.value = ''; search.dispatchEvent(new Event('input'));
  assert.equal(f.all('.asset-card').length, 2);
  assert.deepEqual(f.state, f.before);
  f.unmount();
});

test('重新挂载读取持久移除，catalog 替换仍不显示已隐藏项并关闭确认', () => {
  const first = fixture(); first.remove(); first.confirm();
  const saved = first.storage.raw; first.unmount();
  const f = fixture(saved);
  assert.equal(f.all('.asset-card').length, 1);
  assert.equal(f.one('.asset-card').dataset.assetId, 'second');
  f.remove();
  f.state.catalog = [...f.state.catalog]; f.notify();
  assert.equal(document.body.querySelectorAll('.confirm-popover').length, 0);
  assert.equal(document.activeElement, f.one('input'));
  assert.equal(f.one('.asset-card').dataset.assetId, 'second');
  assert.equal(f.one('.asset-details').querySelectorAll('h2')[0].textContent, 'Asset second');
  assert.deepEqual(f.state.draft, f.before.draft);
  f.unmount();
});

test('全部移除与无 catalog 空态区分，末行移除聚焦搜索', () => {
  const f = fixture(null, ['first']); f.remove(); f.confirm();
  assert.match(f.one('.asset-list').textContent, /All assets removed/);
  assert.match(f.one('.asset-details').textContent, /All assets removed/);
  assert.equal(document.activeElement, f.one('input'));
  assert.equal(f.one('.badge-accent').textContent, '0');
  f.unmount();
  const empty = fixture(null, []);
  assert.match(empty.one('.asset-list').textContent, /No asset catalog/);
  assert.match(empty.one('.asset-details').textContent, /No asset library/);
  empty.unmount();
});

test('损坏存储读取反馈且不覆盖原值，跨页同步清理详情勾选，卸载移除监听与确认', () => {
  const invalid = fixture('{');
  assert.equal(invalid.one('.asset-storage-error').hidden, false);
  invalid.remove(); invalid.confirm();
  assert.equal(invalid.storage.raw, '{');
  assert.equal(invalid.toasts.length, 0);
  invalid.unmount();
  const f = fixture();
  const check = f.one('.asset-check'); check.checked = true; check.dispatchEvent(new Event('change'));
  f.remove();
  f.storage.raw = '["first"]'; f.sync();
  assert.equal(document.body.querySelectorAll('.confirm-popover').length, 0);
  assert.equal(f.one('.asset-selection-count').textContent, '0 selected');
  assert.equal(f.one('.asset-details').querySelectorAll('h2')[0].textContent, 'Asset second');
  assert.equal(document.activeElement, f.one('input'));
  f.storage.raw = '{'; f.sync();
  assert.equal(f.all('.asset-card').length, 1);
  assert.equal(f.one('.asset-storage-error').hidden, false);
  f.storage.raw = '["first"]'; f.remove(); f.unmount();
  assert.equal(document.body.querySelectorAll('.confirm-popover').length, 0);
  f.storage.raw = '[]'; f.sync();
  assert.equal(f.all('.asset-card').length, 1);
  assert.deepEqual(f.state, f.before);
});
