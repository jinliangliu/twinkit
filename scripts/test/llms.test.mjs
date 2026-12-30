import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (relative) => readFileSync(path.join(ROOT, relative), 'utf8');

test('generated llms docs match the current docs and tool registry', () => {
  const output = execFileSync(process.execPath, ['scripts/build-llms.js', '--check'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.match(output, /up to date/);
});

test('llms.txt is an index an agent can start from', () => {
  const index = read('docs/public/llms.txt');

  assert.match(index, /^# TwinKit$/m);
  assert.match(index, /^> /m, 'has the one-line summary llmstxt.org asks for');
  assert.match(index, /\(\.\/guide\/getting-started\.html\)/);
  assert.match(index, /\(\.\/guide\/mcp-tools\.html\)/);
  assert.match(index, /\(\.\/llms-full\.txt\)/);
  // Links must resolve under the VitePress base (/twinkit/docs/), not the root.
  assert.doesNotMatch(index, /\]\(\/guide\//);
  assert.doesNotMatch(index, /\]\(\/llms-full\.txt\)/);
});

test('every registered MCP tool has a reference entry and a one-line index entry', () => {
  const names = [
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
    'twinkit_convert_step',
  ];

  const index = read('docs/public/llms.txt');
  const reference = read('docs/guide/mcp-tools.md');
  for (const name of names) {
    assert.ok(index.includes(`\`${name}\``), `${name} missing from llms.txt`);
    assert.ok(reference.includes(`## \`${name}\``), `${name} missing from the tool reference`);
  }

  // Parameters are generated from the zod schema, not hand-written.
  assert.match(reference, /\| `nodeId` \| string \| yes \|/);
  assert.match(reference, /degrees for revolute, metres for prismatic/);
});

test('llms-full.txt contains every guide in order', () => {
  const full = read('docs/public/llms-full.txt');
  const order = [
    '<!-- Source: README.md -->',
    '<!-- Source: docs/guide/getting-started.md -->',
    '<!-- Source: docs/guide/studio.md -->',
    '<!-- Source: docs/guide/asset-pipeline.md -->',
    '<!-- Source: docs/guide/telemetry.md -->',
    '<!-- Source: docs/guide/deployment.md -->',
    '<!-- Source: docs/guide/mcp.md -->',
    '<!-- Source: docs/guide/mcp-tools.md -->',
    '<!-- Source: docs/guide/architecture.md -->',
  ];

  let cursor = -1;
  for (const marker of order) {
    const at = full.indexOf(marker);
    assert.ok(at > cursor, `${marker} missing or out of order`);
    cursor = at;
  }
  assert.ok(full.length > 50_000, 'full text should carry the guides, not just a stub');
  assert.doesNotMatch(full, /\]\(\/guide\//);
});
