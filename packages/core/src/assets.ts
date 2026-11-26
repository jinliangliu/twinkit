import type {
  AssemblyDefinition,
  AssetBounds,
  AssetManifest,
  AssetManifestAnchor,
  AssetManifestNode,
  Vec3,
} from '@twinkit/protocol';

/** A definition node resolved against the asset library. */
export interface AssetBinding {
  /** Assembly definition node id. */
  nodeId: string;
  assetId: string;
  /** Requested node inside the asset, when the asset carries several parts. */
  assetNodeId?: string;
  /** Resolved asset document. */
  asset: AssetManifest;
  /** Resolved node inside the asset, when `assetNodeId` was declared. */
  assetNode?: AssetManifestNode;
}

export interface UnresolvedBinding {
  nodeId: string;
  assetId: string;
  assetNodeId?: string;
  reason: 'missing-asset' | 'missing-asset-node';
}

export interface AssetResolution {
  /** Unique assets keyed by assetId; the first manifest wins on duplicates. */
  assets: Map<string, AssetManifest>;
  bindings: AssetBinding[];
  unresolved: UnresolvedBinding[];
  missingAssetIds: string[];
  duplicateAssetIds: string[];
  /** Triangles across the assets the definition actually references. */
  triangleCount: number;
  bounds?: AssetBounds;
}

/** Match an asset node by stable id first, then by STEP/glTF display name. */
export function findAssetNode(manifest: AssetManifest, key: string): AssetManifestNode | undefined {
  const byId = manifest.nodes.find((node) => node.id === key);
  if (byId) return byId;
  return manifest.nodes.find((node) => node.name === key);
}

/** An anchor by id, scoped to the node it belongs to. */
export function findAnchor(
  manifest: AssetManifest,
  nodeId: string,
  anchorId: string,
): AssetManifestAnchor | undefined {
  return manifest.anchors?.find((anchor) => anchor.nodeId === nodeId && anchor.id === anchorId);
}

/** Every anchor of one node, in declaration order. */
export function anchorsOfNode(manifest: AssetManifest, nodeId: string): AssetManifestAnchor[] {
  return (manifest.anchors ?? []).filter((anchor) => anchor.nodeId === nodeId);
}

function unionBounds(current: AssetBounds | undefined, next: AssetBounds | undefined): AssetBounds | undefined {
  if (!next) return current;
  if (!current) return { min: [...next.min], max: [...next.max] };
  return {
    min: [
      Math.min(current.min[0], next.min[0]),
      Math.min(current.min[1], next.min[1]),
      Math.min(current.min[2], next.min[2]),
    ],
    max: [
      Math.max(current.max[0], next.max[0]),
      Math.max(current.max[1], next.max[1]),
      Math.max(current.max[2], next.max[2]),
    ],
  };
}

/** Union of the bounds declared by every unique asset. Never invents geometry. */
export function assetsBounds(assets: Iterable<AssetManifest>): AssetBounds | undefined {
  let bounds: AssetBounds | undefined;
  for (const asset of assets) bounds = unionBounds(bounds, asset.bounds);
  return bounds;
}

export function boundsCenter(bounds: AssetBounds): Vec3 {
  return [
    (bounds.min[0] + bounds.max[0]) / 2,
    (bounds.min[1] + bounds.max[1]) / 2,
    (bounds.min[2] + bounds.max[2]) / 2,
  ];
}

export function boundsRadius(bounds: AssetBounds): number {
  const dx = bounds.max[0] - bounds.min[0];
  const dy = bounds.max[1] - bounds.min[1];
  const dz = bounds.max[2] - bounds.min[2];
  return Math.hypot(dx, dy, dz) / 2;
}

/**
 * Check that every definition node points at an asset that exists, and at a
 * node that exists inside that asset. The runtime calls this before loading
 * any GLB so a renamed STEP part fails loudly instead of rendering nothing.
 */
export function resolveAssets(
  definition: AssemblyDefinition,
  manifests: Iterable<AssetManifest>,
): AssetResolution {
  const assets = new Map<string, AssetManifest>();
  const duplicateAssetIds: string[] = [];
  for (const manifest of manifests) {
    if (assets.has(manifest.assetId)) {
      duplicateAssetIds.push(manifest.assetId);
      continue;
    }
    assets.set(manifest.assetId, manifest);
  }

  const bindings: AssetBinding[] = [];
  const unresolved: UnresolvedBinding[] = [];
  const missingAssetIds: string[] = [];

  for (const node of definition.nodes) {
    const asset = assets.get(node.assetId);
    if (!asset) {
      if (!missingAssetIds.includes(node.assetId)) missingAssetIds.push(node.assetId);
      unresolved.push({
        nodeId: node.id,
        assetId: node.assetId,
        ...(node.assetNodeId ? { assetNodeId: node.assetNodeId } : {}),
        reason: 'missing-asset',
      });
      continue;
    }

    if (node.assetNodeId === undefined) {
      bindings.push({ nodeId: node.id, assetId: node.assetId, asset });
      continue;
    }

    const assetNode = findAssetNode(asset, node.assetNodeId);
    if (!assetNode) {
      unresolved.push({
        nodeId: node.id,
        assetId: node.assetId,
        assetNodeId: node.assetNodeId,
        reason: 'missing-asset-node',
      });
      continue;
    }
    bindings.push({
      nodeId: node.id,
      assetId: node.assetId,
      assetNodeId: node.assetNodeId,
      asset,
      assetNode,
    });
  }

  const uniqueAssets = [...assets.values()];
  // The library can hold parts this definition never places. Counting them
  // would make an empty assembly report the whole catalogue's triangles.
  const usedAssetIds = new Set(definition.nodes.map((node) => node.assetId));
  const usedAssets = uniqueAssets.filter((asset) => usedAssetIds.has(asset.assetId));
  const bounds = assetsBounds(usedAssets);
  return {
    assets,
    bindings,
    unresolved,
    missingAssetIds,
    duplicateAssetIds,
    triangleCount: usedAssets.reduce((total, asset) => total + asset.triangleCount, 0),
    ...(bounds ? { bounds } : {}),
  };
}
