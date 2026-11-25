#!/usr/bin/env node
/**
 * Copy the Draco decoder into the browser apps.
 *
 * loaders.gl fetches `draco_wasm_wrapper.js` and `draco_decoder.wasm` from
 * gstatic (and its worker from unpkg) at runtime. On a plant network with no
 * internet that silently renders every Draco asset as nothing — and every page
 * load phones two third-party CDNs even when it works. The files ship inside
 * `@loaders.gl/draco/dist/libs/`, so this copies them next to the bundle and the
 * apps hand them to the loader through `modules.draco3d`.
 *
 * Run from `dev`/`build` (pnpm v9 does not run pre/post scripts).
 */
import { copyFile, mkdir, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const FILES = ['draco_wasm_wrapper.js', 'draco_decoder.wasm'];
const TARGETS = ['apps/studio/public/draco', 'apps/viewer/public/draco'];

function decoderDir() {
  // `@loaders.gl/draco` is a dependency of both apps, so resolve from one of them.
  const entry = require.resolve('@loaders.gl/draco', { paths: [path.join(repo, 'apps/studio')] });
  return path.join(path.dirname(entry), 'libs');
}

const source = decoderDir();
const written = [];

for (const target of TARGETS) {
  const dir = path.join(repo, target);
  await mkdir(dir, { recursive: true });
  for (const file of FILES) {
    const from = path.join(source, file);
    const to = path.join(dir, file);
    await copyFile(from, to);
    written.push(`${target}/${file}`);
  }
}

const bytes = await stat(path.join(source, FILES[1]));
process.stdout.write(
  `draco decoder: ${written.length} files (wasm ${Math.round(bytes.size / 1024)} kB) -> ${TARGETS.join(', ')}\n`,
);
