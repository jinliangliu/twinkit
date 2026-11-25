/**
 * Twin service.
 *
 * The runtime side of a deployment: hold one assembly version, accept telemetry
 * for it, answer "what is the state now". It renders nothing — a viewer is a
 * separate client that fetches `/definition` and the GLBs.
 *
 * Two deliberate properties:
 * - **Reload is atomic.** A new definition is built into a fresh runtime and
 *   only then swapped in. A published document that fails validation cannot
 *   take down a twin that is currently serving.
 * - **Telemetry is idempotent per frame.** `TwinRuntime` derives every pose
 *   from the authored transforms, so replaying a frame cannot accumulate.
 */
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { isTelemetryPayload, type AssemblyDefinition, type TelemetryPayload } from '@twinkit/protocol';
import { TwinRuntime } from '@twinkit/runtime';

export interface TwinInput {
  /** Untrusted definition, validated by the runtime. */
  definition: unknown;
  /** Untrusted asset manifests, used for bounds and resolution warnings. */
  assets?: unknown[];
  /** Human readable origin, e.g. `tyz_station_001@1.1.0`. */
  label?: string;
}

export interface TwinOptions {
  load: () => Promise<TwinInput>;
  allowOrigin?: string;
  /** Heartbeat for open SSE streams. Defaults to 15s. */
  heartbeatMs?: number;
}

export interface TwinState {
  assemblyId: string;
  version: string;
  label: string;
  frames: number;
  lastFrameAt: string | null;
  joints: ReturnType<TwinRuntime['jointStates']>;
}

const MAX_BODY = 256 * 1024;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = Buffer.from(`${JSON.stringify(body)}\n`, 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(payload.length),
  });
  res.end(payload);
}

async function readJson(req: IncomingMessage, limit = MAX_BODY): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > limit) throw Object.assign(new Error('Request body too large.'), { status: 413 });
    chunks.push(buffer);
  }
  if (total === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('Body is not valid JSON.'), { status: 400 });
  }
}

export class TwinService {
  private runtime: TwinRuntime;
  private label: string;
  private frames = 0;
  private lastFrameAt: string | null = null;
  private readonly streams = new Set<ServerResponse>();
  private readonly timer: NodeJS.Timeout;
  private readonly origin: string;

  private constructor(
    private readonly options: TwinOptions,
    initial: TwinInput,
  ) {
    this.runtime = new TwinRuntime(initial);
    this.label = initial.label ?? `${this.runtime.definition.assemblyId}@${this.runtime.definition.version}`;
    this.origin = options.allowOrigin ?? '*';
    this.timer = setInterval(() => this.heartbeat(), options.heartbeatMs ?? 15_000);
    this.timer.unref();
  }

  static async create(options: TwinOptions): Promise<TwinService> {
    return new TwinService(options, await options.load());
  }

  /** Definition the twin is running, including its identity. */
  get definition(): AssemblyDefinition {
    return this.runtime.definition;
  }

  get state(): TwinState {
    return {
      assemblyId: this.runtime.definition.assemblyId,
      version: this.runtime.definition.version,
      label: this.label,
      frames: this.frames,
      lastFrameAt: this.lastFrameAt,
      joints: this.runtime.jointStates(),
    };
  }

  handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader('access-control-allow-origin', this.origin);
    res.setHeader('access-control-allow-headers', 'content-type');
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url ?? '/', 'http://twin.local');
    const method = req.method ?? 'GET';

    try {
      if (method === 'GET' && url.pathname === '/health') {
        sendJson(res, 200, {
          ok: true,
          assemblyId: this.runtime.definition.assemblyId,
          version: this.runtime.definition.version,
          label: this.label,
          nodes: this.runtime.definition.nodes.length,
          assets: this.runtime.assets.size,
          unresolvedAssets: this.runtime.assetResolution.unresolved.length,
          frames: this.frames,
          lastFrameAt: this.lastFrameAt,
        });
        return;
      }

      if (method === 'GET' && url.pathname === '/definition') {
        const etag = `W/"${definitionEtag(this.runtime.definition)}"`;
        if (req.headers['if-none-match'] === etag) {
          res.writeHead(304, { etag });
          res.end();
          return;
        }
        res.setHeader('etag', etag);
        sendJson(res, 200, { definition: this.runtime.definition, label: this.label });
        return;
      }

      if (method === 'GET' && url.pathname === '/state') {
        sendJson(res, 200, this.state);
        return;
      }

      if (method === 'POST' && url.pathname === '/telemetry') {
        const payload = await readJson(req);
        if (!isTelemetryPayload(payload)) {
          sendJson(res, 400, {
            error: { code: 'invalid', message: 'Expected { type: "telemetry", signal, value, ts }.' },
          });
          return;
        }

        const moved = this.apply(payload);
        sendJson(res, 202, { accepted: true, moved, state: this.state });
        return;
      }

      if (method === 'POST' && url.pathname === '/reload') {
        try {
          this.replace(await this.options.load());
        } catch (error) {
          // Keep serving what is running: a bad publish must not blind the twin.
          sendJson(res, 422, {
            error: { code: 'reload_failed', message: (error as Error).message },
            serving: this.label,
          });
          return;
        }
        this.broadcast();
        sendJson(res, 200, { reloaded: true, label: this.label, version: this.runtime.definition.version });
        return;
      }

      if (method === 'GET' && url.pathname === '/events') {
        this.openStream(req, res);
        return;
      }

      sendJson(res, 404, { error: { code: 'not_found', message: `Unknown route: ${url.pathname}` } });
    } catch (error) {
      const status = (error as { status?: number }).status ?? 500;
      sendJson(res, status, {
        error: { code: status === 500 ? 'internal' : 'invalid', message: (error as Error).message },
      });
    }
  };

  async close(): Promise<void> {
    clearInterval(this.timer);
    for (const stream of this.streams) stream.end();
    this.streams.clear();
  }

  /** Apply one frame; returns the ids of the nodes whose pose changed. */
  private apply(payload: TelemetryPayload): string[] {
    const moved = this.runtime.applyTelemetry(payload);
    this.frames += 1;
    this.lastFrameAt = new Date().toISOString();
    this.broadcast();
    return moved.map((node) => node.id);
  }

  private replace(next: TwinInput): void {
    const runtime = new TwinRuntime(next);
    this.runtime = runtime;
    this.label = next.label ?? `${runtime.definition.assemblyId}@${runtime.definition.version}`;
    this.frames = 0;
    this.lastFrameAt = null;
  }

  private openStream(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    res.write(`event: ready\ndata: ${JSON.stringify(this.state)}\n\n`);
    this.streams.add(res);

    const drop = (): void => {
      this.streams.delete(res);
    };
    req.on('close', drop);
    res.on('close', drop);
  }

  private heartbeat(): void {
    for (const stream of this.streams) stream.write(': ping\n\n');
  }

  private broadcast(): void {
    if (this.streams.size === 0) return;
    const frame = `event: state\ndata: ${JSON.stringify(this.state)}\n\n`;
    for (const stream of this.streams) stream.write(frame);
  }
}

/** Short cache key for a definition, so a viewer can skip an unchanged reload. */
export function definitionEtag(definition: AssemblyDefinition): string {
  return createHash('sha1').update(JSON.stringify(definition)).digest('hex').slice(0, 16);
}
