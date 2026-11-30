#!/usr/bin/env node
/**
 * Import one CAD file into the Studio asset library, with a preflight report.
 *
 * `pnpm asset` already converts, and this command does not replace it: it wraps
 * the same `convert()` path with the two things that actually cost an afternoon
 * on a real assembly.
 *
 * 1. **Preflight.** The STEP tree is read before anything is written: how many
 *    occurrences, how many parts, how deep, how many triangles, and which names
 *    repeat. A file with no geometry fails here in seconds instead of producing
 *    a valid but empty GLB that only looks broken in the browser.
 * 2. **Verification.** After the build, the manifest is read back and checked
 *    against the bytes on disk (size, sha256, units, node count, measured
 *    triangles). A manifest that lies about its GLB is how a stale part keeps
 *    rendering, and the build itself never notices.
 *
 *   pnpm cad assets/skid/assembly.STEP
 *   pnpm cad part.stp --out assets/part --asset-id lib_part_v1 --dry-run
 *   pnpm cad part.stp --preset high --no-build
 */
import { createHash } from 'node:crypto';
import { readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { buildLibrary } from './build-studio-library.js';
import { convert, defaultAssetId, runStep2glb } from './convert.js';
import { countGlbTriangles, readGlbJson } from './lib/glb.js';
import { bumpPatch, findAssetIdOwner, libraryFolderName } from './lib/library.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');

const USAGE = `Usage: pnpm cad <file.stp|file.step|file.glb> [options]

Reads the CAD structure, converts it through the same pipeline as \`pnpm asset\`,
then verifies the manifest against the GLB it wrote.

Options:
  -i, --input <path>       Source file (or pass it as the first argument)
  -o, --out <dir>          Output folder (default: assets/<file-slug>)
      --asset-id <id>      Library id used by Assembly_Definition.assetId
                           (default: lib_<file>_v1, or the id already in the folder)
      --version <v>        Asset version, semver (default: bump patch on re-conversion)
      --display-name <s>   Human readable name shown in Studio
      --preset <name>      step2glb preset: web (default) or high
      --mapping <path>     step2glb occurrence mapping JSON (rename / hide parts)
      --anchors <path>     Anchor JSON; overrides the derived face anchors by id
      --dry-run            Print the preflight report only; write nothing
      --no-build           Convert only; leave the Studio library untouched
  -h, --help               Show this help
`;

const SOURCE_EXTENSIONS = new Set(['.stp', '.step', '.glb', '.gltf']);
const MAX_REPORTED_PARTS = 12;

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

const formatBytes = (bytes) =>
  bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} kB`;

const formatSeconds = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`);

/** CAD names arrive with control characters from odd STEP encodings. Keep the console readable. */
const printable = (value) =>
  String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '?').trim() || '(unnamed)';

const countBy = (items, key) => {
  const counts = new Map();
  for (const item of items) counts.set(item[key], (counts.get(item[key]) ?? 0) + 1);
  return counts;
};

/** Depth of each occurrence in the STEP tree, computed from parent ids. */
function depthOf(occurrence, byId) {
  let depth = 0;
  let current = occurrence;
  while (current?.parent_id && byId.has(current.parent_id)) {
    current = byId.get(current.parent_id);
    depth += 1;
  }
  return depth;
}

/**
 * Read the assembly without writing anything, and decide whether converting it
 * is worth the wait. The inspection manifest is the only place this information
 * exists before a build: the GLB is the output, not a preview.
 */
function preflight(inspection) {
  const byId = new Map(inspection.occurrences.map((item) => [item.id, item]));
  const kinds = countBy(inspection.occurrences, 'node_kind');
  const parts = inspection.occurrences.filter((item) => item.node_kind === 'part');
  const meshed = parts.filter((item) => Number.isInteger(item.mesh_index));
  const depths = inspection.occurrences.map((item) => depthOf(item, byId));
  const names = countBy(parts, 'source_name');

  const unnamed = parts.filter((item) => !item.source_name || item.source_name === 'unnamed').length;
  const duplicateNames = [...names.entries()].filter(([, count]) => count > 1).length;

  const warnings = [];
  if (meshed.length === 0) {
    warnings.push(
      'No part carries a mesh: this is a structure-only STEP that references external part files. ' +
        'Export a fully populated assembly (or convert the parts and assemble in Studio).',
    );
  }
  if (meshed.length > 0 && meshed.length < parts.length) {
    warnings.push(`${parts.length - meshed.length} of ${parts.length} parts have no mesh and will be empty.`);
  }
  if (inspection.triangle_count > 1_000_000) {
    warnings.push(
      `${inspection.triangle_count.toLocaleString('en-US')} triangles: the build will take minutes and the GLB ` +
        'may exceed 20 MB. Consider converting a sub-assembly, or --preset web on a smaller source.',
    );
  }
  if (unnamed > 0) {
    warnings.push(`${unnamed} of ${parts.length} parts are named "unnamed" in the CAD tree; bind them by occurrence id.`);
  }
  if (duplicateNames > 0) {
    warnings.push(
      `${duplicateNames} part name(s) repeat, so a name is not a key — bind by occurrence id (assetNodeId).`,
    );
  }

  return {
    byId,
    parts,
    meshed,
    assemblies: kinds.get('assembly') ?? 0,
    depths: { max: Math.max(...depths, 0) },
    unnamed,
    warnings,
  };
}

function printPreflight({ inputPath, sourceBytes, inspection, report, outDir, assetId, version, preset, dryRun }) {
  const lines = [];
  lines.push(`Source    ${inputPath}`);
  lines.push(
    `          ${formatBytes(sourceBytes)} · ${inspection.units} · root ${inspection.root_id.slice(0, 15)}`,
  );
  lines.push(
    `Contents  ${inspection.occurrences.length} occurrences · ${report.assemblies} assemblies · ` +
      `${report.parts.length} parts · ${report.depths.max} level(s)`,
  );
  lines.push(`Triangles ${inspection.triangle_count.toLocaleString('en-US')} (tessellation at inspect quality)`);
  lines.push(`Asset     ${assetId} v${version} · preset ${preset} -> ${path.relative(repo, outDir) || '.'}`);

  const top = inspection.occurrences
    .map((item, index) => ({ item, index, depth: depthOf(item, report.byId) }))
    .sort((a, b) => a.depth - b.depth || a.index - b.index)
    .slice(0, 9);
  if (top.length > 0) {
    lines.push('Tree      (shallow rows first)');
    for (const { item, depth } of top) {
      lines.push(`          ${'  '.repeat(depth)}${item.node_kind === 'assembly' ? '▸' : '·'} ${printable(item.source_name)}`);
    }
    const rest = inspection.occurrences.length - top.length;
    if (rest > 0) lines.push(`          … ${rest} more occurrences`);
  }

  if (report.warnings.length > 0) {
    lines.push('Warnings');
    for (const warning of report.warnings) lines.push(`  ! ${warning}`);
  }

  process.stdout.write(`${lines.join('\n')}\n`);

  if (dryRun) {
    process.stdout.write(
      `\nDry run: nothing written. Convert with:\n  pnpm cad ${JSON.stringify(inputPath)} ` +
        `--out ${JSON.stringify(path.relative(repo, outDir))} --asset-id ${assetId}\n`,
    );
  }
}

/** Read the finished asset back and check it against the bytes that were written. */
async function verify({ document: doc, outDir, inspection }) {
  const issues = [];
  if (doc.units !== 'm') issues.push(`manifest says units "${doc.units}"; TwinKit requires metres`);

  const glbPath = path.join(outDir, doc.glb.uri);
  const buffer = await readFile(glbPath).catch(() => undefined);
  if (!buffer) {
    issues.push(`manifest points at ${doc.glb.uri}, which does not exist`);
    return { issues, bytes: 0, measuredTriangles: 0 };
  }
  if (buffer.length !== doc.glb.bytes) issues.push(`glb.bytes says ${doc.glb.bytes}, file is ${buffer.length}`);
  if (doc.glb.sha256 && sha256(buffer) !== doc.glb.sha256) issues.push('glb.sha256 does not match the file');

  const json = readGlbJson(buffer);
  const measuredTriangles = countGlbTriangles(json);
  if (measuredTriangles === 0) issues.push('the GLB contains no triangles');
  if (doc.nodes.length !== inspection.occurrences.length) {
    issues.push(`manifest lists ${doc.nodes.length} nodes, the STEP has ${inspection.occurrences.length}`);
  }
  if (!doc.bounds) issues.push('no bounds; cameras and framing will not work');

  return { issues, bytes: buffer.length, measuredTriangles };
}

/** Manifest of a previous conversion into the same folder, if any. */
async function existingManifest(outDir) {
  try {
    return JSON.parse(await readFile(path.join(outDir, 'asset.manifest.json'), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    if (error instanceof SyntaxError) {
      throw new Error(`${path.join(outDir, 'asset.manifest.json')} exists but is not valid JSON.`);
    }
    throw error;
  }
}

async function importCad(values, positionals) {
  const input = values.input ?? positionals[0];
  if (!input) throw new Error('Missing source file. Pass one, e.g. `pnpm cad part.stp`.');

  const inputPath = path.resolve(input);
  const info = await stat(inputPath).catch(() => undefined);
  if (!info?.isFile()) throw new Error(`No such file: ${input}`);

  const extension = path.extname(inputPath).toLowerCase();
  if (!SOURCE_EXTENSIONS.has(extension)) {
    throw new Error(`Unsupported source "${path.basename(inputPath)}": pass .stp/.step, or a .glb/.gltf export.`);
  }
  if (values.preset !== 'web' && values.preset !== 'high') {
    throw new Error(`Unknown preset "${values.preset}": use web or high.`);
  }

  const outDir = values.out
    ? path.resolve(values.out)
    : path.join(repo, 'assets', libraryFolderName(path.parse(inputPath).name));

  const existing = await existingManifest(outDir);
  const assetId = values['asset-id'] ?? existing?.assetId ?? defaultAssetId(path.basename(inputPath));
  const version = values.version ?? (existing ? bumpPatch(existing.version) : '1.0.0');
  const displayName = values['display-name'] ?? existing?.displayName;

  const owner = await findAssetIdOwner({
    repo,
    assetId,
    excludePath: path.join(outDir, 'asset.manifest.json'),
  });
  if (owner) {
    throw new Error(
      `Asset id "${assetId}" already belongs to ${path.relative(repo, owner)}. ` +
        'Pass --asset-id for this part, or --out to re-convert that one in place.',
    );
  }

  // Preflight runs before mkdir: a file with no geometry must not leave an
  // empty folder behind that looks like a conversion someone forgot to finish.
  const inspectStarted = performance.now();
  const inspection = JSON.parse(await runStep2glb(['inspect', inputPath]));
  const inspectMs = performance.now() - inspectStarted;
  const report = preflight(inspection);

  printPreflight({
    inputPath: path.relative(repo, inputPath),
    sourceBytes: info.size,
    inspection,
    report,
    outDir,
    assetId,
    version,
    preset: values.preset,
    dryRun: values['dry-run'],
  });

  if (report.meshed.length === 0) {
    throw new Error('Nothing to convert: the STEP has no meshes. See the warning above.');
  }
  if (values['dry-run']) return;

  const existedBefore = Boolean(existing) || (await stat(outDir).then(() => true).catch(() => false));
  const buildStarted = performance.now();
  let document;
  try {
    document = await convert({
      input: inputPath,
      outDir,
      preset: values.preset,
      mapping: values.mapping ? path.resolve(values.mapping) : undefined,
      anchorsPath: values.anchors ? path.resolve(values.anchors) : undefined,
      assetId,
      assetVersion: version,
      displayName,
    });
  } catch (error) {
    if (!existedBefore) await rm(outDir, { recursive: true, force: true });
    throw new Error(`${error.message}${existedBefore ? '' : ' (removed the incomplete output folder)'}`);
  }
  const buildMs = performance.now() - buildStarted;

  const result = await verify({ document, outDir, inspection });

  process.stdout.write(
    `\nBuilt     ${path.relative(repo, path.join(outDir, document.glb.uri))} · ${formatBytes(result.bytes)} · ` +
      `${result.measuredTriangles.toLocaleString('en-US')} triangles in the GLB\n`,
  );
  process.stdout.write(`Timing    inspect ${formatSeconds(inspectMs)} · build ${formatSeconds(buildMs)}\n`);
  process.stdout.write(
    `Manifest  ${document.nodes.length} nodes · ${document.anchors?.length ?? 0} anchors · ` +
      `bounds [${document.bounds.min.map((n) => n.toFixed(3)).join(', ')}] … ` +
      `[${document.bounds.max.map((n) => n.toFixed(3)).join(', ')}]\n`,
  );

  if (result.issues.length > 0) {
    process.stdout.write('Checks    FAILED\n');
    for (const issue of result.issues) process.stdout.write(`  ! ${issue}\n`);
  } else {
    process.stdout.write('Checks    units m · size · sha256 · node count · triangles · bounds\n');
  }

  const bindable = document.nodes.filter((node) => node.kind === 'part' && Number.isInteger(node.meshIndex));
  if (bindable.length > 0) {
    process.stdout.write(`\nBindable parts (use as assetNodeId in an assembly draft):\n`);
    for (const node of bindable.slice(0, MAX_REPORTED_PARTS)) {
      process.stdout.write(`  ${node.id}  ${printable(node.name ?? node.id).slice(0, 42)}\n`);
    }
    if (bindable.length > MAX_REPORTED_PARTS) {
      process.stdout.write(`  … ${bindable.length - MAX_REPORTED_PARTS} more in ${path.relative(repo, outDir)}/asset.manifest.json\n`);
    }
  }

  if (values['no-build']) {
    process.stdout.write('\nLibrary not rebuilt (--no-build).\n');
  } else {
    const { manifests, glbCount } = await buildLibrary({ root: repo });
    process.stdout.write(`\nLibrary   ${manifests.length} asset(s), ${glbCount} GLB(s) -> apps/studio/public/library\n`);
  }
  process.stdout.write('Next      pnpm studio · place it in an assembly, then bind the parts above\n');

  if (result.issues.length > 0) process.exitCode = 1;
}

function main() {
  const args = process.argv.slice(2);
  while (args[0] === '--') args.shift();

  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      input: { type: 'string', short: 'i' },
      out: { type: 'string', short: 'o' },
      'asset-id': { type: 'string' },
      version: { type: 'string' },
      'display-name': { type: 'string' },
      preset: { type: 'string', default: 'web' },
      mapping: { type: 'string' },
      anchors: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      'no-build': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) {
    process.stdout.write(USAGE);
    return;
  }

  importCad(values, positionals).catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();
