/**
 * Local demo server for the flow replay overlay.
 *
 * Serves the built viewer, a mock twin (one real regulation skid) and two
 * flow sidecars from a real CAD asset. This is a *visualisation* of an offline
 * simulation result: no device, no control, no CFD. Values are synthetic
 * pressure samples placed on real DN80 pipe centres, so the ramp follows the
 * actual geometry instead of a demo box.
 *
 *   node scripts/flow-demo-server.mjs [--port 5182]
 *   http://127.0.0.1:5182/?flow=http://127.0.0.1:5182/flow
 */
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const portArg = process.argv.indexOf('--port');
const port = portArg >= 0 ? Number(process.argv[portArg + 1]) : 5182;
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid --port');

const dist = path.join(repo, 'apps/viewer/dist');
const assetDir = path.join(repo, 'assets/pressure-regulation-skid-montajassem1');
const glb = await readFile(path.join(assetDir, 'model.glb'));
const sha = createHash('sha256').update(glb).digest('hex');
const manifest = JSON.parse(await readFile(path.join(assetDir, 'asset.manifest.json'), 'utf8'));
const catalog = [{ ...manifest, glb: { ...manifest.glb, uri: `assets/${sha}.glb`, sha256: sha, bytes: glb.length } }];
const definition = {
  assemblyId: manifest.assetId,
  version: manifest.version,
  nodes: manifest.nodes.map((node) => ({
    id: node.id,
    assetId: manifest.assetId,
    assetNodeId: node.id,
    ...(node.parentId ? { parentId: node.parentId } : {}),
    transform: { position: [node.transform[12], node.transform[13], node.transform[14]], rotation: [0, 0, 0, 1] },
  })),
};
const sceneId = 'd'.repeat(64);
const state = { sceneId, assemblyId: definition.assemblyId, version: definition.version, frames: 1, telemetryStatus: 'idle', joints: [] };

// Axis from real GLB accessor bounds; baked STEP nodes have zero translation.
const gltf = JSON.parse(glb.subarray(20, 20 + glb.readUInt32LE(12)).toString('utf8'));
const nodeCenter = (id) => {
  const node = manifest.nodes.find((item) => item.id === id);
  const accessor = gltf.accessors[gltf.meshes[node.meshIndex]?.primitives?.[0]?.attributes?.POSITION];
  if (!accessor?.min || !accessor?.max) throw new Error(`No world bounds for ${id}`);
  return [0, 1, 2].map((i) => +((accessor.min[i] + accessor.max[i]) / 2).toFixed(4));
};
const RUN = manifest.nodes
  .filter((node) => /^DN80 |^dn80 \d/.test(node.name) && nodeCenter(node.id)[1] < 0.3)
  .sort((a, b) => nodeCenter(a.id)[2] - nodeCenter(b.id)[2]);
const RUN_IDS = RUN.map((node) => node.id);
const axis = RUN_IDS.map(nodeCenter);
const PIPE_TEE = RUN_IDS.find((id) => manifest.nodes.find((n) => n.id === id)?.name.includes('te-'));
const network = {
  schema: 'twinkit.flow-network.v1',
  assemblyId: definition.assemblyId,
  definitionVersion: definition.version,
  sampleOffsets: [0, axis.length],
  channels: [
    { name: 'p', kind: 'pressure', unit: 'Pa' },
    { name: 'vx', kind: 'velocity', unit: 'm/s', vector: { group: 'v', component: 'x' } },
    { name: 'vy', kind: 'velocity', unit: 'm/s', vector: { group: 'v', component: 'y' } },
    { name: 'vz', kind: 'velocity', unit: 'm/s', vector: { group: 'v', component: 'z' } },
  ],
  paths: [{ id: 'dn80_run', nodeIds: RUN_IDS, axis, innerRadius: 0.0445, medium: 'natural gas' }],
  devices: [{ id: 'dn80_tee_pressure', nodeId: PIPE_TEE, kind: 'regulator', channel: 'p', unit: 'Pa' }],
};

/** Synthetic but legible: pressure drops along the run and rises with time. */
function buildSeries() {
  const frames = 12;
  const samples = axis.length;
  const channels = network.channels.length;
  const buffer = new ArrayBuffer(16 + frames * 4 + frames * samples * channels * 4);
  const view = new DataView(buffer);
  for (let i = 0; i < 4; i += 1) view.setUint8(i, 'TKF1'.charCodeAt(i));
  view.setUint32(4, frames, true);
  view.setUint32(8, samples, true);
  view.setUint32(12, channels, true);
  // Layout is header → ALL frame times → ALL per-frame values. Interleaving
  // times with values shifts every index and fails the monotonic-time check.
  let offset = 16;
  for (let frame = 0; frame < frames; frame += 1) {
    view.setFloat32(offset, frame * 2, true); // t = 0, 2, ... 22 s
    offset += 4;
  }
  for (let frame = 0; frame < frames; frame += 1) {
    for (let sample = 0; sample < samples; sample += 1) {
      const pressure = 200 - sample * 22 + frame * 6;
      const velocity = 4 + sample * 0.4 + frame * 0.1;
      for (let channel = 0; channel < channels; channel += 1) {
        const value = channel === 0 ? pressure : channel === 3 ? velocity : 0;
        view.setFloat32(offset, value, true);
        offset += 4;
      }
    }
  }
  return Buffer.from(buffer);
}
const series = buildSeries();

// Self-check the generated sidecars against the same contract the viewer
// parses. A layout bug here used to surface only as a browser error message.
try {
  const { parseFlowNetworkForDocument, parseFlowSeries } = await import('../packages/protocol/dist/index.js');
  const checked = parseFlowNetworkForDocument(network, {
    version: definition.version,
    nodeIds: new Set(definition.nodes.map((node) => node.id)),
  });
  const bytes = series.buffer.slice(series.byteOffset, series.byteOffset + series.byteLength);
  const parsed = parseFlowSeries(bytes, checked);
  if (parsed.header.frameCount !== 12) throw new Error('unexpected frame count');
} catch (error) {
  console.error('flow-demo-server: generated sidecars fail contract validation:', error?.message ?? error);
  process.exit(1);
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.glb': 'model/gltf-binary', '.wasm': 'application/wasm', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.ico': 'image/x-icon',
};

const server = createServer(async (request, response) => {
  const url = new URL(request.url, `http://127.0.0.1:${port}`);
  // The built viewer defaults to `../api/twin`; a `?twin=` query uses the
  // bare origin. Serve both so either URL works.
  const pathname = decodeURIComponent(url.pathname).replace(/^\/api\/twin(?=\/|$)/, '') || '/';
  const json = (body) => {
    response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    response.end(JSON.stringify(body));
  };
  if (pathname === '/scene') return json({ sceneId, definition, catalog, state });
  if (pathname === '/geo') return json({ configured: false });
  if (pathname === '/events') {
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    response.write(`event: ready\ndata: ${JSON.stringify(state)}\n\n`);
    request.on('close', () => {});
    return;
  }
  if (pathname === '/flow/flow-network.json') return json(network);
  if (pathname === '/flow/flow-series.bin') {
    response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(series.length) });
    response.end(series);
    return;
  }
  if (pathname === `/assets/${sha}.glb`) {
    response.writeHead(200, { 'content-type': 'model/gltf-binary', 'content-length': String(glb.length) });
    response.end(glb);
    return;
  }
  const file = path.join(dist, pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, ''));
  if (!file.startsWith(dist)) { response.writeHead(403); response.end(); return; }
  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error('not a file');
    const body = await readFile(file);
    response.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
    response.end(body);
  } catch {
    response.writeHead(404, { 'content-type': 'text/plain' });
    response.end('not found');
  }
});

await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${port}`;
console.log(`Flow demo ready:`);
console.log(`  replay: ${base}/?flow=${base}/flow`);
console.log(`  plain:  ${base}/`);
console.log(`Ctrl+C to stop.`);
