/**
 * Telemetry transport.
 *
 * A twin is only useful when it is wired to something. This module connects an
 * external frame source to a `TwinRuntime` and keeps the connection honest:
 *
 * - every frame is validated against the protocol guard before it can touch
 *   the scene graph;
 * - frames older than the last one applied for the same signal are dropped, so
 *   a late packet cannot rewind a joint;
 * - a lost socket is reported, retried with capped exponential backoff, and
 *   the UI can tell "no data yet" apart from "data stopped arriving".
 *
 * There is deliberately no `send`. Telemetry is read-only by construction:
 * nothing in this module can write to a gateway, and control intents travel
 * through `TwinRuntime.requestControl` to the business backend instead.
 */
import type { SceneNode } from '@twinkit/core';
import { isTelemetryPayload } from '@twinkit/protocol';

import type { TwinRuntime } from './index.js';

export type TelemetryStatus = 'idle' | 'connecting' | 'live' | 'retrying' | 'closed';

export interface TelemetryStats {
  /** Frames handed to `ingest`, valid or not. */
  received: number;
  /** Frames that moved at least one node. */
  applied: number;
  /** Frames that were not a valid telemetry payload. */
  rejected: number;
  /** Frames dropped because their `ts` was older than the last applied frame. */
  stale: number;
  /** Valid frames whose signal no node binds to. */
  unmatched: number;
  /**
   * Frames dropped because they arrived with a `ts` equal to the one already
   * applied. Two frames stamped the same instant cannot be ordered, so the one
   * already on screen wins.
   */
  duplicate: number;
  /**
   * Times a producer's clock jumped backwards by more than `staleAfterMs`.
   * Keeping the old high-water mark would have dropped every following frame
   * forever, so the baseline is reset and this counter records it.
   */
  clockResets: number;
  lastSignal?: string;
  lastValue?: number;
  /** Timestamp carried by the last applied frame. */
  lastTs?: number;
  /** Local clock reading when the last frame was applied. */
  lastFrameAt?: number;
}

export interface TelemetryFrame {
  signal: string;
  value: number;
  ts: number;
  /** Definition nodes the frame moved. */
  nodeIds: string[];
}

/** Why a frame did not reach the scene graph. */
export type TelemetryRejectReason = 'invalid' | 'stale' | 'unmatched';

export interface TelemetryLinkOptions {
  onFrame?: (frame: TelemetryFrame, stats: Readonly<TelemetryStats>) => void;
  onStatus?: (status: TelemetryStatus, detail?: string) => void;
  onReject?: (reason: TelemetryRejectReason, input: unknown) => void;
  /** Transport failures, including JSON that did not parse. */
  onError?: (error: Error) => void;
  /** Injectable clock, so staleness is testable. */
  now?: () => number;
  /** A gap longer than this makes `isStale()` true. Default 5000 ms. */
  staleAfterMs?: number;
}

export interface TelemetrySourceHandlers {
  onFrame: (payload: unknown) => void;
  onStatus?: (status: TelemetryStatus, detail?: string) => void;
  onError?: (error: Error) => void;
}

/**
 * Anything that can emit frames: a WebSocket, an SSE stream, a replay file or
 * a test double. Implementations own their own reconnection policy and report
 * it through `onStatus`.
 */
export interface TelemetrySource {
  readonly kind: string;
  start(handlers: TelemetrySourceHandlers): void;
  stop(): void;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const defaultNow = (): number => Date.now();

function parseFrame(input: unknown): { payload: unknown } | { error: string } {
  if (typeof input !== 'string') return { payload: input };
  try {
    return { payload: JSON.parse(input) as unknown };
  } catch (error) {
    return { error: `Frame is not valid JSON: ${messageOf(error)}` };
  }
}

/**
 * Binds one runtime to one source and keeps score. A link owns no timer of its
 * own: it forwards the source's status and lets the source decide when to
 * reconnect.
 */
export class TelemetryLink {
  readonly runtime: TwinRuntime;
  readonly staleAfterMs: number;

  private readonly options: TelemetryLinkOptions;
  private readonly now: () => number;
  private readonly lastTsBySignal = new Map<string, number>();
  private readonly counters: TelemetryStats = {
    received: 0,
    applied: 0,
    rejected: 0,
    stale: 0,
    unmatched: 0,
    duplicate: 0,
    clockResets: 0,
  };
  private source?: TelemetrySource;
  private statusValue: TelemetryStatus = 'idle';

  constructor(runtime: TwinRuntime, options: TelemetryLinkOptions = {}) {
    this.runtime = runtime;
    this.options = options;
    this.now = options.now ?? defaultNow;
    this.staleAfterMs = options.staleAfterMs ?? 5000;
  }

  get status(): TelemetryStatus {
    return this.statusValue;
  }

  get stats(): Readonly<TelemetryStats> {
    return this.counters;
  }

  /** True when no frame has been applied, or the last one is older than the threshold. */
  isStale(now = this.now()): boolean {
    // A closed link is not a healthy one, however recently it last heard from a
    // gateway; reporting it fresh is exactly the "dead stream looks alive" case
    // this method exists to prevent.
    if (this.statusValue === 'closed') return true;
    const last = this.counters.lastFrameAt;
    if (last === undefined) return true;
    return now - last > this.staleAfterMs;
  }

  /**
   * Apply one frame. Accepts a parsed payload or a JSON string, so a transport
   * can hand over `MessageEvent.data` verbatim.
   */
  ingest(input: unknown): TelemetryFrame | undefined {
    // `stop()` and a source swap both leave an in-flight callback able to call
    // back in. A closed link must not keep mutating a scene it no longer owns.
    if (this.statusValue === 'closed') return undefined;
    this.counters.received += 1;

    const parsed = parseFrame(input);
    if ('error' in parsed) {
      this.counters.rejected += 1;
      this.options.onError?.(new Error(parsed.error));
      this.options.onReject?.('invalid', input);
      return undefined;
    }

    const payload = parsed.payload;
    if (!isTelemetryPayload(payload)) {
      this.counters.rejected += 1;
      this.options.onError?.(new Error('Frame is not a telemetry payload.'));
      this.options.onReject?.('invalid', payload);
      return undefined;
    }

    const previous = this.lastTsBySignal.get(payload.signal);
    if (previous !== undefined && payload.ts < previous) {
      // A large backwards jump is a producer clock reset, not a late packet.
      // Keeping the high-water mark would reject every future frame from this
      // signal for the life of the process, so the baseline is re-established.
      if (previous - payload.ts > this.staleAfterMs) {
        this.counters.clockResets += 1;
        this.lastTsBySignal.clear();
      } else {
        this.counters.stale += 1;
        this.options.onReject?.('stale', payload);
        return undefined;
      }
    } else if (previous !== undefined && payload.ts === previous) {
      // Equal stamps cannot be ordered. Applying both would make the result
      // depend on arrival order, so the frame already on screen stays.
      this.counters.duplicate += 1;
      this.options.onReject?.('stale', payload);
      return undefined;
    }
    this.lastTsBySignal.set(payload.signal, payload.ts);

    let moved: SceneNode[];
    try {
      moved = this.runtime.applyTelemetry(payload);
    } catch (error) {
      this.counters.rejected += 1;
      this.options.onError?.(error instanceof Error ? error : new Error(messageOf(error)));
      this.options.onReject?.('invalid', payload);
      return undefined;
    }

    this.counters.lastSignal = payload.signal;
    this.counters.lastValue = payload.value;
    this.counters.lastTs = payload.ts;

    if (moved.length === 0) {
      this.counters.unmatched += 1;
      this.options.onReject?.('unmatched', payload);
      return undefined;
    }

    // Freshness is about frames that reached the picture. A well-formed frame
    // for a signal nothing binds to must not make a dead assembly look alive.
    this.counters.lastFrameAt = this.now();
    this.counters.applied += 1;
    const frame: TelemetryFrame = {
      signal: payload.signal,
      value: payload.value,
      ts: payload.ts,
      nodeIds: moved.map((node) => node.id),
    };
    this.options.onFrame?.(frame, this.counters);
    return frame;
  }

  /** Attach a source, replacing any previous one. */
  connect(source: TelemetrySource): this {
    this.disconnect();
    this.source = source;
    this.setStatus('connecting', `source: ${source.kind}`);
    source.start({
      onFrame: (payload) => {
        this.ingest(payload);
      },
      onStatus: (status, detail) => this.setStatus(status, detail),
      onError: (error) => this.options.onError?.(error),
    });
    return this;
  }

  /** Detach the current source. Safe to call when nothing is attached. */
  disconnect(): void {
    this.source?.stop();
    this.source = undefined;
  }

  /** Detach and mark the link closed. */
  stop(): void {
    this.disconnect();
    this.setStatus('closed');
  }

  private setStatus(status: TelemetryStatus, detail?: string): void {
    if (this.statusValue === status) return;
    this.statusValue = status;
    this.options.onStatus?.(status, detail);
  }
}

export interface TimerApi {
  setTimeout: (callback: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

const defaultTimers: TimerApi = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

/**
 * The slice of the WebSocket API this module uses. Declaring it here keeps the
 * runtime free of the DOM lib and lets a test pass a fake socket.
 */
export interface WebSocketLike {
  readonly readyState: number;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
}

export type WebSocketFactory = (url: string, protocols?: string | string[]) => WebSocketLike;

/** Default factory: the browser or Node `WebSocket` global. */
export function defaultWebSocketFactory(url: string, protocols?: string | string[]): WebSocketLike {
  const constructor = (globalThis as { WebSocket?: unknown }).WebSocket;
  if (typeof constructor !== 'function') {
    throw new Error(
      'No global WebSocket in this environment. Pass options.factory, or run on a browser / Node 22+.',
    );
  }
  const Socket = constructor as new (address: string, protocols?: string | string[]) => WebSocketLike;
  return protocols === undefined ? new Socket(url) : new Socket(url, protocols);
}

export interface WebSocketSourceOptions {
  url: string;
  protocols?: string | string[];
  /** Injected socket constructor; defaults to the global `WebSocket`. */
  factory?: WebSocketFactory;
  /** Reconnect after an unexpected close. Default true. */
  reconnect?: boolean;
  /** Attempts on top of the first connection. Default 5; use Infinity to never give up. */
  maxRetries?: number;
  /** First retry delay. Each attempt doubles it. Default 500 ms. */
  minDelayMs?: number;
  /** Ceiling for the backoff. Default 8000 ms. */
  maxDelayMs?: number;
  timers?: TimerApi;
  onError?: (error: Error) => void;
}

/**
 * Capped exponential backoff: 500, 1000, 2000, ... up to the ceiling.
 *
 * The exponent is clamped *before* exponentiation, not after. `Math.min(max,
 * min * 2 ** index)` also returns the ceiling for an enormous index, but only
 * because `2 ** 1000` is `Infinity` and `Math.min` happens to prefer the finite
 * argument. That is a coincidence, not a rule: any change that moved the cap
 * comparison earlier, or any caller that rendered the uncapped value for a
 * log line, would read `Infinity`. Clamping the exponent makes the ceiling a
 * property of the arithmetic instead of a property of IEEE 754.
 */
export function backoffDelay(attempt: number, options: { minDelayMs?: number; maxDelayMs?: number } = {}): number {
  const min = options.minDelayMs ?? 500;
  const max = options.maxDelayMs ?? 8000;
  const index = Math.max(0, Math.floor(attempt));
  // 2**30 already exceeds every sane millisecond ceiling; the cap keeps the
  // exponent below the range where a float loses integer precision.
  const capped = Math.min(max, min * 2 ** Math.min(index, 30));
  return capped;
}

/**
 * WebSocket transport. Read-only: it never calls `send`, so a compromised page
 * cannot use the telemetry channel to command anything.
 */
export class WebSocketTelemetrySource implements TelemetrySource {
  readonly kind = 'websocket';
  readonly url: string;

  private readonly options: WebSocketSourceOptions;
  private readonly timers: TimerApi;
  private handlers?: TelemetrySourceHandlers;
  private socket?: WebSocketLike;
  private retryTimer?: unknown;
  private attempt = 0;
  private stopped = true;

  constructor(options: WebSocketSourceOptions | string) {
    this.options = typeof options === 'string' ? { url: options } : options;
    this.url = this.options.url;
    this.timers = this.options.timers ?? defaultTimers;
  }

  start(handlers: TelemetrySourceHandlers): void {
    this.handlers = handlers;
    this.stopped = false;
    this.attempt = 0;
    this.open('connecting');
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer !== undefined) {
      this.timers.clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    const socket = this.socket;
    this.socket = undefined;
    this.handlers?.onStatus?.('closed', 'stopped by caller');
    socket?.close(1000, 'client closing');
  }

  private reportError(error: Error): void {
    this.handlers?.onError?.(error);
    this.options.onError?.(error);
  }

  private open(status: TelemetryStatus): void {
    const factory = this.options.factory ?? defaultWebSocketFactory;
    this.handlers?.onStatus?.(status, status === 'retrying' ? `attempt ${this.attempt}` : this.url);

    let socket: WebSocketLike;
    try {
      socket = this.options.protocols === undefined
        ? factory(this.url)
        : factory(this.url, this.options.protocols);
    } catch (error) {
      this.reportError(new Error(`Could not open ${this.url}: ${messageOf(error)}`));
      this.scheduleRetry();
      return;
    }

    this.socket = socket;
    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.attempt = 0;
      this.handlers?.onStatus?.('live', this.url);
    };
    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      this.handlers?.onFrame?.(event.data);
    };
    socket.onerror = () => {
      if (this.socket !== socket) return;
      // Browsers deliberately withhold the reason; the close event follows.
      this.reportError(new Error(`WebSocket error on ${this.url}`));
    };
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      const detail = event?.code ? `code ${event.code}${event.reason ? `: ${event.reason}` : ''}` : undefined;
      this.scheduleRetry(detail);
    };
  }

  private scheduleRetry(detail?: string): void {
    if (this.stopped) {
      this.handlers?.onStatus?.('closed', detail ?? 'stopped by caller');
      return;
    }
    if (this.options.reconnect === false) {
      this.handlers?.onStatus?.('closed', detail ?? 'reconnect disabled');
      return;
    }

    const maxRetries = this.options.maxRetries ?? 5;
    if (this.attempt >= maxRetries) {
      this.handlers?.onStatus?.('closed', `gave up after ${this.attempt} retries`);
      return;
    }

    const delay = backoffDelay(this.attempt, this.options);
    this.attempt += 1;
    this.handlers?.onStatus?.('retrying', `${detail ? `${detail}; ` : ''}retry ${this.attempt} in ${delay} ms`);
    this.retryTimer = this.timers.setTimeout(() => {
      this.retryTimer = undefined;
      if (!this.stopped) this.open('retrying');
    }, delay);
  }
}

/** Convenience wrapper so callers do not have to `new` a source class. */
export function createWebSocketSource(options: WebSocketSourceOptions | string): WebSocketTelemetrySource {
  return new WebSocketTelemetrySource(options);
}
