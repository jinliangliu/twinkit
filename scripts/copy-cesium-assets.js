#!/usr/bin/env node
/**
 * Stage CesiumJS's static assets next to the viewer bundle.
 *
 * Cesium resolves workers, widgets and imagery resources at runtime from
 * `window.CESIUM_BASE_URL`. With a relative Vite base the only safe place is
 * beside the bundle, so `dev`/`build` copy them from the installed package.
 *
 * Files are overwritten in place. `fs.cp({ force: true })` unlinks the
 * destination first, which trips the workspace's bulk-delete guard when a
 * public directory already exists; copying file by file does not.
 */
import { copyFile, mkdir, readdir, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const entry = require.resolve('cesium', { paths: [path.join(repo, 'apps/viewer')] });
const source = path.join(path.dirname(entry), 'Build', 'Cesium');
const target = path.join(repo, 'apps/viewer/public/cesium');

const PARTS = ['Assets', 'ThirdParty', 'Widgets', 'Workers', 'Cesium.js'];

async function copyTree(from, to) {
  const info = await stat(from);
  if (info.isDirectory()) {
    await mkdir(to, { recursive: true });
    for (const child of await readdir(from, { withFileTypes: true })) {
      await copyTree(path.join(from, child.name), path.join(to, child.name));
    }
    return;
  }
  await mkdir(path.dirname(to), { recursive: true });
  await copyFile(from, to);
}

await mkdir(target, { recursive: true });
for (const part of PARTS) {
  await copyTree(path.join(source, part), path.join(target, part));
}
console.log(`Copied Cesium assets into apps/viewer/public/cesium (${PARTS.join(', ')}).`);
