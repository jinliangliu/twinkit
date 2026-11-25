import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createTwinKitServer, TwinWorkspace } from '../dist/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../..');
const demoGlb = path.join(repo, 'examples/joint-animation/valve.glb');

// The converter is a real child process; give it room on a cold cache.
const TIMEOUT = 120_000;

test('converts a glTF source into a registered asset', { timeout: TIMEOUT }, async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'twinkit-mcp-convert-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await copyFile(demoGlb, path.join(directory, 'valve.glb'));

  const workspace = await TwinWorkspace.open(directory);
  const server = await createTwinKitServer({ workspace, allowConvert: true });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);

  const client = new Client({ name: 'twinkit-convert-test', version: '1.0.0' });
  await client.connect(clientTransport);
  t.after(async () => {
    await client.close();
    await server.close();
  });

  const { tools } = await client.listTools();
  assert.ok(tools.some((tool) => tool.name === 'twinkit_convert_step'));

  const result = await client.callTool({
    name: 'twinkit_convert_step',
    arguments: { input: 'valve.glb', assetId: 'lib_tmp_valve_v1', displayName: 'Temp valve' },
  });
  const payload = JSON.parse(result.content[0].text);
  assert.equal(result.isError, undefined, JSON.stringify(payload));

  assert.equal(payload.asset.assetId, 'lib_tmp_valve_v1');
  assert.equal(payload.asset.glb.exists, true);
  assert.ok(payload.asset.triangleCount > 0);
  assert.equal(payload.outputDirectory, 'assets/valve');

  const listed = await client.callTool({ name: 'twinkit_list_assets', arguments: {} });
  const assets = JSON.parse(listed.content[0].text).assets;
  assert.deepEqual(
    assets.map((asset) => asset.assetId),
    ['lib_tmp_valve_v1'],
  );
});

test('refuses to convert when the capability is disabled', async (t) => {
  const workspace = await TwinWorkspace.open(path.join(repo, 'examples'));
  const server = await createTwinKitServer({ workspace, allowConvert: false });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);

  const client = new Client({ name: 'twinkit-convert-disabled', version: '1.0.0' });
  await client.connect(clientTransport);
  t.after(async () => {
    await client.close();
    await server.close();
  });

  // An unregistered tool must not be callable, and the client sees an error.
  const result = await client.callTool({
    name: 'twinkit_convert_step',
    arguments: { input: 'joint-animation/valve.glb' },
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /not found|unknown tool/i);
});
