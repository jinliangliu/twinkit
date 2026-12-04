import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const run = promisify(execFile);
const script = new URL('../check-bundle.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

/**
 * A dist shaped like Vite's output. `entry` is what the guard actually inspects;
 * the Cesium chunk only has to exist.
 */
async function fixture({ entry = 'console.log("app")', cesium = 'class CesiumWidget {}', workers = 2, preload = '' } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'twinkit-bundle-'));
  const assets = path.join(root, 'assets');
  await mkdir(assets, { recursive: true });
  await writeFile(path.join(assets, 'index-abc.js'), entry);
  // `null` means "no Cesium chunk at all", which is the regression under test.
  if (cesium !== null) await writeFile(path.join(assets, 'Cesium-def.js'), cesium);
  if (workers >= 1) await writeFile(path.join(assets, 'flow-worker-1.js'), 'self.onmessage=()=>{}');
  if (workers >= 2) await writeFile(path.join(assets, 'pressure-worker-2.js'), 'self.onmessage=()=>{}');
  await writeFile(
    path.join(root, 'index.html'),
    `<!doctype html>${preload}<script type="module" crossorigin src="./assets/index-abc.js"></script>`,
  );
  return root;
}

async function check(dist) {
  try {
    const { stdout, stderr } = await run(process.execPath, [script], { env: { ...process.env, VIEWER_DIST: dist } });
    return { code: 0, out: stdout + stderr };
  } catch (error) {
    return { code: error.code, out: `${error.stdout ?? ''}${error.stderr ?? ''}` };
  }
}

test('正常分块通过，并报出体积', async () => {
  const result = await check(await fixture());
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /viewer entry/);
  assert.match(result.out, /cesium chunk/);
  assert.match(result.out, /bundle check passed/);
});

test('Cesium 被打回主入口就失败', async () => {
  const result = await check(await fixture({ entry: 'import{CesiumWidget}from"./Cesium-def.js";' }));
  assert.equal(result.code, 1);
  assert.match(result.out, /Cesium engine is in the entry chunk/);
});

test('流场着色器被打回主入口就失败', async () => {
  const result = await check(await fixture({ entry: 'const wgsl="flow-idw";' }));
  assert.equal(result.code, 1);
  assert.match(result.out, /flow-compute shader is in the entry chunk/);
});

test('缺少 Cesium 分块时失败：说明它被并回主入口', async () => {
  const result = await check(await fixture({ cesium: null }));
  assert.equal(result.code, 1);
  assert.match(result.out, /no Cesium chunk was emitted/);
});

test('预载 Cesium 分块同样算失败', async () => {
  const result = await check(await fixture({ preload: '<link rel="modulepreload" href="./assets/Cesium-def.js">' }));
  assert.equal(result.code, 1);
  assert.match(result.out, /modulepreloads the Cesium chunk/);
});

test('没有构建产物时明确要求先构建', async () => {
  const result = await check(path.join(tmpdir(), 'twinkit-bundle-does-not-exist'));
  assert.equal(result.code, 1);
  assert.match(result.out, /Run `pnpm --filter @twinkit\/viewer build` first/);
});
