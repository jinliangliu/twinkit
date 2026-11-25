#!/usr/bin/env node
/**
 * Twin service entry point.
 *
 * Two ways to get a definition: from the registry (the deployment path) or from
 * a file (offline, demos, tests). Telemetry arrives over HTTP; viewers fetch
 * `/definition` and subscribe to `/events`.
 *
 *   node apps/twin/dist/main.js --registry http://127.0.0.1:8790 --assembly tyz_station_001
 *   node apps/twin/dist/main.js --definition examples/valve-assembly/Assembly_Definition.json
 *
 * Environment:
 *   PORT, HOST              listen address (flags win)
 *   REGISTRY_URL            registry base url
 *   REGISTRY_TOKEN          bearer token for the registry
 *   TWIN_ASSEMBLY           assembly id to load (default: the only one in the registry)
 *   TWIN_LIBRARY            catalog.json whose manifests describe the assets
 */
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { TwinService, type TwinInput } from './server.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../..');

const USAGE = `Usage: node apps/twin/dist/main.js [options]

Options:
      --port <n>          Listen port (default 8791, or PORT)
      --host <addr>       Bind address (default 127.0.0.1, or HOST)
      --registry <url>    Registry base url; loads the assembly's active version
      --assembly <id>     Assembly to load (default: the only assembly in the registry)
      --definition <file> Load a definition from disk instead of the registry
      --library <file>    catalog.json describing the assets (default: the studio library)
      --token <value>     Bearer token for the registry
  -h, --help              Show this help
`;

interface RegistryAssembly {
  assembly: { assemblyId: string; version: string; definition: unknown };
}

interface RegistryList {
  assemblies: { assemblyId: string; activeVersion: string }[];
}

function defaultLibrary(): string | undefined {
  const candidate = path.join(repo, 'apps/studio/public/library/catalog.json');
  return existsSync(candidate) ? candidate : undefined;
}

async function loadAssets(libraryPath: string | undefined): Promise<unknown[] | undefined> {
  if (!libraryPath) return undefined;
  const payload = JSON.parse(await readFile(libraryPath, 'utf8'));
  if (!Array.isArray(payload)) throw new Error(`${libraryPath} must contain an array of asset manifests.`);
  return payload;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  while (args[0] === '--') args.shift();

  const { values } = parseArgs({
    args,
    options: {
      port: { type: 'string' },
      host: { type: 'string' },
      registry: { type: 'string' },
      assembly: { type: 'string' },
      definition: { type: 'string' },
      library: { type: 'string' },
      token: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) {
    process.stdout.write(USAGE);
    return;
  }

  const registry = values.registry ?? process.env.REGISTRY_URL;
  const libraryPath = values.library ?? process.env.TWIN_LIBRARY ?? defaultLibrary();
  const assets = await loadAssets(libraryPath ? path.resolve(libraryPath) : undefined);

  let load: () => Promise<TwinInput>;
  if (values.definition) {
    const file = path.resolve(values.definition);
    const definition = JSON.parse(await readFile(file, 'utf8'));
    load = async () => ({
      definition,
      ...(assets ? { assets } : {}),
      label: `${path.basename(file)}`,
    });
    process.stdout.write(`serving ${file}\n`);
  } else {
    if (!registry) throw new Error('Pass --registry <url> or --definition <file>.');

    const token = values.token ?? process.env.REGISTRY_TOKEN;
    const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};

    const resolveAssembly = async (): Promise<string> => {
      if (values.assembly ?? process.env.TWIN_ASSEMBLY) {
        return (values.assembly ?? process.env.TWIN_ASSEMBLY) as string;
      }
      const response = await fetch(`${registry}/assemblies`, { headers });
      if (!response.ok) throw new Error(`Registry ${registry} answered ${response.status}.`);
      const list = (await response.json()) as RegistryList;
      const [first] = list.assemblies;
      if (!first) throw new Error('Registry holds no assemblies.');
      if (list.assemblies.length > 1) {
        throw new Error(
          `Registry holds ${list.assemblies.length} assemblies; pass --assembly <id>. ` +
            `Known: ${list.assemblies.map((item) => item.assemblyId).join(', ')}`,
        );
      }
      return first.assemblyId;
    };

    const assemblyId = await resolveAssembly();
    load = async () => {
      const response = await fetch(`${registry}/assemblies/${encodeURIComponent(assemblyId)}`, { headers });
      if (!response.ok) throw new Error(`Registry answered ${response.status} for ${assemblyId}.`);
      const payload = (await response.json()) as RegistryAssembly;
      return {
        definition: payload.assembly.definition,
        ...(assets ? { assets } : {}),
        label: `${payload.assembly.assemblyId}@${payload.assembly.version} (registry)`,
      };
    };
    process.stdout.write(`serving ${assemblyId} from ${registry}\n`);
  }

  // The library folder is what makes the twin a one-stop origin for a viewer:/n  // it serves the manifests and the GLBs next to the definition.
  const libraryDir = libraryPath ? path.dirname(path.resolve(libraryPath)) : undefined;
  const twin = await TwinService.create({ load, ...(libraryDir ? { libraryDir } : {}) });
  const port = Number(values.port ?? process.env.PORT ?? 8791);
  const host = values.host ?? process.env.HOST ?? '127.0.0.1';

  const server = createServer((req, res) => {
    twin.handler(req, res).catch((error: Error) => {
      process.stderr.write(`twin request failed: ${error.message}\n`);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });

  server.listen(port, host, () => {
    process.stdout.write(
      `TwinKit twin ${twin.definition.assemblyId} v${twin.definition.version} on http://${host}:${port}\n` +
        `  GET /health  GET /definition  GET /state  GET /events  POST /telemetry  POST /reload\n`,
    );
  });

  const shutdown = (signal: string): void => {
    process.stdout.write(`\n${signal}: closing\n`);
    server.close(() => {
      void twin.close().finally(() => process.exit(0));
    });
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error: Error) => {
  process.stderr.write(`twin failed: ${error.message}\n`);
  process.exitCode = 1;
});
