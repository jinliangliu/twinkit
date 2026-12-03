#!/usr/bin/env node
/**
 * Report — and optionally delete — assets that no published definition uses.
 *
 *   node scripts/gc-assets.mjs --library ./library --registry http://127.0.0.1:8790
 *   node scripts/gc-assets.mjs --library ./library --registry … --apply
 *   node scripts/gc-assets.mjs --library ./library --definitions a.json b.json
 *
 * Default is a report. Deleting needs `--apply`, because the cost of a wrong
 * guess here is a plant scene that no longer loads, and a report you can read
 * before that happens.
 *
 * Every version counts as a reference, not just the active one: a dormant
 * version is what a rollback activates tomorrow.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  applyAssetGc,
  formatBytes,
  planAssetGc,
  readCatalog,
} from './lib/asset-gc.js';

function usage(message) {
  if (message) process.stderr.write(`gc-assets: ${message}\n`);
  process.stderr.write(
    'usage: node scripts/gc-assets.mjs --library <dir> [--registry <url>] [--definitions <file>…]\n'
      + '                              [--token <token>] [--apply] [--json]\n'
      + '\n'
      + '  --library      directory holding catalog.json and glb/ (required)\n'
      + '  --registry     registry base URL; every assembly and every version is read\n'
      + '  --definitions  definition JSON file(s) instead of a registry (offline, repeatable)\n'
      + '  --token        registry bearer token (default: REGISTRY_TOKEN)\n'
      + '  --apply        delete what the report lists; without it nothing is touched\n'
      + '  --json         machine-readable report\n',
  );
  process.exitCode = 2;
}

function parseArgv(argv) {
  const options = { definitions: [], apply: false, json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--library') options.library = argv[index += 1];
    else if (arg === '--registry') options.registry = argv[index += 1];
    else if (arg === '--token') options.token = argv[index += 1];
    else if (arg === '--definitions') {
      // Consume everything up to the next flag, so `--definitions a.json b.json`
      // works as written in the usage line.
      while (argv[index + 1] && !argv[index + 1].startsWith('--')) {
        options.definitions.push(argv[index += 1]);
      }
    } else if (arg === '--apply') options.apply = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '-h' || arg === '--help') return { help: true };
    else return { error: `unknown argument: ${arg}` };
  }
  return options;
}

async function fetchJson(url, token) {
  const response = await fetch(url, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  if (response.status === 401 || response.status === 403) {
    throw new Error(`${url} refused the token (${response.status}); pass --token or set REGISTRY_TOKEN.`);
  }
  if (!response.ok) throw new Error(`${url} answered ${response.status} ${response.statusText}.`);
  return response.json();
}

/** Every published version of every assembly. Far more than the active one. */
async function definitionsFromRegistry(base, token) {
  const origin = new URL(base);
  const url = (pathname) => new URL(pathname, origin).toString();

  const { assemblies } = await fetchJson(url('/assemblies'), token);
  if (!Array.isArray(assemblies)) throw new Error(`${base}/assemblies did not return an array.`);

  const definitions = [];
  for (const summary of assemblies) {
    const assemblyId = encodeURIComponent(summary.assemblyId);
    const { versions } = await fetchJson(url(`/assemblies/${assemblyId}/versions`), token);
    for (const version of versions ?? []) {
      const id = encodeURIComponent(version.version);
      const { assembly } = await fetchJson(url(`/assemblies/${assemblyId}/versions/${id}`), token);
      if (!assembly?.definition) throw new Error(`Version ${summary.assemblyId}@${version.version} has no definition.`);
      definitions.push(assembly.definition);
    }
  }
  return { definitions, source: base };
}

async function definitionsFromFiles(files) {
  const definitions = [];
  for (const file of files) {
    const parsed = JSON.parse(await readFile(path.resolve(file), 'utf8'));
    // Accept the wrapped shape the registry serves as well as a bare definition.
    definitions.push(parsed.definition ?? parsed);
  }
  return definitions;
}

function report(plan, options) {
  const lines = [];
  lines.push(`library   ${options.library}`);
  lines.push(`sources   ${plan.definitions} definition version(s) from ${options.source}`);
  lines.push(`keep      ${plan.referenced.length} referenced asset id(s)`);

  for (const entry of plan.keep) {
    lines.push(`  keep    ${entry.assetId} v${entry.version}`);
  }
  for (const item of plan.remove) {
    lines.push(`  drop    ${item.assetId} v${item.version}  ${formatBytes(item.bytes)}`);
  }
  for (const orphan of plan.orphans) {
    lines.push(`  orphan  ${path.basename(orphan.file)}  ${formatBytes(orphan.bytes)}`);
  }
  for (const assetId of plan.missing) {
    lines.push(`  MISSING ${assetId} — referenced by a definition but not in the catalog`);
  }
  lines.push(`reclaim   ${formatBytes(plan.bytes)}`);
  return lines.join('\n');
}

async function main() {
  const options = parseArgv(process.argv.slice(2));
  if (options.help) return usage();
  if (options.error) return usage(options.error);
  if (!options.library) return usage('--library is required');
  if (!options.registry && options.definitions.length === 0) {
    return usage('pass --registry or --definitions; there is no default source of truth');
  }

  const libraryDir = path.resolve(options.library);
  const { file: catalogFile, entries } = await readCatalog(libraryDir);

  const token = options.token ?? process.env.REGISTRY_TOKEN;
  const fromRegistry = options.registry
    ? await definitionsFromRegistry(options.registry, token)
    : { definitions: [], source: 'definitions' };
  const fromFiles = options.definitions.length > 0
    ? await definitionsFromFiles(options.definitions)
    : [];

  const definitions = [...fromRegistry.definitions, ...fromFiles];
  const source = [
    options.registry ? options.registry : undefined,
    ...options.definitions,
  ].filter(Boolean).join(' + ');

  const plan = await planAssetGc({ libraryDir, entries, definitions });

  if (options.json) {
    process.stdout.write(`${JSON.stringify({ library: libraryDir, source, ...plan, catalogFile }, null, 2)}\n`);
  } else {
    process.stdout.write(`${report(plan, { library: libraryDir, source })}\n`);
  }

  if (plan.missing.length > 0) {
    process.stderr.write(
      `gc-assets: ${plan.missing.length} referenced asset id(s) are missing from the catalog — ` +
        'the library is broken, and deleting will not fix that.\n',
    );
    process.exitCode = 1;
  }

  if (!options.apply) {
    if (!options.json) process.stdout.write('\ndry run — pass --apply to delete\n');
    return;
  }

  const result = await applyAssetGc({ libraryDir, catalogFile, entries, plan });
  if (!options.json) {
    process.stdout.write(
      `\ndeleted ${result.removed} asset(s) and ${result.orphans} orphan file(s); `
        + `catalog now lists ${result.remaining}\n`,
    );
  }
}

main().catch((error) => {
  process.stderr.write(`gc-assets failed: ${error.message}\n`);
  process.exitCode = 1;
});
