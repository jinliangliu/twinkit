/**
 * Reproducible 1000-node Stage render benchmark.
 *
 * Measures the CPU cost of submitting one frame to the WebGPU/WebGL2 device —
 * the part an engine can actually optimise — on a fixed 1000-node scene built
 * from a real part of the regulation skid (136-vertex DN80 pipe, 475 KB GLB
 * loaded once). No random data, fixed viewport, fixed camera, fixed node count.
 *
 * Run: node scripts/test/stage-perf.browser.mjs [--save-baseline]
 * The baseline is written to .workbuddy/viewer-qa/stage-perf-baseline.json.
 */
import { createRequire } from 'node:module';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { launchBrowser } from './browser-runtime.mjs';

const require = createRequire(import.meta.url);
const { createServer } = await import(pathToFileURL(require.resolve('vite', { paths: ['apps/viewer'] }).replace(/index\.cjs$/, 'dist/node/index.js')).href);

const repo = process.cwd();
const assetDir = 'assets/pressure-regulation-skid-montajassem1';
const outDir = path.join(repo, '.workbuddy/viewer-qa');
const baselinePath = path.join(outDir, 'stage-perf-baseline.json');
const saveBaseline = process.argv.includes('--save-baseline');
const profile = process.argv.includes('--profile');
const nodeCount = 1000;

const server = await createServer({
  configFile: false,
  root: repo,
  cacheDir: path.join(os.tmpdir(), `twinkit-stage-perf-${process.pid}`),
  server: { host: '127.0.0.1', port: 0 },
  plugins: [{
    name: 'stage-perf',
    resolveId(id) { if (id === '/@bench/instruments.js') return id; },
    load(id) {
      if (id === '/@bench/instruments.js') {
        return "export { Matrix4 } from '@math.gl/core'; export { Model, ModelNode, ShaderInputs } from '@luma.gl/engine';";
      }
    },
    configureServer(s) {
      s.middlewares.use('/stage-perf', (_req, res) => {
        res.setHeader('Content-Type', 'text/html');
        res.end('<!doctype html><title>Stage 1000-node benchmark</title><style>html,body{margin:0;background:#0d1218}#host{width:1440px;height:900px}</style><div id="host"></div>');
      });
    },
  }],
});

let browser;
try {
  await server.listen();
  const port = server.httpServer.address().port;
  browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${port}/stage-perf`, { waitUntil: 'domcontentloaded' });

  const report = await page.evaluate(async ({ assetDir, nodeCount, profile }) => {
    const { Stage } = await import('/packages/viewport/dist/index.js');
    const { Matrix4, Model, ModelNode, ShaderInputs } = await import('/@bench/instruments.js');

    class BenchStage extends Stage {
      static create(container) {
        return this.mount(container, {}, (host, device, backend) => new BenchStage(host, device, backend, {}));
      }
    }

    const manifest = await (await fetch(`/${assetDir}/asset.manifest.json`)).json();
    // 136-vertex DN80 pipe: small enough for 1000 instances, a real CAD part.
    const template = manifest.nodes.find((n) => n.name === 'dn80 1500 mm boru');
    if (!template) throw new Error('Benchmark template node missing from manifest');

    const host = document.getElementById('host');
    const createStart = performance.now();
    const stage = await BenchStage.create(host);
    const createMs = performance.now() - createStart;
    const loadStart = performance.now();
    const failures = await stage.loadAssets(
      [{ assetId: manifest.assetId, glbUrl: `/${assetDir}/model.glb`, manifest }],
      { dracoBase: '/apps/viewer/dist/' },
    );
    if (failures.length) throw new Error(failures.join('; '));
    const loadAssetsMs = performance.now() - loadStart;

    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const nodes = Array.from({ length: nodeCount }, (_, i) => {
      const position = [
        (i % 40) * 0.12 - 2.4,
        Math.floor(i / 40) * 0.12 - 1.5,
        ((i * 7) % 25) * 0.08 - 1.0,
      ];
      const localMatrix = [...identity];
      localMatrix[12] = position[0];
      localMatrix[13] = position[1];
      localMatrix[14] = position[2];
      return {
        id: `bench_${i}`,
        assetId: manifest.assetId,
        assetNodeId: template.id,
        position,
        rotation: [0, 0, 0, 1],
        localMatrix,
      };
    });
    const t0 = performance.now();
    stage.setNodes(nodes);
    const setNodesMs = performance.now() - t0;
    if (stage.nodeIds.length !== nodeCount) throw new Error(`Expected ${nodeCount} nodes, got ${stage.nodeIds.length}`);

    // How many distinct Model objects actually back the 1000 nodes? This is
    // the structural metric: 1000 before the shared-model pool, 1 after.
    const uniqueModels = new Set();
    for (const mounted of stage.mounted.values()) {
      const stack = [mounted.source];
      while (stack.length) {
        const node = stack.pop();
        if (node instanceof ModelNode) uniqueModels.add(node.model);
        if (node.children) for (const child of node.children) stack.push(child);
      }
    }

    // Interaction latency on the same 1000-node scene.
    const rect = host.getBoundingClientRect();
    const pickTimes = [];
    for (let i = 0; i < 12; i += 1) {
      const p0 = performance.now();
      stage.pick(rect.left + rect.width * (0.3 + (i % 4) * 0.1), rect.top + rect.height * (0.4 + (i % 3) * 0.1));
      pickTimes.push(performance.now() - p0);
    }
    const moved = [...nodes[0].localMatrix];
    moved[12] += 0.01;
    const pose0 = performance.now();
    stage.setNodeMatrix('bench_0', moved);
    const poseEditMs = performance.now() - pose0;
    const selection0 = performance.now();
    stage.setSelection('bench_0');
    const selectionMs = performance.now() - selection0;
    stage.setSelection(undefined);

    // Instrument the exact CPU work inside one frame. The counters are global
    // around the render call so camera/section helpers are included too.
    let clones = 0;
    let multiplies = 0;
    let setPropsMs = 0;
    let setPropsCalls = 0;
    let modelDrawMs = 0;
    let modelDrawCalls = 0;
    const origClone = Matrix4.prototype.clone;
    const origMultiply = Matrix4.prototype.multiplyRight;
    const origSetProps = ShaderInputs.prototype.setProps;
    const origModelDraw = Model.prototype.draw;
    Matrix4.prototype.clone = function (...args) { clones += 1; return origClone.apply(this, args); };
    Matrix4.prototype.multiplyRight = function (...args) { multiplies += 1; return origMultiply.apply(this, args); };
    // Full profiling hooks add their own performance.now() overhead per draw,
    // so they are opt-in. The default run measures the engine unmodified.
    if (profile) {
      ShaderInputs.prototype.setProps = function (...args) {
        const t = performance.now();
        const out = origSetProps.apply(this, args);
        setPropsMs += performance.now() - t;
        setPropsCalls += 1;
        return out;
      };
      Model.prototype.draw = function (...args) {
        const t = performance.now();
        const out = origModelDraw.apply(this, args);
        modelDrawMs += performance.now() - t;
        modelDrawCalls += 1;
        return out;
      };
    }

    const origRender = stage.render.bind(stage);
    const frameTimes = [];
    const frameClones = [];
    const frameMultiplies = [];
    const frameSetPropsMs = [];
    const frameSetPropsCalls = [];
    const frameModelDrawMs = [];
    const frameModelDrawCalls = [];
    const targetFrames = profile ? 3 : 12;
    const warmupFrames = 2;
    await new Promise((resolve) => {
      let count = 0;
      stage.render = (props) => {
        const start = performance.now();
        const c0 = clones, m0 = multiplies, sp0 = setPropsMs, spc0 = setPropsCalls, md0 = modelDrawMs, mdc0 = modelDrawCalls;
        origRender(props);
        count += 1;
        if (count > warmupFrames) {
          frameTimes.push(performance.now() - start);
          frameClones.push(clones - c0);
          frameMultiplies.push(multiplies - m0);
          frameSetPropsMs.push(setPropsMs - sp0);
          frameSetPropsCalls.push(setPropsCalls - spc0);
          frameModelDrawMs.push(modelDrawMs - md0);
          frameModelDrawCalls.push(modelDrawCalls - mdc0);
          if (frameTimes.length >= targetFrames) resolve();
        }
      };
    });
    Matrix4.prototype.clone = origClone;
    Matrix4.prototype.multiplyRight = origMultiply;
    if (profile) {
      ShaderInputs.prototype.setProps = origSetProps;
      Model.prototype.draw = origModelDraw;
    }

    const median = (a) => {
      if (!a.length) return NaN;
      const s = [...a].sort((x, y) => x - y);
      return s[Math.floor(s.length / 2)];
    };
    const result = {
      backend: stage.element.dataset.backend,
      nodeCount,
      uniqueModels: uniqueModels.size,
      frames: frameTimes.length,
      createMs: +createMs.toFixed(2),
      loadAssetsMs: +loadAssetsMs.toFixed(2),
      setNodesMs: +setNodesMs.toFixed(2),
      interaction: {
        pickMedianMs: +median(pickTimes).toFixed(3),
        poseEditMs: +poseEditMs.toFixed(3),
        selectionMs: +selectionMs.toFixed(3),
      },
      frameCpuMs: {
        median: +median(frameTimes).toFixed(3),
        p95: +[...frameTimes].sort((a, b) => a - b)[Math.floor(frameTimes.length * 0.95)].toFixed(3),
      },
      matrixClonesPerFrame: median(frameClones),
      matrixMultipliesPerFrame: median(frameMultiplies),
      ...(profile ? {
        setPropsPerFrame: median(frameSetPropsCalls),
        setPropsMsPerFrame: +median(frameSetPropsMs).toFixed(2),
        modelDrawPerFrame: median(frameModelDrawCalls),
        modelDrawMsPerFrame: +median(frameModelDrawMs).toFixed(2),
      } : {}),
      adapter: await navigator.gpu?.requestAdapter().then((a) => a?.info ? {
        vendor: a.info.vendor, architecture: a.info.architecture, device: a.info.device, description: a.info.description,
      } : null).catch(() => null),
    };
    stage.destroy();
    return result;
  }, { assetDir, nodeCount, profile });

  if (errors.length) throw new Error(`Page errors: ${errors.join('; ')}`);
  if (report.frames < 10) throw new Error(`Too few frames recorded: ${report.frames}`);
  report.dataset = '真实调压撬 DN80 1500mm 管段（136 顶点），1000 个节点引用同一零件';
  report.viewport = '1440x900 dpr=1，固定相机，无卡片';
  report.timing = 'performance.now 包裹 Stage.render 的 CPU 提交时间，不含 GPU 异步执行；Matrix4.clone/multiplyRight 在 render 窗口内计数';
  console.log(JSON.stringify(report, null, 2));

  if (saveBaseline && profile) throw new Error('--profile and --save-baseline are mutually exclusive');

  if (saveBaseline) {
    await mkdir(outDir, { recursive: true });
    await writeFile(baselinePath, JSON.stringify(report, null, 2) + '\n');
    console.log(`Baseline saved: ${baselinePath}`);
  } else {
    try {
      const baseline = JSON.parse(await readFile(baselinePath, 'utf8'));
      const speed = (a, b) => a && b ? `${(a / b).toFixed(2)}x` : 'n/a';
      const parts = [
        `uniqueModels ${baseline.uniqueModels ?? 'n/a (baseline pre-instrumentation)'} -> ${report.uniqueModels}`,
        `setNodesMs ${baseline.setNodesMs ?? 'n/a'} -> ${report.setNodesMs} (${speed(baseline.setNodesMs, report.setNodesMs)})`,
        `frameCpuMs ${baseline.frameCpuMs.median} -> ${report.frameCpuMs.median} (${speed(baseline.frameCpuMs.median, report.frameCpuMs.median)})`,
        `clones ${baseline.matrixClonesPerFrame} -> ${report.matrixClonesPerFrame}`,
        `multiplies ${baseline.matrixMultipliesPerFrame} -> ${report.matrixMultipliesPerFrame}`,
      ];
      console.log(`vs baseline: ${parts.join(', ')}`);
    } catch { /* no baseline yet */ }
  }
} finally {
  await browser?.close();
  await server.close();
}
