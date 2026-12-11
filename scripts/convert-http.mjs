#!/usr/bin/env node
/**
 * Conversion queue service for Studio's CAD upload.
 *
 * Browser uploads are raw bytes plus metadata headers: no multipart parser is
 * needed, and the file is validated before it ever reaches step2glb. Each
 * upload becomes a job with three real phases — inspect, build, verify — and
 * jobs are converted one at a time because step2glb is CPU-bound.
 *
 * The service is deliberately separate from registry (assembly definitions)
 * and twin (runtime). It writes conversion output to `assets/` and rebuilds
 * the Studio library; it never talks to equipment.
 *
 *   node scripts/convert-http.mjs --port 8793
 *
 * POST /jobs     raw body, headers: x-file-name, x-asset-id?, x-display-name?, x-preset?
 * GET  /jobs     queue snapshot
 * GET  /jobs/:id one job
 * POST /jobs/:id/cancel
 * POST /jobs/:id/retry
 * DELETE /jobs/:id
 * GET  /health
 *
 * `CONVERT_TOKEN` (or --token) makes every route but `/health` require that
 * bearer token. The reference deployment proxies `/twinkit/api/convert/` to this
 * service from the public ingress, and step2glb is CPU-bound and single-flight:
 * an open queue there is a free denial of service. `CONVERT_MAX_QUEUE` bounds how
 * many uploads may wait at once.
 */
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { buildLibrary } from './build-studio-library.js';
import { convert, defaultAssetId } from './convert.js';
import { bumpPatch, findAssetIdOwner, libraryFolderName } from './lib/library.js';
import { validateAssetManifest } from '../packages/protocol/dist/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const repo = path.resolve(here, '..');
export const uploadDir = path.join(repo, '.workbuddy', 'convert-uploads');

/** step2glb@0.2.0 accepts .step/.stp/.glb. .gltf is not a standalone source. */
export const SOURCE_EXTENSIONS = new Set(['.step', '.stp', '.glb']);
export const MAX_BYTES = Number(process.env.CONVERT_MAX_BYTES ?? 64 * 1024 * 1024);
const CONCURRENCY = 1;
const KEEP_FINISHED_MS = 60 * 60 * 1000;

/** A queue entry never holds the file bytes: they live under .workbuddy/. */
export function createConvertServer({
  maxBytes = MAX_BYTES,
  maxQueue = Number(process.env.CONVERT_MAX_QUEUE ?? 32),
  token = process.env.CONVERT_TOKEN,
  now = () => Date.now(),
  repoRoot = repo,
  uploads = uploadDir,
  rebuildLibrary = true,
  convertFn = convert,
} = {}) {
  const jobs = new Map();
  const waiting = [];
  let running = 0;
  // Compared as a digest so the check is constant-time and does not leak the
  // token's length through an early return.
  const tokenDigest = token ? createHash('sha256').update(token).digest() : undefined;
  if (token !== undefined && (typeof token !== 'string' || !/^[A-Za-z0-9_-]{32,256}$/.test(token))) {
    throw new Error('CONVERT_TOKEN must be 32–256 characters of base64url, so it is not guessable.');
  }

  function snapshot(job) {
    const { controller: _controller, filePath: _filePath, outDir: _outDir, ...publicJob } = job;
    return publicJob;
  }

  function listJobs() {
    return [...jobs.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 100)
      .map(snapshot);
  }

  function phase(job, name, progress, message) {
    if (job.status !== 'running') return;
    job.phase = name;
    job.progress = progress;
    job.message = message;
    job.phases.push({ phase: name, progress, at: now() });
  }

  function friendlyError(error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/occurrence limit exceeded/.test(message)) {
      return 'This STEP has more than 512 occurrences; step2glb 0.2.0 has a hard 512 limit. Use a reduced export or a newer converter.';
    }
    if (/triangle limit exceeded/.test(message)) {
      return 'The mesh exceeds step2glb’s 2,000,000 triangle limit. Reduce tessellation or split the assembly.';
    }
    if (/safe-delete|BULK_CONFIRM|EACCES|EPERM/i.test(message)) {
      return 'Conversion output was written, but the Studio library could not be rebuilt. Run: pnpm --filter @twinkit/studio library';
    }
    // Converter and filesystem errors embed the absolute upload/output paths.
    // The job API is reachable from a browser, so those paths are deployment
    // details, not diagnostics the caller needs: `assets/<folder>` names the
    // same output without disclosing where the server lives.
    const redacted = message
      .split(repoRoot)
      .join('<workspace>')
      .replace(/[A-Za-z]:[\\/][^\s:;"']*/g, (value) => `<path>/${path.basename(value)}`)
      .replace(/\/(?:HOME|home|Users|root)[^\s:;"']*/g, (value) => `<path>/${path.basename(value)}`);
    return redacted.length > 240 ? `${redacted.slice(0, 220)}…` : redacted;
  }

  async function existingManifest(outDir) {
    try {
      return JSON.parse(await readFile(path.join(outDir, 'asset.manifest.json'), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return undefined;
      if (error instanceof SyntaxError) throw new Error(`Existing asset.manifest.json is not valid JSON: ${outDir}`);
      throw error;
    }
  }

  async function verify(document, outDir) {
    const report = validateAssetManifest(document);
    if (!report.ok) {
      throw new Error(`Converted manifest is invalid: ${report.issues.map((item) => item.message).join('; ')}`);
    }
    if (document.units !== 'm') throw new Error(`Converter returned units "${document.units}"; TwinKit requires metres.`);

    const glb = await readFile(path.join(outDir, 'model.glb'));
    if (glb.toString('ascii', 0, 4) !== 'glTF') throw new Error('Converted file is not a GLB.');
    if (glb.readUInt32LE(4) !== 2) throw new Error('Converted GLB is not version 2.');
    if (glb.length !== document.glb.bytes) {
      throw new Error(`GLB size ${glb.length} does not match manifest ${document.glb.bytes}.`);
    }
    const digest = createHash('sha256').update(glb).digest('hex');
    if (digest !== document.glb.sha256) throw new Error('GLB sha256 does not match the manifest.');
    const jsonLength = glb.readUInt32LE(12);
    JSON.parse(glb.toString('utf8', 20, 20 + jsonLength));
  }

  async function runJob(job) {
    running += 1;
    try {
      if (job.controller.signal.aborted) {
        job.status = 'cancelled';
        return;
      }
      job.status = 'running';
      job.phase = 'inspect';
      job.progress = 5;
      job.message = 'Starting conversion';
      job.startedAt = now();

      const outDir = path.join(repoRoot, 'assets', libraryFolderName(path.parse(job.fileName).name));
      const existing = await existingManifest(outDir);
      const assetId = job.assetId ?? existing?.assetId ?? defaultAssetId(job.fileName);
      const version = existing ? bumpPatch(existing.version) : '1.0.0';
      const owner = await findAssetIdOwner({
        repo: repoRoot,
        assetId,
        excludePath: path.join(outDir, 'asset.manifest.json'),
      });
      if (owner) {
        throw new Error(`Asset id "${assetId}" already belongs to ${path.relative(repoRoot, owner)}.`);
      }

      const document = await convertFn({
        input: job.filePath,
        outDir,
        preset: job.preset,
        assetId,
        assetVersion: version,
        displayName: job.displayName ?? existing?.displayName ?? path.parse(job.fileName).name,
        onPhase: ({ phase: name, progress, message }) => phase(job, name, progress, message),
        signal: job.controller.signal,
      });

      phase(job, 'verify', 75, 'Validating manifest and GLB');
      await verify(document, outDir);

      phase(job, 'verify', 90, 'Rebuilding Studio library');
      const library = rebuildLibrary ? await buildLibrary({ root: repoRoot }) : { manifests: [document] };

      job.status = 'succeeded';
      job.phase = 'done';
      job.progress = 100;
      job.message = 'Ready in Studio library';
      job.finishedAt = now();
      job.result = {
        assetId: document.assetId,
        version: document.version,
        triangles: document.triangleCount,
        glbBytes: document.glb.bytes,
        parts: document.nodes.length,
        libraryAssets: library.manifests.length,
      };
    } catch (error) {
      if (job.controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
        job.status = 'cancelled';
        job.message = 'Cancelled';
      } else {
        job.status = 'failed';
        job.error = friendlyError(error);
        job.message = job.error;
      }
      job.finishedAt = now();
    } finally {
      running -= 1;
      pump();
    }
  }

  function pump() {
    while (running < CONCURRENCY && waiting.length > 0) {
      const id = waiting.shift();
      const job = jobs.get(id);
      if (!job || job.status !== 'queued') continue;
      void runJob(job);
    }
  }

  function enqueue(job) {
    jobs.set(job.id, job);
    waiting.push(job.id);
    pump();
  }

  function prune() {
    const cutoff = now() - KEEP_FINISHED_MS;
    for (const job of [...jobs.values()]) {
      if (!job.finishedAt || job.finishedAt > cutoff || job.status === 'running' || job.status === 'queued') continue;
      jobs.delete(job.id);
      void unlink(job.filePath).catch(() => {});
    }
  }

  async function acceptUpload(request, response) {
    // Checked before the body is read: a full queue must cost one header parse,
    // not a 64 MB buffer per rejected upload.
    if (waiting.length + running >= maxQueue) {
      return send(response, 429, {
        error: `Conversion queue is full (${maxQueue} jobs). Wait for a job to finish or raise CONVERT_MAX_QUEUE.`,
      });
    }

    const fileName = decodeHeader(request.headers['x-file-name']);
    const nameError = validateFileName(fileName);
    if (nameError) return send(response, 400, { error: nameError });

    const extension = path.extname(fileName).toLowerCase();
    if (!SOURCE_EXTENSIONS.has(extension)) {
      return send(response, 415, {
        error: `Unsupported file type "${extension || '(none)'}". Supported: ${[...SOURCE_EXTENSIONS].join(', ')}.`,
      });
    }

    const assetId = request.headers['x-asset-id'] ? String(request.headers['x-asset-id']) : undefined;
    if (assetId && !/^[a-z0-9][a-z0-9_-]{2,63}$/.test(assetId)) {
      return send(response, 400, { error: 'Asset id must be lowercase letters, digits, "_" or "-", 3–64 chars.' });
    }
    const preset = request.headers['x-preset'] ? String(request.headers['x-preset']) : 'web';
    if (preset !== 'web' && preset !== 'high') {
      return send(response, 400, { error: 'Preset must be "web" or "high".' });
    }

    const chunks = [];
    let size = 0;
    let tooLarge = false;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > maxBytes) {
        tooLarge = true;
        break;
      }
      chunks.push(chunk);
    }
    if (tooLarge) {
      return send(response, 413, {
        error: `File exceeds ${Math.round(maxBytes / (1024 * 1024))} MB. Split the CAD source or raise CONVERT_MAX_BYTES.`,
      });
    }
    if (size === 0) return send(response, 400, { error: 'Empty upload.' });

    const bytes = Buffer.concat(chunks, size);
    const magicError = validateMagic(bytes, extension);
    if (magicError) return send(response, 415, { error: magicError });

    prune();
    await mkdir(uploads, { recursive: true });
    const id = randomUUID();
    const filePath = path.join(uploads, `${id}${extension}`);
    await writeFile(filePath, bytes);

    const job = {
      id,
      fileName,
      assetId,
      displayName: request.headers['x-display-name'] ? String(request.headers['x-display-name']) : undefined,
      preset,
      bytes: size,
      status: 'queued',
      phase: 'queued',
      progress: 0,
      phases: [],
      message: 'Waiting in queue',
      createdAt: now(),
      filePath,
      controller: new AbortController(),
    };
    enqueue(job);
    return send(response, 202, snapshot(job));
  }

  return createServer(async (request, response) => {
    if (request.method === 'OPTIONS') return send(response, 204, undefined);

    let url;
    try {
      url = new URL(request.url ?? '/', 'http://localhost');
    } catch {
      return send(response, 400, { error: 'Invalid URL.' });
    }

    try {
      if (request.method === 'GET' && url.pathname === '/health') {
        return send(response, 200, {
          ok: true,
          queue: { running, queued: waiting.length, total: jobs.size, max: maxQueue },
          extensions: [...SOURCE_EXTENSIONS],
          maxBytes,
        });
      }

      if (tokenDigest && !authorized(request, tokenDigest)) {
        return send(response, 401, { error: 'A valid bearer token is required.' }, { 'www-authenticate': 'Bearer' });
      }

      if (request.method === 'POST' && url.pathname === '/jobs') {
        return await acceptUpload(request, response);
      }

      if (request.method === 'GET' && url.pathname === '/jobs') {
        return send(response, 200, { jobs: listJobs() });
      }

      const match = /^\/jobs\/([^/]+)(?:\/(cancel|retry))?$/.exec(url.pathname);
      if (!match) return send(response, 404, { error: 'Not found.' });
      const job = jobs.get(match[1]);
      if (!job) return send(response, 404, { error: 'Unknown job.' });

      if (request.method === 'GET' && !match[2]) return send(response, 200, snapshot(job));

      if (request.method === 'POST' && match[2] === 'cancel') {
        if (job.status === 'running') job.controller.abort();
        else if (job.status === 'queued') {
          job.status = 'cancelled';
          job.message = 'Cancelled';
          job.finishedAt = now();
        } else return send(response, 409, { error: `Cannot cancel a ${job.status} job.` });
        return send(response, 200, snapshot(job));
      }

      if (request.method === 'POST' && match[2] === 'retry') {
        if (job.status !== 'failed' && job.status !== 'cancelled') {
          return send(response, 409, { error: 'Only failed or cancelled jobs can be retried.' });
        }
        job.status = 'queued';
        job.phase = 'queued';
        job.progress = 0;
        job.phases = [];
        job.message = 'Waiting in queue';
        job.error = undefined;
        job.finishedAt = undefined;
        job.result = undefined;
        job.controller = new AbortController();
        enqueue(job);
        return send(response, 202, snapshot(job));
      }

      if (request.method === 'DELETE' && !match[2]) {
        if (job.status === 'running') return send(response, 409, { error: 'Cancel the job before deleting it.' });
        jobs.delete(job.id);
        await unlink(job.filePath).catch(() => {});
        return send(response, 204, undefined);
      }

      return send(response, 405, { error: 'Method not allowed.' });
    } catch (error) {
      return send(response, 500, { error: friendlyError(error) });
    }
  });
}

function decodeHeader(value) {
  if (value === undefined) return undefined;
  const raw = Array.isArray(value) ? value[0] : value;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** Client-side checks are UX; these are the server-side authority. */
export function validateFileName(fileName) {
  if (!fileName || typeof fileName !== 'string') return 'Missing x-file-name header.';
  const base = path.basename(fileName);
  if (base !== fileName || !/^[A-Za-z0-9._() -]+$/.test(base)) {
    return 'File name must be a plain file name without path separators.';
  }
  if (base.length > 180) return 'File name is too long.';
  return undefined;
}

export function validateMagic(bytes, extension) {
  if (extension === '.glb') {
    if (bytes.length < 20 || bytes.toString('ascii', 0, 4) !== 'glTF') return 'A .glb file must start with the glTF magic bytes.';
    if (bytes.readUInt32LE(4) !== 2) return 'Only glTF 2.0 GLB files are supported.';
    return undefined;
  }
  // ISO 10303-21 Part 21 is text. A BOM or whitespace before the header is
  // tolerated; binary STEP and STEP-XML are not accepted by step2glb.
  const head = bytes.toString('utf8', 0, Math.min(256, bytes.length)).replace(/^\uFEFF/, '').trimStart();
  if (!head.startsWith('ISO-10303-21;')) {
    return 'A .step/.stp file must be ISO 10303-21 Part 21 text (starts with ISO-10303-21;)';
  }
  return undefined;
}

function authorized(request, tokenDigest) {
  const match = /^Bearer +([A-Za-z0-9_-]{32,256})$/i.exec(request.headers.authorization ?? '');
  if (!match) return false;
  return timingSafeEqual(tokenDigest, createHash('sha256').update(match[1]).digest());
}

function send(response, status, payload, extraHeaders = {}) {
  const headers = {
    // Credentials travel in a header, not a cookie, so a permissive default here
    // does not let another origin act with this service's authority. It is still
    // configurable, because a deployment that fronts this with its own UI should
    // narrow it.
    'Access-Control-Allow-Origin': process.env.CONVERT_ALLOW_ORIGIN ?? '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'content-type, x-file-name, x-asset-id, x-display-name, x-preset, authorization',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  };
  if (payload === undefined) {
    response.writeHead(status, headers);
    response.end();
    return;
  }
  const body = JSON.stringify(payload);
  response.writeHead(status, { ...headers, 'Content-Type': 'application/json; charset=utf-8' });
  response.end(body);
}

async function main() {
  const args = process.argv.slice(2);
  while (args[0] === '--') args.shift();
  const { values } = parseArgs({
    args,
    options: {
      port: { type: 'string', default: process.env.CONVERT_PORT ?? '8793' },
      host: { type: 'string', default: process.env.CONVERT_HOST ?? '127.0.0.1' },
      token: { type: 'string' },
    },
  });

  await mkdir(uploadDir, { recursive: true });
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid port: ${values.port}`);
  const token = values.token ?? process.env.CONVERT_TOKEN;
  const server = createConvertServer({ ...(token === undefined ? {} : { token }) });
  await new Promise((resolve) => server.listen(port, values.host, resolve));
  process.stdout.write(`convert-http listening on http://${values.host}:${port}\n`);
  // The shipped nginx snippet forwards /twinkit/api/convert/ here. Saying this
  // once at start-up is cheaper than discovering it from the bill for CPU time.
  if (token === undefined) {
    process.stdout.write('  warning: no CONVERT_TOKEN set; anyone who can reach this port can queue conversions\n');
  }
  const stop = () => server.close(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
