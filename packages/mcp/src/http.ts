/**
 * Optional Streamable HTTP transport.
 *
 * Stateless by design: every POST /mcp gets a fresh MCP server bound to the
 * shared workspace, so a dropped connection cannot leave a half-open session.
 * A bearer token is mandatory — an MCP endpoint that can run the STEP converter
 * must never be open on the network.
 */
import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

import { createTwinKitServer } from './server.js';
import type { TwinWorkspace } from './workspace.js';

const MAX_BODY_BYTES = 4 * 1024 * 1024;

export interface HttpServerOptions {
  workspace: TwinWorkspace;
  allowConvert: boolean;
  host: string;
  port: number;
  token: string;
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function isAuthorized(request: IncomingMessage, token: string): boolean {
  const header = request.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  return safeEqual(header.slice('Bearer '.length).trim(), token);
}

function jsonRpcError(response: ServerResponse, status: number, code: number, message: string): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }));
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Request body too large.'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('error', reject);
    request.on('end', () => {
      if (chunks.length === 0) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown);
      } catch (error) {
        reject(new Error(`Invalid JSON body: ${error instanceof Error ? error.message : String(error)}`));
      }
    });
  });
}

export async function startHttpServer(options: HttpServerOptions): Promise<Server> {
  const httpServer = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
      if (url.pathname !== '/mcp') {
        jsonRpcError(response, 404, -32004, 'Not found. The MCP endpoint is /mcp.');
        return;
      }
      if (!isAuthorized(request, options.token)) {
        response.setHeader('www-authenticate', 'Bearer');
        jsonRpcError(response, 401, -32001, 'Unauthorized: send Authorization: Bearer <token>.');
        return;
      }
      if (request.method !== 'POST') {
        jsonRpcError(response, 405, -32000, 'Method not allowed. Use POST /mcp.');
        return;
      }

      let body: unknown;
      try {
        body = await readBody(request);
      } catch (error) {
        jsonRpcError(response, 400, -32700, error instanceof Error ? error.message : 'Invalid body.');
        return;
      }

      const server = await createTwinKitServer({
        workspace: options.workspace,
        allowConvert: options.allowConvert,
      });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });

      response.on('close', () => {
        void transport.close();
        void server.close();
      });

      await server.connect(transport);
      await transport.handleRequest(request, response, body);
    })().catch((error: unknown) => {
      if (response.headersSent) {
        response.end();
        return;
      }
      jsonRpcError(response, 500, -32603, error instanceof Error ? error.message : 'Internal error.');
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(options.port, options.host, () => resolve());
  });

  return httpServer;
}
