import assert from 'node:assert/strict';
import { copyFile, mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { convert } from '../convert.js';
import {
  createConvertServer,
  validateFileName,
  validateMagic,
} from '../convert-http.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const glb = await readFile(path.join(repo, 'examples/joint-animation/valve.glb'));

test('upload validation accepts real sources and rejects paths and wrong magic', () => {
  assert.equal(validateFileName('valve.glb'), undefined);
  assert.match(validateFileName('../valve.glb') ?? '', /plain file name/);
  assert.match(validateFileName('C:\\secret\\valve.step') ?? '', /plain file name/);
  assert.equal(validateMagic(glb, '.glb'), undefined);
  assert.match(validateMagic(Buffer.from('not a glb'), '.glb') ?? '', /magic/);
  assert.match(validateMagic(Buffer.from('<?xml version="1.0"?>'), '.step') ?? '', /ISO 10303-21/);
  assert.equal(validateMagic(Buffer.from('ISO-10303-21;\nHEADER;'), '.stp'), undefined);
});

/** An ephemeral server with a temporary repo: tests never touch assets/ or the real library. */
async function withServer(run, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'twinkit-convert-http-'));
  const uploads = path.join(root, 'uploads');
  await mkdir(path.join(root, 'assets'), { recursive: true });
  await mkdir(uploads, { recursive: true });
  // findAssetIdOwner consults shipped manifests; a test repo needs one.
  await mkdir(path.join(root, 'examples/joint-animation'), { recursive: true });
  await copyFile(
    path.join(repo, 'examples/joint-animation/valve.asset.json'),
    path.join(root, 'examples/joint-animation/valve.asset.json'),
  );

  const server = createConvertServer({ repoRoot: root, uploads, rebuildLibrary: false, ...options });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const base = `http://127.0.0.1:${address.port}`;
  try {
    await run(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
}

const post = (base, file, name, preset = 'web') =>
  fetch(`${base}/jobs`, {
    method: 'POST',
    headers: {
      'x-file-name': encodeURIComponent(name),
      'x-preset': preset,
    },
    body: file,
  });

async function waitFor(base, id, predicate, timeoutMs = 40_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const response = await fetch(`${base}/jobs/${id}`);
    const job = await response.json();
    if (predicate(job)) return job;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('job did not reach the expected state');
}

test('health declares the supported extensions and byte ceiling', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/health`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body.extensions, ['.step', '.stp', '.glb']);
    assert.ok(body.maxBytes >= 1024 * 1024);
  });
});

test('bad uploads are refused before a job is created', async () => {
  await withServer(async (base) => {
    const badType = await post(base, glb, 'valve.exe');
    assert.equal(badType.status, 415);
    assert.match((await badType.json()).error, /Unsupported file type/);

    const badMagic = await post(base, Buffer.from('not a glb'), 'valve.glb');
    assert.equal(badMagic.status, 415);
    assert.match((await badMagic.json()).error, /magic/);

    const jobs = await (await fetch(`${base}/jobs`)).json();
    assert.deepEqual(jobs.jobs, []);
  });
});

test('a GLB conversion runs through inspect, build and verify', async () => {
  await withServer(async (base) => {
    const created = await post(base, glb, 'valve.glb');
    assert.equal(created.status, 202);
    const job = await created.json();
    assert.ok(['queued', 'running'].includes(job.status));

    const done = await waitFor(base, job.id, (item) => item.status === 'succeeded' || item.status === 'failed');
    assert.equal(done.status, 'succeeded', done.error);
    assert.deepEqual(done.phases.map((item) => item.phase), ['inspect', 'inspect', 'build', 'build', 'verify', 'verify']);
    assert.equal(done.progress, 100);
    assert.equal(done.result.assetId, 'lib_valve_v1');
    assert.equal(done.result.parts, 5);
  });
});

test('a running job can be cancelled, retried and removed', async () => {
  const slowConvert = async (options) => {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 3000);
      options.signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        const error = new Error('Conversion cancelled.');
        error.name = 'AbortError';
        reject(error);
      });
    });
    return convert(options);
  };
  await withServer(async (base) => {
    const created = await post(base, glb, 'valve.glb');
    const job = await created.json();
    await waitFor(base, job.id, (item) => item.status === 'running');

    const cancelled = await fetch(`${base}/jobs/${job.id}/cancel`, { method: 'POST' });
    assert.equal(cancelled.status, 200);
    const stopped = await waitFor(base, job.id, (item) => item.status === 'cancelled');
    assert.equal(stopped.message, 'Cancelled');

    const retried = await fetch(`${base}/jobs/${job.id}/retry`, { method: 'POST' });
    assert.equal(retried.status, 202);
    const done = await waitFor(base, job.id, (item) => item.status === 'succeeded' || item.status === 'failed');
    assert.equal(done.status, 'succeeded', done.error);

    const removed = await fetch(`${base}/jobs/${job.id}`, { method: 'DELETE' });
    assert.equal(removed.status, 204);
    const after = await (await fetch(`${base}/jobs/${job.id}`)).json();
    assert.match(after.error, /Unknown job/);
  }, { convertFn: slowConvert });
});
