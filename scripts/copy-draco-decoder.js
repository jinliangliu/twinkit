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
 * Each app passes its own `--target` from its build script. Without that, both
 * apps used to copy into `apps/studio/public/draco` at the same time under
 * `pnpm -r build`, and the second writer hit EBUSY on Windows. One target per
 * process means two parallel builds never name the same file.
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
/** Default when no `--target` is given: every app, sequentially, for manual runs. */
const DEFAULT_TARGETS = ['apps/studio/public/draco', 'apps/viewer/public/draco'];

function parseTargets(argv) {
  const targets = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg !== '--target') throw new Error(`Unknown argument "${arg}". Use --target <dir>.`);
    const value = argv[index + 1];
    if (!value) throw new Error('--target needs a directory.');
    targets.push(value);
    index += 1;
  }
  return targets.length > 0 ? targets : DEFAULT_TARGETS;
}

function decoderDir() {
  // `@loaders.gl/draco` is a dependency of both apps, so resolve from one of them.
  const entry = require.resolve('@loaders.gl/draco', { paths: [path.join(repo, 'apps/studio')] });
  return path.join(path.dirname(entry), 'libs');
}

const source = decoderDir();
const written = [];

for (const target of parseTargets(process.argv.slice(2))) {
  const dir = path.join(repo, target);
  const relative = path.relative(repo, dir);
  // A `--target` outside the repo would write the decoder somewhere nobody
  // serves it from; fail instead of silently doing nothing useful.
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`--target must stay inside the repository: ${target}`);
  }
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
  `draco decoder: ${written.length} files (wasm ${Math.round(bytes.size / 1024)} kB) -> ${path.dirname(written[0])}\n`,
);
