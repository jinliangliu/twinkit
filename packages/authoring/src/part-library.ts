/**
 * A versioned library of reusable part templates.
 *
 * `resolvePart` decides whether a template can actually be instantiated in a
 * given catalog. This module decides only whether a template is *well formed*
 * and stores published versions immutably: a name/version pair, once written,
 * never changes. An assembly that pinned `valve@1.2.0` must keep resolving to
 * the same bytes after `valve@2.0.0` is published, so mutating a version in
 * place is not a convenience — it is a correctness bug.
 *
 * DOM-free and storage-free: the caller owns persistence.
 */
import { validateDraft, type PartTemplate } from './parts.js';

export interface PartLibraryJSON {
  schemaVersion: 1;
  templates: PartTemplate[];
}

function record(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} 必须是对象。`);
  }
}

function text(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${label} 必须是非空字符串。`);
}

function version(value: unknown, label: string): void {
  if (typeof value !== 'string' || !/^[0-9]+\.[0-9]+\.[0-9]+$/.test(value)) {
    throw new TypeError(`${label} 必须是精确版本（如 1.0.0）。`);
  }
}

/**
 * Structural validation that does not need a catalog. `resolvePart` performs
 * the asset/anchor checks when the template is actually used; duplicating them
 * here would make the library reject a template the catalog has not loaded yet.
 */
export function validatePartShape(template: PartTemplate): void {
  record(template, 'PartTemplate');
  if (template.schemaVersion !== 1) throw new Error('不支持的 PartTemplate schemaVersion。');
  text(template.partId, 'partId');
  version(template.version, '模板 version');
  if (template.kind !== undefined && template.kind !== 'module') {
    throw new Error(`未知的模板 kind：${String(template.kind)}。`);
  }
  if (!Array.isArray(template.nodes) || template.nodes.length === 0) throw new Error('模板必须包含节点。');
  validateDraft(template.nodes, template.motion);
  if (template.nodes.filter((node) => node.parentId === undefined).length !== 1) {
    throw new Error('P0 模板必须恰有一个根节点。');
  }
  if (!Array.isArray(template.assets)) throw new TypeError('assets 必须是数组。');
  const assetIds = new Set<string>();
  for (const ref of template.assets) {
    record(ref, 'asset 引用');
    text(ref.assetId, 'assetId');
    version(ref.version, 'asset version');
    if (assetIds.has(ref.assetId)) throw new Error(`重复 asset 引用 ${ref.assetId}。`);
    assetIds.add(ref.assetId);
  }
  const nodes = new Map(template.nodes.map((node) => [node.id, node]));
  for (const node of template.nodes) {
    if (!assetIds.has(node.assetId)) throw new Error(`节点 ${node.id} 引用了未声明的 asset ${node.assetId}。`);
    if (node.parentId !== undefined && !nodes.has(node.parentId)) {
      throw new Error(`节点 ${node.id} 的父节点 ${node.parentId} 不存在。`);
    }
  }
  record(template.interfaces, 'interfaces');
  const componentIds = new Set<string>();
  if (template.components !== undefined) {
    if (!Array.isArray(template.components)) throw new TypeError('components 必须是数组。');
    for (const component of template.components) {
      record(component, '子装配');
      text(component.id, '子装配 id');
      if (componentIds.has(component.id)) throw new Error(`重复子装配 id：${component.id}。`);
      componentIds.add(component.id);
      record(component.template, '子装配模板引用');
      text(component.template.partId, '子装配 partId');
      version(component.template.version, '子装配 version');
      if (component.template.partId === template.partId && component.template.version === template.version) {
        throw new Error(`模板不能包含自身：${component.id}。`);
      }
      record(component.pose, '子装配 pose');
      if (!Array.isArray(component.pose.position) || component.pose.position.length !== 3) {
        throw new TypeError('子装配 pose.position 必须包含 3 个数值。');
      }
      if (!Array.isArray(component.pose.rotation) || component.pose.rotation.length !== 4) {
        throw new TypeError('子装配 pose.rotation 必须包含 4 个数值。');
      }
      if (component.overrides !== undefined) record(component.overrides, '子装配 overrides');
    }
  }
  for (const [name, target] of Object.entries(template.interfaces)) {
    text(name, '接口名称');
    if (!target || typeof target !== 'object' || Array.isArray(target)) {
      throw new TypeError(`安装接口 ${name} 必须是对象。`);
    }
    if ('componentId' in target) {
      text(target.componentId, `接口 ${name} componentId`);
      text(target.interface, `接口 ${name} interface`);
      if (!componentIds.has(target.componentId)) {
        throw new Error(`安装接口 ${name} 引用了不存在的子装配。`);
      }
      continue;
    }
    text(target.nodeId, `接口 ${name} nodeId`);
    text(target.anchorId, `接口 ${name} anchorId`);
    if (!nodes.has(target.nodeId)) throw new Error(`安装接口 ${name} 引用了不存在的节点。`);
  }
  if (template.parameters !== undefined && !Array.isArray(template.parameters)) {
    throw new TypeError('parameters 必须是数组。');
  }
  const seen = new Set<string>();
  for (const parameter of template.parameters ?? []) {
    record(parameter, 'parameter');
    const node = nodes.get(parameter.nodeId as string);
    if (!node || seen.has(parameter.nodeId as string)) {
      throw new Error(`parameter 节点缺失或重复：${String(parameter.nodeId)}。`);
    }
    seen.add(parameter.nodeId as string);
    if (!Array.isArray(parameter.fields) || parameter.fields.length === 0 ||
      new Set(parameter.fields).size !== parameter.fields.length) {
      throw new Error('parameter fields 必须是非空且无重复的数组。');
    }
    for (const field of parameter.fields) {
      if (field !== 'limits' && field !== 'dataBinding') throw new Error(`不允许覆盖字段 ${String(field)}。`);
      if (node.constraint === 'fixed') throw new Error('fixed 节点不开放关节参数。');
      if (field === 'limits' && !node.limits) throw new Error('开放 limits 前必须声明物理 limits。');
    }
  }
}

/** Stable identity of a template version. */
export function partKey(partId: string, version: string): string {
  return `${partId.length}:${partId}:${version}`;
}

/** Layout of a key produced by {@link partKey}. */
function splitKey(key: string): [string, string] {
  const colon = key.indexOf(':');
  const size = Number(key.slice(0, colon));
  return [key.slice(colon + 1, colon + 1 + size), key.slice(colon + 2 + size)];
}

export class PartLibrary {
  private readonly versions = new Map<string, Map<string, PartTemplate>>();

  /** Publish a template. A name/version pair is immutable. */
  publish(template: PartTemplate): void {
    validatePartShape(template);
    // A composite is only publishable once every child version exists: that is
    // what makes the recorded versions a lock rather than an intention.
    this.assertDependencies(template);
    this.install(template);
  }

  private install(template: PartTemplate): void {
    const owned = this.versions.get(template.partId) ?? new Map<string, PartTemplate>();
    if (owned.has(template.version)) {
      throw new Error(`Part ${template.partId}@${template.version} is already published. Versions are immutable — publish a new version instead.`);
    }
    // Clone at the boundary: later edits to the caller's object cannot mutate a
    // published version, which is the whole point of immutability here.
    owned.set(template.version, structuredClone(template));
    this.versions.set(template.partId, owned);
  }

  /**
   * Every child version must already exist, and walking the child graph from
   * this template must never come back to it. Both are checked before the
   * write so a rejected publish leaves the library untouched.
   */
  private assertDependencies(template: PartTemplate): void {
    const start = partKey(template.partId, template.version);
    const seen = new Set<string>();
    const queue = (template.components ?? []).map((component) =>
      partKey(component.template.partId, component.template.version));
    for (const key of queue) {
      const [partId, version] = splitKey(key);
      if (!this.get(partId, version)) {
        throw new Error(`缺少子装配依赖 ${partId}@${version}，请先发布它。`);
      }
    }
    while (queue.length > 0) {
      const key = queue.pop()!;
      if (key === start) throw new Error(`子装配依赖形成环：${template.partId}@${template.version}。`);
      if (seen.has(key)) continue;
      seen.add(key);
      const [partId, version] = splitKey(key);
      const dep = this.get(partId, version);
      for (const component of dep?.components ?? []) {
        queue.push(partKey(component.template.partId, component.template.version));
      }
    }
  }

  /** Transitive pinned children of one version, nearest first. */
  dependencyLock(partId: string, version: string): { partId: string; version: string; depth: number }[] {
    const root = this.require(partId, version);
    const out: { partId: string; version: string; depth: number }[] = [];
    const seen = new Set<string>();
    const walk = (template: PartTemplate, depth: number): void => {
      for (const component of template.components ?? []) {
        const key = partKey(component.template.partId, component.template.version);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ partId: component.template.partId, version: component.template.version, depth });
        const dep = this.get(component.template.partId, component.template.version);
        if (dep) walk(dep, depth + 1);
      }
    };
    walk(root, 1);
    return out.sort((a, b) => a.depth - b.depth || a.partId.localeCompare(b.partId));
  }

  get(partId: string, version: string): PartTemplate | undefined {
    const template = this.versions.get(partId)?.get(version);
    // A copy keeps callers from editing a published version in place.
    return template ? structuredClone(template) : undefined;
  }

  require(partId: string, version: string): PartTemplate {
    const template = this.get(partId, version);
    if (!template) throw new Error(`未找到 Part ${partId}@${version}。`);
    return template;
  }

  /** All published versions of one part, oldest first by semver. */
  versionsOf(partId: string): PartTemplate[] {
    return [...(this.versions.get(partId)?.values() ?? [])]
      .map((template) => structuredClone(template))
      .sort((a, b) => compareVersion(a.version, b.version));
  }

  /** Highest published version of a part, or undefined. */
  latest(partId: string): PartTemplate | undefined {
    return this.versionsOf(partId).at(-1);
  }

  get partIds(): string[] {
    return [...this.versions.keys()].sort();
  }

  get size(): number {
    let total = 0;
    for (const owned of this.versions.values()) total += owned.size;
    return total;
  }

  toJSON(): PartLibraryJSON {
    const templates: PartTemplate[] = [];
    for (const partId of this.partIds) templates.push(...this.versionsOf(partId));
    return { schemaVersion: 1, templates };
  }

  /** Restore a library, or `undefined` when the payload is unusable. */
  static fromJSON(value: unknown): PartLibrary | undefined {
    if (!value || typeof value !== 'object') return undefined;
    const payload = value as Partial<PartLibraryJSON>;
    if (payload.schemaVersion !== 1 || !Array.isArray(payload.templates)) return undefined;
    const library = new PartLibrary();
    try {
      // Install first, verify second: `toJSON` sorts by partId, so a composite
      // can appear before its children in the file. Restoring must not depend
      // on file order, but the resulting graph still has to be sound.
      for (const template of payload.templates) {
        validatePartShape(template);
        library.install(template);
      }
      for (const template of payload.templates) library.assertDependencies(template);
    } catch {
      return undefined;
    }
    return library;
  }
}

function compareVersion(a: string, b: string): number {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return (left[index] ?? 0) - (right[index] ?? 0);
  }
  return 0;
}
