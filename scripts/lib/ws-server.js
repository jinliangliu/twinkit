/**
 * Minimal RFC 6455 WebSocket server.
 *
 * TwinKit ships no runtime dependencies, and a demo gateway must not be the
 * reason to add one. This implements exactly what a sensor simulator needs:
 * the opening handshake, unmasked server-to-client text frames, and enough
 * client-frame parsing to honour close and ping. Incoming continuation frames
 * are reassembled so a control frame between fragments cannot be mistaken for
 * a message boundary. No extensions, no fragmentation on the way out, no
 * permessage-deflate.
 */
import { createHash } from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export const OPCODES = {
  continuation: 0x0,
  text: 0x1,
  binary: 0x2,
  close: 0x8,
  ping: 0x9,
  pong: 0xa,
};

/** `Sec-WebSocket-Accept` for a client key, per RFC 6455 §4.2.2. */
export function acceptKey(clientKey) {
  return createHash('sha1').update(`${clientKey}${GUID}`).digest('base64');
}

/** Encode a server frame. Server frames are never masked. */
export function encodeFrame(payload, opcode = OPCODES.text) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const length = body.length;
  let header;

  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length]);
  } else if (length < 65_536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }

  return Buffer.concat([header, body]);
}

/**
 * Decode as many complete client frames as `buffer` holds. Client frames are
 * always masked, so an unmasked one is a protocol error rather than garbage.
 */
export function decodeFrames(buffer) {
  const frames = [];
  let offset = 0;

  while (offset + 2 <= buffer.length) {
    const first = buffer[offset];
    const second = buffer[offset + 1];
    if (first === undefined || second === undefined) break;

    const fin = (first & 0x80) !== 0;
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let headerLength = 2;

    if (length === 126) {
      if (offset + 4 > buffer.length) break;
      length = buffer.readUInt16BE(offset + 2);
      headerLength = 4;
    } else if (length === 127) {
      if (offset + 10 > buffer.length) break;
      length = Number(buffer.readBigUInt64BE(offset + 2));
      headerLength = 10;
    }

    if (!masked) throw new Error('Client frames must be masked (RFC 6455 §5.1).');

    const maskOffset = offset + headerLength;
    const payloadOffset = maskOffset + 4;
    if (payloadOffset + length > buffer.length) break;

    const payload = Buffer.allocUnsafe(length);
    for (let index = 0; index < length; index += 1) {
      payload[index] = buffer[payloadOffset + index] ^ buffer[maskOffset + (index % 4)];
    }

    frames.push({ fin, opcode, payload });
    offset = payloadOffset + length;
  }

  return { frames, rest: buffer.subarray(offset) };
}

/**
 * Reassemble RFC 6455 continuation frames into whole messages.
 *
 * `decodeFrames` reports wire frames; TCP chunks do not align with messages,
 * and a browser sending a large payload splits it across several frames. A
 * control frame (ping / close) may be inserted *between* fragments and must be
 * handled immediately, without ending the message being built. Treating each
 * wire frame as a message made a ping in the middle look like a boundary.
 *
 * The gateway accepts no commands, so the assembled payload is inspected only
 * far enough to validate framing — but the framing must be right regardless.
 */
export class MessageAssembler {
  constructor() {
    /** @type {number | undefined} Opcode of the message currently being assembled. */
    this.opcode = undefined;
    /** @type {Buffer[]} */
    this.parts = [];
    this.length = 0;
  }

  get fragmenting() {
    return this.opcode !== undefined;
  }

  /**
   * Consume one decoded frame.
   * @returns {{ opcode: number, payload: Buffer } | undefined} a complete message, or `undefined` while more fragments are expected.
   */
  push(frame) {
    const { fin, opcode, payload } = frame;
    const control = (opcode & 0x08) !== 0;

    if (control) {
      // RFC 6455 §5.5: control frames must not be fragmented and their payload
      // must be at most 125 bytes; they may interrupt a fragmented message.
      if (!fin) throw new Error('Control frames must not be fragmented (RFC 6455 §5.4).');
      if (payload.length > 125) throw new Error('Control frame payload exceeds 125 bytes (RFC 6455 §5.5).');
      return { opcode, payload };
    }

    if (opcode === OPCODES.continuation) {
      if (this.opcode === undefined) {
        throw new Error('Continuation frame without a preceding fragment (RFC 6455 §5.4).');
      }
      this.parts.push(payload);
      this.length += payload.length;
      if (!fin) return undefined;
      const message = { opcode: this.opcode, payload: Buffer.concat(this.parts, this.length) };
      this.opcode = undefined;
      this.parts = [];
      this.length = 0;
      return message;
    }

    if (opcode !== OPCODES.text && opcode !== OPCODES.binary) {
      throw new Error(`Reserved client opcode ${opcode} (RFC 6455 §5.4).`);
    }
    if (this.opcode !== undefined) {
      throw new Error('A new data frame interrupted a fragmented message (RFC 6455 §5.4).');
    }
    if (fin) return { opcode, payload };

    this.opcode = opcode;
    this.parts = [payload];
    this.length = payload.length;
    return undefined;
  }
}

/**
 * Attach a WebSocket endpoint to an existing HTTP server.
 *
 * @param {import('node:http').Server} httpServer
 * @param {{ basePath?: string, onConnection?: (client: object, request: object) => void, onDisconnect?: (client: object) => void }} [options]
 */
export function attachWebSocketServer(httpServer, options = {}) {
  const { basePath = '/', onConnection, onDisconnect } = options;
  /** @type {Set<object>} */
  const clients = new Set();

  httpServer.on('upgrade', (request, socket, head) => {
    const url = request.url ?? '/';
    const pathname = url.split('?')[0] ?? '/';
    if (basePath !== '/' && pathname !== basePath) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const key = request.headers['sec-websocket-key'];
    if (typeof key !== 'string' || request.headers.upgrade?.toLowerCase() !== 'websocket') {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    socket.setNoDelay(true);
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${acceptKey(key)}`,
        '',
        '',
      ].join('\r\n'),
    );

    let closed = false;
    let buffered = Buffer.alloc(0);
    const assembler = new MessageAssembler();
    /** @type {Array<() => void>} */
    const closeHandlers = [];

    const finish = () => {
      if (closed) return;
      closed = true;
      clients.delete(client);
      for (const handler of closeHandlers) handler();
      onDisconnect?.(client);
    };

    const client = {
      /** Path the client connected on, useful for logging. */
      path: pathname,
      get closed() {
        return closed;
      },
      /** Send a JSON-serialisable value as one text frame. */
      send(value) {
        if (closed) return false;
        const text = typeof value === 'string' ? value : JSON.stringify(value);
        socket.write(encodeFrame(text));
        return true;
      },
      /** Start the closing handshake. The socket ends after the frame is flushed. */
      close(code = 1000, reason = '') {
        if (closed) return;
        const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
        payload.writeUInt16BE(code, 0);
        payload.write(reason, 2);
        socket.write(encodeFrame(payload, OPCODES.close), () => socket.end());
        finish();
      },
      /** Called once when the peer goes away, however it goes away. */
      onClose(handler) {
        if (closed) handler();
        else closeHandlers.push(handler);
      },
    };

    clients.add(client);

    const handleFrames = (chunk) => {
      if (closed) return;
      buffered = Buffer.concat([buffered, chunk]);
      let decoded;
      try {
        decoded = decodeFrames(buffered);
      } catch (error) {
        client.close(1002, 'protocol error');
        socket.destroy();
        return;
      }
      buffered = decoded.rest;

      for (const frame of decoded.frames) {
        let message;
        try {
          message = assembler.push(frame);
        } catch (error) {
          client.close(1002, error instanceof Error ? error.message : 'protocol error');
          socket.destroy();
          return;
        }
        if (!message) continue;

        if (message.opcode === OPCODES.close) {
          socket.write(encodeFrame(Buffer.alloc(0), OPCODES.close), () => socket.end());
          finish();
          return;
        }
        if (message.opcode === OPCODES.ping) {
          socket.write(encodeFrame(message.payload, OPCODES.pong));
        }
        // Whole text and binary messages from the client are ignored on
        // purpose: this endpoint is a sensor simulator, it accepts no commands.
      }
    };

    socket.on('data', handleFrames);
    socket.on('close', () => finish());
    socket.on('error', () => {
      finish();
      socket.destroy();
    });

    if (head && head.length > 0) handleFrames(head);
    onConnection?.(client, request);
  });

  return {
    clients,
    closeAll() {
      for (const client of [...clients]) client.close(1001, 'server shutting down');
    },
  };
}
