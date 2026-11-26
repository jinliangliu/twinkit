import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/**
 * The decoder is copied rather than imported, so nothing else would notice if a
 * loaders.gl upgrade renamed or moved it — and the failure mode is a blank
 * viewport on a network with no CDN.
 */
test('the draco decoder is staged next to both browser apps', async () => {
  await run(process.execPath, [path.join(repo, 'scripts/copy-draco-decoder.js')], { cwd: repo });

  for (const app of ['apps/studio', 'apps/viewer']) {
    const dir = path.join(repo, app, 'public/draco');
    const wasm = path.join(dir, 'draco_decoder.wasm');
    const wrapper = path.join(dir, 'draco_wasm_wrapper.js');

    assert.ok(existsSync(wasm), `${app}: missing draco_decoder.wasm`);
    assert.ok(existsSync(wrapper), `${app}: missing draco_wasm_wrapper.js`);
    assert.ok(statSync(wasm).size > 100_000, `${app}: decoder wasm looks truncated`);
    assert.match(
      readFileSync(wrapper, 'utf8'),
      /DracoDecoderModule/,
      `${app}: wrapper does not define DracoDecoderModule`,
    );
  }
});

test('the shared loader installs the decoder before the first asset load', () => {
  // Both frontends render through @twinkit/viewport, so the decoder setup moved
  // with the shared Stage. It still has to happen before loaders.gl reads a
  // GLB, otherwise a Draco mesh fails only on a network with no CDN.
  const file = 'packages/viewport/src/assets.ts';
  const source = readFileSync(path.join(repo, file), 'utf8');

  assert.match(source, /configureDraco\(/, `${file}: does not configure the decoder`);
  assert.ok(
    source.indexOf('await configureDraco(') < source.indexOf('await load('),
    `${file}: configures the decoder after it is already needed`,
  );
});
