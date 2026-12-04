#!/usr/bin/env node
/**
 * Guard the viewer's initial payload.
 *
 * Two things in this app are large and optional, and both are only acceptable
 * because they are **not** in the entry chunk:
 *
 * - Cesium, ~5 MB, needed only when a scene has a georeferenced site,
 * - the field-compute shaders and executors, needed only when someone asks for
 *   a pressure or flow field.
 *
 * A single static import anywhere in the entry graph pulls either of them back
 * into the first download, and nothing about the app fails loudly when that
 * happens — it just gets slower. The build log reports chunk sizes, but nobody
 * reads it until something is already wrong, so this asserts the property
 * instead.
 *
 * Run after `pnpm --filter @twinkit/viewer build`.
 */
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';

const DIST = process.env.VIEWER_DIST
  ? path.resolve(process.env.VIEWER_DIST)
  : path.resolve(import.meta.dirname, '..', 'apps', 'viewer', 'dist');
const ASSETS = path.join(DIST, 'assets');

/**
 * Tokens that only exist in code we expect to be split out.
 *
 * `Cesium` alone is not one of them: `macro.ts` mentions `CESIUM_BASE_URL` in
 * the entry, which is a string, not the library. `CesiumWidget` is a class that
 * only exists inside the engine chunk.
 */
const FORBIDDEN_IN_ENTRY = [
  { token: 'CesiumWidget', what: 'the Cesium engine' },
  { token: 'flow-idw', what: 'the flow-compute shader' },
  { token: 'pressure-idw', what: 'the pressure-compute shader' },
];

/** Raw bytes for the entry chunk. It is 733 kB today; 900 kB is the ceiling. */
const ENTRY_BUDGET = 900 * 1024;

const kib = (bytes) => `${(bytes / 1024).toFixed(0)} kB`;

async function main() {
  let html;
  try {
    html = await readFile(path.join(DIST, 'index.html'), 'utf8');
  } catch {
    throw new Error(`No build at ${DIST}. Run \`pnpm --filter @twinkit/viewer build\` first.`);
  }

  // The entry is the module script Vite injects; everything else is fetched later.
  const entryMatch = /<script[^>]+type="module"[^>]+src="([^"]+\.js)"/.exec(html);
  if (!entryMatch) throw new Error('index.html has no module script: nothing was built as an entry.');
  const entryPath = path.join(DIST, entryMatch[1].replace(/^\.?\//, ''));
  const entry = await readFile(entryPath, 'utf8');
  const entryBytes = (await stat(entryPath)).size;

  const problems = [];
  for (const { token, what } of FORBIDDEN_IN_ENTRY) {
    if (entry.includes(token)) problems.push(`${what} is in the entry chunk (found "${token}")`);
  }
  if (entryBytes > ENTRY_BUDGET) {
    problems.push(`entry chunk is ${kib(entryBytes)}, over the ${kib(ENTRY_BUDGET)} budget`);
  }

  // The split only helps if the pieces really are separate files.
  const files = (await readdir(ASSETS)).filter((name) => name.endsWith('.js'));
  const cesium = files.filter((name) => /^Cesium-.*\.js$/.test(name));
  if (cesium.length === 0) {
    problems.push('no Cesium chunk was emitted: the georeferenced layer would ship in the first download');
  }
  const flowChunks = files.filter((name) => /^(flow|pressure)-worker-.*\.js$/.test(name));
  if (flowChunks.length < 2) {
    problems.push('the flow and pressure workers are not separate chunks');
  }

  // Preloading would defeat the split as surely as inlining would.
  const preloaded = [...html.matchAll(/<link[^>]+rel="modulepreload"[^>]*>/g)].map((match) => match[0]);
  if (preloaded.some((tag) => /Cesium/.test(tag))) {
    problems.push('index.html modulepreloads the Cesium chunk');
  }

  const sizes = await Promise.all(
    files.map(async (name) => ({ name, bytes: (await stat(path.join(ASSETS, name))).size })),
  );
  const total = sizes.reduce((sum, file) => sum + file.bytes, 0);
  const cesiumBytes = sizes
    .filter((file) => cesium.includes(file.name))
    .reduce((sum, file) => sum + file.bytes, 0);

  console.log(`viewer entry   ${kib(entryBytes)}  (budget ${kib(ENTRY_BUDGET)})`);
  console.log(`cesium chunk   ${kib(cesiumBytes)}  not preloaded, fetched on demand`);
  console.log(`all js         ${kib(total)}  across ${files.length} chunks`);
  console.log(`everything but cesium is ${kib(total - cesiumBytes)} of initial payload ceiling`);

  if (problems.length > 0) {
    for (const problem of problems) console.error(`bundle check failed: ${problem}`);
    process.exitCode = 1;
    return;
  }
  console.log('bundle check passed');
}

await main();
