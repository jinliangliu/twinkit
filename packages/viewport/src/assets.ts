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
import type { Device } from '@luma.gl/core';
import { GroupNode, ModelNode, type Material, type ScenegraphNode } from '@luma.gl/engine';
import { createScenegraphsFromGLTF, type GLTFScenegraphs } from '@luma.gl/gltf';
import type { AssetManifest } from '@twinkit/protocol';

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
  /** The group each node sat in inside the file, so a part can be put back. */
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
  destroy(): void;
}

/** Round a colour so that "the same grey" is recognised despite float noise. */
function colourKey(factor: readonly number[]): string {
  return factor.map((channel) => channel.toFixed(2)).join(',');
}

function collectModels(node: ScenegraphNode, into: ModelNode[]): void {
  if (node instanceof ModelNode) into.push(node);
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
  const scenegraphs: GLTFScenegraphs = createScenegraphsFromGLTF(device, gltf, { useByteColors: false });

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

  return {
    assetId: asset.assetId,
    manifest: asset.manifest,
    byNodeId,
    parentOf,
    tintable: prepared.tintable,
    tint(source, color) {
      const models: ModelNode[] = [];
      collectModels(source, models);
      for (const node of models) {
        const material = node.model.material;
        const original = material ? prepared.originals.get(material) : undefined;
        if (!material || !original) continue;
        // The alpha is the file's; only the colour is the stage's.
        material.setProps({
          pbrMaterial: { baseColorFactor: color ? [...color, original[3] ?? 1] : original },
        });
      }
    },
    destroy() {
      for (const material of prepared.owned) material.destroy();
      scenegraphs.destroy();
    },
  };
}
