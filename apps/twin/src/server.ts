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
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { open, realpath } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';

import {
  isControlRequestPayload,
  isViewIntent,
  type ViewIntent,
  isTelemetryPayload,
  type AssemblyDefinition,
  type AssetManifest,
  type ControlRequestPayload,
  type TelemetryPayload,
} from '@twinkit/protocol';
import {
  ecefToSceneMatrix,
  parseGeodeticOrigin,
  sceneToEcefMatrix,
  sampleMotionClip,
  TwinRuntime,
  type GeodeticOrigin,
} from '@twinkit/runtime';
import type { MotionLoop } from '@twinkit/protocol';

import { FrameFanout } from './frame-fanout.js';
import { quantizeJoints } from './state-precision.js';

export interface TwinInput {
  /** Untrusted definition, validated by the runtime. */
  definition: unknown;
  /** Untrusted asset manifests, used for bounds and resolution warnings. */
  assets?: unknown[];
  /** Human readable origin, e.g. `tyz_station_001@1.1.0`. */
  label?: string;
}

export interface TwinWriteAccess {
  readonly telemetry?: { readonly token: string; readonly signals: readonly string[] };
  readonly reloadToken?: string;
  readonly presentToken?: string;
  /**
   * Optional guard for `POST /motion`.
   *
   * Motion transport only moves this twin's own presentation pose, so the
   * read-only viewer has to be able to drive it without holding a credential —
   * that is the demo path. Setting this token turns the same route into a
   * credentialed operation for a deployment that does not want an anonymous
   * client seeking every viewer's playhead.
   */
  readonly motionToken?: string;
}

/** Answer from the business backend for one control intent. */
export interface ControlAck {
  type?: string;
  nonce: string;
  accepted: boolean;
  reason?: string;
  [key: string]: unknown;
}

export interface TwinControlOptions {
  /**
   * The only code allowed to talk to the business backend. It receives a
   * validated intent and returns the backend's receipt; the browser never sees
   * the backend credential.
   */
  transport: (request: ControlRequestPayload) => Promise<ControlAck>;
  /** Optional allow-list of node ids. Omit to permit every node in the scene. */
  nodes?: readonly string[];
  /** Timeout for a transport call. Defaults to 8s. */
  timeoutMs?: number;
}

export interface TwinOptions {
  load: () => Promise<TwinInput>;
  allowOrigin?: string;
  /** Omit an operation to disable it. Read routes never need a write credential. */
  writeAccess?: TwinWriteAccess;
  /** Heartbeat for open SSE streams. Defaults to 15s. */
  heartbeatMs?: number;
  /** Max age of the last sample applied to a bound point. Defaults to 5s. */
  telemetryStaleAfterMs?: number;
  /**
   * Decimal places to keep in the numbers on the state stream. Unset means
   * full precision, which is the default because it is what the viewer has
   * always received.
   *
   * The stream sends a whole assembly at 30 Hz, so on a large joint list the
   * cost is bandwidth rather than CPU (serialization is well under a
   * millisecond). Rounding to 6 places is micrometre precision — invisible in
   * both the picture and the inspector — and cuts the payload by roughly a
   * third. It is opt-in so an operator can measure their own stream on
   * `/metrics` before changing what every viewer receives.
   */
  statePrecision?: number;
  /** Business backend for control intents. Omit to keep the twin read-only. */
  control?: TwinControlOptions;
  /**
   * Folder the asset manifests' `glb.uri` values resolve against. When set, the
   * twin also serves `/catalog.json` and `/assets/*`, so a viewer has one origin
   * to talk to instead of stitching a definition from here and GLBs from
   * somewhere else.
   */
  libraryDir?: string;
  /**
   * WGS84 placement of this twin, from deployment configuration. Untrusted:
   * validated at startup so a bad origin stops the service instead of serving
   * a plausible-looking but wrong frame. Omit for a model that is not on the
   * Earth; the definition itself never carries a site.
   */
  origin?: unknown;
}

/** The placement contract, resolved once at startup. */
interface TwinGeoFrame {
  readonly origin: GeodeticOrigin;
  /** Column-major 4×4: scene local → ECEF. */
  readonly sceneToEcef: number[];
  /** Column-major 4×4: ECEF → scene local. */
  readonly ecefToScene: number[];
}

interface SceneSnapshot {
  readonly id: string;
  readonly runtime: TwinRuntime;
  readonly label: string;
  readonly catalog: readonly AssetManifest[];
  readonly assets: ReadonlyMap<string, Buffer>;
}

export interface TwinState {
  sceneId: string;
  assemblyId: string;
  version: string;
  label: string;
  frames: number;
  lastFrameAt: string | null;
  telemetryStatus: 'idle' | 'fresh' | 'stale';
  control: { enabled: boolean; nodes: string[] };
  motion?: {
    enabled: boolean;
    playing: boolean;
    time: number;
    duration: number;
    loop: MotionLoop;
    overridden: boolean;
  };
  joints: ReturnType<TwinRuntime['jointStates']>;
}

const MAX_BODY = 256 * 1024;
// Per candidate or active snapshot, excluding HTTP buffers and runtime overhead.
const MAX_SCENE_BYTES = 128 * 1024 * 1024;

function sha256(value: Buffer | string): string {
  return createHash('sha256').update(value).digest('hex');
}

async function pinGlb(root: string, manifest: AssetManifest, remaining: number): Promise<{ body: Buffer; hash: string }> {
  const { uri, bytes, sha256: expected } = manifest.glb;
  const asset = manifest.assetId;
  if (!expected || !/^[0-9a-f]{64}$/i.test(expected)) throw new Error(`GLB for ${asset} needs a SHA-256 digest.`);
  if (!Number.isSafeInteger(bytes) || bytes < 20 || bytes > remaining) {
    throw new Error(`GLB for ${asset} exceeds the scene byte budget or has an invalid size.`);
  }
  const file = await realpath(path.resolve(root, uri)).catch(() => {
    throw new Error(`GLB for ${asset} is missing or inaccessible.`);
  });
  const relative = path.relative(root, file);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`GLB for ${asset} must be inside the library.`);
  }
  const handle = await open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size !== bytes) throw new Error(`GLB size mismatch for ${asset}.`);
    const body = Buffer.alloc(bytes);
    let offset = 0;
    while (offset < bytes) {
      const { bytesRead } = await handle.read(body, offset, bytes - offset, offset);
      if (!bytesRead) throw new Error(`GLB was truncated while reading ${asset}.`);
      offset += bytesRead;
    }
    if (body.toString('ascii', 0, 4) !== 'glTF' || body.readUInt32LE(4) !== 2 || body.readUInt32LE(8) !== bytes) {
      throw new Error(`Invalid GLB 2 header for ${asset}.`);
    }
    const hash = sha256(body);
    if (hash !== expected.toLowerCase()) throw new Error(`GLB SHA-256 mismatch for ${asset}.`);
    return { body, hash };
  } finally {
    await handle.close();
  }
}

async function loadScene(
  input: TwinInput,
  libraryDir?: string,
  onControlRequest?: (request: ControlRequestPayload) => Promise<ControlAck>,
): Promise<SceneSnapshot> {
  const runtime = new TwinRuntime({ ...input, ...(onControlRequest ? { onControlRequest } : {}) });
  const label = input.label ?? `${runtime.definition.assemblyId}@${runtime.definition.version}`;
  const catalog: AssetManifest[] = [];
  const assets = new Map<string, Buffer>();
  if (libraryDir) {
    runtime.assertAssetsResolved();
    const root = await realpath(libraryDir);
    const ids = [...new Set(runtime.definition.nodes.map((node) => node.assetId))].sort();
    const duplicates = new Set(runtime.assetResolution.duplicateAssetIds);
    let remaining = MAX_SCENE_BYTES;
    for (const id of ids) {
      if (duplicates.has(id)) throw new Error(`Duplicate manifest for ${id}.`);
      const manifest = runtime.assets.get(id);
      if (!manifest) throw new Error(`Missing manifest for ${id}.`);
      const { body, hash } = await pinGlb(root, manifest, remaining);
      const name = `${hash}.glb`;
      remaining -= body.length;
      assets.set(name, body);
      catalog.push({ ...manifest, glb: { uri: `assets/${name}`, bytes: body.length, sha256: hash } });
    }
  }
  const id = sha256(JSON.stringify([runtime.definition, catalog]));
  return { id, runtime, label, catalog, assets };
}

/** Accept a caller's trace id only when it cannot inject a header or a log field. */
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

function tokenDigest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function configuredDigest(token: string, name: string): Buffer {
  if (token.length < 32 || token.length > 256 || /[^A-Za-z0-9_-]/.test(token)) {
    throw new Error(`${name} token must be 32–256 URL-safe characters.`);
  }
  return tokenDigest(token);
}

function compileWriteAccess(access: TwinWriteAccess = {}) {
  const { telemetry, reloadToken } = access;
  const reload = reloadToken === undefined ? undefined : configuredDigest(reloadToken, 'Twin reload');
  const ingest = telemetry === undefined ? undefined : configuredDigest(telemetry.token, 'Twin telemetry');
  if (reload && ingest && timingSafeEqual(reload, ingest)) {
    throw new Error('Twin telemetry and reload tokens must be distinct.');
  }
  const signals = new Set(telemetry?.signals);
  if (telemetry && (signals.size === 0 || signals.size !== telemetry.signals.length ||
      telemetry.signals.some((signal) => !signal || signal.trim() !== signal))) {
    throw new Error('Twin telemetry signals must be a non-empty list of distinct, non-blank point names.');
  }
  const present = access.presentToken === undefined ? undefined : configuredDigest(access.presentToken, 'Twin presentation');
  if (present && [reload, ingest].some((digest) => digest && timingSafeEqual(present, digest))) {
    throw new Error('Twin presentation token must be distinct from telemetry and reload tokens.');
  }
  const motion = access.motionToken === undefined ? undefined : configuredDigest(access.motionToken, 'Twin motion');
  if (motion && [reload, ingest, present].some((digest) => digest && timingSafeEqual(motion, digest))) {
    throw new Error('Twin motion token must be distinct from telemetry, reload and presentation tokens.');
  }
  return { reload, ingest, signals, present, motion };
}

/** Reject before parsing request bodies or calling the runtime. */
function authorizeWrite(req: IncomingMessage, res: ServerResponse, expected: Buffer | undefined): boolean {
  if (!expected) {
    sendJson(res, 403, { error: { code: 'write_disabled', message: 'This operation is disabled.' } });
    return false;
  }
  const token = /^Bearer +([A-Za-z0-9_-]{32,256})$/i.exec(req.headers.authorization ?? '')?.[1];
  if (!token || !timingSafeEqual(expected, tokenDigest(token))) {
    res.setHeader('www-authenticate', 'Bearer');
    sendJson(res, 401, { error: { code: 'unauthorized', message: 'A valid bearer token is required.' } });
    return false;
  }
  return true;
}

/**
 * Authorize a route whose credential is optional: configured means required,
 * absent means open by design. Only `POST /motion` uses this — the read-only
 * viewer drives motion transport, so a credential-less demo twin must keep
 * working while a deployment that sets a token gets it enforced.
 */
function authorizeOptionalWrite(req: IncomingMessage, res: ServerResponse, expected: Buffer | undefined): boolean {
  if (!expected) return true;
  return authorizeWrite(req, res, expected);
}

export class TwinService {
  private frames = 0;
  private readonly presented = new Map<string, number>();
  private readonly pendingViews = new Map<ServerResponse, string>();
  /** Latest presentation per slow viewer; never an unbounded event queue. */
  private lastFrameAt: string | null = null;
  // Bounded by the authorized point list, and retained across scene reloads.
  private readonly lastTsBySignal = new Map<string, number>();
  private expiresAt: number | undefined;
  private expiryTimer: NodeJS.Timeout | undefined;
  private reloading = false;
  /**
   * Open state streams. Backpressure, coalescing and egress counters live in
   * `FrameFanout`; this service only decides when there is a frame to send.
   */
  private readonly streams = new FrameFanout<ServerResponse>();
  private readonly timer: NodeJS.Timeout;
  private readonly origin: string;
  private motionPlaying = false;
  private motionElapsed = 0;
  private motionTime = 0;
  private motionStamp = 0;
  private motionTimer: NodeJS.Timeout | undefined;
  private static readonly MOTION_TICK_MS = 1000 / 30;
  /** Counters are process-lifetime and cheap; no per-request allocation. */
  private readonly metrics = {
    requests: 0,
    telemetryAccepted: 0,
    telemetryRejected: 0,
    telemetryStale: 0,
    reloads: 0,
    reloadFailures: 0,
    controlRequests: 0,
    controlFailures: 0,
  };

  /** One JSON object per line: readable by journald, Loki, or a log shipper. */
  private log(event: Record<string, unknown>): void {
    process.stdout.write(`${JSON.stringify({
      ts: new Date().toISOString(),
      service: 'twinkit-twin',
      ...event,
    })}\n`);
  }

  private constructor(
    private readonly options: TwinOptions,
    private snapshot: SceneSnapshot,
    private readonly writeAccess: ReturnType<typeof compileWriteAccess>,
    private readonly telemetryStaleAfterMs: number,
    private readonly geo: TwinGeoFrame | undefined,
    private readonly control?: TwinControlOptions,
    /** Unset means full precision; see `TwinOptions.statePrecision`. */
    private readonly statePrecision?: number,
  ) {
    this.origin = options.allowOrigin ?? '*';
    this.timer = setInterval(() => this.heartbeat(), options.heartbeatMs ?? 15_000);
    this.timer.unref();
  }

  static async create(options: TwinOptions): Promise<TwinService> {
    const telemetryStaleAfterMs = options.telemetryStaleAfterMs ?? 5_000;
    if (!Number.isInteger(telemetryStaleAfterMs) || telemetryStaleAfterMs < 1 || telemetryStaleAfterMs > 2 ** 31 - 1) {
      throw new Error('TWIN_TELEMETRY_STALE_AFTER_MS must be an integer from 1 to 2147483647.');
    }
    // 0 would send integers (a matrix of 0s and 1s), which is not a pose; allow
    // it only as a deliberate diagnostic, and refuse anything a double cannot
    // carry.
    if (options.statePrecision !== undefined
      && (!Number.isInteger(options.statePrecision) || options.statePrecision < 0 || options.statePrecision > 15)) {
      throw new Error('TWIN_STATE_PRECISION must be an integer from 0 to 15.');
    }
    const writeAccess = compileWriteAccess(options.writeAccess);
    if (options.control?.nodes && (options.control.nodes.length === 0 ||
        options.control.nodes.some((node) => !node || node.trim() !== node))) {
      throw new Error('Twin control nodes must be a non-empty list of node ids.');
    }
    if (options.control?.timeoutMs !== undefined &&
        (!Number.isInteger(options.control.timeoutMs) || options.control.timeoutMs < 1)) {
      throw new Error('Twin control timeoutMs must be a positive integer.');
    }
    const snapshot = await loadScene(
      await options.load(),
      options.libraryDir,
      options.control?.transport,
    );
    let geo: TwinGeoFrame | undefined;
    if (options.origin !== undefined) {
      try {
        const origin = parseGeodeticOrigin(options.origin);
        geo = { origin, sceneToEcef: sceneToEcefMatrix(origin), ecefToScene: ecefToSceneMatrix(origin) };
      } catch (error) {
        // Fail at startup: a twin serving the wrong planet position is worse
        // than a twin that refuses to start.
        throw new Error(`Twin origin is invalid: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return new TwinService(
      options, snapshot, writeAccess, telemetryStaleAfterMs, geo,
      options.control, options.statePrecision,
    );
  }

  /** Definition the twin is running, including its identity. */
  get definition(): AssemblyDefinition {
    return this.snapshot.runtime.definition;
  }

  private get telemetryStatus(): TwinState['telemetryStatus'] {
    if (this.expiresAt === undefined) return 'idle';
    return performance.now() >= this.expiresAt ? 'stale' : 'fresh';
  }

  get state(): TwinState {
    const clip = this.definition.motion?.tracks.some((track) => track.keys.length > 0)
      ? this.definition.motion
      : undefined;
    return {
      sceneId: this.snapshot.id,
      assemblyId: this.definition.assemblyId,
      version: this.definition.version,
      label: this.snapshot.label,
      frames: this.frames,
      lastFrameAt: this.lastFrameAt,
      telemetryStatus: this.telemetryStatus,
      control: {
        enabled: Boolean(this.control),
        nodes: this.control?.nodes ? [...this.control.nodes] : [],
      },
      ...(clip ? {
        motion: {
          enabled: true,
          playing: this.motionPlaying,
          time: this.motionTime,
          duration: clip.duration,
          loop: clip.loop ?? 'once',
          overridden: this.motionPlaying && this.telemetryStatus === 'fresh',
        },
      } : {}),
      joints: this.snapshot.runtime.jointStates(),
    };
  }

  /** Prometheus text format; values are process-lifetime snapshots. */
  private metricsText(): string {
    const m = this.metrics;
    const sse = this.streams.stats;
    const lines = [
      '# HELP twinkit_twin_requests_total HTTP requests received.',
      '# TYPE twinkit_twin_requests_total counter',
      `twinkit_twin_requests_total ${m.requests}`,
      '# HELP twinkit_twin_telemetry_accepted_total Telemetry frames applied.',
      '# TYPE twinkit_twin_telemetry_accepted_total counter',
      `twinkit_twin_telemetry_accepted_total ${m.telemetryAccepted}`,
      '# HELP twinkit_twin_telemetry_rejected_total Telemetry frames rejected.',
      '# TYPE twinkit_twin_telemetry_rejected_total counter',
      `twinkit_twin_telemetry_rejected_total ${m.telemetryRejected}`,
      '# HELP twinkit_twin_telemetry_stale_total Freshness transitions to stale.',
      '# TYPE twinkit_twin_telemetry_stale_total counter',
      `twinkit_twin_telemetry_stale_total ${m.telemetryStale}`,
      '# HELP twinkit_twin_reloads_total Successful scene swaps.',
      '# TYPE twinkit_twin_reloads_total counter',
      `twinkit_twin_reloads_total ${m.reloads}`,
      '# HELP twinkit_twin_reload_failures_total Rejected scene reloads.',
      '# TYPE twinkit_twin_reload_failures_total counter',
      `twinkit_twin_reload_failures_total ${m.reloadFailures}`,
      '# HELP twinkit_twin_control_requests_total Control intents received.',
      '# TYPE twinkit_twin_control_requests_total counter',
      `twinkit_twin_control_requests_total ${m.controlRequests}`,
      '# HELP twinkit_twin_control_failures_total Control intents that failed.',
      '# TYPE twinkit_twin_control_failures_total counter',
      `twinkit_twin_control_failures_total ${m.controlFailures}`,
      '# HELP twinkit_twin_sse_frames_total State frames built and offered to the streams.',
      '# TYPE twinkit_twin_sse_frames_total counter',
      `twinkit_twin_sse_frames_total ${sse.frames}`,
      // Bytes as written to each stream, so this is egress, not payload size:
      // three viewers count three times. That is the number an operator needs
      // to decide whether the precision switch is worth turning on.
      '# HELP twinkit_twin_sse_bytes_total Bytes written to state streams.',
      '# TYPE twinkit_twin_sse_bytes_total counter',
      `twinkit_twin_sse_bytes_total ${sse.bytes}`,
      // A frame superseded before a slow stream could take it. Frames offered
      // per stream minus frames skipped is what viewers actually received.
      '# HELP twinkit_twin_sse_frames_skipped_total State frames dropped for a congested stream.',
      '# TYPE twinkit_twin_sse_frames_skipped_total counter',
      `twinkit_twin_sse_frames_skipped_total ${sse.skipped}`,
      '# HELP twinkit_twin_frames Current accepted telemetry frame count.',
      '# TYPE twinkit_twin_frames gauge',
      `twinkit_twin_frames ${this.frames}`,
      '# HELP twinkit_twin_assets_resolved Assets resolved by the runtime.',
      '# TYPE twinkit_twin_assets_resolved gauge',
      `twinkit_twin_assets_resolved ${this.snapshot.runtime.assets.size}`,
      '# HELP twinkit_twin_assets_unresolved Assets the definition references but cannot resolve.',
      '# TYPE twinkit_twin_assets_unresolved gauge',
      `twinkit_twin_assets_unresolved ${this.snapshot.runtime.assetResolution.unresolved.length}`,
      '# HELP twinkit_twin_assets_served GLB bodies pinned and served by this twin.',
      '# TYPE twinkit_twin_assets_served gauge',
      `twinkit_twin_assets_served ${this.snapshot.assets.size}`,
      '# HELP twinkit_twin_telemetry_fresh 1 when telemetry is fresh, 0 otherwise.',
      '# TYPE twinkit_twin_telemetry_fresh gauge',
      `twinkit_twin_telemetry_fresh ${this.telemetryStatus === 'fresh' ? 1 : 0}`,
    ];
    return `${lines.join('\n')}\n`;
  }

  handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const traceId = requestId(req.headers['x-request-id']);
    res.setHeader('x-request-id', traceId);
    res.setHeader('access-control-allow-origin', this.origin);
    res.setHeader('access-control-allow-headers', 'content-type, x-request-id');
    res.setHeader('access-control-expose-headers', 'x-request-id');
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    this.metrics.requests += 1;
    res.on('finish', () => {
      if (res.statusCode >= 400) {
        this.log({
          event: 'request_rejected',
          requestId: traceId,
          method: req.method ?? 'GET',
          path: new URL(req.url ?? '/', 'http://twin.local').pathname,
          status: res.statusCode,
        });
      }
    });

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url ?? '/', 'http://twin.local');
    const method = req.method ?? 'GET';

    try {
      // Opening the service root in a browser should explain the service, not
      // produce a bare 404 that looks like a broken deployment.
      if (method === 'GET' && url.pathname === '/') {
        sendJson(res, 200, {
          service: 'twinkit-twin',
          assemblyId: this.definition.assemblyId,
          version: this.definition.version,
          health: '/health',
          routes: ['/scene', '/definition', '/catalog.json', '/state', '/geo', '/health', '/metrics', '/events', '/telemetry', '/reload', '/present', '/motion', '/control'],
        });
        return;
      }

      // Deliberately unauthenticated, like `/health`: a scrape endpoint behind a
      // bearer token cannot be read by a stock Prometheus job, and the body is
      // counters, not assembly content. `README.md` lists both exemptions so the
      // documented posture and the code agree.
      if (method === 'GET' && url.pathname === '/metrics') {
        res.setHeader('cache-control', 'no-store');
        sendText(res, 200, this.metricsText());
        return;
      }

      if (method === 'GET' && url.pathname === '/health') {
        sendJson(res, 200, {
          ok: true,
          sceneId: this.snapshot.id,
          assemblyId: this.definition.assemblyId,
          version: this.definition.version,
          label: this.snapshot.label,
          nodes: this.definition.nodes.length,
          assets: this.snapshot.runtime.assets.size,
          unresolvedAssets: this.snapshot.runtime.assetResolution.unresolved.length,
          servedAssets: this.snapshot.assets.size,
          assetResolution: {
            resolved: this.snapshot.runtime.assets.size,
            unresolved: this.snapshot.runtime.assetResolution.unresolved.length,
            served: this.snapshot.assets.size,
          },
          frames: this.frames,
          lastFrameAt: this.lastFrameAt,
          telemetryStatus: this.telemetryStatus,
          metrics: { ...this.metrics },
          controlEnabled: Boolean(this.control),
          geoConfigured: this.geo !== undefined,
        });
        return;
      }

      if (method === 'GET' && url.pathname === '/geo') {
        // Placement is startup configuration; it cannot change while serving.
        res.setHeader('cache-control', 'no-store');
        if (!this.geo) {
          sendJson(res, 200, {
            configured: false,
            reason: 'This twin was started without TWINKIT_SITE, so its definition is not placed on the Earth.',
          });
          return;
        }
        sendJson(res, 200, {
          configured: true,
          units: 'metres',
          frame: 'WGS84 geodetic to ECEF (EPSG:4978); scene local is Y-up, -Z forward, right handed',
          headingIs: 'a bearing: the direction the scene -Z axis faces, clockwise from true north',
          origin: this.geo.origin,
          sceneToEcef: this.geo.sceneToEcef,
          ecefToScene: this.geo.ecefToScene,
        });
        return;
      }

      if (method === 'GET' && url.pathname === '/scene') {
        res.setHeader('cache-control', 'no-store');
        sendJson(res, 200, {
          sceneId: this.snapshot.id,
          definition: this.definition,
          catalog: this.snapshot.catalog,
          state: this.state,
        });
        return;
      }

      if (method === 'GET' && url.pathname === '/catalog.json') {
        res.setHeader('cache-control', 'no-cache');
        sendJson(res, 200, this.snapshot.catalog);
        return;
      }

      if (method === 'GET' && url.pathname.startsWith('/assets/')) {
        const body = this.snapshot.assets.get(url.pathname.slice('/assets/'.length));
        if (!body) {
          res.setHeader('cache-control', 'no-store');
          sendJson(res, 404, { error: { code: 'not_found', message: 'Asset is not part of the active scene.' } });
          return;
        }
        res.writeHead(200, {
          'content-type': 'model/gltf-binary',
          'content-length': String(body.length),
          'cache-control': 'private, max-age=31536000, immutable',
        });
        res.end(body);
        return;
      }

      if (method === 'GET' && url.pathname === '/definition') {
        const etag = `W/"${sha256(JSON.stringify([this.snapshot.id, this.snapshot.label]))}"`;
        res.setHeader('cache-control', 'no-cache');
        res.setHeader('etag', etag);
        if (req.headers['if-none-match'] === etag) {
          res.writeHead(304);
          res.end();
          return;
        }
        sendJson(res, 200, { definition: this.definition, label: this.snapshot.label, sceneId: this.snapshot.id });
        return;
      }

      if (method === 'GET' && url.pathname === '/state') {
        res.setHeader('cache-control', 'no-store');
        sendJson(res, 200, this.state);
        return;
      }

      if (method === 'POST' && url.pathname === '/motion') {
        if (!authorizeOptionalWrite(req, res, this.writeAccess.motion)) return;
        await this.motionControl(req, res);
        return;
      }

      if (method === 'POST' && url.pathname === '/control') {
        await this.controlIntent(req, res);
        return;
      }

      if (method === 'POST' && url.pathname === '/telemetry') {
        await this.ingest(req, res);
        return;
      }

      if (method === 'POST' && url.pathname === '/present') {
        if (!authorizeWrite(req, res, this.writeAccess.present)) return;
        const intent = await readJson(req);
        if (!isViewIntent(intent)) {
          sendJson(res, 400, { error: { code: 'invalid_view', message: 'Expected a presentation-only view.focus intent.' } }); return;
        }
        const age = Date.now() - Date.parse(intent.issuedAt);
        if (age > 60_000 || age < -5_000 || intent.assemblyId !== this.definition.assemblyId || intent.version !== this.definition.version) {
          sendJson(res, 409, { error: { code: 'stale_view', message: 'Intent expired or assembly version differs.' } }); return;
        }
        if (!this.definition.nodes.some((node) => node.id === intent.nodeId)) {
          sendJson(res, 404, { error: { code: 'unknown_node', message: 'View target is not in this assembly.' } }); return;
        }
        for (const [nonce, expires] of this.presented) if (expires < Date.now()) this.presented.delete(nonce);
        if (this.presented.has(intent.nonce)) {
          sendJson(res, 409, { error: { code: 'replayed_view', message: 'Intent already presented.' } }); return;
        }
        if (this.presented.size >= 1024) {
          sendJson(res, 429, { error: { code: 'view_limit', message: 'Presentation rate limit reached.' } }); return;
        }
        this.presented.set(intent.nonce, Date.now() + 65_000);
        this.presentView(intent);
        sendJson(res, 202, { accepted: true, nonce: intent.nonce, sceneId: this.snapshot.id }); return;
      }

      if (method === 'POST' && url.pathname === '/reload') {
        if (!authorizeWrite(req, res, this.writeAccess.reload)) return;
        await this.reload(res);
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
    this.stopMotionTimer();
    clearTimeout(this.expiryTimer);
    for (const stream of this.streams) stream.end();
    this.streams.clear();
    this.pendingViews.clear();
    this.presented.clear();
  }

  /** The published clip, or undefined when there is nothing to animate. */
  private motionClip() {
    const clip = this.definition.motion;
    return clip?.tracks.some((track) => track.keys.length > 0) ? clip : undefined;
  }

  /** Sample the clip at 30 Hz and broadcast poses to every viewer. */
  private tickMotion(): void {
    const clip = this.motionClip();
    if (!clip || !this.motionPlaying) return;
    const now = performance.now();
    const delta = Math.min(0.1, Math.max(0, (now - this.motionStamp) / 1000));
    this.motionStamp = now;
    this.motionElapsed += delta;
    const frame = sampleMotionClip(clip, this.motionElapsed);
    this.motionTime = frame.time;

    // Live telemetry owns the pose while it is fresh, exactly as the BLE
    // console reference does with its demo animation. Motion resumes when the
    // stream goes stale, from the time it would have reached by then.
    if (this.telemetryStatus !== 'fresh') {
      for (const [nodeId, value] of Object.entries(frame.values)) {
        this.snapshot.runtime.poseNode(nodeId, value);
      }
      this.broadcast();
    }
    if (frame.finished && (clip.loop ?? 'once') === 'once') {
      this.motionPlaying = false;
      this.stopMotionTimer();
      this.broadcast();
    }
  }

  private startMotionTimer(): void {
    if (this.motionTimer) return;
    this.motionStamp = performance.now();
    this.motionTimer = setInterval(() => this.tickMotion(), TwinService.MOTION_TICK_MS);
    this.motionTimer.unref();
  }

  private stopMotionTimer(): void {
    if (!this.motionTimer) return;
    clearInterval(this.motionTimer);
    this.motionTimer = undefined;
  }

  /** Shared preview transport: never touches a PLC, only local poses. */
  private async motionControl(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const clip = this.motionClip();
    if (!clip) {
      sendJson(res, 404, { error: { code: 'no_motion', message: 'This document has no action clip.' } });
      return;
    }
    const payload = await readJson(req) as { action?: string; time?: number } | undefined;
    const action = payload?.action;
    if (action !== 'play' && action !== 'pause' && action !== 'rewind' && action !== 'seek') {
      sendJson(res, 400, {
        error: { code: 'invalid', message: 'Expected { action: "play" | "pause" | "rewind" | "seek", time? }.' },
      });
      return;
    }
    if (action === 'seek') {
      const seconds = payload?.time;
      if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
        sendJson(res, 400, { error: { code: 'invalid', message: 'seek needs a non-negative time in seconds.' } });
        return;
      }
      this.motionElapsed = Math.min(clip.duration, seconds);
      this.motionTime = this.motionElapsed;
      const frame = sampleMotionClip(clip, this.motionElapsed);
      if (this.telemetryStatus !== 'fresh') {
        for (const [nodeId, value] of Object.entries(frame.values)) {
          this.snapshot.runtime.poseNode(nodeId, value);
        }
      }
    }
    if (action === 'rewind') {
      this.motionElapsed = 0;
      this.motionTime = 0;
      const frame = sampleMotionClip(clip, 0);
      if (this.telemetryStatus !== 'fresh') {
        for (const [nodeId, value] of Object.entries(frame.values)) {
          this.snapshot.runtime.poseNode(nodeId, value);
        }
      }
    }
    if (action === 'play') {
      if (this.motionElapsed >= clip.duration - 1e-4) this.motionElapsed = 0;
      this.motionPlaying = true;
      this.startMotionTimer();
    }
    if (action === 'pause') {
      this.motionPlaying = false;
      this.stopMotionTimer();
    }
    this.broadcast();
    sendJson(res, 200, { motion: this.state.motion, state: this.state });
  }

  /**
   * Forward one validated control intent to the business backend.
   *
   * The browser never holds a backend credential, and this service never talks
   * to a PLC. The backend owns authorization and the receipt; the twin only
   * checks the shape, the node and its own optional allow-list.
   */
  private async controlIntent(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.metrics.controlRequests += 1;
    if (!this.control) {
      sendJson(res, 403, {
        error: { code: 'control_disabled', message: 'No control backend is configured.' },
      });
      return;
    }
    const payload = await readJson(req);
    if (!isControlRequestPayload(payload)) {
      sendJson(res, 400, {
        error: {
          code: 'invalid',
          message: 'Expected { type: "control.request", nodeId, command, value, nonce }.',
        },
      });
      return;
    }
    const request = payload as ControlRequestPayload;
    if (!this.snapshot.runtime.definition.nodes.some((node) => node.id === request.nodeId)) {
      sendJson(res, 404, {
        error: { code: 'unknown_node', message: `Node ${request.nodeId} is not in the active scene.` },
      });
      return;
    }
    if (this.control.nodes && !this.control.nodes.includes(request.nodeId)) {
      sendJson(res, 403, {
        error: { code: 'node_forbidden', message: `Node ${request.nodeId} is not authorized for control.` },
      });
      return;
    }

    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = this.control.timeoutMs ?? 8_000;
      const result = await Promise.race([
        Promise.resolve(this.snapshot.runtime.requestControl(request)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Control backend timed out.')), timeout);
        }),
      ]);
      const ack = result as ControlAck;
      if (!ack || typeof ack !== 'object' || ack.nonce !== request.nonce || typeof ack.accepted !== 'boolean') {
        throw new Error('Control backend returned an invalid receipt.');
      }
      sendJson(res, 200, { accepted: ack.accepted, ack, state: this.state });
    } catch (error) {
      this.metrics.controlFailures += 1;
      sendJson(res, 502, {
        error: { code: 'control_failed', message: (error as Error).message },
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async ingest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!authorizeWrite(req, res, this.writeAccess.ingest)) return;
    const payload = await readJson(req);
    if (!isTelemetryPayload(payload)) {
      this.metrics.telemetryRejected += 1;
      sendJson(res, 400, {
        error: { code: 'invalid', message: 'Expected { type: "telemetry", signal, value, ts }.' },
      });
      return;
    }
    if (!this.writeAccess.signals.has(payload.signal)) {
      this.metrics.telemetryRejected += 1;
      sendJson(res, 403, { error: { code: 'signal_forbidden', message: 'This point is not authorized.' } });
      return;
    }
    if (!Number.isSafeInteger(payload.ts) || payload.ts < 0) {
      this.metrics.telemetryRejected += 1;
      sendJson(res, 400, { error: { code: 'invalid_timestamp', message: 'ts must be a non-negative safe integer in epoch milliseconds.' } });
      return;
    }
    const previous = this.lastTsBySignal.get(payload.signal);
    if (previous !== undefined && payload.ts <= previous) {
      this.metrics.telemetryRejected += 1;
      sendJson(res, 409, { error: { code: 'telemetry_not_newer', message: 'ts must be newer than the last accepted sample for this point.' } });
      return;
    }
    // The check and apply are synchronous once the body is read.
    const moved = this.apply(payload);
    this.metrics.telemetryAccepted += 1;
    sendJson(res, 202, { accepted: true, moved, state: this.state });
  }

  /** Apply one frame; returns the ids of the nodes whose pose changed. */
  private apply(payload: TelemetryPayload): string[] {
    const moved = this.snapshot.runtime.applyTelemetry(payload);
    this.lastTsBySignal.set(payload.signal, payload.ts);
    this.frames += 1;
    this.lastFrameAt = new Date().toISOString();
    if (moved.length > 0) {
      this.expiresAt = performance.now() + this.telemetryStaleAfterMs;
      if (!this.expiryTimer) this.scheduleExpiry();
    }
    this.broadcast();
    return moved.map((node) => node.id);
  }

  /** Publish expiry even if no new telemetry arrives; SSE heartbeats do not change freshness. */
  private scheduleExpiry(): void {
    if (this.expiresAt === undefined) return;
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = undefined;
      if (this.telemetryStatus === 'fresh') this.scheduleExpiry();
      else {
        this.metrics.telemetryStale += 1;
        this.broadcast();
      }
    }, Math.max(1, Math.ceil(this.expiresAt - performance.now())));
    this.expiryTimer.unref();
  }

  private async reload(res: ServerResponse): Promise<void> {
    if (this.reloading) {
      this.metrics.reloadFailures += 1;
      sendJson(res, 409, { error: { code: 'reload_in_progress', message: 'A scene reload is already in progress.' } });
      return;
    }
    this.reloading = true;
    try {
      const next = await loadScene(await this.options.load(), this.options.libraryDir);
      if (next.id === this.snapshot.id) {
        // A retry against the same content must not wipe live poses.
        this.snapshot = { ...this.snapshot, label: next.label };
        sendJson(res, 200, { reloaded: false, sceneId: next.id, label: next.label, version: this.definition.version });
        return;
      }
      this.snapshot = next;
      this.pendingViews.clear();
      this.stopMotionTimer();
      this.motionPlaying = false;
      this.motionElapsed = 0;
      this.motionTime = 0;
      this.frames = 0;
      this.lastFrameAt = null;
      this.expiresAt = undefined;
      clearTimeout(this.expiryTimer);
      this.expiryTimer = undefined;
    } catch (error) {
      this.metrics.reloadFailures += 1;
      this.log({
        event: 'reload_failed',
        error: error instanceof Error ? error.message : String(error),
        serving: this.snapshot.label,
        sceneId: this.snapshot.id,
      });
      sendJson(res, 422, {
        error: { code: 'reload_failed', message: (error as Error).message },
        serving: this.snapshot.label,
        sceneId: this.snapshot.id,
      });
      return;
    } finally {
      this.reloading = false;
    }
    this.metrics.reloads += 1;
    this.log({ event: 'scene_reloaded', sceneId: this.snapshot.id, label: this.snapshot.label, version: this.definition.version });
    this.broadcast();
    sendJson(res, 200, { reloaded: true, sceneId: this.snapshot.id, label: this.snapshot.label, version: this.definition.version });
  }

  private openStream(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    res.write(`event: ready\ndata: ${JSON.stringify(this.state)}\n\n`);
    this.streams.add(res);

    // `drain` is the only moment a congested stream can take another frame.
    res.on('drain', () => {
      this.streams.resume(res);
      const frame = this.pendingViews.get(res);
      if (frame && !this.streams.isCongested(res)) {
        this.pendingViews.delete(res);
        if (!res.write(frame)) this.streams.markCongested(res);
      }
    });
    res.on('close', () => { this.pendingViews.delete(res); });

    const drop = (): void => {
      this.streams.delete(res);
    };
    req.on('close', drop);
    res.on('close', drop);
  }

  private heartbeat(): void {
    for (const stream of this.streams) {
      // A keep-alive comment behind a full socket is just more backlog; the
      // stream cannot be considered idle while it is congested.
      if (!this.streams.isCongested(stream)) stream.write(': ping\n\n');
    }
  }

  private presentView(intent: ViewIntent): void {
    const frame = `event: view\ndata: ${JSON.stringify({ ...intent, sceneId: this.snapshot.id })}\n\n`;
    for (const stream of this.streams) {
      if (this.streams.isCongested(stream)) this.pendingViews.set(stream, frame);
      else if (!stream.write(frame)) this.streams.markCongested(stream);
    }
  }

  private broadcast(): void {
    if (this.streams.size === 0) return;
    const state = this.state;
    // Rounding is opt-in and applies only to what leaves the process; the
    // in-memory pose the twin answers on /state is untouched, so a viewer and a
    // direct reader never disagree about anything an operator can see.
    const payload = this.statePrecision === undefined
      ? state
      : { ...state, joints: quantizeJoints(state.joints, this.statePrecision) };
    // Serialised once and offered to every stream: the expensive part is the
    // string, and all viewers are entitled to the same bytes. The fan-out
    // decides who can take it now and who gets the next one instead.
    this.streams.broadcast(`event: state\ndata: ${JSON.stringify(payload)}\n\n`);
  }
}
