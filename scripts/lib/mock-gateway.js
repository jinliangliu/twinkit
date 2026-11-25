/**
 * Mock industrial gateway.
 *
 * Publishes one signal at a fixed rate over WebSocket, exactly as a business
 * backend would after reading an OPC UA node. It is a *sensor simulator*: it
 * sends telemetry and accepts nothing, so the browser never gets a path to
 * equipment through the demo.
 */
import http from 'node:http';

import { attachWebSocketServer } from './ws-server.js';

export const DEFAULT_SIGNAL = 'PLC.valve_01_status';

/**
 * Deterministic sample for a scenario.
 *
 * - `sweep` oscillates between min and max with a cosine ease (starts at min)
 * - `step` jumps between min and max at half period
 * - `idle` holds min
 */
export function sampleValue(elapsedMs, options = {}) {
  const { scenario = 'sweep', min = 0, max = 90, periodMs = 8000 } = options;
  const period = Math.max(1, periodMs);
  const phase = (elapsedMs % period) / period;

  let value;
  if (scenario === 'step') {
    value = phase < 0.5 ? min : max;
  } else if (scenario === 'idle') {
    value = min;
  } else {
    value = min + (max - min) * (0.5 - 0.5 * Math.cos(2 * Math.PI * phase));
  }

  return Math.round(value * 100) / 100;
}

/**
 * Start a gateway publishing telemetry.
 *
 * @param {object} [options]
 * @param {number} [options.port] 0 picks a free port
 * @param {string} [options.host]
 * @param {number} [options.hz] frames per second
 * @param {string} [options.signal]
 * @param {'sweep'|'step'|'idle'} [options.scenario]
 * @param {number} [options.periodMs]
 * @param {number} [options.min]
 * @param {number} [options.max]
 * @param {(message: string) => void} [options.log]
 */
export async function createMockGateway(options = {}) {
  const {
    port = 8787,
    host = '127.0.0.1',
    hz = 10,
    signal = DEFAULT_SIGNAL,
    scenario = 'sweep',
    periodMs = 8000,
    min = 0,
    max = 90,
    log,
  } = options;

  const startedAt = performance.now();
  const stats = { connections: 0, connected: 0, framesSent: 0, lastValue: null };
  const clients = new Set();

  const httpServer = http.createServer((request, response) => {
    const pathname = (request.url ?? '/').split('?')[0];
    if (pathname === '/health') {
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ ok: true, signal, scenario, hz, ...stats }));
      return;
    }
    response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    response.end(
      [
        'TwinKit mock gateway',
        '',
        `WebSocket: ws://${host}:${httpServer.address()?.port ?? port}`,
        `Signal:    ${signal} (${scenario}, ${hz} Hz, ${min}..${max})`,
        `Health:    http://${host}:${httpServer.address()?.port ?? port}/health`,
        '',
        'Sensor simulator only: it emits telemetry and accepts no commands.',
        '',
      ].join('\n'),
    );
  });

  const endpoint = attachWebSocketServer(httpServer, {
    onConnection(client) {
      clients.add(client);
      stats.connections += 1;
      stats.connected = clients.size;
      // Late joiners get a frame immediately instead of an empty viewport.
      client.send(currentFrame());
      stats.framesSent += 1;
      log?.(`client connected from ${client.path} (${clients.size} live)`);
      client.onClose(() => {
        clients.delete(client);
        stats.connected = clients.size;
        log?.(`client disconnected (${clients.size} live)`);
      });
    },
  });

  function currentFrame() {
    const value = sampleValue(performance.now() - startedAt, { scenario, min, max, periodMs });
    stats.lastValue = value;
    return { type: 'telemetry', signal, value, ts: Date.now() };
  }

  const intervalMs = Math.max(10, Math.round(1000 / Math.max(1, hz)));
  const timer = setInterval(() => {
    if (clients.size === 0) return;
    const frame = currentFrame();
    for (const client of clients) {
      if (client.send(frame)) stats.framesSent += 1;
    }
  }, intervalMs);
  timer.unref?.();

  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, host, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });

  const address = httpServer.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const url = `ws://${host}:${actualPort}`;

  let closed = false;
  return {
    url,
    port: actualPort,
    signal,
    stats,
    httpServer,
    get clientCount() {
      return clients.size;
    },
    /** Push one frame now, regardless of the interval. Handy in tests. */
    tick() {
      const frame = currentFrame();
      for (const client of clients) {
        if (client.send(frame)) stats.framesSent += 1;
      }
      return frame;
    },
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      endpoint.closeAll();
      httpServer.closeAllConnections?.();
      await new Promise((resolve) => httpServer.close(() => resolve()));
    },
  };
}
