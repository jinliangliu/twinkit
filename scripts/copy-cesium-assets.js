#!/usr/bin/env node
/**
 * Stage CesiumJS's static assets next to the viewer bundle.
 *
 * Cesium resolves workers, widgets and imagery resources at runtime from
 * `window.CESIUM_BASE_URL`. With a relative Vite base the only safe place is
 * beside the bundle, so `dev`/`build` copy them from the installed package.
 * Nothing is deleted: stale files in a public directory are harmless, while a
 * bulk delete would trip the workspace's delete guard on every build.
 */
import { cp, mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const entry = require.resolve('cesium', { paths: [path.join(repo, 'apps/viewer')] });
const source = path.join(path.dirname(entry), 'Build', 'Cesium');
const target = path.join(repo, 'apps/viewer/public/cesium');

const PARTS = ['Assets', 'ThirdParty', 'Widgets', 'Workers', 'Cesium.js'];

await mkdir(target, { recursive: true });
for (const part of PARTS) {
  await cp(path.join(source, part), path.join(target, part), { recursive: true, force: true });
}
console.log(`Copied Cesium assets into apps/viewer/public/cesium (${PARTS.join(', ')}).`);
