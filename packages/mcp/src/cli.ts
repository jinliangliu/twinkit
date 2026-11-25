#!/usr/bin/env node
/**
 * twinkit-mcp — expose a TwinKit workspace to an agent over MCP.
 *
 * stdio is the default (local agents spawn the process). `--http` serves the
 * same tools over Streamable HTTP behind a bearer token.
 */
import { randomBytes } from 'node:crypto';

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { parseArgs } from 'node:util';

import { startHttpServer } from './http.js';
import { createTwinKitServer, SERVER_VERSION } from './server.js';
import { TwinWorkspace } from './workspace.js';

const USAGE = `twinkit-mcp ${SERVER_VERSION} — Model Context Protocol server for TwinKit

Usage: twinkit-mcp [options]

Options:
  -w, --workspace <dir>   Directory to index for assemblies and assets (default: cwd)
      --http <port>       Serve Streamable HTTP instead of stdio
      --host <host>       Bind address for --http (default: 127.0.0.1)
      --token <token>     Bearer token for --http (default: TWINKIT_MCP_TOKEN or random)
      --no-convert        Disable twinkit_convert_step
  -h, --help              Show this help

Environment:
  TWINKIT_WORKSPACE           Same as --workspace
  TWINKIT_MCP_TOKEN           Same as --token
  TWINKIT_MCP_ALLOW_CONVERT   Set to 0 to disable conversion

Safety: this server has no PLC, OPC-UA or gateway client. Control requests are
drafted for human approval and are never transmitted.
`;

const log = (message: string): void => {
  process.stderr.write(`twinkit-mcp: ${message}\n`);
};

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      workspace: { type: 'string', short: 'w' },
      http: { type: 'string' },
      host: { type: 'string', default: '127.0.0.1' },
      token: { type: 'string' },
      'no-convert': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) {
    process.stdout.write(USAGE);
    return;
  }

  const root = values.workspace ?? process.env['TWINKIT_WORKSPACE'] ?? process.cwd();
  const allowConvert = !values['no-convert'] && process.env['TWINKIT_MCP_ALLOW_CONVERT'] !== '0';

  const workspace = await TwinWorkspace.open(root);
  const summary = workspace.summary();
  log(
    `workspace ${workspace.root}: ${summary.assemblies.length} assemblies, ${summary.assets.length} assets, ` +
      `convert ${allowConvert ? 'enabled' : 'disabled'}`,
  );
  for (const warning of summary.loadErrors) {
    log(`warning: ${warning.file ?? '<workspace>'}: ${warning.message}`);
  }

  if (values.http !== undefined) {
    const port = Number(values.http);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new Error(`Invalid port: ${values.http}`);
    }

    const token = values.token ?? process.env['TWINKIT_MCP_TOKEN'] ?? randomBytes(24).toString('base64url');
    await startHttpServer({ workspace, allowConvert, host: values.host, port, token });
    log(`listening on http://${values.host}:${port}/mcp`);
    if (values.token === undefined && process.env['TWINKIT_MCP_TOKEN'] === undefined) {
      log(`bearer token (generated for this run): ${token}`);
    }
    return;
  }

  const server = await createTwinKitServer({ workspace, allowConvert });
  await server.connect(new StdioServerTransport());
  log('listening on stdio');
}

main().catch((error: unknown) => {
  log(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
});
