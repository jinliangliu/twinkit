#!/usr/bin/env node
/**
 * Assembles the Studio asset library from the repository's converted assets.
 *
 * Studio never reads a manifest from the app bundle: a library is data, and
 * dropping a `assets/<name>/asset.manifest.json` (see `pnpm asset`) is all it
 * takes to publish a new version. This script is the only writer, so
 * `public/library/` stays a build artifact instead of a second source of truth.
 *
 *   node scripts/build-studio-library.js            # shipped + converted assets
 *   node scripts/build-studio-library.js path/to/asset.manifest.json ...
 *   node scripts/build-studio-library.js --out .workbuddy/viewer-qa/cascade-studio-public
 */
import { copyFile, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { discoverManifestPaths, readManifests, SHIPPED_MANIFESTS } from './lib/library.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');

/**
 * Documents the "Load example" button opens (and the first-run seed). The
 * reference case is the DN50 butterfly valve with its lever on the stem axis
 * and a 4 s ping-pong clip; `examples/valve-assembly` stays the schema fixture.
 */
export const DOCUMENTS = ['examples/dn50-valve-lever/Assembly_Definition.json'];

/**
 * Copy one manifest's GLB into the library and rewrite `glb.uri` to the copy.
 * A manifest whose GLB is gone is a broken library, not a missing asset: fail
 * with the command that regenerates it rather than shipping a catalog entry
 * that renders nothing.
 */
async function stageManifest(manifestPath, glbDir) {
  const { manifest } = (await readManifests([manifestPath]))[0];
  const sourceGlb = path.resolve(path.dirname(manifestPath), manifest.glb.uri);

  try {
    await stat(sourceGlb);
  } catch {
    throw new Error(
      `Asset "${manifest.assetId}" has no GLB at ${sourceGlb}. ` +
        'Re-run the conversion (pnpm asset <source>) or remove that manifest.',
    );
  }

  const fileName = `${manifest.assetId.replace(/[^a-zA-Z0-9_-]+/g, '_')}.glb`;
  await copyFile(sourceGlb, path.join(glbDir, fileName));

  // The published manifest must point at the copy, not at the repo path.
  return {
    ...manifest,
    glb: { ...manifest.glb, uri: `glb/${fileName}` },
  };
}

export async function buildLibrary({ root = repo, extra = [], shipped = SHIPPED_MANIFESTS, out, documents = DOCUMENTS } = {}) {
  const outDir = out ?? path.resolve(root, 'apps/studio/public/library');
  const outGlbDir = path.join(outDir, 'glb');
  // Wipe the copies, not just overwrite them: a deleted conversion must not
  // leave its GLB behind where a reused asset id could start serving old bytes.
  await rm(outGlbDir, { recursive: true, force: true });
  await mkdir(outGlbDir, { recursive: true });

  const manifestPaths = await discoverManifestPaths({ repo: root, shipped, extra });
  // `readManifests` is what rejects a duplicated assetId, before anything is copied.
  await readManifests(manifestPaths);

  const manifests = [];
  for (const manifestPath of manifestPaths) {
    manifests.push(await stageManifest(manifestPath, outGlbDir));
  }

  await writeFile(path.join(outDir, 'catalog.json'), `${JSON.stringify(manifests, null, 2)}\n`);

  for (const relative of documents) {
    await copyFile(path.resolve(root, relative), path.join(outDir, path.basename(relative)));
  }

  const files = await readdir(outGlbDir);
  return { outDir, manifests, glbCount: files.length };
}

/**
 * `--out <dir>` writes the library somewhere other than the Studio public dir.
 * That is how a frozen copy is made (viewer QA screenshots must not change when
 * the repo's `assets/` does) — regenerable, instead of a directory someone
 * copied by hand and then forgot to refresh.
 */
function parseArgv(argv) {
  const extra = [];
  let out;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--out') out = path.resolve(repo, argv[index += 1] ?? '');
    else if (arg.startsWith('--out=')) out = path.resolve(repo, arg.slice('--out='.length));
    else extra.push(arg);
  }
  return { extra, out };
}

async function main() {
  const { extra, out } = parseArgv(process.argv.slice(2));
  const { outDir, manifests, glbCount } = await buildLibrary({ extra, ...(out ? { out } : {}) });

  process.stdout.write(
    `Studio library: ${manifests.length} asset(s), ${glbCount} GLB(s) -> ${path.relative(repo, outDir)}\n`,
  );
  for (const manifest of manifests) {
    process.stdout.write(`  - ${manifest.assetId} v${manifest.version} (${manifest.triangleCount} triangles)\n`);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    process.stderr.write(`studio library failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}
