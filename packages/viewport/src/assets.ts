/**
 * Asset loading and part colouring.
 *
 * Both front-ends load the same GLBs the same way: Draco decoded from the
 * app's own origin, one scenegraph per file, every node indexed by the id the
 * manifest uses. What differs is only who places the parts, and that stays in
 * the app.
 *
 * Colouring happens here because it is a property of the file, not of the
 * scene: an asset whose parts are all one grey is offered a palette, one that
 * already tells its parts apart is left alone.
 */
import { load } from '@loaders.gl/core';
import { GLTFLoader, postProcessGLTF } from '@loaders.gl/gltf';
import type { Buffer, Device } from '@luma.gl/core';
import { GroupNode, Model, ModelNode, ShaderInputs, type Material, type ModelProps, type ScenegraphNode } from '@luma.gl/engine';
import { createScenegraphsFromGLTF, type GLTFScenegraphs } from '@luma.gl/gltf';
import type { AssetManifest } from '@twinkit/protocol';
import { Matrix4 } from '@math.gl/core';

import { configureDraco } from './draco.js';

export interface ViewportAsset {
  assetId: string;
  glbUrl: string;
  manifest: AssetManifest;
}

export interface LoadedAsset {
  readonly assetId: string;
  readonly manifest: AssetManifest;
  /** Scenegraph nodes by occurrence id, with glTF names as legacy aliases. */
  readonly byNodeId: ReadonlyMap<string, ScenegraphNode>;
  /** 模板中的父关系；实例裁剪只读取它，不移动模板。 */
  readonly parentOf: ReadonlyMap<ScenegraphNode, GroupNode>;
  /**
   * False when the CAD file already tells its parts apart — more than one
   * colour, or a colour texture. Such an asset keeps its own appearance.
   */
  readonly tintable: boolean;
  /**
   * Colour every mesh under `source`, or restore the file's own colour with
   * `undefined`. Safe to call repeatedly: it sets, it never multiplies.
   */
  tint(source: ScenegraphNode, color: readonly number[] | undefined): void;
  /**
   * 从已解码数据创建实例；excluded 为模板节点身份。
   * `color` 指定时直接作用于实例材质；同模板同色的实例共享底层 Model，
   * 使 1000 个同色零件只构造一次 Model 与管线。
   */
  instantiate(source: ScenegraphNode, excluded: ReadonlySet<ScenegraphNode>, color?: readonly number[]): AssetInstance;
  destroy(): void;
}

export interface AssetInstance {
  readonly source: ScenegraphNode;
  tint(color: readonly number[] | undefined): void;
  destroy(): void;
}

// luma 9.4 没有公开原始 shader props / geometry buffers 的读取 API。
// 兼容访问集中在这里；实例永远不把模板 GPUGeometry 交给 Model 持有。
type TemplateModel = { props: ModelProps; _gpuGeometry?: { attributes: Record<string, Buffer> } | null };
const borrowedAttributes = new WeakMap<Model, Record<string, Buffer>>();

export function getModelAttributes(model: Model): Readonly<Record<string, Buffer>> {
  const borrowed = borrowedAttributes.get(model);
  if (borrowed) return borrowed;
  const template = model as unknown as TemplateModel;
  return { ...template._gpuGeometry?.attributes, ...template.props.attributes } as Record<string, Buffer>;
}

function cloneModel(template: Model, createModel: (device: Device, props: ModelProps) => Model): Model {
  const props = (template as unknown as TemplateModel).props;
  const modules = template.shaderInputs.getModules();
  const shaderInputs = new ShaderInputs(Object.fromEntries(modules.map((module) => [module.name, module])));
  // setProps 会再次运行模块 getUniforms；这里复制已解析值，避免 skin/pbr 转换两次。
  Object.assign(shaderInputs.moduleUniforms, structuredClone(template.shaderInputs.getUniformValues()));
  for (const module of modules) shaderInputs.moduleBindings[module.name] = template.shaderInputs.getModuleBindingValues(module.name);
  shaderInputs.setProps({ bindings: { ...template.shaderInputs.directBindings } });
  const material = template.material?.clone();
  const attributes = { ...getModelAttributes(template) };
  try {
    const model = createModel(template.device, {
      ...props,
      geometry: null,
      // props.vs/fs/source 是组装前源码，不能使用 template.vs/fs/source。
      shaderInputs,
      material,
      attributes,
      indexBuffer: template.indexBuffer,
      bufferLayout: template.bufferLayout,
      topology: template.topology,
      vertexCount: template.vertexCount,
      indexCount: template.indexCount,
      firstVertex: template.firstVertex,
      firstIndex: template.firstIndex,
      instanceCount: template.instanceCount,
      isInstanced: template.isInstanced,
      constantAttributes: structuredClone(template.constantAttributes),
      parameters: { ...template.parameters },
      bindings: { ...props.bindings },
      userData: { ...template.userData },
    });
    borrowedAttributes.set(model, attributes);
    return model;
  } catch (error) {
    material?.destroy();
    throw error;
  }
}

/** Round a colour so that "the same grey" is recognised despite float noise. */
function colourKey(factor: readonly number[]): string {
  return factor.map((channel) => channel.toFixed(2)).join(',');
}

function collectModels(node: ScenegraphNode, into: ModelNode[]): void {
  if (node instanceof ModelNode && !into.includes(node)) into.push(node);
  if (node instanceof GroupNode) for (const child of node.children) collectModels(child, into);
}

/**
 * Give every mesh a material of its own, and remember what each one was.
 *
 * glTF lets any number of meshes share a material, and a STEP conversion
 * usually makes exactly one for the whole file. A shared material cannot carry
 * a per-part colour — painting the stem would paint the body — so the second
 * mesh onwards gets a clone. Textures and samplers are shared with the
 * original; only the uniform values are its own.
 */
function prepareMaterials(scenes: GroupNode[]): {
  originals: WeakMap<Material, number[]>;
  owned: Material[];
  tintable: boolean;
} {
  const models: ModelNode[] = [];
  for (const scene of scenes) collectModels(scene, models);

  const shared = new Set<Material>();
  const owned: Material[] = [];
  for (const node of models) {
    const material = node.model.material;
    if (!material) continue;
    if (shared.has(material)) {
      const copy = material.clone({ id: `${material.id}#${owned.length + 1}` });
      node.model.setMaterial(copy);
      owned.push(copy);
    } else {
      shared.add(material);
    }
  }

  const originals = new WeakMap<Material, number[]>();
  const colours = new Set<string>();
  let paintable = 0;
  let textured = false;

  for (const node of models) {
    const material = node.model.material;
    if (!material) continue;
    const inputs = material.shaderInputs;
    // luma.gl's pbr module keeps the base colour flat, as in glTF: there is no
    // `pbrMetallicRoughness` object between the module and `baseColorFactor`.
    const uniforms = inputs.getUniformValues() as { pbrMaterial?: { baseColorFactor?: number[]; baseColorMapEnabled?: boolean } };
    const factor = uniforms.pbrMaterial?.baseColorFactor;
    // An unlit or extension-based material has no base colour to change.
    if (!factor || factor.length < 3) continue;

    originals.set(material, [...factor]);
    paintable += 1;
    colours.add(colourKey(factor));
    // A colour texture multiplies the factor, so recolouring would only tint it.
    textured ||= Boolean(uniforms.pbrMaterial?.baseColorMapEnabled);
    textured ||= Object.keys(inputs.getModuleBindingValues('pbrMaterial')).some((key) => /baseColor/i.test(key));
  }

  return {
    originals,
    owned,
    tintable: paintable > 0 && !textured && colours.size <= 1,
  };
}

/**
 * Load one GLB. Throws on failure; the caller decides what a missing asset
 * means for the scene.
 */
export async function loadViewportAsset(
  device: Device,
  asset: ViewportAsset,
  options: { dracoBase: string },
): Promise<LoadedAsset> {
  // Draco assets are the norm (step2glb always compresses), so the decoder is
  // wired in before the load: no CDN, no worker.
  await configureDraco(options.dracoBase);

  const container = await load(asset.glbUrl, GLTFLoader);
  const gltf = postProcessGLTF(container) as Parameters<typeof createScenegraphsFromGLTF>[1];
  return createViewportAsset(asset, gltf, () => createScenegraphsFromGLTF(device, gltf, { useByteColors: false }));
}

/** 工厂注入用于无 GPU 的生命周期测试；生产路径只下载和解码一次。 */
export function createViewportAsset(
  asset: ViewportAsset,
  gltf: Parameters<typeof createScenegraphsFromGLTF>[1],
  create: () => Pick<GLTFScenegraphs, 'scenes' | 'gltfNodeIndexToNodeMap' | 'destroy'>,
  createModel: (device: Device, props: ModelProps) => Model = (device, props) => new Model(device, props),
): LoadedAsset {
  const scenegraphs = create();
  const byNodeId = new Map<string, ScenegraphNode>();
  const occurrences = new Map<string, ScenegraphNode>();
  const parentOf = new Map<ScenegraphNode, GroupNode>();
  const indexParents = (node: ScenegraphNode, parent: GroupNode): void => {
    parentOf.set(node, parent);
    if (node instanceof GroupNode) for (const child of node.children) indexParents(child, node);
  };
  for (const scene of scenegraphs.scenes) {
    for (const child of scene.children) indexParents(child, scene);
  }
  for (const [index, node] of (gltf.nodes ?? []).entries()) {
    const source = scenegraphs.gltfNodeIndexToNodeMap.get(index);
    if (!source || !parentOf.has(source)) continue;
    const extras = node.extras as { step2glb_occurrence_id?: unknown } | undefined;
    const id = extras?.step2glb_occurrence_id;
    if (typeof id === 'string' && id !== '') occurrences.set(id, source);
    else if (source.id) byNodeId.set(source.id, source);
  }
  // Stable IDs override any colliding legacy glTF names.
  for (const [id, source] of occurrences) byNodeId.set(id, source);

  const prepared = prepareMaterials(scenegraphs.scenes);
  const originals = prepared.originals;
  const instances = new Set<AssetInstance>();
  let destroyed = false;

  // A Model owns a pipeline, shader inputs and a material. Cloning one per
  // assembly node made a 1000-node scene allocate 1000 Models for a single
  // 136-vertex mesh. `Stage.drawView` sets `pbrProjection` immediately before
  // each draw, so a Model is safe to share across every instance with the same
  // template and colour; only the ScenegraphNode wrapper is per-node.
  interface SharedModel {
    model: Model;
    key: string;
    template: Model;
    refs: number;
  }
  const shared = new Map<Model, Map<string, SharedModel>>();
  const originOf = new WeakMap<Model, Model>();

  const applyColor = (model: Model, color: readonly number[] | undefined): void => {
    const material = model.material;
    const original = material ? originals.get(material) : undefined;
    if (!material || !original) return;
    material.setProps({ pbrMaterial: { baseColorFactor: color ? [...color, original[3] ?? 1] : [...original] } });
  };

  const acquire = (template: Model, color: readonly number[] | undefined): SharedModel => {
    const base = originOf.get(template) ?? template;
    const key = color ? colourKey(color) : '';
    let byColor = shared.get(base);
    if (!byColor) {
      byColor = new Map();
      shared.set(base, byColor);
    }
    const hit = byColor.get(key);
    if (hit) {
      hit.refs += 1;
      return hit;
    }
    const model = cloneModel(base, createModel);
    originOf.set(model, base);
    const sourceOriginal = base.material ? originals.get(base.material) : undefined;
    if (model.material && sourceOriginal) originals.set(model.material, [...sourceOriginal]);
    applyColor(model, color);
    const entry: SharedModel = { model, key, template: base, refs: 1 };
    byColor.set(key, entry);
    return entry;
  };

  const release = (entry: SharedModel): void => {
    entry.refs -= 1;
    if (entry.refs > 0) return;
    const byColor = shared.get(entry.template);
    if (byColor?.get(entry.key) === entry) byColor.delete(entry.key);
    entry.model.destroy();
    entry.model.vertexArray.destroy();
    entry.model.material?.destroy();
    borrowedAttributes.delete(entry.model);
  };

  /** Switch an instance's models to the shared Model for `color`. */
  const retint = (source: ScenegraphNode, color: readonly number[] | undefined): void => {
    if (destroyed) throw new Error('Asset is destroyed.');
    const nodes: ModelNode[] = [];
    collectModels(source, nodes);
    if (nodes.every((node) => node.userData.sharedModel === undefined)) {
      // A template source (part-preview mounts it directly) has no instance
      // wrapper or pooled Model. Colour its own material in place; instances
      // own cloned materials and are unaffected.
      for (const node of nodes) applyColor(node.model, color);
      return;
    }
    // Acquire everything first: a failure part-way through must leave every
    // node pointing at a live Model, never at one that the catch released.
    const next: SharedModel[] = [];
    try {
      for (const node of nodes) next.push(acquire(node.model, color));
    } catch (error) {
      for (const entry of next) release(entry);
      throw error;
    }
    const previous: SharedModel[] = [];
    for (const [index, node] of nodes.entries()) {
      const old = node.userData.sharedModel as SharedModel | undefined;
      if (old) previous.push(old);
      // ModelNode declares `model` readonly, but swapping the reference is
      // the only way to retint without mutating a shared material in place.
      (node as { model: Model }).model = next[index]!.model;
      node.userData.sharedModel = next[index];
    }
    for (const old of previous) release(old);
  };

  return {
    assetId: asset.assetId,
    manifest: asset.manifest,
    byNodeId,
    parentOf,
    tintable: prepared.tintable,
    tint: retint,
    instantiate(source, excluded, color) {
      if (destroyed) throw new Error('Asset is destroyed.');
      if (!parentOf.has(source)) throw new Error('Source does not belong to asset.');
      const pending: SharedModel[] = [];
      const releaseModels = (): void => {
        const nodes: ModelNode[] = [];
        collectModels(root, nodes);
        for (const node of nodes) {
          const entry = node.userData.sharedModel as SharedModel | undefined;
          if (entry) {
            release(entry);
            delete node.userData.sharedModel;
          }
        }
      };
      const clone = (template: ScenegraphNode): ScenegraphNode => {
        const props = { id: template.id, display: template.display, matrix: template.matrix.clone() };
        let copy: ScenegraphNode;
        if (template instanceof ModelNode) {
          const entry = acquire(template.model, color);
          pending.push(entry);
          // bounds 已包含 glTF instancing 的范围，不能再乘一次 instanceMatrices。
          copy = new ModelNode({ ...props, model: entry.model, bounds: template.bounds ? structuredClone(template.bounds) : undefined });
          copy.userData = { ...template.userData, sharedModel: entry };
          return copy;
        } else if (template instanceof GroupNode) {
          copy = new GroupNode({ ...props, children: template.children.filter((child) => !excluded.has(child)).map(clone) });
        } else {
          throw new Error(`Unsupported scenegraph node: ${template.id}`);
        }
        copy.userData = { ...template.userData };
        return copy;
      };
      let root: ScenegraphNode;
      try {
        root = clone(source);
        root.setMatrix(new Matrix4());
        pending.length = 0;
      } catch (error) {
        for (const entry of pending) release(entry);
        throw error;
      }
      let released = false;
      const instance: AssetInstance = {
        source: root,
        tint: (nextColor) => { if (!released) retint(root, nextColor); },
        destroy() {
          if (released) return;
          released = true;
          releaseModels();
          instances.delete(instance);
        },
      };
      instances.add(instance);
      return instance;
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      for (const instance of instances) instance.destroy();
      // Defensive: any orphaned pooled entry must not survive the asset.
      for (const byColor of shared.values()) {
        for (const entry of [...byColor.values()]) {
          while (entry.refs > 0) release(entry);
        }
      }
      const models: ModelNode[] = [];
      for (const scene of scenegraphs.scenes) collectModels(scene, models);
      for (const node of models) node.model.vertexArray.destroy();
      scenegraphs.destroy();
    },
  };
}
