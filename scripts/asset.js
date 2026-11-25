#!/usr/bin/env node
/**
 * Add a CAD part to the Studio asset library.
 *
 *   pnpm asset path/to/part.stp
 *   pnpm asset part.glb --asset-id lib_gate_valve_v1 --display-name "Gate valve"
 *   pnpm asset part.stp --preset high --mapping names.json
 *
 * The conversion itself is `scripts/convert.js`, which already runs step2glb
 * and measures the GLB. This command only decides where the output lands, keeps
 * the version honest across re-conversions, and rebuilds the library so the
 * part is in Studio on the next refresh. Nothing here knows about CAD geometry,
 * and nothing here talks to a server.
 */
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { buildLibrary } from './build-studio-library.js';
import { convert, defaultAssetId } from './convert.js';
import { bumpPatch, discoverManifestPaths, libraryFolderName, readManifests } from './lib/library.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');

const USAGE = `Usage: pnpm asset <file.stp|file.glb> [options]

Converts a CAD source, writes it to assets/<name>/ and rebuilds the Studio
library so the part appears in the asset library.

Options:
      --asset-id <id>      Library id used by Assembly_Definition.assetId
                           (default: lib_<file>_v1, or the id already in the folder)
      --version <v>        Asset version, semver (default: bump patch on re-conversion)
      --display-name <s>   Human readable name shown in Studio
      --out <dir>          Output folder (default: assets/<file>)
      --preset <name>      step2glb preset: web (default) or high
      --mapping <path>     step2glb occurrence mapping JSON (rename parts)
      --anchors <path>     Anchor JSON; overrides the derived face anchors by id
      --no-build           Convert only; leave the library untouched
  -h, --help               Show this help
`;

const SOURCE_EXTENSIONS = new Set(['.stp', '.step', '.glb', '.gltf']);

const formatBytes = (bytes) =>
  bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} kB`;

/** Usage failures are the operator's typo, not a crash: exit 2 like `convert`. */
class UsageError extends Error {}

async function existingManifest(outDir) {
  const manifestPath = path.join(outDir, 'asset.manifest.json');
  try {
    return JSON.parse(await readFile(manifestPath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    if (error instanceof SyntaxError) {
      throw new Error(`${manifestPath} exists but is not valid JSON. Delete it or fix it first.`);
    }
    throw error;
  }
}

/**
 * Re-converting into the same folder must not reuse the version: Studio and the
 * runtime key cached GLBs by id + version, so identical metadata over different
 * bytes is how a stale part keeps rendering.
 */
function nextVersion(existing, requested) {
  if (requested) return requested;
  return existing ? bumpPatch(existing.version) : '1.0.0';
}

/**
 * Find another manifest that already owns `assetId`.
 *
 * Checked before conversion so a clash costs nothing: the alternative is
 * writing a multi-megabyte GLB and only then being told the catalog cannot
 * hold it.
 */
async function foreignOwnerOf(assetId, outDir) {
  const target = path.resolve(outDir, 'asset.manifest.json');
  for (const manifestPath of await discoverManifestPaths({ repo })) {
    if (path.resolve(manifestPath) === target) continue;
    const [{ manifest }] = await readManifests([manifestPath]);
    if (manifest.assetId === assetId) return manifestPath;
  }
  return undefined;
}

async function addAsset(values, positionals) {
  const input = positionals[0];
  if (!input) throw new UsageError('Missing source file.');

  const inputPath = path.resolve(input);
  const info = await stat(inputPath).catch(() => undefined);
  if (!info?.isFile()) throw new UsageError(`No such file: ${input}`);

  const extension = path.extname(inputPath).toLowerCase();
  if (!SOURCE_EXTENSIONS.has(extension)) {
    throw new UsageError(
      `Unsupported source "${path.basename(inputPath)}". Pass a .stp/.step file (or a .glb/.gltf export).`,
    );
  }

  const outDir = values.out
    ? path.resolve(values.out)
    : path.join(repo, 'assets', libraryFolderName(path.parse(inputPath).name));
  const existing = await existingManifest(outDir);

  // Re-converting a folder keeps its identity: the id is what every assembly
  // definition already points at, so changing it would orphan those bindings.
  const assetId = values['asset-id'] ?? existing?.assetId ?? defaultAssetId(path.basename(inputPath));
  const version = nextVersion(existing, values.version);

  const owner = await foreignOwnerOf(assetId, outDir);
  if (owner) {
    throw new Error(
      `Asset id "${assetId}" already belongs to ${path.relative(repo, owner)}. ` +
        'Pass --asset-id to give this part its own id, or --out to re-convert that one in place.',
    );
  }

  const document = await convert({
    input: inputPath,
    outDir,
    preset: values.preset,
    mapping: values.mapping ? path.resolve(values.mapping) : undefined,
    anchorsPath: values.anchors ? path.resolve(values.anchors) : undefined,
    assetId,
    assetVersion: version,
    displayName: values['display-name'] ?? existing?.displayName,
  });

  if (document.units !== 'm') {
    throw new Error(`Converter returned units "${document.units}"; TwinKit requires metres.`);
  }

  const relative = path.relative(repo, outDir) || '.';
  process.stdout.write(
    `${existing ? 'Re-converted' : 'Converted'} ${path.basename(inputPath)} -> ${relative}\n` +
      `  ${assetId} v${version} · ${document.triangleCount} triangles · ${formatBytes(document.glb.bytes)}\n`,
  );

  if (document.nodes.length > 0) {
    process.stdout.write('  Parts (bind these as assetNodeId):\n');
    for (const node of document.nodes.slice(0, 12)) {
      process.stdout.write(`    - ${node.id}${node.name ? ` (${node.name})` : ''} [${node.kind}]\n`);
    }
    if (document.nodes.length > 12) {
      process.stdout.write(`    … ${document.nodes.length - 12} more, see ${relative}/asset.manifest.json\n`);
    }
  }

  if (values['no-build']) {
    process.stdout.write('Library not rebuilt (--no-build).\n');
    return;
  }

  const { manifests, glbCount } = await buildLibrary({ root: repo });
  process.stdout.write(`Studio library rebuilt: ${manifests.length} asset(s), ${glbCount} GLB(s).\n`);
  process.stdout.write('Run `pnpm studio` (or refresh the dev server) to place it in an assembly.\n');
}

function main() {
  const args = process.argv.slice(2);
  while (args[0] === '--') args.shift();

  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      'asset-id': { type: 'string' },
      version: { type: 'string' },
      'display-name': { type: 'string' },
      out: { type: 'string' },
      preset: { type: 'string', default: 'web' },
      mapping: { type: 'string' },
      anchors: { type: 'string' },
      'no-build': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) {
    process.stdout.write(USAGE);
    return;
  }

  addAsset(values, positionals).catch((error) => {
    if (error instanceof UsageError) {
      process.stderr.write(`${error.message}\n\n${USAGE}`);
      process.exitCode = 2;
      return;
    }
    process.stderr.write(`asset failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();
