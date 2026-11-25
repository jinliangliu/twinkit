/**
 * TwinKit viewer.
 *
 * Opens a twin service and shows what it is running: the definition, the assets
 * and the pose after each telemetry frame. It computes nothing — the twin sends
 * a local matrix per node and this renders it.
 *
 *   http://127.0.0.1:5182/?twin=http://127.0.0.1:8791
 */
import { parseAssemblyDefinition, type AssemblyDefinition, type AssetManifest } from '@twinkit/protocol';

import { ViewerScene } from './scene';

import './styles.css';

const params = new URLSearchParams(window.location.search);

/**
 * Which twin to show. `?twin=` wins, then a build-time URL, then a sibling path
 * on the same origin — a viewer and the twin it watches are usually deployed
 * together, and guessing `localhost:8791` in production is just a broken page.
 */
function defaultTwinUrl(): string {
  const configured = import.meta.env.VITE_TWIN_URL;
  if (typeof configured === 'string' && configured.length > 0) return configured;

  const { protocol, hostname, host } = window.location;
  if (hostname === 'localhost' || hostname === '127.0.0.1') return 'http://127.0.0.1:8791';
  return new URL('api/twin', `${protocol}//${host}/twinkit/`).href;
}

const twinUrl = (params.get('twin') ?? defaultTwinUrl()).replace(/\/+$/, '');

const root = document.getElementById('app');
if (!root) throw new Error('Viewer is missing its #app root.');
const mount: HTMLElement = root;

interface TwinState {
  assemblyId: string;
  version: string;
  label: string;
  frames: number;
  lastFrameAt: string | null;
  joints: { nodeId: string; localMatrix?: number[] }[];
}

async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${response.status} ${response.statusText} for ${url}`);
  return (await response.json()) as T;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

async function main(): Promise<void> {
  const label = el('span', 'hud-label', 'connecting…');
  const status = el('span', 'hud-status', 'connecting');
  const counter = el('span', 'hud-counter', '');

  const header = el('header', 'hud');
  const title = el('div', 'hud-title');
  title.append(el('span', 'hud-mark', 'TK'), el('span', 'hud-name', 'TwinKit viewer'), label);

  const meta = el('div', 'hud-meta');
  meta.append(counter, status);
  header.append(title, meta);

  const stage = el('div', 'stage');
  mount.append(header, stage);

  const hint = el('div', 'hint', 'Drag to orbit · wheel to zoom');
  stage.append(hint);

  const scene = await ViewerScene.create(stage);

  try {
    const [definitionPayload, catalog] = await Promise.all([
      fetchJson<{ definition: unknown; label: string }>(`${twinUrl}/definition`),
      fetchJson<AssetManifest[]>(`${twinUrl}/catalog.json`),
    ]);

    const definition: AssemblyDefinition = parseAssemblyDefinition(definitionPayload.definition);
    const assets = catalog.map((manifest) => ({
      assetId: manifest.assetId,
      glbUrl: new URL(manifest.glb.uri, `${twinUrl}/`).href,
      manifest,
    }));

    const failures = await scene.loadAssets(assets);
    if (failures.length > 0) {
      status.textContent = `${failures.length} asset(s) failed`;
      status.dataset.tone = 'warn';
    }

    scene.setDefinition(definition);
    label.textContent = `${definition.assemblyId} v${definition.version}`;

    const state = await fetchJson<TwinState>(`${twinUrl}/state`);
    scene.applyPose(state.joints);
    counter.textContent = `${state.joints.length} nodes · ${state.frames} frames`;
    status.textContent = 'live';
    status.dataset.tone = 'ok';

    const source = new EventSource(`${twinUrl}/events`);
    source.addEventListener('state', (event) => {
      const payload = JSON.parse((event as MessageEvent).data) as TwinState;
      scene.applyPose(payload.joints);
      counter.textContent = `${payload.joints.length} nodes · ${payload.frames} frames`;
      status.textContent = 'live';
      status.dataset.tone = 'ok';
    });
    source.addEventListener('error', () => {
      status.textContent = 'reconnecting';
      status.dataset.tone = 'warn';
    });

    (window as unknown as { __viewer?: unknown }).__viewer = {
      scene,
      state: () => state,
      nodeMatrix: (nodeId: string) => scene.nodeMatrix(nodeId),
      skipped: () => scene.skippedNodes,
    };
  } catch (error) {
    label.textContent = `twin ${twinUrl}`;
    status.textContent = (error as Error).message;
    status.dataset.tone = 'error';
  }
}

void main();
