#!/usr/bin/env node
/**
 * One-command local test stack.
 *
 *   node scripts/dev-stack.mjs
 *   node scripts/dev-stack.mjs --with-registry
 *
 * Starts, in order: mock business backend -> Twin -> Viewer -> Studio.
 * Ctrl+C stops every child. The browser never sees the backend credential:
 * the Twin process owns it, exactly as in the documented deployment.
 */
import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));

if (args.has('--help') || args.has('-h')) {
  process.stdout.write(`Usage: node scripts/dev-stack.mjs [options]

Options:
      --with-registry   also start the registry on 8790 (memory store)
      --no-convert      skip the CAD conversion queue service (8793)
      --no-studio       skip Studio (5188)
      --no-viewer       skip Viewer (5182)
      --no-backend      skip the mock business backend (8792)
      --no-twin         skip Twin (8791)
  -h, --help            show this help

Environment overrides:
  STUDIO_PORT, VIEWER_PORT, TWIN_PORT, BACKEND_PORT, REGISTRY_PORT
  TWIN_TELEMETRY_TOKEN, TWIN_CONTROL_TOKEN, MOCK_REJECT_NODES
  STUDIO_PUBLIC_DIR (Studio publicDir), TWIN_LIBRARY (Twin catalog)
  TWIN_DEFINITION (definition file; relative paths resolve from the repository)
    default: examples/valve-assembly/Assembly_Definition.json
`);
  process.exit(0);
}

const port = (name, fallback) => Number(process.env[name] ?? fallback);
const ports = {
  studio: port('STUDIO_PORT', 5188),
  viewer: port('VIEWER_PORT', 5182),
  twin: port('TWIN_PORT', 8791),
  backend: port('BACKEND_PORT', 8792),
  registry: port('REGISTRY_PORT', 8790),
  convert: port('CONVERT_PORT', 8793),
};
const base = (kind, number) => `http://127.0.0.1:${number}`;
const urls = {
  studio: base('studio', ports.studio),
  viewer: base('viewer', ports.viewer),
  twin: base('twin', ports.twin),
  backend: base('backend', ports.backend),
  registry: base('registry', ports.registry),
  convert: base('convert', ports.convert),
};

const telemetryToken = process.env.TWIN_TELEMETRY_TOKEN ?? 'e2e_telemetry_credential_32_chars';
const controlToken = process.env.TWIN_CONTROL_TOKEN ?? 'e2e_control_credential_32_chars_ok';
const rejectNodes = process.env.MOCK_REJECT_NODES ?? 'valve_stem_01';
const signal = 'PLC.valve_01_status';
// Twin reads the same catalog Studio shows: one library, so "the asset is in
// Studio" and "the asset can be served" cannot drift apart. TWIN_LIBRARY
// overrides it when a frozen QA set is wanted.
const library = process.env.TWIN_LIBRARY
  ? path.resolve(repo, process.env.TWIN_LIBRARY)
  : path.join(repo, 'apps/studio/public/library/catalog.json');
const definition = path.resolve(repo, process.env.TWIN_DEFINITION ?? 'examples/valve-assembly/Assembly_Definition.json');

// Fail before spawning any service: local development must not depend on QA output.
if (!args.has('--no-twin')) {
  for (const [label, file] of [['TWIN_DEFINITION', definition], ['TWIN_LIBRARY', library]]) {
    try {
      if (!(await stat(file)).isFile()) throw new Error('not a regular file');
    } catch (error) {
      process.stderr.write(`Invalid ${label}: ${file}\n${error.message}\nSet ${label} to an existing file before starting the stack.\n`);
      process.exit(1);
    }
  }
}

const env = { ...process.env };
let services = [];

if (!args.has('--no-backend')) {
  services.push({
    name: 'mock-backend',
    cmd: process.execPath,
    args: [
      path.join(repo, 'scripts/mock-control-backend.js'),
      '--port', String(ports.backend),
      '--twin-url', urls.twin,
      '--telemetry-token', telemetryToken,
      '--signal', signal,
      '--reject', rejectNodes,
      '--allow', 'valve_stem_01,valve_handwheel_01',
      '--store', path.join(repo, '.workbuddy/viewer-qa/twin-control/control-store.json'),
      '--audit-limit', '500',
      '--delay', '300',
    ],
    cwd: repo,
    env: { ...env, MOCK_CONTROL_TOKEN: controlToken },
    ready: `${urls.backend}/health`,
  });
}

if (!args.has('--no-twin')) {
  services.push({
    name: 'twin',
    cmd: process.execPath,
    args: [path.join(repo, 'apps/twin/dist/main.js'), '--definition', definition],
    cwd: path.join(repo, 'apps/twin'),
    env: {
      ...env,
      PORT: String(ports.twin),
      HOST: '127.0.0.1',
      TWIN_LIBRARY: library,
      TWIN_TELEMETRY_TOKEN: telemetryToken,
      TWIN_TELEMETRY_SIGNALS: signal,
      TWIN_CONTROL_BACKEND_URL: `${urls.backend}/control`,
      TWIN_CONTROL_TOKEN: controlToken,
      TWIN_CONTROL_NODES: 'valve_stem_01,valve_handwheel_01',
    },
    ready: `${urls.twin}/health`,
  });
}

if (!args.has('--no-viewer')) {
  services.push({
    name: 'viewer',
    cmd: process.execPath,
    args: [
      path.join(repo, 'apps/viewer/node_modules/vite/bin/vite.js'),
      'preview', '--host', '127.0.0.1', '--port', String(ports.viewer), '--strictPort',
    ],
    cwd: path.join(repo, 'apps/viewer'),
    env,
    ready: urls.viewer,
  });
}

if (!args.has('--no-studio')) {
  services.push({
    name: 'studio',
    cmd: process.execPath,
    args: [path.join(repo, 'scripts/dev/start-studio.mjs')],
    cwd: repo,
    env: { ...env, STUDIO_PORT: String(ports.studio) },
    ready: urls.studio,
  });
}

if (!args.has('--no-convert')) {
  services.push({
    name: 'convert',
    cmd: process.execPath,
    args: [path.join(repo, 'scripts/convert-http.mjs'), '--port', String(ports.convert)],
    cwd: repo,
    env,
    ready: `${urls.convert}/health`,
  });
}

if (args.has('--with-registry')) {
  services.push({
    name: 'registry',
    cmd: process.execPath,
    args: [path.join(repo, 'apps/registry/dist/main.js'), '--port', String(ports.registry), '--store', 'memory'],
    cwd: repo,
    env,
    ready: `${urls.registry}/health`,
  });
}

async function reachable(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(900) });
    return response.ok;
  } catch {
    return false;
  }
}

async function waitReady(service, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await reachable(service.ready)) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${service.name} did not become ready at ${service.ready}`);
}

const occupied = [];
for (const service of services) {
  if (await reachable(service.ready)) occupied.push(`${service.name} (${service.ready})`);
}
if (occupied.length > 0) {
  process.stderr.write(`Already running: ${occupied.join(', ')}\nStop those processes first.\n`);
  process.exitCode = 1;
  process.exit();
}

const children = [];
let stopping = false;

function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children) {
    if (!child.killed) child.kill('SIGTERM');
  }
  setTimeout(() => process.exit(code), 400).unref();
}

for (const service of services) {
  const child = spawn(service.cmd, service.args, {
    cwd: service.cwd,
    env: service.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  const prefix = (buffer) => String(buffer).split(/\r?\n/).filter(Boolean)
    .forEach((line) => process.stdout.write(`[${service.name}] ${line}\n`));
  child.stdout?.on('data', prefix);
  child.stderr?.on('data', (buffer) => String(buffer).split(/\r?\n/).filter(Boolean)
    .forEach((line) => process.stderr.write(`[${service.name}] ${line}\n`)));
  child.on('exit', (code, signal) => {
    if (!stopping) {
      process.stderr.write(`[${service.name}] exited (${signal ?? code})\n`);
      shutdown(1);
    }
  });
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

try {
  await Promise.all(services.map((service) => waitReady(service)));
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  shutdown(1);
  await new Promise((resolve) => setTimeout(resolve, 600));
  process.exit(1);
}

process.stdout.write('\nLocal test stack ready:\n');
for (const service of services) {
  process.stdout.write(`  ${service.name.padEnd(13)} ${service.ready}\n`);
}
process.stdout.write(`\n  Studio  ${urls.studio}/#/assembly\n`);
process.stdout.write(`  Viewer  ${urls.viewer}/?twin=${urls.twin}\n`);
process.stdout.write(`  Library ${path.relative(repo, library)}\n\n`);
process.stdout.write('Ctrl+C stops every service.\n');
