import { multiplyQuaternion, rotateVectorByQuaternion } from '@twinkit/core';
import { formatValidationIssues, validateAssemblyDefinition } from '@twinkit/protocol';
import type { MotionClip } from '@twinkit/protocol';

import type { Catalog, CatalogEntry } from './catalog.js';
import type { AssemblyDraft, DraftNode, Pose } from './draft.js';
import { cloneMotion } from './motion-edit.js';
import type { AnchorTarget } from './snap.js';

export type PartAssetReference = Pick<CatalogEntry, 'assetId' | 'version'>;
export type PartOverrideField = 'limits' | 'dataBinding';
export type PartNodeOverride = Partial<Pick<DraftNode, PartOverrideField>>;

/**
 * Where a template's mounting interface points. Either an anchor on one of the
 * template's own nodes, or an interface it re-exports from a sub-assembly —
 * publishing a module must not force callers to address internal geometry.
 */
export type PartInterfaceTarget =
  | AnchorTarget
  | { componentId: string; interface: string };

/** Minimal read surface a template needs to resolve its sub-assemblies. */
export interface TemplateSource {
  require(partId: string, version: string): PartTemplate;
}

/** authoring 专用格式；不向 AssemblyDefinition 添加协议字段。 */
export interface PartTemplate {
  schemaVersion: 1;
  partId: string;
  version: string;
  assets: PartAssetReference[];
  /** 节点局部姿态属于模板内部结构；子装配另见 components。 */
  nodes: DraftNode[];
  /** 安装接口的 nodeId 指向内部 draft 节点，anchorId 指向现有 asset anchor。 */
  interfaces: Record<string, PartInterfaceTarget>;
  /** 仅显式开放的节点字段允许覆盖；模板节点中的值就是继承默认值。 */
  parameters?: { nodeId: string; fields: PartOverrideField[] }[];
  /**
   * Provenance, not a protocol category: `module` marks a template published
   * from an assembly subtree, which is how the Parts list can tell a reusable
   * module from a part authored on its own. Absent means an ordinary part.
   */
  kind?: 'module';
  /**
   * Sub-assemblies embedded in this template. Each carries an exact template
   * version, so a published composite never picks up a newer child: upgrading
   * means publishing a new composite version.
   */
  components?: PartInstance[];
  motion?: MotionClip;
}

export interface PartInstance {
  id: string;
  template: { partId: string; version: string };
  /** 在目标 draft 的世界坐标系下施加的刚体姿态，作用于整个模板。 */
  pose: Pose;
  /** 移除字段（或整个节点条目）即恢复继承；null/undefined 不是重置指令。 */
  overrides?: Record<string, PartNodeOverride>;
}

export interface ResolvedPart {
  instanceId: string;
  template: PartInstance['template'];
  /** 版本锁仅在 authoring 层保留；展开的 DraftNode 仍使用原协议 assetId。 */
  assets: PartAssetReference[];
  nodes: DraftNode[];
  nodeIds: Map<string, string>;
  interfaces: Record<string, AnchorTarget>;
  motion?: MotionClip;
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

function fields(value: object, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(`${label} 不允许字段 "${key}"。`);
  }
}

function vector(value: unknown, size: number, label: string): asserts value is number[] {
  if (!Array.isArray(value) || value.length !== size ||
    !Array.from(value).every((item) => typeof item === 'number' && Number.isFinite(item))) {
    throw new TypeError(`${label} 必须包含 ${size} 个有限数值。`);
  }
}

function rotation(value: unknown, label: string): void {
  vector(value, 4, label);
  if (Math.abs(Math.hypot(...value) - 1) > 1e-6) throw new RangeError(`${label} 必须是单位四元数。`);
}

function limits(value: unknown, label: string): asserts value is [number, number] {
  vector(value, 2, label);
  if (value[0]! > value[1]!) throw new RangeError(`${label} 下限不能大于上限。`);
}

/** Shared structural check for a draft node table; exported for the library. */
export function validateDraft(nodes: DraftNode[], motion?: MotionClip): void {
  const report = validateAssemblyDefinition({
    assemblyId: 'part_validation',
    version: '1.0.0',
    nodes: nodes.map((node) => {
      record(node, '节点');
      return {
        id: node.id,
        assetId: node.assetId,
        assetNodeId: node.assetNodeId,
        parentId: node.parentId,
        transform: { position: node.position, rotation: node.rotation },
        constraints: [{
          type: node.constraint,
          axis: node.axis,
          pivot: node.pivot,
          limits: node.limits,
          dataBinding: node.dataBinding,
        }],
      };
    }),
    motion,
  });
  if (!report.ok) throw new Error(formatValidationIssues('Part draft 无效', report));
  for (const node of nodes) {
    vector(node.position, 3, `节点 ${node.id} position`);
    rotation(node.rotation, `节点 ${node.id} rotation`);
    vector(node.axis, 3, `节点 ${node.id} axis`);
    if (Math.abs(Math.hypot(...node.axis) - 1) > 1e-6) {
      throw new RangeError(`节点 ${node.id} axis 必须是单位向量。`);
    }
    if (node.parentId !== undefined) text(node.parentId, 'parentId');
    if (node.limits !== undefined) limits(node.limits, `节点 ${node.id} limits`);
    if (node.pivot !== undefined) vector(node.pivot, 3, `节点 ${node.id} pivot`);
  }
  const byId = new Map(nodes.map((node) => [node.id, node]));
  for (const track of motion?.tracks ?? []) {
    const node = byId.get(track.nodeId)!;
    if (node.constraint === 'fixed') throw new Error(`运动不能驱动 fixed 节点 ${node.id}。`);
    if (node.limits && track.keys.some((key) => key.value < node.limits![0] || key.value > node.limits![1])) {
      throw new RangeError(`运动超出节点 ${node.id} limits。`);
    }
  }
}

function validateComponents(template: PartTemplate): Set<string> {
  const ids = new Set<string>();
  if (template.components === undefined) return ids;
  if (!Array.isArray(template.components)) throw new TypeError('components 必须是数组。');
  for (const component of template.components) {
    record(component, '子装配');
    fields(component, ['id', 'template', 'pose', 'overrides'], '子装配');
    text(component.id, '子装配 id');
    if (ids.has(component.id)) throw new Error(`重复子装配 id：${component.id}。`);
    ids.add(component.id);
    record(component.template, '子装配模板引用');
    fields(component.template, ['partId', 'version'], '子装配模板引用');
    text(component.template.partId, '子装配 partId');
    version(component.template.version, '子装配 version');
    // Indirect cycles are caught by the library, which can see the graph.
    // An older version of the same part is a finite chain, so only the exact
    // pair is rejected here.
    if (component.template.partId === template.partId && component.template.version === template.version) {
      throw new Error(`模板不能包含自身：${component.id}。`);
    }
    record(component.pose, '子装配 pose');
    fields(component.pose, ['position', 'rotation'], '子装配 pose');
    vector(component.pose.position, 3, '子装配 position');
    rotation(component.pose.rotation, '子装配 rotation');
    if (component.overrides !== undefined) record(component.overrides, '子装配 overrides');
  }
  return ids;
}

function composePose(outer: Pose, inner: Pose): Pose {
  const offset = rotateVectorByQuaternion(outer.rotation, inner.position);
  return {
    position: offset.map((value, index) => value + outer.position[index]!) as Pose['position'],
    rotation: multiplyQuaternion(outer.rotation, inner.rotation),
  };
}

/** Clips from one template chain share a timeline; P0/P3 do not retime. */
function mergeMotions(motions: (MotionClip | undefined)[]): MotionClip | undefined {
  const clips = motions.filter((clip): clip is MotionClip => Boolean(clip));
  const first = clips[0];
  if (!first) return undefined;
  for (const clip of clips.slice(1)) {
    if (clip.duration !== first.duration || (clip.loop ?? 'once') !== (first.loop ?? 'once')) {
      throw new Error('子装配 motion 的 duration 与 loop 必须与父模板一致。');
    }
  }
  return {
    ...structuredClone(first),
    tracks: clips.flatMap((clip) => structuredClone(clip.tracks)),
  };
}

function validateTemplate(template: PartTemplate, catalog: Catalog): Map<string, DraftNode> {
  record(template, 'PartTemplate');
  if (template.schemaVersion !== 1) throw new Error('不支持的 PartTemplate schemaVersion。');
  text(template.partId, 'partId');
  version(template.version, '模板 version');
  if (!Array.isArray(template.nodes) || template.nodes.length === 0) throw new Error('模板必须包含节点。');
  validateDraft(template.nodes, template.motion);
  if (template.nodes.filter((node) => node.parentId === undefined).length !== 1) {
    throw new Error('P0 模板必须恰有一个根节点。');
  }
  const byId = new Map(template.nodes.map((node) => [node.id, node]));
  if (!Array.isArray(template.assets)) throw new TypeError('assets 必须是数组。');
  const assets = new Map<string, CatalogEntry>();
  for (const ref of template.assets) {
    record(ref, 'asset 引用');
    text(ref.assetId, 'assetId');
    version(ref.version, 'asset version');
    if (assets.has(ref.assetId)) throw new Error(`重复 asset 引用 ${ref.assetId}。`);
    // Catalog 和现有发布解析均以 assetId 为键，不能从多版本输入中静默择一。
    const matches = catalog.entries.filter((entry) => entry.assetId === ref.assetId);
    const entry = matches[0];
    if (matches.length !== 1 || !entry || entry.version !== ref.version ||
      entry.manifest.assetId !== ref.assetId || entry.manifest.version !== ref.version) {
      throw new Error(`asset 精确版本缺失或不匹配：${ref.assetId}@${ref.version}。`);
    }
    assets.set(ref.assetId, entry);
  }
  for (const node of template.nodes) {
    const entry = assets.get(node.assetId);
    if (!entry) throw new Error(`节点 ${node.id} 引用了未锁定的 asset ${node.assetId}。`);
    if (node.assetNodeId === undefined ? entry.manifest.nodes.length !== 1 :
      !entry.manifest.nodes.some((part) => part.id === node.assetNodeId)) {
      throw new Error(`节点 ${node.id} 的 assetNodeId 缺失或非法；必须使用稳定 id。`);
    }
  }
  record(template.interfaces, 'interfaces');
  const componentIds = validateComponents(template);
  for (const [name, target] of Object.entries(template.interfaces)) {
    text(name, '接口名称');
    if (!target || typeof target !== 'object' || Array.isArray(target)) {
      throw new TypeError(`安装接口 ${name} 必须是对象。`);
    }
    if ('componentId' in target) {
      fields(target, ['componentId', 'interface'], `接口 ${name}`);
      text(target.componentId, `接口 ${name} componentId`);
      text(target.interface, `接口 ${name} interface`);
      // The child's own interface table is checked when the child is resolved;
      // here we only have to prove the component id exists.
      if (!componentIds.has(target.componentId)) {
        throw new Error(`安装接口 ${name} 引用了不存在的子装配 ${target.componentId}。`);
      }
      continue;
    }
    fields(target, ['nodeId', 'anchorId'], `接口 ${name}`);
    text(target.nodeId, `接口 ${name} nodeId`);
    text(target.anchorId, `接口 ${name} anchorId`);
    const node = byId.get(target.nodeId);
    const entry = node && assets.get(node.assetId);
    const assetNodeId = node?.assetNodeId ?? entry?.manifest.nodes[0]?.id;
    if (!entry?.manifest.anchors?.some((anchor) => anchor.nodeId === assetNodeId && anchor.id === target.anchorId)) {
      throw new Error(`安装接口 ${name} 引用了不存在的节点或 anchor。`);
    }
  }
  if (template.parameters !== undefined && !Array.isArray(template.parameters)) throw new TypeError('parameters 必须是数组。');
  const seen = new Set<string>();
  for (const parameter of template.parameters ?? []) {
    record(parameter, 'parameter');
    const node = byId.get(parameter.nodeId);
    if (!node || seen.has(parameter.nodeId)) throw new Error(`parameter 节点缺失或重复：${parameter.nodeId}。`);
    seen.add(parameter.nodeId);
    if (!Array.isArray(parameter.fields) || parameter.fields.length === 0 ||
      new Set(parameter.fields).size !== parameter.fields.length) throw new Error('parameter fields 必须是非空且无重复的数组。');
    for (const field of parameter.fields) {
      if (field !== 'limits' && field !== 'dataBinding') throw new Error(`不允许覆盖字段 ${field}。`);
      if (node.constraint === 'fixed') throw new Error('fixed 节点不开放关节参数。');
      if (field === 'limits' && !node.limits) throw new Error('开放 limits 前必须声明物理 limits。');
    }
  }
  return byId;
}

/** 纯解析：不修改模板、实例或 catalog；返回值之间不共享可变数组。 */
export function resolvePart(
  template: PartTemplate,
  instance: PartInstance,
  catalog: Catalog,
  source?: TemplateSource,
): ResolvedPart {
  const byId = validateTemplate(template, catalog);
  record(instance, 'PartInstance');
  fields(instance, ['id', 'template', 'pose', 'overrides'], '实例');
  text(instance.id, '实例 id');
  record(instance.template, '模板引用');
  fields(instance.template, ['partId', 'version'], '模板引用');
  version(instance.template.version, '实例模板 version');
  if (instance.template.partId !== template.partId || instance.template.version !== template.version) {
    throw new Error('实例模板 id 或精确版本不匹配。');
  }
  record(instance.pose, '实例 pose');
  fields(instance.pose, ['position', 'rotation'], '实例 pose');
  vector(instance.pose.position, 3, '实例 position');
  rotation(instance.pose.rotation, '实例 rotation');
  const nodes = structuredClone(template.nodes);
  const copies = new Map(nodes.map((node) => [node.id, node]));
  if (instance.overrides !== undefined) record(instance.overrides, 'overrides');
  for (const [id, override] of Object.entries(instance.overrides ?? {})) {
    const node = copies.get(id);
    const base = byId.get(id);
    const allowed = template.parameters?.find((parameter) => parameter.nodeId === id)?.fields ?? [];
    if (!node || !base) throw new Error(`override 引用了不存在的节点 ${id}。`);
    record(override, `override ${id}`);
    fields(override, allowed, `override ${id}`);
    if (Object.hasOwn(override, 'limits')) {
      limits(override.limits, `override ${id} limits`);
      if (!base.limits || override.limits[0] < base.limits[0] || override.limits[1] > base.limits[1]) {
        throw new RangeError(`override ${id} 不能扩宽物理 limits。`);
      }
      node.limits = [...override.limits];
    }
    if (Object.hasOwn(override, 'dataBinding')) {
      text(override.dataBinding, `override ${id} dataBinding`);
      node.dataBinding = override.dataBinding;
    }
  }
  // 长度前缀编码避免分隔符碰撞，也不依赖插入顺序、计数器或 slug。
  const scoped = (id: string) => `part_${instance.id.length}_${instance.id}_${id}`;
  const nodeIds = new Map(nodes.map((node) => [node.id, scoped(node.id)]));
  for (const node of nodes) {
    node.id = nodeIds.get(node.id)!;
    if (node.parentId !== undefined) node.parentId = nodeIds.get(node.parentId)!;
    else {
      const offset = rotateVectorByQuaternion(instance.pose.rotation, node.position);
      node.position = offset.map((value, index) => value + instance.pose.position[index]!) as Pose['position'];
      node.rotation = multiplyQuaternion(instance.pose.rotation, node.rotation);
    }
  }
  const motion = template.motion ? cloneMotion(template.motion) : undefined;
  if (motion) {
    motion.id = scoped(motion.id);
    for (const track of motion.tracks) track.nodeId = nodeIds.get(track.nodeId)!;
  }

  // Sub-assemblies resolve into the same draft space. Their instance id is the
  // scoped component id, so their own namespace nests under this one and the
  // tree stays deterministic without a global counter.
  const components = template.components ?? [];
  const children: ResolvedPart[] = [];
  for (const component of components) {
    if (!source) throw new Error('模板包含子装配，解析需要模板库以锁定依赖版本。');
    const childTemplate = source.require(component.template.partId, component.template.version);
    children.push(resolvePart(childTemplate, {
      id: scoped(component.id),
      template: { ...component.template },
      pose: composePose(instance.pose, component.pose),
      ...(component.overrides === undefined ? {} : { overrides: component.overrides }),
    }, catalog, source));
  }

  const interfaces: Record<string, AnchorTarget> = {};
  for (const [name, target] of Object.entries(template.interfaces)) {
    if ('componentId' in target) {
      const child = children.find((item) => item.instanceId === scoped(target.componentId));
      const exposed = child?.interfaces[target.interface];
      if (!child || !exposed) {
        throw new Error(`安装接口 ${name} 引用的子装配接口不存在：${target.componentId}.${target.interface}。`);
      }
      interfaces[name] = { ...exposed };
      continue;
    }
    interfaces[name] = { nodeId: nodeIds.get(target.nodeId)!, anchorId: target.anchorId };
  }

  const assets = new Map<string, PartAssetReference>();
  for (const ref of [...template.assets, ...children.flatMap((child) => child.assets)]) {
    assets.set(ref.assetId, { ...ref });
  }
  const nodesAll = [...nodes, ...children.flatMap((child) => child.nodes)];
  const motionAll = mergeMotions([motion, ...children.map((child) => child.motion)]);
  validateDraft(nodesAll, motionAll);
  return {
    instanceId: instance.id,
    template: { ...instance.template },
    assets: [...assets.values()],
    nodes: nodesAll,
    nodeIds,
    interfaces,
    ...(motionAll ? { motion: motionAll } : {}),
  };
}

/** 原子追加到现有 draft；P0 不猜测不同 motion clip 的重定时规则。 */
export function instantiatePart(
  draft: AssemblyDraft,
  template: PartTemplate,
  instance: PartInstance,
  catalog: Catalog,
  source?: TemplateSource,
): ResolvedPart {
  const resolved = resolvePart(template, instance, catalog, source);
  const namespace = `part_${instance.id.length}_${instance.id}_`;
  if (draft.nodes.some((node) => node.id.startsWith(namespace))) {
    throw new Error('实例命名空间与现有 draft 节点冲突。');
  }
  let motion = draft.motion ? cloneMotion(draft.motion) : undefined;
  if (resolved.motion) {
    if (motion) {
      if (motion.duration !== resolved.motion.duration || (motion.loop ?? 'once') !== (resolved.motion.loop ?? 'once')) {
        throw new Error('P0 只合并 duration 与 loop 一致的 motion clip。');
      }
      motion.tracks.push(...cloneMotion(resolved.motion).tracks);
    } else motion = cloneMotion(resolved.motion);
  }
  const nodes = [...draft.nodes, ...structuredClone(resolved.nodes)];
  validateDraft(nodes, motion);
  draft.nodes = nodes;
  if (motion) draft.motion = motion;
  return resolved;
}
