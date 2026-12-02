import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const require = createRequire(import.meta.url);
const { createServer } = await import(pathToFileURL(require.resolve('vite', { paths: ['apps/viewer'] }).replace(/index\.cjs$/, 'dist/node/index.js')).href);
let playwright;
try {
  playwright = process.env.PLAYWRIGHT_CORE_PATH
    ? await import(pathToFileURL(process.env.PLAYWRIGHT_CORE_PATH).href)
    : await import('playwright-core');
} catch (cause) {
  throw new Error('缺少浏览器测试依赖：请安装 playwright-core，或设置 PLAYWRIGHT_CORE_PATH；测试需要已安装 Microsoft Edge。', { cause });
}
const { chromium } = playwright;
const server = await createServer({ configFile: false, root: process.cwd(), server: { host: '127.0.0.1', port: 0 }, plugins: [{ name: 'isolated-flow-compute', configureServer(s) { s.middlewares.use('/flow-test', (_req, res) => { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><title>独立流场 compute 数值测试</title>'); }); } }] });
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage();
  const workerRequests = [];
  page.on('console', m => console.log('浏览器:', m.text()));
  page.on('request', request => { if (request.url().includes('flow-worker')) workerRequests.push(request.url()); });
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/flow-test`);
  const report = await page.evaluate(async () => {
    const { FlowExecutor } = await import('/packages/viewport/dist/index.js');
    const { interpolateFlow } = await import('/packages/core/dist/index.js');
    const executor = await FlowExecutor.create();
    const samples = [
      { position: [0, 0, 0], velocity: [1, 0, 0] },
      { position: [2, 3, -1], velocity: [-4, 2, 0.5] },
      { position: [-7, 1, 5], velocity: [0, -3, 9] },
      { position: [0.01, -0.2, 8], velocity: [6, 6, -2] },
    ];
    const cases = [
      ['精确命中', samples.map(s => s.position)],
      ['三维不均匀样本', Array.from({ length: 131 }, (_, i) => [i * .137 - 8, Math.sin(i) * 4, Math.cos(i) * 7])],
      ['空查询', []],
    ];
    const results = [];
    try {
      for (const [name, queries] of cases) {
        const result = await executor.compute(samples, queries);
        const cpu = interpolateFlow(samples, queries);
        let absolute = 0, relative = 0;
        result.values.forEach((v, i) => {
          const error = Math.abs(v - cpu[i]);
          absolute = Math.max(absolute, error);
          relative = Math.max(relative, error / Math.max(1, Math.abs(cpu[i])));
        });
        results.push({ name, backend: result.backend, reason: result.fallbackReason, count: queries.length, maxAbsoluteError: absolute, maxRelativeError: relative });
      }
      const probeExecutor = await FlowExecutor.create({ backend: 'cpu' });
      const probe = await probeExecutor.compute(samples, [samples[0].position]);
      await probeExecutor.destroy();
      return { results, workerProbe: { backend: probe.backend, exact: [...probe.values.slice(0, 3)] } };
    } finally { await executor.destroy(); }
  });
  report.worker = { requests: workerRequests.length, probe: report.workerProbe };
  delete report.workerProbe;
  if (!report.worker.requests) throw Error('CPU 回退未创建流速 Worker');
  if (report.worker.probe.backend !== 'cpu' || JSON.stringify(report.worker.probe.exact) !== JSON.stringify([1, 0, 0])) throw Error(`Worker 探针异常: ${JSON.stringify(report.worker.probe)}`);
  for (const result of report.results) {
    if (result.maxAbsoluteError > 2e-4 || result.maxRelativeError > 2e-5) throw Error(`数值误差超限: ${JSON.stringify(result)}`);
  }
  console.log(JSON.stringify(report, null, 2));
} finally { await browser?.close(); await server.close(); }
