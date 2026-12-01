#!/usr/bin/env node
/**
 * Backfill `pivot` into asset manifests converted before the field existed.
 *
 * TwinKit used to give every part the same rotation centre: its node origin.
 * A baked STEP export writes identity transforms for all occurrences, so that
 * origin is the machine base, and a 90° joint on a valve swung it across the
 * skid. The conversion pipeline now records each part's own geometry centre;
 * this script applies the same rule to assets that are already on disk, because
 * their source STEP is often gone.
 *
 * It is idempotent: a manifest whose pivots already match the GLB is left
 * byte-identical, so running it again in a build is safe.
 *
 *   pnpm pivots                     # every folder in assets/
 *   pnpm pivots assets/gantry-s1    # one asset
 *   pnpm pivots --check             # report drift, exit 1, write nothing
 */
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { centerOfBounds, computeNodeBounds, readGlbJson } from './lib/glb.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');

export const MANIFEST = 'asset.manifest.json';
export const GLB = 'model.glb';

const samePoint = (a, b) =>
  Array.isArray(a) && Array.isArray(b) && a.length === 3 && b.length === 3 &&
  a.every((value, index) => Math.abs(value - b[index]) < 1e-6);

/**
 * Pivots for every part of one asset, keyed by manifest node id.
 *
 * Geometry is measured per node from its own accessor bounds, which is why the
 * node's transform is irrelevant here: the pivot lives in the frame the
 * vertices are stored in.
 */
export async function pivotsForAsset(dir) {
  const manifest = JSON.parse(await readFile(path.join(dir, MANIFEST), 'utf8'));
  const glb = readGlbJson(await readFile(path.join(dir, GLB)));
  const nodeBounds = computeNodeBounds(glb);

  const pivots = new Map();
  for (const node of manifest.nodes ?? []) {
    if (node.meshIndex === null) continue;
    const box = nodeBounds.get(node.id) ?? (node.name ? nodeBounds.get(node.name) : undefined);
    const pivot = centerOfBounds(box);
    if (pivot) pivots.set(node.id, pivot);
  }
  return { manifest, pivots };
}

/** Apply the pivots in place; returns how many nodes changed. */
export function applyPivots(manifest, pivots) {
  let changed = 0;
  for (const node of manifest.nodes ?? []) {
    const pivot = pivots.get(node.id);
    if (!pivot) continue;
    if (samePoint(node.pivot, pivot)) continue;
    // Keep the field order the pipeline writes: id, name, parentId, kind,
    // meshIndex, transform, pivot. Rebuilding the object is the cheapest way to
    // say that without a JSON diff of key order.
    const next = {};
    for (const [key, value] of Object.entries(node)) {
      if (key === 'pivot') continue;
      next[key] = value;
    }
    next.pivot = pivot;
    for (const key of Object.keys(node)) delete node[key];
    Object.assign(node, next);
    changed += 1;
  }
  return changed;
}

async function isAssetDir(dir) {
  try {
    await stat(path.join(dir, MANIFEST));
    await stat(path.join(dir, GLB));
    return true;
  } catch {
    return false;
  }
}

async function targets(args) {
  if (args.length > 0) return args.map((dir) => path.resolve(dir));
  const assets = path.join(repo, 'assets');
  const entries = await readdir(assets, { withFileTypes: true });
  const dirs = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(assets, entry.name);
    if (await isAssetDir(dir)) dirs.push(dir);
  }
  return dirs.sort();
}

async function main() {
  const args = process.argv.slice(2);
  while (args[0] === '--') args.shift();
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      check: { type: 'boolean', default: false },
      quiet: { type: 'boolean', default: false },
    },
  });

  const dirs = await targets(positionals);
  if (dirs.length === 0) {
    console.error('No asset folders found (need asset.manifest.json + model.glb).');
    process.exitCode = 1;
    return;
  }

  let stale = 0;
  let written = 0;
  for (const dir of dirs) {
    const { manifest, pivots } = await pivotsForAsset(dir);
    const changed = applyPivots(manifest, pivots);
    const label = path.relative(repo, dir) || dir;
    if (changed === 0) {
      if (!values.quiet) console.log(`${label}: up to date (${pivots.size} parts)`);
      continue;
    }
    stale += changed;
    if (values.check) {
      console.log(`${label}: ${changed} part${changed === 1 ? '' : 's'} need a pivot`);
      continue;
    }
    await writeFile(path.join(dir, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
    written += changed;
    if (!values.quiet) console.log(`${label}: wrote ${changed} pivot${changed === 1 ? '' : 's'}`);
  }

  if (values.check && stale > 0) {
    console.error(`\n${stale} part(s) would be rewritten. Run \`pnpm pivots\` to apply.`);
    process.exitCode = 1;
    return;
  }
  if (!values.quiet) {
    console.log(values.check ? '\nEvery manifest has pivots.' : `\nDone: ${written} part${written === 1 ? '' : 's'} updated.`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
