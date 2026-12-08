/**
 * One serialised state frame, many streams.
 *
 * A twin frame is a **snapshot**, not an event. That single fact decides the
 * whole design here:
 *
 * - **Serialise once.** The string is the expensive part, and every viewer is
 *   entitled to exactly the same bytes, so `broadcast()` takes a finished
 *   frame rather than a payload.
 * - **A slow viewer gets the newest frame, not every frame.** `write()` returns
 *   false when the socket's buffer is full. Continuing to write does not make
 *   that socket drain faster; it makes Node hold an unbounded queue of poses
 *   that are already obsolete. A congested sink is skipped until `drain`, and
 *   then receives only the frame that is current at that moment.
 * - **Skipping is counted.** "The stream is fine, it is just slow" is
 *   otherwise invisible: a viewer at 4 Hz looks the same as one at 30 Hz from
 *   the outside.
 *
 * Kept free of HTTP types (`FrameSink` is only `write` returning the usual
 * backpressure flag) so the behaviour can be tested without a socket.
 */
export interface FrameSink {
  write(chunk: string): boolean;
}

export interface FanoutStats {
  /** Frames built and offered to sinks. One per `broadcast`. */
  frames: number;
  /** Bytes actually handed to a socket, summed over sinks: egress, not size. */
  bytes: number;
  /** Frames a congested sink never received because a newer one replaced it. */
  skipped: number;
}

export class FrameFanout<T extends FrameSink = FrameSink> {
  private readonly sinks = new Set<T>();
  private readonly congested = new Set<T>();
  private latest: string | undefined;
  private counts: FanoutStats = { frames: 0, bytes: 0, skipped: 0 };

  get stats(): Readonly<FanoutStats> {
    return this.counts;
  }

  get size(): number {
    return this.sinks.size;
  }

  [Symbol.iterator](): Iterator<T> {
    return this.sinks[Symbol.iterator]();
  }

  add(sink: T): void {
    this.sinks.add(sink);
  }

  /** Drop a sink, and its backpressure state with it. */
  delete(sink: T): void {
    this.sinks.delete(sink);
    this.congested.delete(sink);
  }

  clear(): void {
    this.sinks.clear();
    this.congested.clear();
    this.latest = undefined;
  }

  /**
   * Offer one finished frame to every sink.
   *
   * A sink that is already congested is skipped without being written to: the
   * frame it will receive on `drain` is this one or a later one, so queueing
   * this one behind the backlog would only delay it further.
   */
  broadcast(frame: string): void {
    if (this.sinks.size === 0) {
      // Nothing to send, and nothing worth remembering.
      this.latest = undefined;
      return;
    }
    this.latest = frame;
    this.counts.frames += 1;
    const bytes = byteLength(frame);
    for (const sink of this.sinks) {
      if (this.congested.has(sink)) {
        this.counts.skipped += 1;
        continue;
      }
      if (sink.write(frame)) {
        this.counts.bytes += bytes;
      } else {
        // `write` returning false still buffers the chunk: Node accepted these
        // bytes, it just cannot take the next one yet. They count as egress,
        // which is why only a frame that was never offered is `skipped`.
        this.counts.bytes += bytes;
        this.congested.add(sink);
      }
    }
  }

  /**
   * The sink has room again: send it the current frame, exactly once.
   *
   * Idempotent on a sink that is not congested, so a spurious `drain` cannot
   * duplicate a frame.
   */
  resume(sink: T): void {
    if (!this.congested.delete(sink)) return;
    if (!this.sinks.has(sink) || this.latest === undefined) return;
    if (sink.write(this.latest)) {
      this.counts.bytes += byteLength(this.latest);
    } else {
      // Still full: wait for the next drain instead of queueing behind it.
      this.congested.add(sink);
    }
  }

  /** A non-state write filled the same transport buffer. Resume with the newest state. */
  markCongested(sink: T): void {
    if (this.sinks.has(sink)) this.congested.add(sink);
  }

  /** True when a sink is backed up, so callers can skip keep-alive writes. */
  isCongested(sink: T): boolean {
    return this.congested.has(sink);
  }

  /** The frame a draining sink would receive. Exposed for tests and logs. */
  get pending(): string | undefined {
    return this.latest;
  }
}

/**
 * Byte length of a UTF-8 string without allocating a Buffer per frame.
 *
 * Frames are ASCII apart from whatever a label happens to contain, so the
 * common case is `length`; anything above U+007F falls back to the platform's
 * real counter rather than an estimate pretending to be exact.
 */
function byteLength(value: string): number {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) > 0x7f) return Buffer.byteLength(value);
  }
  return value.length;
}
