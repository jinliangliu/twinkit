import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createTwinKitServer, TwinWorkspace } from '../dist/index.js';

const examples = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../examples');

async function connect(options = {}) {
  const workspace = await TwinWorkspace.open(examples);
  const server = await createTwinKitServer({ workspace, allowConvert: false, ...options });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);

  const client = new Client({ name: 'twinkit-test', version: '1.0.0' });
  await client.connect(clientTransport);

  return { client, server, workspace };
}

async function call(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  const first = result.content[0];
  assert.equal(first.type, 'text', `${name} must answer with text content`);
  return { isError: result.isError === true, value: JSON.parse(first.text) };
}

test('drafts presentation intent offline and rejects absent targets', async (t) => {
  const { client, server, workspace } = await connect();
  t.after(async () => { await client.close(); await server.close(); });
  await call(client, 'twinkit_open_assembly', { assemblyId: 'tyz_station_001' });
  const before = workspace.requireSession().runtime.jointStates();
  const result = await call(client, 'twinkit_draft_view_intent', { componentId: 'valve_body_01' });
  assert.equal(result.isError, false);
  assert.equal(result.value.transmitted, false);
  assert.equal(result.value.intent.kind, 'view.focus');
  assert.equal(result.value.intent.nodeId, 'valve_body_01');
  assert.ok(Number.isFinite(Date.parse(result.value.intent.issuedAt)));
  assert.doesNotMatch(JSON.stringify(result.value), /control.request/);
  assert.deepEqual(workspace.requireSession().runtime.jointStates(), before);
  assert.equal((await call(client, 'twinkit_draft_view_intent', { componentId: 'absent' })).isError, true);
});

test('an empty assembly opens as not ready, with a warning', async (t) => {
  const { client, server } = await connect();
  t.after(async () => { await client.close(); await server.close(); });
  const opened = await call(client, 'twinkit_open_assembly', {
    definition: { assemblyId: 'empty_draft', version: '0.1.0', nodes: [] },
  });
  assert.equal(opened.isError, false);
  assert.equal(opened.value.ready, false, 'an empty scene has nothing to render');
  assert.equal(opened.value.stats.nodes, 0);
  assert.deepEqual(opened.value.unresolved, []);
  assert.ok(opened.value.warnings.some((warning) => /no nodes/.test(warning)));
});

test('exposes the documented tool surface', async (t) => {
  const { client, server } = await connect();
  t.after(async () => {
    await client.close();
    await server.close();
  });

  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name);

  for (const expected of [
    'twinkit_workspace_summary',
    'twinkit_list_assets',
    'twinkit_inspect_asset',
    'twinkit_validate_definition',
    'twinkit_open_assembly',
    'twinkit_read_joints',
    'twinkit_set_joint',
    'twinkit_simulate_telemetry',
    'twinkit_draft_control_request',
    'twinkit_compute_joint_rotation',
  ]) {
    assert.ok(names.includes(expected), `missing tool ${expected}`);
  }
  // Conversion is opt-in, so it must not appear when disabled.
  assert.equal(names.includes('twinkit_convert_step'), false);

  const open = tools.find((tool) => tool.name === 'twinkit_open_assembly');
  assert.equal(open.annotations.readOnlyHint, false);
  const read = tools.find((tool) => tool.name === 'twinkit_read_joints');
  assert.equal(read.annotations.readOnlyHint, true);
});

test('opens an assembly, poses a joint and replays a telemetry frame', async (t) => {
  const { client, server } = await connect();
  t.after(async () => {
    await client.close();
    await server.close();
  });

  const opened = await call(client, 'twinkit_open_assembly', { assemblyId: 'tyz_station_001' });
  assert.equal(opened.isError, false);
  assert.equal(opened.value.ready, true);
  assert.equal(opened.value.stats.nodes, 4);
  assert.deepEqual(opened.value.unresolved, []);
  assert.equal(opened.value.bindings.length, 4);
  assert.equal(opened.value.bindings[0].glbNode, 'valve_body_01');
  assert.deepEqual(opened.value.signals, [
    { signal: 'PLC.valve_01_status', nodeIds: ['valve_stem_01', 'valve_handwheel_01'] },
  ]);

  const posed = await call(client, 'twinkit_set_joint', {
    nodeId: 'valve_handwheel_01',
    value: 90,
  });
  assert.equal(posed.value.jointValue, 90);
  assert.equal(posed.value.clamped, false);
  assert.ok(Math.abs(posed.value.rotation[3] - Math.SQRT1_2) < 1e-9);

  // Idempotent: the same call does not accumulate rotation.
  const again = await call(client, 'twinkit_set_joint', { nodeId: 'valve_handwheel_01', value: 90 });
  assert.deepEqual(again.value.rotation, posed.value.rotation);

  const clamped = await call(client, 'twinkit_set_joint', { nodeId: 'valve_handwheel_01', value: 180 });
  assert.equal(clamped.value.jointValue, 90);
  assert.equal(clamped.value.clamped, true);

  const telemetry = await call(client, 'twinkit_simulate_telemetry', {
    signal: 'PLC.valve_01_status',
    value: 30,
  });
  assert.equal(telemetry.value.simulation, true);
  assert.equal(telemetry.value.moved.length, 2);
  assert.ok(telemetry.value.moved.every((node) => node.jointValue === 30 && node.posed === true));

  const joints = await call(client, 'twinkit_read_joints', {});
  assert.equal(joints.value.nodes.length, 4);
  const stem = joints.value.nodes.find((node) => node.nodeId === 'valve_stem_01');
  assert.equal(stem.jointValue, 30);
});

test('reports validation issues with paths instead of failing blindly', async (t) => {
  const { client, server } = await connect();
  t.after(async () => {
    await client.close();
    await server.close();
  });

  await call(client, 'twinkit_open_assembly', { assemblyId: 'tyz_station_001' });

  const bad = await call(client, 'twinkit_validate_definition', {
    definition: {
      assemblyId: 'broken',
      version: '1.0.0',
      nodes: [
        {
          id: 'a',
          assetId: 'lib_valve_demo_v1',
          parentId: 'ghost',
          transform: { position: [0, 0, 0], rotation: [0, 0, 0, 1] },
        },
      ],
    },
  });
  assert.equal(bad.value.ok, false);
  assert.equal(bad.value.issues[0].path, 'nodes[0].parentId');
  assert.equal(bad.value.issues[0].code, 'unknown-parent');

  const unknown = await call(client, 'twinkit_set_joint', { nodeId: 'ghost', value: 10 });
  assert.equal(unknown.isError, true);
  assert.match(unknown.value.error, /Unknown node "ghost"/);
});

test('drafts control payloads without transmitting them', async (t) => {
  const { client, server } = await connect();
  t.after(async () => {
    await client.close();
    await server.close();
  });

  await call(client, 'twinkit_open_assembly', { assemblyId: 'tyz_station_001' });
  const draft = await call(client, 'twinkit_draft_control_request', {
    nodeId: 'valve_handwheel_01',
    value: 120,
    reason: 'operator asked for full open',
  });

  assert.equal(draft.value.payload.type, 'control.request');
  assert.equal(draft.value.payload.command, 'setAngle');
  assert.ok(draft.value.payload.nonce.length > 0);
  assert.equal(draft.value.transmitted, false);
  assert.equal(draft.value.requiresApproval, true);
  // 120 is outside [0, 90], so the draft must warn.
  assert.equal(draft.value.warnings.length, 1);
  assert.match(draft.value.warnings[0], /outside the declared limits/);
});

test('serves resources and prompts from the live workspace', async (t) => {
  const { client, server } = await connect();
  t.after(async () => {
    await client.close();
    await server.close();
  });

  const { resources } = await client.listResources();
  const uris = resources.map((resource) => resource.uri);
  assert.ok(uris.includes('twinkit://workspace/summary'));
  assert.ok(uris.includes('twinkit://assemblies/tyz_station_001'));
  assert.ok(uris.includes('twinkit://assets/lib_valve_demo_v1'));

  const summary = await client.readResource({ uri: 'twinkit://workspace/summary' });
  const parsed = JSON.parse(summary.contents[0].text);
  assert.equal(parsed.assets[0].assetId, 'lib_valve_demo_v1');

  const schema = await client.readResource({ uri: 'twinkit://schema/assembly-definition' });
  const parsedSchema = JSON.parse(schema.contents[0].text);
  assert.equal(parsedSchema.title.length > 0, true);

  const prompt = await client.getPrompt({
    name: 'twinkit_author_assembly',
    arguments: { goal: 'a gate valve station' },
  });
  const text = prompt.messages[0].content.text;
  assert.match(text, /lib_valve_demo_v1/);
  assert.match(text, /twinkit_validate_definition/);
});
