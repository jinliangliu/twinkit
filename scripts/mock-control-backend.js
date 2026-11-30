#!/usr/bin/env node
/**
 * Run the mock business backend.
 *
 *   node scripts/mock-control-backend.js \
 *     --twin-url http://127.0.0.1:8791 \
 *     --telemetry-token <same as the twin's TWIN_TELEMETRY_TOKEN>
 *
 * The twin then needs:
 *   TWIN_CONTROL_BACKEND_URL=http://127.0.0.1:8792/control
 *   TWIN_CONTROL_TOKEN=<the token passed to this script>
 */
import { parseArgs } from 'node:util';

import { createMockControlBackend, DEFAULT_CONTROL_SIGNAL } from './lib/mock-control-backend.js';

const USAGE = `Usage: node scripts/mock-control-backend.js [options]

Options:
      --port <n>            Listen port (default 8792, 0 picks a free port)
      --host <addr>         Bind address (default 127.0.0.1; demo uses loopback)
      --token <value>       Bearer token the twin uses (default MOCK_CONTROL_TOKEN env)
      --twin-url <url>      Twin service base URL (default http://127.0.0.1:8791)
      --telemetry-token <v> Bearer token for the twin's telemetry route
      --signal <path>       Signal to publish (default ${DEFAULT_CONTROL_SIGNAL})
      --signals <list>      Per-node overrides: nodeId=signal,nodeId=signal
      --reject <list>       Comma-separated node ids the backend refuses to move
      --allow <list>        Optional allow-list of node ids (default: all)
      --deny-commands <list> Commands the policy refuses (setAngle, setPosition)
      --store <file>        Persist nonces and audit log as JSON
      --audit-limit <n>     Max audit entries kept (default 1000)
      --delay <ms>          Simulated settling time before telemetry (default 60)
      --quiet               Do not log requests
  -h, --help                Show this help
`;

function parseSignals(value) {
  const result = {};
  for (const entry of (value ?? '').split(',').map((item) => item.trim()).filter(Boolean)) {
    const index = entry.indexOf('=');
    if (index < 1) throw new TypeError(`Expected nodeId=signal, received "${entry}".`);
    result[entry.slice(0, index)] = entry.slice(index + 1);
  }
  return result;
}

async function main() {
  const { values } = parseArgs({
    options: {
      port: { type: 'string' },
      host: { type: 'string' },
      token: { type: 'string' },
      'twin-url': { type: 'string' },
      'telemetry-token': { type: 'string' },
      signal: { type: 'string' },
      signals: { type: 'string' },
      reject: { type: 'string' },
      allow: { type: 'string' },
      'deny-commands': { type: 'string' },
      store: { type: 'string' },
      'audit-limit': { type: 'string' },
      delay: { type: 'string' },
      quiet: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) {
    process.stdout.write(USAGE);
    return;
  }

  const token = values.token ?? process.env.MOCK_CONTROL_TOKEN;
  const telemetryToken = values['telemetry-token'] ?? process.env.TWIN_TELEMETRY_TOKEN;
  if (!token) throw new Error('Pass --token or set MOCK_CONTROL_TOKEN.');
  if (!telemetryToken) throw new Error('Pass --telemetry-token or set TWIN_TELEMETRY_TOKEN.');
  const delay = values.delay === undefined ? 60 : Number(values.delay);
  if (!Number.isFinite(delay) || delay < 0) throw new Error('--delay must be a non-negative number.');

  const port = Number(values.port ?? process.env.PORT ?? 8792);
  const host = values.host ?? '127.0.0.1';
  const backend = await createMockControlBackend({
    port,
    host,
    controlToken: token,
    twinUrl: values['twin-url'] ?? process.env.TWIN_URL ?? 'http://127.0.0.1:8791',
    telemetryToken,
    signal: values.signal ?? DEFAULT_CONTROL_SIGNAL,
    signals: parseSignals(values.signals),
    rejectNodes: (values.reject ?? '').split(',').map((node) => node.trim()).filter(Boolean),
    allowedNodes: values.allow === undefined
      ? undefined
      : values.allow.split(',').map((node) => node.trim()).filter(Boolean),
    deniedCommands: (values['deny-commands'] ?? '').split(',').map((command) => command.trim()).filter(Boolean),
    storeFile: values.store ?? process.env.MOCK_CONTROL_STORE,
    auditLimit: values['audit-limit'] === undefined ? 1000 : Number(values['audit-limit']),
    delayMs: delay,
    log: values.quiet ? () => {} : (line) => process.stdout.write(`${line}\n`),
  });
  process.stdout.write(`mock control backend on http://${host}:${port}/control\n`);
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await backend.close();
  };
  process.on('SIGINT', () => { void stop().then(() => process.exit(0)); });
  process.on('SIGTERM', () => { void stop().then(() => process.exit(0)); });
}

void main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
