import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { registerPrompts } from './prompts.js';
import { registerResources } from './resources.js';
import { registerTools } from './tools.js';
import type { TwinWorkspace } from './workspace.js';

export const SERVER_NAME = 'twinkit';
export const SERVER_VERSION = '0.1.0';

export interface TwinKitServerOptions {
  /** An already indexed workspace; shared across requests in HTTP mode. */
  workspace: TwinWorkspace;
  /** Expose twinkit_convert_step. Defaults to true. */
  allowConvert?: boolean;
}

/**
 * Build a fully wired MCP server. The caller owns the transport, which keeps
 * the same code usable over stdio (local agents) and Streamable HTTP (remote
 * or containerized agents).
 */
export async function createTwinKitServer(options: TwinKitServerOptions): Promise<McpServer> {
  const server = new McpServer({
    name: SERVER_NAME,
    title: 'TwinKit',
    version: SERVER_VERSION,
  });

  registerTools(server, options.workspace, { allowConvert: options.allowConvert ?? true });
  registerResources(server, options.workspace);
  registerPrompts(server, options.workspace);

  return server;
}
