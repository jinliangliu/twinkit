#!/usr/bin/env node
/**
 * Publish simulated telemetry over WebSocket.
 *
 *   node scripts/mock-gateway.js --port 8787 --hz 10
 *   # then open the example with ?ws=ws://127.0.0.1:8787
 *
 * This stands in for the business backend that reads OPC UA and republishes
 * frames. It is a sensor simulator: it accepts no commands.
 */
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { createMockGateway, DEFAULT_SIGNAL } from './lib/mock-gateway.js';

const USAGE = `Usage: node scripts/mock-gateway.js [options]

Options:
      --port <n>           Port to listen on (default: 8787, 0 picks a free port)
      --host <addr>        Interface to bind (default: 127.0.0.1)
      --hz <n>             Frames per second (default: 10)
      --signal <path>      Signal name, must match constraints[].dataBinding
                           (default: ${DEFAULT_SIGNAL})
      --scenario <name>    sweep (default), step or idle
      --period <ms>        Scenario period (default: 8000)
      --min <n>            Lowest value (default: 0)
      --max <n>            Highest value (default: 90)
      --quiet              Do not log connections and frames
  -h, --help               Show this help
`;

const number = (value, fallback) => {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new TypeError(`Expected a number, received "${value}".`);
  return parsed;
};

async function main() {
  const { values } = parseArgs({
    options: {
      port: { type: 'string' },
      host: { type: 'string' },
      hz: { type: 'string' },
      signal: { type: 'string' },
      scenario: { type: 'string' },
      period: { type: 'string' },
      min: { type: 'string' },
      max: { type: 'string' },
      quiet: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    allowPositionals: false,
  });

  if (values.help) {
    process.stdout.write(USAGE);
    return;
  }

  const scenario = values.scenario ?? 'sweep';
  if (!['sweep', 'step', 'idle'].includes(scenario)) {
    throw new Error(`Unknown scenario "${scenario}". Use sweep, step or idle.`);
  }

  const log = values.quiet
    ? undefined
    : (message) => {
        process.stdout.write(`[gateway ${new Date().toISOString().slice(11, 19)}] ${message}\n`);
      };

  const gateway = await createMockGateway({
    port: number(values.port, 8787),
    host: values.host ?? '127.0.0.1',
    hz: number(values.hz, 10),
    signal: values.signal ?? DEFAULT_SIGNAL,
    scenario,
    periodMs: number(values.period, 8000),
    min: number(values.min, 0),
    max: number(values.max, 90),
    log,
  });

  const health = `http://${gateway.url.replace('ws://', '').split(':')[0]}:${gateway.port}/health`;
  process.stdout.write(
    [
      `TwinKit mock gateway listening on ${gateway.url}`,
      `  signal   ${gateway.signal}`,
      `  scenario ${scenario}, ${number(values.hz, 10)} Hz, ${number(values.min, 0)}..${number(values.max, 90)}`,
      `  health   ${health}`,
      '',
      `Open the example with: ?ws=${gateway.url}`,
      'Sensor simulator only: it emits telemetry and accepts no commands.',
      '',
    ].join('\n'),
  );

  const shutdown = async () => {
    process.stdout.write('\nStopping gateway…\n');
    await gateway.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    process.exit(1);
  });
}
