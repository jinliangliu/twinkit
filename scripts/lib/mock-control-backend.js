/**
 * Mock business backend for TwinKit control intents.
 *
 * This is the missing half of a demo closed loop:
 *
 *   Viewer ─control.request─▶ Twin ─▶ this backend ─telemetry─▶ Twin ─SSE─▶ Viewer
 *
 * It is deliberately a *simulation*. It owns no PLC connection and no device
 * protocol. What it does model is the part a real backend must get right:
 * authentication, nonce idempotency, an explicit accept/reject receipt, and a
 * state change reported back as telemetry rather than assumed by the caller.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';

import { isControlRequestPayload } from '../../packages/protocol/dist/index.js';

export const DEFAULT_CONTROL_SIGNAL = 'PLC.valve_01_status';

const digest = (value) => createHash('sha256').update(value).digest();

function sendJson(res, status, body) {
  const payload = Buffer.from(`${JSON.stringify(body)}\n`, 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(payload.length),
  });
  res.end(payload);
}

async function readJson(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > 64 * 1024) throw Object.assign(new Error('Body too large.'), { status: 413 });
    chunks.push(buffer);
  }
  if (total === 0) return undefined;
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Start a mock backend.
 *
 * @param {object} options
 * @param {number} [options.port]           listen port (default: ephemeral)
 * @param {string} [options.host]           bind address (default: 127.0.0.1)
 * @param {string} options.controlToken     bearer token the Twin service uses
 * @param {string} options.twinUrl          base URL of the Twin service
 * @param {string} options.telemetryToken   bearer token for POST /telemetry
 * @param {string} [options.signal]         default signal for accepted commands
 * @param {Record<string,string>} [options.signals] per-node signal overrides
 * @param {string[]} [options.rejectNodes]  nodes the backend refuses to move
 * @param {string[]} [options.allowedNodes] optional allow-list; omitted means all nodes
 * @param {string[]} [options.deniedCommands] commands the policy refuses
 * @param {string} [options.storeFile]      JSON file for idempotency and audit records
 * @param {number} [options.auditLimit]     max audit entries kept (default 1000)
 * @param {number} [options.delayMs]        simulated physical settling time
 * @param {() => number} [options.now]      injectable clock for tests
 * @param {typeof fetch} [options.fetchImpl] injectable fetch for tests
 * @param {(line: string) => void} [options.log]
 */
export async function createMockControlBackend(options) {
  const {
    controlToken,
    twinUrl,
    telemetryToken,
    signal = DEFAULT_CONTROL_SIGNAL,
    signals = {},
    rejectNodes = [],
    allowedNodes,
    deniedCommands = [],
    storeFile,
    auditLimit = 1000,
    delayMs = 60,
    now = () => Date.now(),
    fetchImpl = fetch,
    log = () => {},
  } = options;

  const expected = digest(controlToken);
  const rejected = new Set(rejectNodes);
  const allowed = allowedNodes ? new Set(allowedNodes) : undefined;
  const denied = new Set(deniedCommands);
  const seen = new Map();
  let audit = [];
  let lastTs = 0;
  const state = {
    requests: 0,
    accepted: 0,
    refused: 0,
    telemetrySent: 0,
    telemetryFailed: 0,
    duplicates: 0,
    setpoints: {},
    lastReason: null,
  };

  if (storeFile) {
    let stored;
    try {
      stored = JSON.parse(await readFile(storeFile, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (stored) {
      for (const [nonce, record] of Object.entries(stored.nonces ?? {})) {
        if (record && typeof record.hash === 'string' && record.ack) {
          seen.set(nonce, { hash: record.hash, ack: record.ack });
        }
      }
      audit = Array.isArray(stored.audit) ? stored.audit.slice(-auditLimit) : [];
    }
  }

  async function persist() {
    if (!storeFile) return;
    await mkdir(path.dirname(storeFile), { recursive: true });
    const temporary = `${storeFile}.tmp`;
    await writeFile(temporary, JSON.stringify({
      version: 1,
      nonces: Object.fromEntries(seen),
      audit,
    }, null, 2));
    await rename(temporary, storeFile);
  }

  function recordAudit(payload, decision, reason, ack) {
    const stamp = now();
    audit.push({
      ts: stamp,
      at: new Date(stamp).toISOString(),
      nonce: payload.nonce,
      nodeId: payload.nodeId,
      command: payload.command,
      value: payload.value,
      decision,
      reason: reason ?? '',
      accepted: Boolean(ack?.accepted),
      ...(ack?.telemetry ? { telemetry: ack.telemetry } : {}),
    });
    if (audit.length > auditLimit) audit.splice(0, audit.length - auditLimit);
  }

  function refusal(payload, reason) {
    state.refused += 1;
    state.lastReason = reason;
    log(`! refused ${payload.command} ${payload.nodeId}: ${reason}`);
    return {
      type: 'control.ack',
      nonce: payload.nonce,
      accepted: false,
      reason,
      nodeId: payload.nodeId,
      command: payload.command,
      value: payload.value,
      receivedAt: now(),
    };
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'content-type, authorization');
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    const url = new URL(req.url ?? '/', 'http://mock-control.local');

    try {
      if (req.method === 'GET' && url.pathname === '/health') {
        sendJson(res, 200, { ok: true, ...structuredClone(state) });
        return;
      }

      // A GET on the control route is a documentation request, not a control
      // intent. Answer it instead of returning a 404 that looks like a failure.
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/control')) {
        sendJson(res, 200, {
          service: 'mock-control-backend',
          method: 'POST',
          path: '/control',
          health: '/health',
          policy: '/policy',
          audit: '/audit',
          payload: {
            type: 'control.request',
            nodeId: 'string',
            command: 'setAngle | setPosition',
            value: 'number',
            nonce: 'unique string',
          },
        });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/audit') {
        sendJson(res, 200, { count: audit.length, entries: structuredClone(audit) });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/policy') {
        sendJson(res, 200, {
          allowedNodes: allowed ? [...allowed] : null,
          rejectNodes: [...rejected],
          deniedCommands: [...denied],
          persistentStore: storeFile ?? null,
          auditLimit,
        });
        return;
      }

      if (req.method !== 'POST' || url.pathname !== '/control') {
        sendJson(res, 404, { error: { code: 'not_found', message: `Unknown route: ${url.pathname}` } });
        return;
      }

      const token = /^Bearer +([A-Za-z0-9_-]{32,256})$/i.exec(req.headers.authorization ?? '')?.[1];
      if (!token || !timingSafeEqual(expected, digest(token))) {
        res.setHeader('www-authenticate', 'Bearer');
        sendJson(res, 401, { error: { code: 'unauthorized', message: 'A valid bearer token is required.' } });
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

      // The nonce identifies the intent; the hash identifies its content. A
      // replayed nonce with different content is a collision, not a duplicate.
      const hash = createHash('sha256')
        .update(JSON.stringify({ nodeId: payload.nodeId, command: payload.command, value: payload.value }))
        .digest('hex');
      const previous = seen.get(payload.nonce);
      if (previous) {
        if (previous.hash !== hash) {
          recordAudit(payload, 'collision', 'nonce_reused');
          await persist();
          sendJson(res, 409, {
            error: { code: 'nonce_reused', message: 'This nonce was already used for a different command.' },
          });
          return;
        }
        state.duplicates += 1;
        const ack = await previous.ack;
        recordAudit(payload, 'duplicate', '', ack);
        await persist();
        sendJson(res, 200, { ...ack, duplicate: true });
        return;
      }

      const task = (async () => {
        state.requests += 1;
        log(`← ${payload.command} ${payload.nodeId}=${payload.value} nonce=${payload.nonce}`);
        if (rejected.has(payload.nodeId) || (allowed && !allowed.has(payload.nodeId))) {
          const ack = refusal(payload, 'node_not_allowed');
          recordAudit(payload, 'refused', 'node_not_allowed', ack);
          return ack;
        }
        if (denied.has(payload.command)) {
          const ack = refusal(payload, 'command_not_allowed');
          recordAudit(payload, 'refused', 'command_not_allowed', ack);
          return ack;
        }

        if (delayMs > 0) await sleep(delayMs);
        const movedSignal = signals[payload.nodeId] ?? signal;
        const ts = Math.max(now(), lastTs + 1);
        let telemetry = { accepted: true, status: 202, signal: movedSignal, ts };
        try {
          const response = await fetchImpl(`${twinUrl.replace(/\/+$/, '')}/telemetry`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${telemetryToken}`,
            },
            body: JSON.stringify({ type: 'telemetry', signal: movedSignal, value: payload.value, ts }),
          });
          telemetry = { ...telemetry, status: response.status, accepted: response.ok };
          if (!response.ok) {
            const detail = await response.text().catch(() => '');
            telemetry.error = detail.slice(0, 200);
          }
          state.telemetrySent += 1;
          if (!response.ok) state.telemetryFailed += 1;
        } catch (error) {
          telemetry = { ...telemetry, accepted: false, error: String(error.message ?? error) };
          state.telemetryFailed += 1;
        }

        state.accepted += 1;
        state.setpoints[payload.nodeId] = payload.value;
        log(`→ accepted; telemetry ${telemetry.accepted ? 'posted' : 'failed'} on ${movedSignal}`);
        const ack = {
          type: 'control.ack',
          nonce: payload.nonce,
          accepted: true,
          reason: '',
          nodeId: payload.nodeId,
          command: payload.command,
          value: payload.value,
          signal: movedSignal,
          telemetry,
          receivedAt: now(),
        };
        recordAudit(payload, 'accepted', '', ack);
        return ack;
      })();

      seen.set(payload.nonce, { hash, ack: task });
      const ack = await task;
      // Replace the in-flight promise with the resolved receipt so the store
      // contains plain JSON, not a Promise that would serialise as {}.
      seen.set(payload.nonce, { hash, ack });
      await persist();
      sendJson(res, 200, ack);
    } catch (error) {
      const status = error.status ?? 500;
      sendJson(res, status, { error: { code: status === 500 ? 'internal' : 'invalid', message: error.message } });
    }
  });

  await new Promise((resolve) => server.listen(options.port ?? 0, options.host ?? '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    port,
    base: `http://127.0.0.1:${port}`,
    state: () => structuredClone(state),
    audit: () => structuredClone(audit),
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}
