import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../dev-stack.mjs', import.meta.url));
const disabled = ['--no-backend', '--no-twin', '--no-viewer', '--no-studio', '--no-convert'];
const run = (args, env = {}) => spawnSync(process.execPath, [entry, ...args], {
  env: { ...process.env, ...env }, encoding: 'utf8', timeout: 10000,
});

test('dev stack can skip Twin without requiring a definition', () => {
  const result = run(disabled, { TWIN_DEFINITION: '' });
  assert.equal(result.status, 0, result.stderr);
});

test('dev stack rejects missing definitions before spawning any service', () => {
  const result = run(disabled.filter((arg) => arg !== '--no-twin'), {
    TWIN_DEFINITION: 'examples/__missing_definition__.json',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Invalid TWIN_DEFINITION/);
  assert.doesNotMatch(result.stdout, /\[mock-backend\]|\[twin\]/);
});

test('dev stack validates the default definition and rejects a missing library before spawn', () => {
  const env = { ...process.env, TWIN_LIBRARY: 'examples/__missing_catalog__.json' };
  delete env.TWIN_DEFINITION;
  const result = spawnSync(process.execPath, [entry, ...disabled.filter((arg) => arg !== '--no-twin')], {
    env, encoding: 'utf8', timeout: 10000,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Invalid TWIN_LIBRARY/);
  assert.doesNotMatch(result.stderr, /Invalid TWIN_DEFINITION/);
});
