/**
 * Studio dev server used by the local test stack.
 *
 * Serves `apps/studio/public` — the same library `pnpm studio` serves — so an
 * asset converted a second ago is in the browser on refresh. It used to serve a
 * frozen copy under `.workbuddy/viewer-qa/`, which meant `pnpm asset` wrote to
 * one catalog while Studio read another and a new part simply never appeared.
 *
 * A frozen catalog still has a use: viewer QA screenshots must not change when
 * the repo does. Point `STUDIO_PUBLIC_DIR` at that copy to get it back; staging
 * is skipped then, because a frozen directory is copied, not rebuilt.
 *
 * Draco decoder and library are staged first: both are git-ignored build
 * products, so a fresh clone would otherwise start with an empty catalog.
 */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createServer } from '../../apps/studio/node_modules/vite/dist/node/index.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const port = Number(process.env.STUDIO_PORT ?? 5188);
const repoPublic = path.join(repo, 'apps/studio/public');

function stage(script) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [path.join(repo, script)], (error, stdout, stderr) => {
      if (error) reject(new Error(`${script}: ${(stderr || error.message).trim()}`));
      else resolve(stdout);
    });
  });
}

const publicDir = process.env.STUDIO_PUBLIC_DIR
  ? path.resolve(repo, process.env.STUDIO_PUBLIC_DIR)
  : repoPublic;

if (publicDir === repoPublic) {
  await stage('scripts/copy-draco-decoder.js');
  await stage('scripts/build-studio-library.js');
}

const catalogPath = path.join(publicDir, 'library', 'catalog.json');
let assetCount;
try {
  assetCount = JSON.parse(await readFile(catalogPath, 'utf8')).length;
} catch {
  assetCount = undefined;
}

const server = await createServer({
  root: path.join(repo, 'apps/studio'),
  publicDir,
  server: { host: '127.0.0.1', port, strictPort: true },
});
await server.listen();
server.printUrls();

process.stdout.write(
  assetCount === undefined
    ? `studio library: MISSING at ${path.relative(repo, catalogPath)} — run \`pnpm asset <part.stp>\` first\n`
    : `studio library: ${assetCount} asset(s) from ${path.relative(repo, catalogPath)}\n`,
);

const stop = async () => {
  await server.close();
  process.exit(0);
};
process.on('SIGINT', () => { void stop(); });
process.on('SIGTERM', () => { void stop(); });
