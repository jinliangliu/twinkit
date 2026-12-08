/**
 * Registry HTTP surface.
 *
 * Node's `http` types only — no framework. The registry is a few routes over a
 * store, and a dependency here would be a dependency in every deployment that
 * runs it.
 *
 * Two rules that matter:
 * - Publishing is a POST of a whole definition and never mutates an existing
 *   version; a republish is 409, not an overwrite.
 * - If a token is configured, every route except `/health` and `/metrics`
 *   requires it. An assembly definition is the plant's IP, not a public document.
 *   The two exemptions are what a stock liveness probe and a stock Prometheus
 *   scrape can actually read; both answer counters and status only.
 */
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { RegistryError, type RegistryStore } from './types.js';

export interface RegistryHttpOptions {
  /** Bearer token required on all routes but `/health`. Empty means open. */
  token?: string;
  /** CORS origin. Defaults to `*`; set a host in production. */
  allowOrigin?: string;
  /** Request body cap. Defaults to 2 MiB, which is a large assembly. */
  maxBodyBytes?: number;
  /** Reported by `/health` so an operator can see which store is live. */
  storeName?: string;
  /** Optional structured sink; the library never writes to stdout itself. */
  log?: (event: Record<string, unknown>) => void;
  /** Set false to suppress per-request lines while keeping metrics. */
  logRequests?: boolean;
}

const DEFAULT_MAX_BODY = 2 * 1024 * 1024;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function requestId(value: string | string[] | undefined): string {
  const candidate = typeof value === 'string' ? value : undefined;
  return candidate && /^[A-Za-z0-9._:-]{8,128}$/.test(candidate) ? candidate : randomUUID();
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = Buffer.from(`${JSON.stringify(body)}\n`, 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(payload.length),
  });
  res.end(payload);
}

function sendText(res: ServerResponse, status: number, body: string): void {
  const payload = Buffer.from(body, 'utf8');
  res.writeHead(status, {
    'content-type': 'text/plain; version=0.0.4; charset=utf-8',
    'content-length': String(payload.length),
  });
  res.end(payload);
}

async function readBody(req: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > limit) {
      throw new HttpError(413, `Request body exceeds ${limit} bytes.`);
    }
    chunks.push(buffer);
  }
  if (total === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Request body is not valid JSON.');
  }
}

function statusFor(code: RegistryError['code']): number {
  if (code === 'invalid') return 400;
  if (code === 'conflict') return 409;
  return 404;
}

/**
 * Build the request listener. Returned as a plain `(req, res)` handler so it
 * can be dropped into `createServer`, a test harness, or a serverless adapter.
 */
export function createRegistryHandler(
  store: RegistryStore,
  options: RegistryHttpOptions = {},
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const maxBody = options.maxBodyBytes ?? DEFAULT_MAX_BODY;
  const origin = options.allowOrigin ?? '*';
  const storeName = options.storeName ?? 'unknown';
  // Digested once: `timingSafeEqual` needs equal-length buffers, and comparing
  // digests keeps both the length and the first mismatching byte out of reach.
  const tokenDigest = options.token ? createHash('sha256').update(options.token).digest() : undefined;
  const metrics = { requests: 0, reads: 0, writes: 0, unauthorized: 0, notFound: 0, errors: 0 };

  return async function handle(req, res) {
    const startedAt = performance.now();
    const traceId = requestId(req.headers['x-request-id']);
    const method = req.method ?? 'GET';
    metrics.requests += 1;
    if (method === 'GET' || method === 'HEAD') metrics.reads += 1;
    else metrics.writes += 1;
    res.setHeader('x-request-id', traceId);
    res.setHeader('access-control-expose-headers', 'x-request-id');
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('access-control-allow-headers', 'content-type, authorization, x-request-id');
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    res.on('finish', () => {
      if (res.statusCode === 401) metrics.unauthorized += 1;
      if (res.statusCode === 404) metrics.notFound += 1;
      if (res.statusCode >= 500) metrics.errors += 1;
      if (options.log && options.logRequests !== false) {
        options.log({
          event: 'request',
          requestId: traceId,
          method,
          path: new URL(req.url ?? '/', 'http://registry.local').pathname,
          status: res.statusCode,
          durationMs: Math.round((performance.now() - startedAt) * 10) / 10,
        });
      }
    });

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url ?? '/', 'http://registry.local');
    const segments = url.pathname.split('/').filter((part) => part.length > 0);

    try {
      if (method === 'GET' && url.pathname === '/metrics') {
        res.setHeader('cache-control', 'no-store');
        sendText(res, 200, [
          '# HELP twinkit_registry_requests_total HTTP requests received.',
          '# TYPE twinkit_registry_requests_total counter',
          `twinkit_registry_requests_total ${metrics.requests}`,
          '# HELP twinkit_registry_reads_total Read requests received.',
          '# TYPE twinkit_registry_reads_total counter',
          `twinkit_registry_reads_total ${metrics.reads}`,
          '# HELP twinkit_registry_writes_total Write requests received.',
          '# TYPE twinkit_registry_writes_total counter',
          `twinkit_registry_writes_total ${metrics.writes}`,
          '# HELP twinkit_registry_unauthorized_total Requests rejected with 401.',
          '# TYPE twinkit_registry_unauthorized_total counter',
          `twinkit_registry_unauthorized_total ${metrics.unauthorized}`,
          '# HELP twinkit_registry_not_found_total Requests rejected with 404.',
          '# TYPE twinkit_registry_not_found_total counter',
          `twinkit_registry_not_found_total ${metrics.notFound}`,
          '# HELP twinkit_registry_errors_total Requests rejected with 5xx.',
          '# TYPE twinkit_registry_errors_total counter',
          `twinkit_registry_errors_total ${metrics.errors}`,
          '',
        ].join('\n'));
        return;
      }

      if (method === 'GET' && url.pathname === '/health') {
        sendJson(res, 200, { ok: true, store: storeName, metrics: { ...metrics } });
        return;
      }

      if (tokenDigest) {
        const header = req.headers.authorization ?? '';
        const supplied = /^Bearer +(\S+)$/i.exec(header)?.[1];
        if (!supplied || !timingSafeEqual(tokenDigest, createHash('sha256').update(supplied).digest())) {
          throw new HttpError(401, 'Missing or invalid bearer token.');
        }
      }

      if (method === 'GET' && segments.length === 0) {
        sendJson(res, 200, {
          service: 'twinkit-registry',
          endpoints: [
            'GET /health',
            'GET /metrics',
            'GET /assemblies',
            'POST /assemblies',
            'GET /assemblies/:id',
            'GET /assemblies/:id/versions',
            'GET /assemblies/:id/versions/:version',
            'POST /assemblies/:id/activate',
          ],
        });
        return;
      }

      if (segments[0] !== 'assemblies') throw new HttpError(404, `Unknown route: ${url.pathname}`);

      // /assemblies
      if (segments.length === 1) {
        if (method === 'GET') {
          sendJson(res, 200, { assemblies: await store.list() });
          return;
        }
        if (method === 'POST') {
          const body = (await readBody(req, maxBody)) as Record<string, unknown> | undefined;
          if (!body || typeof body !== 'object') throw new HttpError(400, 'Expected a JSON body.');

          // Accept either a bare definition or `{ definition, note }`, so `curl
          // --data @Assembly_Definition.json` works without a wrapper.
          const wrapped = 'definition' in body;
          const record = await store.publish({
            definition: wrapped ? body.definition : body,
            ...(wrapped && typeof body.note === 'string' ? { note: body.note } : {}),
          });
          sendJson(res, 201, { assembly: record });
          return;
        }
        throw new HttpError(405, `${method} is not allowed on /assemblies.`);
      }

      const assemblyId = decodeURIComponent(segments[1] ?? '');
      if (!assemblyId) throw new HttpError(404, 'Missing assembly id.');

      // /assemblies/:id
      if (segments.length === 2) {
        if (method !== 'GET') throw new HttpError(405, `${method} is not allowed here.`);
        const record = await store.get(assemblyId);
        if (!record) throw new HttpError(404, `Unknown assembly: ${assemblyId}`);
        sendJson(res, 200, { assembly: record });
        return;
      }

      // /assemblies/:id/versions
      if (segments.length === 3 && segments[2] === 'versions') {
        if (method !== 'GET') throw new HttpError(405, `${method} is not allowed here.`);
        sendJson(res, 200, { versions: await store.versions(assemblyId) });
        return;
      }

      // /assemblies/:id/versions/:version
      if (segments.length === 4 && segments[2] === 'versions') {
        if (method !== 'GET') throw new HttpError(405, `${method} is not allowed here.`);
        const version = decodeURIComponent(segments[3] ?? '');
        const record = await store.get(assemblyId, version);
        if (!record) throw new HttpError(404, `Unknown version: ${assemblyId}@${version}`);
        sendJson(res, 200, { assembly: record });
        return;
      }

      // /assemblies/:id/activate
      if (segments.length === 3 && segments[2] === 'activate') {
        if (method !== 'POST') throw new HttpError(405, 'Activate requires POST.');
        const body = (await readBody(req, maxBody)) as { version?: unknown } | undefined;
        if (!body || typeof body.version !== 'string' || body.version.length === 0) {
          throw new HttpError(400, 'Expected { "version": "<version>" }.');
        }
        const record = await store.activate(assemblyId, body.version);
        sendJson(res, 200, { assembly: record });
        return;
      }

      throw new HttpError(404, `Unknown route: ${url.pathname}`);
    } catch (error) {
      if (error instanceof HttpError) {
        sendJson(res, error.status, { error: { code: httpCode(error.status), message: error.message } });
        return;
      }
      if (error instanceof RegistryError) {
        sendJson(res, statusFor(error.code), { error: { code: error.code, message: error.message } });
        return;
      }
      sendJson(res, 500, {
        error: { code: 'internal', message: (error as Error).message ?? 'Registry failure.' },
      });
    }
  };
}

function httpCode(status: number): string {
  if (status === 400) return 'invalid';
  if (status === 401) return 'unauthorized';
  if (status === 404) return 'not_found';
  if (status === 405) return 'method_not_allowed';
  if (status === 409) return 'conflict';
  if (status === 413) return 'too_large';
  return 'error';
}
