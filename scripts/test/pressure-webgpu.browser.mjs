import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const require = createRequire(import.meta.url);
const { createServer } = await import(pathToFileURL(require.resolve('vite', { paths: ['apps/viewer'] }).replace(/index\.cjs$/, 'dist/node/index.js')).href);
// 默认标准包解析；覆盖变量须指向已安装包的入口文件。
let playwright;
try {
  playwright = process.env.PLAYWRIGHT_CORE_PATH
    ? await import(pathToFileURL(process.env.PLAYWRIGHT_CORE_PATH).href)
    : await import('playwright-core');
} catch (cause) {
  throw new Error('缺少浏览器测试依赖：请安装 playwright-core，或设置 PLAYWRIGHT_CORE_PATH 为其入口文件路径；测试需要已安装 Microsoft Edge。', { cause });
}
const { chromium } = playwright;
const server = await createServer({ configFile: false, root: process.cwd(), server: { host: '127.0.0.1', port: 0 }, plugins: [{ name: 'isolated-compute', configureServer(s) { s.middlewares.use('/pressure-test', (_req, res) => { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><title>独立 compute 数值测试</title>'); }); } }] });
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage();
  const workerRequests = [];
  page.on('console', m => console.log('浏览器:', m.text()));
  page.on('request', request => { if (request.url().includes('pressure-worker')) workerRequests.push(request.url()); });
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/pressure-test`);
  const report = await page.evaluate(async (benchmark) => {
    // Import the built package so `new URL('./pressure-worker.js', import.meta.url)`
    // resolves to dist/pressure-worker.js, the same path production bundling uses.
    const { PressureExecutor } = await import('/packages/viewport/dist/index.js');
    const { interpolatePressure, PRESSURE_FIELD_LIMITS } = await import('/packages/core/dist/index.js');
    const executor = await PressureExecutor.create();
    const samples = [{ position: [0, 0, 0], pressure: -10 }, { position: [2, 3, -1], pressure: 100 }, { position: [-7, 1, 5], pressure: 34 }, { position: [0.01, -0.2, 8], pressure: 950 }];
    const cases = [ ['精确命中', samples.map(s => s.position)], ['三维不均匀样本', Array.from({ length: 131 }, (_, i) => [i * .137 - 8, Math.sin(i) * 4, Math.cos(i) * 7])], ['空查询', []] ];
    const results = [];
    try {
      for (const [name, queries] of cases) {
        const result = await executor.compute(samples, queries);
        const cpu = interpolatePressure(samples, queries);
        let absolute = 0, relative = 0;
        result.values.forEach((v, i) => { absolute = Math.max(absolute, Math.abs(v - cpu[i])); relative = Math.max(relative, Math.abs(v - cpu[i]) / Math.max(1, Math.abs(cpu[i]))); });
        results.push({ name, backend: result.backend, reason: result.fallbackReason, count: queries.length, maxAbsoluteError: absolute, maxRelativeError: relative });
        if (result.backend !== 'webgpu') throw Error(JSON.stringify(results));
        if (relative > 2e-5 || (name === '精确命中' && absolute !== 0)) throw Error(`数值不匹配: ${JSON.stringify(results)}`);
      }
      // 用独立的 setTimeout 心跳测 compute 期间最长主线程间隙；间隙越小，UI 越不被 CPU 回退卡住。
      const chunkOptions = { chunkSize: 256, yieldEveryMs: 8 };
      const measureWithResponsiveness = async (runner, data, points, options) => {
        let maxGapMs = 0, ticks = 0, last = performance.now(), running = true;
        const tick = () => {
          const now = performance.now();
          maxGapMs = Math.max(maxGapMs, now - last);
          last = now; ticks++;
          if (running) setTimeout(tick, 0);
        };
        const timer = setTimeout(tick, 0);
        let result;
        try {
          result = await runner.compute(data, points, options);
        } finally {
          running = false;
          clearTimeout(timer);
          const now = performance.now();
          maxGapMs = Math.max(maxGapMs, now - last);
        }
        return { result, maxGapMs, ticks };
      };
      // Probe the default CPU factory: it must create the module Worker, not
      // silently keep the interpolation on the main thread.
      const cpuProbe = await PressureExecutor.create({ backend: 'cpu' });
      const probeResult = await cpuProbe.compute(samples, [[0, 0, 0]]);
      await cpuProbe.destroy();
      const workerProbe = { backend: probeResult.backend, exactHit: probeResult.values[0] };

      const benchmarks = [];
      if (benchmark) {
        const cpuExecutor = await PressureExecutor.create({ backend: 'cpu' });
        try {
          // 固定整数序列，无随机数；避开精确命中，覆盖两轮完整 IDW 遍历。
          for (const [sampleCount, queryCount] of [[32, 256], [256, 4096], [4096, 65536]]) {
            const data = Array.from({ length: sampleCount }, (_, i) => ({ position: [i % 17, Math.floor(i / 17) % 19, Math.floor(i / 323)], pressure: 100 + (i * 37 % 1000) }));
            const points = Array.from({ length: queryCount }, (_, i) => [(i * 13 % 173) / 10 + .03125, (i * 7 % 191) / 10 + .0625, (i * 11 % 137) / 10 + .125]);
            const reference = interpolatePressure(data, points);
            for (const runner of [cpuExecutor, executor]) {
              for (let i = 0; i < 2; i++) await runner.compute(data, points, chunkOptions);
              const elapsedMs = [];
              let result, maxMainThreadGapMs = 0, responsivenessTicks = 0;
              for (let i = 0; i < 3; i++) {
                const start = performance.now();
                const measured = await measureWithResponsiveness(runner, data, points, chunkOptions);
                elapsedMs.push(performance.now() - start);
                result = measured.result;
                maxMainThreadGapMs = Math.max(maxMainThreadGapMs, measured.maxGapMs);
                responsivenessTicks = Math.max(responsivenessTicks, measured.ticks);
              }
              let maxAbsoluteError = 0, maxRelativeError = 0;
              result.values.forEach((v, i) => {
                const error = Math.abs(v - reference[i]);
                maxAbsoluteError = Math.max(maxAbsoluteError, error);
                maxRelativeError = Math.max(maxRelativeError, error / Math.max(1, Math.abs(reference[i])));
              });
              const expected = runner === executor ? 'webgpu' : 'cpu';
              if (result.backend !== expected) throw Error(`基准后端不符: ${result.fallbackReason}`);
              if (!result.values.every(Number.isFinite)) throw Error('基准结果非有限');
              if (maxRelativeError > 2e-5) throw Error(`基准数值不匹配: ${maxRelativeError}`);
              benchmarks.push({ sampleCount, queryCount, pairs: sampleCount * queryCount, backend: result.backend, fallbackReason: result.fallbackReason, elapsedMs, medianMs: [...elapsedMs].sort((a, b) => a - b)[1], maxMainThreadGapMs, responsivenessTicks, maxAbsoluteError, maxRelativeError });
            }
          }
        } finally { await cpuExecutor.destroy(); }
      }
      const adapter = await navigator.gpu?.requestAdapter();
      const info = adapter?.info;
      return { userAgent: navigator.userAgent, hardwareConcurrency: navigator.hardwareConcurrency, adapter: info ? { vendor: info.vendor, architecture: info.architecture, device: info.device, description: info.description } : null, results, workerProbe, benchmark: benchmark ? { dataset: '固定整数模序列 v1', warmup: 2, repetitions: 3, timing: 'performance.now，完整 compute 含验证、快照、打包；GPU 含上传、提交、读回，不是纯 kernel 时间；不含设备初始化，管线已预热', cpuChunking: chunkOptions, responsiveness: '独立 setTimeout(0) 心跳记录 compute 期间最长主线程间隙；越小表示 UI 越不被阻塞', reference: '相同 f32 输入、双精度累加 CPU IDW；不是物理真值或 CFD', limits: PRESSURE_FIELD_LIMITS, benchmarks } : undefined };
    } finally { await executor.destroy(); }
  }, process.argv.includes('--benchmark'));
  report.worker = { requests: workerRequests.length, probe: report.workerProbe };
  delete report.workerProbe;
  if (!report.worker.requests) throw Error('CPU 回退未创建 Web Worker');
  if (report.worker.probe.backend !== 'cpu' || report.worker.probe.exactHit !== -10) throw Error(`Worker 探针结果异常: ${JSON.stringify(report.worker.probe)}`);
  console.log(JSON.stringify(report, null, 2));
} finally { await browser?.close(); await server.close(); }
