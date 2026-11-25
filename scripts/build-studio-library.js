#!/usr/bin/env node
/**
 * Assembles the Studio asset library from the repository's converted assets.
 *
 * Studio never reads a manifest from the app bundle: a library is data, and
 * dropping a new `*.asset.json` + GLB pair here is all it takes to publish a
 * new version. This script is the only writer, so `public/library/` stays a
 * build artifact instead of a second source of truth.
 *
 *   node scripts/build-studio-library.js            # default library
 *   node scripts/build-studio-library.js path/to/asset.manifest.json ...
 */
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');
const outDir = path.resolve(repo, 'apps/studio/public/library');
const outGlbDir = path.join(outDir, 'glb');

/** Manifests that ship with the repo. Paths are relative to the repo root. */
const SOURCES = ['examples/joint-animation/valve.asset.json'];
/** Documents the "Load example" button can open. */
const DOCUMENTS = ['examples/valve-assembly/Assembly_Definition.json'];

async function loadManifest(manifestPath) {
  const raw = await readFile(manifestPath, 'utf8');
  const manifest = JSON.parse(raw);
  if (!manifest.assetId || !manifest.glb?.uri) {
    throw new Error(`${manifestPath} is not an asset manifest (assetId / glb.uri missing).`);
  }

  const sourceGlb = path.resolve(path.dirname(manifestPath), manifest.glb.uri);
  const fileName = `${manifest.assetId.replace(/[^a-zA-Z0-9_-]+/g, '_')}.glb`;
  await copyFile(sourceGlb, path.join(outGlbDir, fileName));

  // The published manifest must point at the copy, not at the repo path.
  return {
    ...manifest,
    glb: { ...manifest.glb, uri: `glb/${fileName}` },
  };
}

async function main() {
  const extra = process.argv.slice(2);
  await mkdir(outGlbDir, { recursive: true });

  const manifests = [];
  for (const relative of SOURCES) {
    manifests.push(await loadManifest(path.resolve(repo, relative)));
  }
  for (const extraPath of extra) {
    manifests.push(await loadManifest(path.resolve(extraPath)));
  }

  await writeFile(path.join(outDir, 'catalog.json'), `${JSON.stringify(manifests, null, 2)}\n`);

  for (const relative of DOCUMENTS) {
    const name = path.basename(relative);
    await copyFile(path.resolve(repo, relative), path.join(outDir, name));
  }

  const files = await readdir(outGlbDir);
  process.stdout.write(
    `Studio library: ${manifests.length} asset(s), ${files.length} GLB(s) -> ${path.relative(repo, outDir)}\n`,
  );
  for (const manifest of manifests) {
    process.stdout.write(`  - ${manifest.assetId} v${manifest.version} (${manifest.triangleCount} triangles)\n`);
  }
}

main().catch((error) => {
  process.stderr.write(`studio library failed: ${error.message}\n`);
  process.exitCode = 1;
});
