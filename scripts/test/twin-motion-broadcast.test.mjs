import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { TwinService } from '../../apps/twin/dist/server.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (relative) => JSON.parse(readFileSync(path.join(repo, relative), 'utf8'));

async function start(t) {
  const definition = read('examples/valve-assembly/Assembly_Definition.json');
  definition.motion = {
    id: 'motion_test',
    duration: 2,
    loop: 'once',
    tracks: [{ nodeId: 'valve_handwheel_01', keys: [{ time: 0, value: 0 }, { time: 2, value: 90 }] }],
  };
  const service = await TwinService.create({
    load: async () => ({ definition: structuredClone(definition), assets: [read('examples/joint-animation/valve.asset.json')] }),
    heartbeatMs: 60_000,
  });
  const server = createServer((req, res) => {
    service.handler(req, res).catch((error) => { res.writeHead(500); res.end(String(error)); });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await service.close();
    await new Promise((resolve) => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (body) => {
    const response = await fetch(`${base}/motion`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const state = async () => (await (await fetch(`${base}/state`)).json());
  const joint = async (id) => (await state()).joints.find((item) => item.nodeId === id);
  return { base, call, state, joint };
}

test('twin samples a published clip and broadcasts one shared playhead', async (t) => {
  const { call, state, joint } = await start(t);
  assert.equal((await state()).motion.enabled, true);
  assert.equal((await state()).motion.playing, false);

  const played = await call({ action: 'play' });
  assert.equal(played.status, 200);
  assert.equal(played.body.motion.playing, true);
  await new Promise((resolve) => setTimeout(resolve, 350));
  const running = await state();
  assert.ok(running.motion.time > 0, 'motion time did not advance');
  const value = running.joints.find((item) => item.nodeId === 'valve_handwheel_01').jointValue;
  assert.ok(value > 0 && value < 90, `unexpected sampled value ${value}`);

  const paused = await call({ action: 'pause' });
  assert.equal(paused.body.motion.playing, false);
  const atPause = (await state()).motion.time;
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal((await state()).motion.time, atPause, 'paused motion kept advancing');

  const seeked = await call({ action: 'seek', time: 2 });
  assert.equal(seeked.body.motion.time, 2);
  assert.equal((await joint('valve_handwheel_01')).jointValue, 90);
  await call({ action: 'rewind' });
  assert.equal((await joint('valve_handwheel_01')).jointValue, 0);
});

test('a twin without a clip refuses motion transport', async (t) => {
  const service = await TwinService.create({
    load: async () => ({ definition: read('examples/valve-assembly/Assembly_Definition.json') }),
  });
  const server = createServer((req, res) => {
    service.handler(req, res).catch(() => { res.writeHead(500); res.end(); });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await service.close();
    await new Promise((resolve) => server.close(resolve));
  });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/motion`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'play' }),
  });
  assert.equal(response.status, 404);
  assert.equal((await response.json()).error.code, 'no_motion');
});

test('motion transport is open by default and gated when a token is configured', async (t) => {
  const definition = read('examples/valve-assembly/Assembly_Definition.json');
  definition.motion = {
    id: 'motion_test',
    duration: 2,
    loop: 'once',
    tracks: [{ nodeId: 'valve_handwheel_01', keys: [{ time: 0, value: 0 }, { time: 2, value: 90 }] }],
  };
  const token = 'm'.repeat(32);
  const service = await TwinService.create({
    load: async () => ({
      definition: structuredClone(definition),
      assets: [read('examples/joint-animation/valve.asset.json')],
    }),
    heartbeatMs: 60_000,
    writeAccess: { motionToken: token },
  });
  const server = createServer((req, res) => {
    service.handler(req, res).catch(() => { res.writeHead(500); res.end(); });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await service.close();
    await new Promise((resolve) => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const play = (headers = {}) => fetch(`${base}/motion`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ action: 'play' }),
  });

  // `POST /motion` only moves this twin's own playhead, so it stays reachable
  // when no token is set (the read-only viewer drives it). A configured token
  // must be enforced before the handler reads the body.
  assert.equal((await play()).status, 401);
  assert.equal((await play({ authorization: `Bearer ${'x'.repeat(32)}` })).status, 401);

  const accepted = await play({ authorization: `Bearer ${token}` });
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json()).motion.playing, true);
});
