#!/usr/bin/env node
/**
 * STEP -> Draco GLB + nodes.json.
 *
 * Uses step2glb as the parser: it is a real npm package, runs locally, requests
 * metres from the STEP reader and emits stable IDs for every occurrence.
 * No CAD parsing is implemented here.
 */
import { execFile } from 'node:child_process';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);

const USAGE = `Usage: node scripts/convert.js -i <model.step> -o <outDir> [options]

Options:
  -i, --input <path>      STEP or GLB source file
  -o, --out <dir>         Output directory (writes model.glb and nodes.json)
      --preset <name>     step2glb preset: web (default) or high
      --mapping <path>    Optional step2glb occurrence mapping JSON
      --baseline <path>   Optional uncompressed GLB used to report size reduction
  -h, --help              Show this help
`;

/** Normalize a step2glb manifest into the asset catalog document used by Studio. */
export function toNodesDocument({ manifest, sourceName, glbName, preset, glbBytes, baselineBytes }) {
  if (!manifest || !Array.isArray(manifest.occurrences)) {
    throw new TypeError('Invalid step2glb manifest: occurrences must be an array.');
  }
  if (manifest.units !== 'm') {
    throw new Error(`Unsupported manifest units: ${manifest.units}. TwinKit requires metres.`);
  }

  const reductionPercent = baselineBytes && baselineBytes > 0
    ? Number((((baselineBytes - glbBytes) / baselineBytes) * 100).toFixed(1))
    : undefined;

  return {
    schemaVersion: 1,
    generator: 'step2glb',
    source: sourceName,
    sourceSha256: manifest.source_sha256,
    units: manifest.units,
    preset,
    glb: glbName,
    rootId: manifest.root_id,
    triangleCount: manifest.triangle_count,
    nodes: manifest.occurrences.map((occurrence) => ({
      id: occurrence.id,
      name: occurrence.source_name,
      ...(occurrence.parent_id ? { parentId: occurrence.parent_id } : {}),
      definitionId: occurrence.definition_id,
      kind: occurrence.node_kind,
      meshIndex: occurrence.mesh_index,
      transform: occurrence.transform,
    })),
    compression: {
      glbBytes,
      ...(baselineBytes ? { baselineBytes } : {}),
      ...(reductionPercent === undefined ? {} : { reductionPercent }),
    },
  };
}

function resolveStep2glbCli() {
  // step2glb does not export ./package.json; resolve its main module instead.
  const mainPath = require.resolve('step2glb');
  return path.join(path.dirname(mainPath), 'cli.mjs');
}

async function runStep2glb(args) {
  const cliPath = resolveStep2glbCli();
  try {
    const { stdout } = await execFileAsync(process.execPath, [cliPath, ...args], {
      maxBuffer: 64 * 1024 * 1024,
    });
    return stdout;
  } catch (error) {
    const detail = error.stderr ? `\n${error.stderr}` : '';
    throw new Error(`step2glb ${args[0]} failed: ${error.message}${detail}`);
  }
}

/** Convert one source into <outDir>/model.glb and <outDir>/nodes.json. */
export async function convert({ input, outDir, preset = 'web', mapping, baselinePath }) {
  if (preset !== 'web' && preset !== 'high') {
    throw new Error(`Unknown preset: ${preset}. Use web or high.`);
  }

  await mkdir(outDir, { recursive: true });
  const manifestText = await runStep2glb(['inspect', input]);
  const manifest = JSON.parse(manifestText);

  const glbName = 'model.glb';
  const buildArgs = ['build', input, '--out', path.join(outDir, glbName), '--preset', preset];
  if (mapping) buildArgs.push('--mapping', mapping);
  await runStep2glb(buildArgs);

  const glbBytes = (await stat(path.join(outDir, glbName))).size;
  const baselineBytes = baselinePath ? (await stat(baselinePath)).size : undefined;
  const document = toNodesDocument({
    manifest,
    sourceName: path.basename(input),
    glbName,
    preset,
    glbBytes,
    baselineBytes,
  });

  await writeFile(path.join(outDir, 'nodes.json'), `${JSON.stringify(document, null, 2)}\n`);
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
      preset: { type: 'string', default: 'web' },
      mapping: { type: 'string' },
      baseline: { type: 'string' },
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
  })
    .then((document) => {
      process.stdout.write(`${JSON.stringify(document, null, 2)}\n`);
    })
    .catch((error) => {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();
