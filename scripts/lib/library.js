/**
 * Library source discovery and manifest validation helpers.
 *
 * Shared by `build-studio-library.js` (which assembles `public/library/`) and
 * `asset.js` (which converts a STEP file into `assets/<name>/`). Keeping the
 * rules in one module is what stops the two from disagreeing about which
 * manifests belong in a library.
 *
 * There is deliberately no registry file. A registry can list a manifest that
 * was deleted, or miss one that was added, and then the library silently
 * diverges from the disk. Discovery is by convention instead:
 *
 *   examples/joint-animation/valve.asset.json   shipped reference asset
 *   assets/<name>/asset.manifest.json           output of `pnpm asset`
 *
 * Sorted at every level, so the generated catalog is byte-stable across runs.
 */
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

/**
 * Manifests that ship with the Studio library, relative to the repo root.
 *
 * The synthetic `examples/joint-animation/valve.asset.json` is a unit-test
 * fixture only: it is a 48-triangle placeholder that does not look like real
 * plant equipment, so it is deliberately excluded from the user-facing
 * library. Tests pass it explicitly via the `shipped` option.
 */
export const SHIPPED_MANIFESTS = [];

/** Folder where `pnpm asset` writes conversions. */
export const CONVERTED_DIR = 'assets';

const MANIFEST_NAME = 'asset.manifest.json';

function isMissing(error) {
  return error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

async function fileExists(target) {
  try {
    return (await stat(target)).isFile();
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

/** Lowercase identifier used for asset ids and GLB file names. */
export function librarySlug(value) {
  return (
    String(value)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'asset'
  );
}

/**
 * Lowercase, hyphenated folder name for a conversion, so
 * `assets/gate-valve.stp` lands next to `assets/gate-valve/` — the layout the
 * conversion docs already use.
 */
export function libraryFolderName(value) {
  return (
    String(value)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'asset'
  );
}

/**
 * Increment the patch field so a re-conversion cannot masquerade as the same
 * asset. Anything that is not plain `major.minor.patch` is rejected rather
 * than guessed at, because a wrong version silently defeats caching downstream.
 */
export function bumpPatch(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(version));
  if (!match) {
    throw new Error(`Cannot bump version "${version}": expected major.minor.patch.`);
  }
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
}

/** Every `assets/<name>/asset.manifest.json`, sorted, ignoring absent folders. */
export async function discoverConvertedManifests(repo, dirName = CONVERTED_DIR) {
  const root = path.join(repo, dirName);

  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }

  const found = [];
  for (const entry of entries.filter((item) => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const candidate = path.join(root, entry.name, MANIFEST_NAME);
    if (await fileExists(candidate)) found.push(candidate);
  }
  return found;
}

/**
 * Absolute manifest paths that make up one library: shipped assets first, then
 * converted ones, then anything passed explicitly. Duplicates (the same file
 * reached by two routes) collapse; distinct files stay distinct so the
 * duplicate-`assetId` check downstream can report them.
 */
export async function discoverManifestPaths({ repo, shipped = SHIPPED_MANIFESTS, extra = [] }) {
  const explicit = extra.map((item) => path.resolve(repo, item));
  const candidates = [
    ...shipped.map((item) => path.resolve(repo, item)),
    ...(await discoverConvertedManifests(repo)),
    ...explicit,
  ];

  const seen = new Set();
  const unique = [];
  for (const candidate of candidates) {
    const key = await realpath(candidate).catch(() => path.resolve(candidate));
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(candidate);
  }
  return unique;
}

/**
 * Read manifests and reject two sources claiming the same `assetId`.
 *
 * A duplicate is not a merged asset: the catalog is keyed by `assetId`, so one
 * of the two would win and the other would be unreachable while looking
 * present. Failing loudly is the only honest outcome.
 */
export async function readManifests(paths) {
  const loaded = [];
  const byAssetId = new Map();

  for (const manifestPath of paths) {
    const raw = await readFile(manifestPath, 'utf8');
    let manifest;
    try {
      manifest = JSON.parse(raw);
    } catch (error) {
      throw new Error(`${manifestPath} is not JSON: ${error.message}`);
    }

    if (!manifest || typeof manifest !== 'object' || !manifest.assetId || !manifest.glb?.uri) {
      throw new Error(`${manifestPath} is not an asset manifest (assetId / glb.uri missing).`);
    }

    const previous = byAssetId.get(manifest.assetId);
    if (previous) {
      throw new Error(
        `Asset id "${manifest.assetId}" is claimed twice:\n  ${previous}\n  ${manifestPath}\n` +
          'Give one of them a different --asset-id, or delete the stale conversion.',
      );
    }
    byAssetId.set(manifest.assetId, manifestPath);
    loaded.push({ path: manifestPath, manifest });
  }

  return loaded;
}

/**
 * Find a manifest other than `excludePath` that already claims `assetId`.
 *
 * Two conversions may not publish the same id: the catalog is keyed by it, so
 * one of them would silently win and the other would be unreachable while
 * looking present. Checked before conversion, because the alternative is
 * writing a multi-megabyte GLB and only then being told it cannot be catalogued.
 */
export async function findAssetIdOwner({ repo, assetId, excludePath }) {
  const target = path.resolve(excludePath);
  for (const manifestPath of await discoverManifestPaths({ repo })) {
    if (path.resolve(manifestPath) === target) continue;
    const [{ manifest }] = await readManifests([manifestPath]);
    if (manifest.assetId === assetId) return manifestPath;
  }
  return undefined;
}
