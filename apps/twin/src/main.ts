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
 *   TWIN_TELEMETRY_TOKEN    bearer token for POST /telemetry (disabled when unset)
 *   TWIN_TELEMETRY_SIGNALS  comma-separated exact signal names (required with the token)
 *   TWIN_TELEMETRY_STALE_AFTER_MS  age limit for applied telemetry (default 5000)
 *   TWIN_RELOAD_TOKEN       separate bearer token for POST /reload (disabled when unset)
 *   TWIN_PRESENT_TOKEN      independent token for POST /present (disabled when unset)
 *   TWIN_MOTION_TOKEN       optional bearer token for POST /motion. Unset keeps the
 *                           route open so a read-only viewer can drive the published
 *                           clip; set it to stop anonymous playhead changes.
 *   TWIN_ALLOW_ORIGIN       CORS origin for browser clients (default "*"). Set it to
 *                           the viewer's origin when this twin is reachable from a
 *                           page that must not be able to POST /control.
 *   TWIN_CONTROL_BACKEND_URL  business backend /control endpoint (enables POST /control)
 *   TWIN_CONTROL_TOKEN      server-side bearer token for that backend
 *   TWIN_CONTROL_NODES      optional comma-separated allow-list of node ids
 *   TWINKIT_SITE            JSON origin: {"latitude":..,"longitude":..,"height":..,"heading":..}
 *                           omitted means the assembly is not placed on the Earth
 */
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { TwinService, type ControlAck, type TwinInput, type TwinWriteAccess } from './server.js';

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
      --site <json>       WGS84 origin {latitude, longitude, height, heading}; or TWINKIT_SITE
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

function readWriteAccess(env: NodeJS.ProcessEnv, registryToken: string | undefined): TwinWriteAccess {
  const token = env.TWIN_TELEMETRY_TOKEN;
  const signals = env.TWIN_TELEMETRY_SIGNALS;
  const reloadToken = env.TWIN_RELOAD_TOKEN;
  const presentToken = env.TWIN_PRESENT_TOKEN;
  const motionToken = env.TWIN_MOTION_TOKEN;
  if (presentToken && [registryToken, token, reloadToken, env.TWIN_CONTROL_TOKEN].includes(presentToken)) {
    throw new Error('Twin presentation token must be distinct from every other credential.');
  }
  if (motionToken && [registryToken, token, reloadToken, presentToken, env.TWIN_CONTROL_TOKEN].includes(motionToken)) {
    throw new Error('Twin motion token must be distinct from every other credential.');
  }
  if ((token === undefined) !== (signals === undefined)) {
    throw new Error('Set TWIN_TELEMETRY_TOKEN and TWIN_TELEMETRY_SIGNALS together, or unset both.');
  }
  if (registryToken && (registryToken === token || registryToken === reloadToken)) {
    throw new Error('Twin write tokens must be distinct from the registry token.');
  }
  return {
    ...(token !== undefined && signals !== undefined
      ? { telemetry: { token, signals: signals.split(',').map((signal) => signal.trim()) } }
      : {}),
    ...(reloadToken !== undefined ? { reloadToken } : {}),
    ...(presentToken !== undefined ? { presentToken } : {}),
    ...(motionToken !== undefined ? { motionToken } : {}),
  };
}

function readControl(
  env: NodeJS.ProcessEnv,
  registryToken: string | undefined,
  telemetryToken: string | undefined,
  reloadToken: string | undefined,
): { backendUrl: string; token: string; nodes?: string[] } | undefined {
  const url = env.TWIN_CONTROL_BACKEND_URL;
  const token = env.TWIN_CONTROL_TOKEN;
  if ((url === undefined) !== (token === undefined)) {
    throw new Error('Set TWIN_CONTROL_BACKEND_URL and TWIN_CONTROL_TOKEN together, or unset both.');
  }
  if (url === undefined || token === undefined) return undefined;
  if (registryToken && registryToken === token ||
      telemetryToken && telemetryToken === token ||
      reloadToken && reloadToken === token) {
    throw new Error('Twin control token must be distinct from every other credential.');
  }
  const rawNodes = env.TWIN_CONTROL_NODES;
  const nodes = rawNodes === undefined
    ? undefined
    : rawNodes.split(',').map((node) => node.trim()).filter(Boolean);
  if (nodes !== undefined && nodes.length === 0) {
    throw new Error('TWIN_CONTROL_NODES must list at least one node when set.');
  }
  return { backendUrl: url, token, ...(nodes ? { nodes } : {}) };
}

/** The only place that knows the business backend's credential. */
function controlTransport(config: NonNullable<ReturnType<typeof readControl>>) {
  return async (request: unknown): Promise<ControlAck> => {
    const response = await fetch(config.backendUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${config.token}`,
      },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(8_000),
    });
    const body = await response.json().catch(() => undefined) as ControlAck | { error?: { message?: string } } | undefined;
    if (!response.ok) {
      const message = body && typeof body === 'object'
        ? (body as { error?: { message?: string } }).error?.message
        : undefined;
      throw new Error(message ?? `Control backend answered HTTP ${response.status}.`);
    }
    return body as ControlAck;
  };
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
      site: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) {
    process.stdout.write(USAGE);
    return;
  }

  const registryToken = values.token ?? process.env.REGISTRY_TOKEN;
  const writeAccess = readWriteAccess(process.env, registryToken);
  const control = readControl(
    process.env,
    registryToken,
    process.env.TWIN_TELEMETRY_TOKEN,
    process.env.TWIN_RELOAD_TOKEN,
  );
  const registry = values.registry ?? process.env.REGISTRY_URL;
  const libraryPath = values.library ?? process.env.TWIN_LIBRARY ?? defaultLibrary();
  const libraryFile = libraryPath ? path.resolve(libraryPath) : undefined;
  const loadCatalog = async (): Promise<Pick<TwinInput, 'assets'>> => {
    const assets = await loadAssets(libraryFile);
    return assets ? { assets } : {};
  };

  let load: () => Promise<TwinInput>;
  if (values.definition) {
    const file = path.resolve(values.definition);
    load = async () => ({
      definition: JSON.parse(await readFile(file, 'utf8')),
      ...await loadCatalog(),
      label: `${path.basename(file)}`,
    });
    process.stdout.write(`serving ${file}\n`);
  } else {
    if (!registry) throw new Error('Pass --registry <url> or --definition <file>.');

    const headers: Record<string, string> = registryToken ? { authorization: `Bearer ${registryToken}` } : {};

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
        ...await loadCatalog(),
        label: `${payload.assembly.assemblyId}@${payload.assembly.version} (registry)`,
      };
    };
    process.stdout.write(`serving ${assemblyId} from ${registry}\n`);
  }

  // Placement comes from deployment configuration, not from the document, so
  // one published definition can serve different surveyed sites.
  const rawSite = values.site ?? process.env.TWINKIT_SITE;
  let site: unknown;
  if (rawSite !== undefined) {
    try {
      site = JSON.parse(rawSite);
    } catch (error) {
      throw new Error(`TWINKIT_SITE must be JSON: {"latitude":31.23,"longitude":121.47,"height":4}. ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // Serve asset manifests and GLBs on the same origin as the definition.
  const libraryDir = libraryPath ? path.dirname(path.resolve(libraryPath)) : undefined;
  const timeout = process.env.TWIN_TELEMETRY_STALE_AFTER_MS;
  const precision = process.env.TWIN_STATE_PRECISION;
  const allowOrigin = process.env.TWIN_ALLOW_ORIGIN;
  const twin = await TwinService.create({
    load, writeAccess,
    ...(allowOrigin ? { allowOrigin } : {}),
    ...(libraryDir ? { libraryDir } : {}),
    ...(site === undefined ? {} : { origin: site }),
    ...(control
      ? { control: { transport: controlTransport(control), ...(control.nodes ? { nodes: control.nodes } : {}) } }
      : {}),
    ...(timeout === undefined ? {} : { telemetryStaleAfterMs: /^\d+$/.test(timeout) ? Number(timeout) : NaN }),
    // Unset keeps full precision. A non-numeric value is passed through as NaN
    // so startup fails loudly instead of silently serving the default.
    ...(precision === undefined ? {} : { statePrecision: /^\d+$/.test(precision) ? Number(precision) : NaN }),
  });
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
        `  GET /health  GET /scene  GET /definition  GET /state  GET /geo  GET /events  POST /telemetry  POST /reload` +
        `  POST /motion  POST /present${control ? '  POST /control' : ''}\n` +
        `  geo: ${site === undefined ? 'not placed on the Earth (set TWINKIT_SITE)' : 'placed — GET /geo for the scene→ECEF matrix'}\n`,
    );
    // `*` is the default because the shipped viewer is served from another
    // origin. That is only safe while nothing here can be commanded, so say so
    // once when a control backend makes it matter.
    if (!allowOrigin && control && host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
      process.stdout.write(
        '  warning: POST /control is reachable from any origin; set TWIN_ALLOW_ORIGIN to the viewer origin\n',
      );
    }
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
