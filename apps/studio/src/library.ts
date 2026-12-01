/**
 * Studio library loader.
 *
 * The app does not import manifests from source: the library is data under
 * `public/library/`, built by `scripts/build-studio-library.js`. Adding an
 * asset is a file drop, not a code change — and a manifest that fails
 * validation shows up as a visible issue instead of crashing the page.
 */
import { buildCatalog, type CatalogEntry, type CatalogIssue } from '@twinkit/authoring';

export interface LibraryAsset extends CatalogEntry {
  /** Absolute URL of the GLB this entry renders. */
  glbUrl: string;
}

export interface LibraryLoad {
  assets: LibraryAsset[];
  issues: CatalogIssue[];
  /** URL of a reference document the workspace can open. */
  exampleUrl?: string;
}

const base = `${import.meta.env.BASE_URL}library/`;

export async function loadLibrary(): Promise<LibraryLoad> {
  const catalogUrl = new URL(`${base}catalog.json`, window.location.href);

  let manifests: unknown[] = [];
  try {
    const response = await fetch(catalogUrl);
    if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
    const payload: unknown = await response.json();
    if (!Array.isArray(payload)) throw new Error('catalog.json must be an array of manifests');
    manifests = payload;
  } catch (error) {
    return {
      assets: [],
      issues: [
        {
          code: 'invalid-manifest',
          message: `No asset library at ${catalogUrl.pathname} (${(error as Error).message}). Run "pnpm --filter @twinkit/studio library".`,
        },
      ],
    };
  }

  const catalog = buildCatalog(manifests);
  const assets = catalog.entries.map((entry) => {
    const glbUrl = new URL(entry.glb.uri, catalogUrl);
    // Re-conversion writes the same file name for the same asset id; without
    // a version query the browser serves the old GLB from cache.
    glbUrl.searchParams.set('v', entry.version);
    return { ...entry, glbUrl: glbUrl.href };
  });

  return {
    assets,
    issues: catalog.issues,
    exampleUrl: new URL(`${base}Assembly_Definition.json`, window.location.href).href,
  };
}
