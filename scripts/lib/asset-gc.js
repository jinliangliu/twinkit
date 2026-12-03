/**
 * Which files in an asset library are still worth keeping.
 *
 * The rule is deliberately blunt: an asset is garbage only when **no published
 * version** of any assembly mentions its `assetId`. Not "no active version" —
 * a dormant version is exactly what a rollback activates tomorrow, and deleting
 * its GLBs turns a working rollback into a 404 after the fact.
 *
 * This module only computes. Deleting is a separate, explicit step in the CLI
 * (`--apply`), because the failure mode of a GC that guesses wrong is not a
 * wrong number in a report, it is a plant scene that cannot load.
 *
 * Definitions reference assets by `assetId` alone (`AssemblyNode.assetId`), so
 * an asset version that no definition mentions is unreachable by the runtime
 * regardless of what the catalog still lists.
 */
import { readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** Read `catalog.json`; the only file this module assumes is well-formed. */
export async function readCatalog(libraryDir) {
  const file = path.join(libraryDir, 'catalog.json');
  const text = await readFile(file, 'utf8');
  const entries = JSON.parse(text);
  if (!Array.isArray(entries)) {
    throw new Error(`${file} must be a JSON array of asset manifests.`);
  }
  return { file, entries };
}

/** Every `assetId` mentioned by any node of any definition. */
export function referencedAssetIds(definitions) {
  const ids = new Set();
  for (const definition of definitions) {
    for (const node of definition?.nodes ?? []) {
      if (typeof node?.assetId === 'string' && node.assetId.length > 0) ids.add(node.assetId);
    }
  }
  return ids;
}

/**
 * Resolve a catalog `glb.uri` inside the library and refuse anything that
 * escapes it. A manifest is data, and data that can name `../../etc/passwd` is
 * a deletion primitive, not an asset.
 */
export function resolveInside(libraryDir, uri) {
  if (typeof uri !== 'string' || uri.length === 0) {
    throw new Error('A catalog entry has no glb.uri.');
  }
  const absolute = path.resolve(libraryDir, uri);
  const relative = path.relative(path.resolve(libraryDir), absolute);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Catalog uri "${uri}" points outside ${libraryDir}.`);
  }
  return absolute;
}

async function sizeOf(file) {
  try {
    const info = await stat(file);
    return info.isFile() ? info.size : 0;
  } catch {
    return 0;
  }
}

/**
 * Build the plan. Pure with respect to the filesystem: it reads, never writes.
 *
 * `definitions` is the full set the caller could find. An empty set is an
 * error rather than "everything is garbage": an unreachable registry, a typo
 * in an id, or a token that silently returns nothing would otherwise delete
 * the whole library and report success.
 */
export async function planAssetGc({ libraryDir, entries, definitions }) {
  if (!Array.isArray(definitions) || definitions.length === 0) {
    throw new Error(
      'No definitions were read, so every asset would look unreferenced. ' +
        'Refusing to plan: check --registry / --definitions and the token.',
    );
  }

  const referenced = referencedAssetIds(definitions);
  const keep = [];
  const unreferenced = [];
  const missing = [];
  const listed = new Set();

  for (const entry of entries) {
    const assetId = typeof entry?.assetId === 'string' ? entry.assetId : '';
    if (!assetId) throw new Error('A catalog entry has no assetId.');
    listed.add(assetId);
    (referenced.has(assetId) ? keep : unreferenced).push(entry);
  }
  for (const assetId of referenced) {
    if (!listed.has(assetId)) missing.push(assetId);
  }

  // Files a kept entry still needs. Computed before anything is deleted so two
  // catalog entries pointing at the same GLB cannot delete it out from under
  // the survivor.
  const keptFiles = new Set(keep.map((entry) => resolveInside(libraryDir, entry.glb?.uri)));

  const doomed = [];
  for (const entry of unreferenced) {
    const file = resolveInside(libraryDir, entry.glb?.uri);
    if (keptFiles.has(file)) continue;
    doomed.push({ entry, file });
  }

  // Leftovers from an interrupted build: files on disk that no catalog entry
  // lists. They are not "unreferenced assets", they are junk.
  const glbDir = path.join(libraryDir, 'glb');
  let onDisk = [];
  try {
    onDisk = await readdir(glbDir);
  } catch {
    onDisk = [];
  }
  const listedNames = new Set(
    entries
      .map((entry) => (typeof entry?.glb?.uri === 'string' ? path.basename(entry.glb.uri) : ''))
      .filter(Boolean),
  );
  const orphans = [];
  for (const name of onDisk.sort()) {
    if (listedNames.has(name)) continue;
    const file = path.join(glbDir, name);
    orphans.push({ file, bytes: await sizeOf(file) });
  }

  const assets = [];
  for (const { entry, file } of doomed) {
    assets.push({ assetId: entry.assetId, version: entry.version, file, bytes: await sizeOf(file) });
  }

  const bytes = assets.reduce((total, item) => total + item.bytes, 0)
    + orphans.reduce((total, item) => total + item.bytes, 0);

  return {
    referenced: [...referenced].sort(),
    keep,
    remove: assets,
    missing: missing.sort(),
    orphans,
    bytes,
    definitions: definitions.length,
  };
}

/**
 * Delete what the plan names and rewrite the catalog. Two properties matter:
 * a kept asset is never touched, and the catalog is replaced atomically so an
 * interrupted run cannot leave a library that lists files it already deleted.
 */
export async function applyAssetGc({ libraryDir, catalogFile, entries, plan }) {
  const removedIds = new Set(plan.remove.map((item) => item.assetId));

  for (const item of plan.remove) {
    try {
      await unlink(item.file);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  for (const orphan of plan.orphans) {
    try {
      await unlink(orphan.file);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }

  const remaining = entries.filter((entry) => !removedIds.has(entry.assetId));
  const temporary = `${catalogFile}.tmp`;
  await writeFile(temporary, `${JSON.stringify(remaining, null, 2)}\n`);
  await rename(temporary, catalogFile);

  return { removed: plan.remove.length, orphans: plan.orphans.length, remaining: remaining.length };
}

/** Human-readable size, because a GC report in bytes is unreadable. */
export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KiB', 'MiB', 'GiB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}
