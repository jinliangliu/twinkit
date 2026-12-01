#!/usr/bin/env node
/**
 * STEP -> Draco GLB + asset manifest.
 *
 * Uses step2glb as the parser: it is a real npm package, runs locally, requests
 * metres from the STEP reader and emits stable IDs for every occurrence.
 * No CAD parsing is implemented here.
 *
 * Output per asset:
 *   <outDir>/model.glb             Draco-compressed glTF 2.0 binary
 *   <outDir>/asset.manifest.json   asset-manifest.schema.json document
 */
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { deriveAnchorsForNodes, mergeAnchors, normalizeAnchors } from './lib/anchors.js';
import {
  centerOfBounds,
  computeGlbBounds,
  computeNodeBounds,
  countGlbTriangles,
  readGlbJson,
  roundBounds,
} from './lib/glb.js';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);

const USAGE = `Usage: node scripts/convert.js -i <model.step> -o <outDir> [options]

Options:
  -i, --input <path>       STEP or GLB source file
  -o, --out <dir>          Output directory (writes model.glb and asset.manifest.json)
      --asset-id <id>      Asset library id used by Assembly_Definition.assetId
      --asset-version <v>  Asset version, semver (default: 1.0.0)
      --display-name <s>   Human readable asset name shown in Studio
      --preset <name>      step2glb preset: web (default) or high
      --mapping <path>     Optional step2glb occurrence mapping JSON
      --anchors <path>     Optional anchor JSON; overrides derived anchors by id
      --baseline <path>    Optional uncompressed GLB used to report size reduction
  -h, --help               Show this help
`;

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

function slugify(value) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'asset';
}

/** Default library id, so a conversion never produces an unbindable asset. */
export function defaultAssetId(sourceName) {
  return `lib_${slugify(path.parse(sourceName).name)}_v1`;
}

function sourceTypeOf(fileName) {
  const extension = path.extname(fileName).toLowerCase();
  return extension === '.glb' || extension === '.gltf' ? 'gltf' : 'step';
}

/**
 * Normalize a step2glb manifest into the asset sidecar consumed by Studio and
 * Runtime. Bounds are measured from the produced GLB, never trusted from input.
 */
export function toAssetManifest({
  manifest,
  assetId = defaultAssetId('asset'),
  version = '1.0.0',
  displayName,
  sourceName = 'source.step',
  sourceType = 'step',
  glbName = 'model.glb',
  glbBytes,
  glbSha256,
  preset = 'web',
  baselineBytes,
  bounds,
  anchors,
  triangleCount = manifest.triangle_count,
}) {
  if (!manifest || !Array.isArray(manifest.occurrences)) {
    throw new TypeError('Invalid step2glb manifest: occurrences must be an array.');
  }
  if (manifest.units !== 'm') {
    throw new Error(`Unsupported manifest units: ${manifest.units}. TwinKit requires metres.`);
  }
  if (!Number.isInteger(glbBytes) || glbBytes < 1) {
    throw new TypeError('glbBytes must be a positive integer.');
  }

  const reductionPercent = baselineBytes && baselineBytes > 0
    ? Number((((baselineBytes - glbBytes) / baselineBytes) * 100).toFixed(1))
    : undefined;

  return {
    schemaVersion: 1,
    assetId,
    version,
    ...(displayName ? { displayName } : {}),
    units: manifest.units,
    rootId: manifest.root_id,
    triangleCount,
    glb: {
      uri: glbName,
      bytes: glbBytes,
      ...(glbSha256 ? { sha256: glbSha256 } : {}),
    },
    source: {
      type: sourceType,
      name: sourceName,
      ...(manifest.source_sha256 ? { sha256: manifest.source_sha256 } : {}),
    },
    ...(bounds ? { bounds } : {}),
    ...(anchors && anchors.length > 0 ? { anchors } : {}),
    nodes: manifest.occurrences.map((occurrence) => ({
      id: occurrence.id,
      ...(occurrence.source_name ? { name: occurrence.source_name } : {}),
      ...(occurrence.parent_id ? { parentId: occurrence.parent_id } : {}),
      kind: occurrence.node_kind,
      meshIndex: occurrence.mesh_index ?? null,
      transform: occurrence.transform,
    })),
    compression: {
      preset,
      glbBytes,
      ...(baselineBytes ? { baselineBytes } : {}),
      ...(reductionPercent === undefined ? {} : { reductionPercent }),
    },
  };
}

export function resolveStep2glbCli() {
  // step2glb does not export ./package.json; resolve its main module instead.
  const mainPath = require.resolve('step2glb');
  return path.join(path.dirname(mainPath), 'cli.mjs');
}

/**
 * The limits step2glb can hit, in the words an operator can act on.
 *
 * It reports a breach as `occurrence limit exceeded` and nothing else: no
 * count, no limit, no hint. In the import panel that reads like a corrupt file,
 * when the real answer is "this assembly is too large for this converter" — and
 * the number is not something anyone should have to look up in node_modules.
 * Only the known breaches are translated; an unfamiliar failure keeps its own
 * message, because inventing an explanation is worse than showing a raw one.
 */
const STEP2GLB_LIMITS = [
  {
    pattern: /occurrence limit exceeded/i,
    explain:
      'the assembly has more than 512 occurrences, the limit in step2glb 0.2.0 — split it into sub-assemblies, or raise LIMITS.maxOccurrences in the converter',
  },
  {
    pattern: /triangle limit exceeded/i,
    explain:
      'the mesh exceeds 2,000,000 triangles, the limit in step2glb 0.2.0 — convert with a coarser tessellation, or split the assembly',
  },
  {
    pattern: /(aggregate )?vertex limit exceeded/i,
    explain:
      'the mesh exceeds 2,000,000 vertices, the limit in step2glb 0.2.0 — convert with a coarser tessellation, or split the assembly',
  },
  {
    pattern: /assembly depth limit exceeded/i,
    explain:
      'the assembly is nested deeper than 32 levels, the limit in step2glb 0.2.0 — flatten the sub-assembly tree before converting',
  },
  {
    pattern: /STEP import failed/i,
    explain:
      'step2glb could not read the STEP file — check that it is ISO 10303-21 text and that its parts carry geometry',
  },
];

/**
 * Turn a step2glb failure into a sentence, or `undefined` when it is not one of
 * the limits. `phase` is the subcommand (`inspect` or `build`), because the same
 * breach means different work depending on where it stopped.
 */
export function explainStep2glbFailure(stderr, phase) {
  const text = String(stderr ?? '');
  const hit = STEP2GLB_LIMITS.find((item) => item.pattern.test(text));
  return hit ? `Conversion stopped in ${phase}: ${hit.explain}.` : undefined;
}

/**
 * Run the step2glb CLI and return its stdout. `args[0]` is the subcommand.
 *
 * `signal` lets a queue cancel a running conversion: execFile kills the child
 * and rejects with an abort error, which the caller reports as "cancelled"
 * rather than "failed".
 */
export async function runStep2glb(args, signal) {
  const cliPath = resolveStep2glbCli();
  try {
    const { stdout } = await execFileAsync(process.execPath, [cliPath, ...args], {
      maxBuffer: 64 * 1024 * 1024,
      ...(signal ? { signal } : {}),
    });
    return stdout;
  } catch (error) {
    if (signal?.aborted) {
      const abort = new Error('Conversion cancelled.');
      abort.name = 'AbortError';
      throw abort;
    }
    // The raw output stays reachable through `cause`: the panel shows the
    // sentence, the CLI still prints what step2glb actually said.
    const explained = explainStep2glbFailure(error.stderr ?? error.message, args[0]);
    if (explained) throw new Error(explained, { cause: error });
    const detail = error.stderr ? `\n${error.stderr}` : '';
    throw new Error(`step2glb ${args[0]} failed: ${error.message}${detail}`);
  }
}

/** Convert one source into <outDir>/model.glb and <outDir>/asset.manifest.json. */
export async function convert({
  input,
  outDir,
  preset = 'web',
  mapping,
  baselinePath,
  anchorsPath,
  assetId,
  assetVersion = '1.0.0',
  displayName,
  /** Optional progress sink. Phases are real boundaries in this pipeline. */
  onPhase,
  /** Optional cancellation signal, forwarded to every step2glb child. */
  signal,
}) {
  if (preset !== 'web' && preset !== 'high') {
    throw new Error(`Unknown preset: ${preset}. Use web or high.`);
  }

  await mkdir(outDir, { recursive: true });
  const sourceName = path.basename(input);
  onPhase?.({ phase: 'inspect', progress: 5, message: 'Reading CAD structure' });
  const manifestText = await runStep2glb(['inspect', input], signal);
  const manifest = JSON.parse(manifestText);
  onPhase?.({
    phase: 'inspect',
    progress: 33,
    message: `${manifest.occurrences?.length ?? 0} occurrences found`,
  });

  const glbName = 'model.glb';
  const glbPath = path.join(outDir, glbName);
  const buildArgs = ['build', input, '--out', glbPath, '--preset', preset];
  if (mapping) buildArgs.push('--mapping', mapping);
  onPhase?.({ phase: 'build', progress: 38, message: 'Tessellating and compressing' });
  await runStep2glb(buildArgs, signal);
  onPhase?.({ phase: 'build', progress: 66, message: 'GLB written' });

  const glbBytes = (await stat(glbPath)).size;
  const glbBuffer = await readFile(glbPath);
  const baselineBytes = baselinePath ? (await stat(baselinePath)).size : undefined;

  const glbJson = readGlbJson(glbBuffer);
  const bounds = roundBounds(computeGlbBounds(glbJson));
  // Count triangles from the GLB, not from the inspect pass: `build` tessellates
  // at the preset's deflection, so the two numbers differ and only one of them
  // describes the mesh that will be drawn.
  const triangleCount = countGlbTriangles(glbJson);
  const authored = anchorsPath
    ? normalizeAnchors(JSON.parse(await readFile(anchorsPath, 'utf8')), path.basename(anchorsPath))
    : [];

  const document = toAssetManifest({
    manifest,
    assetId: assetId ?? defaultAssetId(sourceName),
    version: assetVersion,
    ...(displayName ? { displayName } : {}),
    sourceName,
    sourceType: sourceTypeOf(sourceName),
    glbName,
    glbBytes,
    glbSha256: sha256(glbBuffer),
    preset,
    baselineBytes,
    bounds,
    triangleCount,
  });

  const nodeBounds = computeNodeBounds(glbJson);
  // A baked STEP export writes identity transforms for every occurrence and
  // leaves the geometry in machine coordinates, so "rotate the node" means
  // "orbit the whole machine". Record each part's own geometry centre as the
  // default pivot; Studio can override it, and a joint that needs a real shaft
  // line gets one from a human, not from a bounding box.
  for (const node of document.nodes) {
    if (node.meshIndex === null) continue;
    const box = nodeBounds.get(node.id) ?? (node.name ? nodeBounds.get(node.name) : undefined);
    const pivot = centerOfBounds(box);
    if (pivot) node.pivot = pivot;
  }

  // Anchors are derived from each part's own bounds, in the same root frame the
  // draft uses; authored ones replace a derived anchor with the same id.
  const anchors = mergeAnchors(deriveAnchorsForNodes(nodeBounds, document.nodes), authored);
  if (anchors.length > 0) document.anchors = anchors;

  await writeFile(
    path.join(outDir, 'asset.manifest.json'),
    `${JSON.stringify(document, null, 2)}\n`,
  );
  return document;
}

function main() {
  // pnpm run passes a literal `--` when invoked as `pnpm convert -- -i ...`.
  const args = process.argv.slice(2);
  while (args[0] === '--') args.shift();

  const { values } = parseArgs({
    args,
    options: {
      input: { type: 'string', short: 'i' },
      out: { type: 'string', short: 'o' },
      'asset-id': { type: 'string' },
      'asset-version': { type: 'string', default: '1.0.0' },
      'display-name': { type: 'string' },
      preset: { type: 'string', default: 'web' },
      mapping: { type: 'string' },
      baseline: { type: 'string' },
      anchors: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) {
    process.stdout.write(USAGE);
    return;
  }
  if (!values.input || !values.out) {
    process.stderr.write(USAGE);
    process.exitCode = 2;
    return;
  }

  convert({
    input: values.input,
    outDir: values.out,
    preset: values.preset,
    mapping: values.mapping,
    baselinePath: values.baseline,
    anchorsPath: values.anchors,
    assetId: values['asset-id'],
    assetVersion: values['asset-version'],
    displayName: values['display-name'],
  })
    .then((document) => {
      process.stdout.write(`${JSON.stringify(document, null, 2)}\n`);
    })
    .catch((error) => {
      process.stderr.write(`${error.message}\n`);
      // The panel shows the sentence; whoever ran the CLI still gets the
      // converter's own output, which is what a bug report needs.
      const stderr = error.cause?.stderr;
      if (stderr) process.stderr.write(`${stderr}\n`);
      process.exitCode = 1;
    });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();
