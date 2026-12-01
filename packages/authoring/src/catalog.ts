/**
 * Asset catalog: what a design-time editor is allowed to instantiate.
 *
 * A catalog entry is a *validated* manifest plus the parts it exposes. Parts
 * come from the manifest's node table, never from the GLB, so the library and
 * the renderer agree on names and offsets. Sockets will join this type once the
 * pipeline extracts them; until then the part origin is the only anchor.
 */
import { formatValidationIssues, validateAssetManifest } from '@twinkit/protocol';
import type { AssetBounds, AssetManifest, AssetManifestNode, Vec3 } from '@twinkit/protocol';

export interface CatalogPart {
  /** Stable node id inside the asset document. */
  id: string;
  /** Human-readable glTF / STEP label; it need not be unique. */
  name?: string;
  kind: AssetManifestNode['kind'];
  meshIndex: number | null;
  /** Authored translation of the part inside the asset, in metres. */
  offset: Vec3;
  /**
   * Centre of the part's own geometry, in the frame its vertices live in —
   * the default rotation centre for a joint on a baked export.
   */
  pivot?: Vec3;
}

export interface CatalogEntry {
  assetId: string;
  version: string;
  displayName: string;
  units: AssetManifest['units'];
  triangleCount: number;
  glb: AssetManifest['glb'];
  bounds?: AssetBounds;
  compression?: AssetManifest['compression'];
  parts: CatalogPart[];
  manifest: AssetManifest;
}

export interface CatalogIssue {
  assetId?: string;
  code: 'invalid-manifest' | 'duplicate-asset' | 'no-parts';
  message: string;
}

export interface Catalog {
  entries: CatalogEntry[];
  issues: CatalogIssue[];
}

function offsetOf(node: AssetManifestNode): Vec3 {
  const matrix = node.transform;
  const x = matrix[12] ?? 0;
  const y = matrix[13] ?? 0;
  const z = matrix[14] ?? 0;
  return [x, y, z];
}

export function catalogEntry(manifest: AssetManifest): CatalogEntry {
  return {
    assetId: manifest.assetId,
    version: manifest.version,
    displayName: manifest.displayName ?? manifest.assetId,
    units: manifest.units,
    triangleCount: manifest.triangleCount,
    glb: manifest.glb,
    ...(manifest.bounds ? { bounds: manifest.bounds } : {}),
    ...(manifest.compression ? { compression: manifest.compression } : {}),
    parts: manifest.nodes.map((node) => ({
      id: node.id,
      ...(node.name ? { name: node.name } : {}),
      kind: node.kind,
      meshIndex: node.meshIndex,
      offset: offsetOf(node),
      ...(node.pivot ? { pivot: [...node.pivot] as Vec3 } : {}),
    })),
    manifest,
  };
}

/**
 * Build a catalog from untrusted manifests. A broken manifest becomes an issue
 * instead of an exception: one bad file must not empty the library.
 */
export function buildCatalog(manifests: readonly unknown[]): Catalog {
  const entries: CatalogEntry[] = [];
  const issues: CatalogIssue[] = [];

  for (const value of manifests) {
    const report = validateAssetManifest(value);
    if (!report.ok) {
      const assetId =
        typeof value === 'object' && value !== null && typeof (value as Record<string, unknown>)['assetId'] === 'string'
          ? ((value as Record<string, unknown>)['assetId'] as string)
          : undefined;
      issues.push({
        ...(assetId ? { assetId } : {}),
        code: 'invalid-manifest',
        message: formatValidationIssues('Asset manifest rejected', report),
      });
      continue;
    }

    const manifest = value as AssetManifest;
    if (entries.some((entry) => entry.assetId === manifest.assetId)) {
      issues.push({
        assetId: manifest.assetId,
        code: 'duplicate-asset',
        message: `assetId "${manifest.assetId}" appears more than once; the first manifest wins.`,
      });
      continue;
    }

    if (manifest.nodes.length === 0) {
      issues.push({
        assetId: manifest.assetId,
        code: 'no-parts',
        message: `Asset "${manifest.assetId}" declares no nodes and cannot be instantiated.`,
      });
      continue;
    }

    entries.push(catalogEntry(manifest));
  }

  return { entries, issues };
}

/** Parts that carry geometry, which is what an operator can actually place. */
export function placeableParts(entry: CatalogEntry): CatalogPart[] {
  const withMesh = entry.parts.filter((part) => part.meshIndex !== null);
  return withMesh.length > 0 ? withMesh : entry.parts;
}
