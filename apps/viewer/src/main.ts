/**
 * TwinKit viewer.
 *
 * Opens a twin service and shows what it is running: the definition, the assets
 * and the pose after each telemetry frame. It computes no joint maths — the twin
 * sends a local matrix per node and this renders it.
 *
 * What it does own is *looking*: an assembly tree, click-to-select, hide /
 * isolate / focus. All of that is presentation state; nothing here edits the
 * document or travels back to the twin.
 *
 * The stage chrome — the tool rail with its hover panels, the orientation cube —
 * is the same one Studio wears, from `@twinkit/viewport`: an operator moving
 * between the two should not have to learn the section tool twice.
 *
 *   http://127.0.0.1:5182/?twin=http://127.0.0.1:8791
 */
import { parseAssemblyDefinition, type AssetManifest } from '@twinkit/protocol';
import { ToolRail, ViewCube, type StandardView } from '@twinkit/viewport';

import { ViewerScene } from './scene';
import { ViewerTree } from './tree';

import './styles.css';

const params = new URLSearchParams(window.location.search);

/**
 * Which twin to show. `?twin=` wins, then a build-time URL, then the twin that
 * sits beside the viewer's parent — the viewer is deployed one level under the
 * app root (`/twinkit/viewer/`) and the twin at `/twinkit/api/twin`, so the
 * sibling is `../api/twin`. The local port is only for the Vite dev server.
 */
function defaultTwinUrl(): string {
  const configured = import.meta.env.VITE_TWIN_URL;
  if (typeof configured === 'string' && configured.length > 0) return configured;
  if (import.meta.env.DEV) return 'http://127.0.0.1:8791';
  return new URL('../api/twin', new URL('./', window.location.href)).href;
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

function button(label: string, action: string, title: string): HTMLButtonElement {
  const element = el('button', 'tree-action', label);
  element.type = 'button';
  element.dataset.action = action;
  element.title = title;
  return element;
}

async function main(): Promise<void> {
  const label = el('span', 'hud-label', 'connecting…');
  const status = el('span', 'hud-status', 'connecting');
  const counter = el('span', 'hud-counter', '');
  const backendLabel = el('span', 'hud-backend', '');

  const header = el('header', 'hud');
  const title = el('div', 'hud-title');
  title.append(
    el('span', 'hud-mark', 'TK'),
    el('span', 'hud-name', 'TwinKit viewer'),
    el('span', 'hud-readonly', 'Read only'),
    label,
  );

  const meta = el('div', 'hud-meta');
  meta.append(counter, backendLabel, status);
  header.append(title, meta);

  const workspace = el('div', 'workspace');
  const stage = el('div', 'stage');
  const hint = el('div', 'hint', 'Click a part · drag to orbit · S section · E explode · 1–7 views · Home fits');

  const selectionLine = el('div', 'stage-hud');
  selectionLine.hidden = true;

  const stageError = el('div', 'stage-error-panel');
  stageError.hidden = true;

  mount.append(header, workspace);
  workspace.append(stage);
  stage.append(hint, selectionLine, stageError);

  let selectedId: string | undefined;

  // The stage has to be laid out before the device is sized to it.
  const scene = await ViewerScene.create(stage);
  backendLabel.textContent = scene.backend === 'webgpu' ? 'WebGPU' : 'WebGL2';
  backendLabel.dataset.backend = scene.backend;
  backendLabel.title = 'Rendering backend';

  // Section and explode on a left rail, views on the cube: the same two tools
  // and one diagram Studio has, instead of a row of nine text buttons.
  const rail = new ToolRail();
  const cube = new ViewCube({
    onView: (view) => scene.setView(view),
    onIso: () => scene.setView('iso'),
    onFit: () => scene.fit(),
  });
  stage.append(rail.element, cube.element);

  const tree = new ViewerTree({
    onSelect: (nodeId) => select(nodeId),
    onFocus: (nodeId) => {
      select(nodeId);
      scene.focus(nodeId);
    },
  });
  workspace.prepend(tree.element);

  const actions = el('div', 'tree-actions');
  const hideButton = button('Hide', 'hide', 'Hide the selected part (H)');
  const isolateButton = button('Isolate', 'isolate', 'Hide everything else (I)');
  const showButton = button('Show all', 'show-all', 'Show every part (Shift+H)');
  const focusButton = button('Focus', 'focus', 'Frame the selected part (F)');
  actions.append(hideButton, isolateButton, showButton, focusButton);
  tree.element.append(actions);

  // The rail owns the section / explode reporting; the cube follows the camera.
  rail.follow(scene);
  scene.onCameraChange = (camera) => cube.update(camera.yaw, camera.pitch);

  function refresh(): void {
    const skipped = new Set(scene.skippedNodes);
    tree.setState({
      ...(selectedId === undefined ? {} : { selectedId }),
      hidden: scene.hidden,
      skipped,
    });

    const hasSelection = selectedId !== undefined && !skipped.has(selectedId);
    for (const element of [hideButton, isolateButton, focusButton]) element.disabled = !hasSelection;
    showButton.disabled = scene.hiddenCount === 0;

    if (selectedId === undefined) {
      selectionLine.hidden = true;
    } else {
      const hidden = scene.hiddenCount;
      selectionLine.hidden = false;
      selectionLine.textContent =
        `${selectedId}${hidden > 0 ? ` · ${hidden} hidden${scene.isolated ? ' (isolated)' : ''}` : ''}`;
    }
    tree.element.classList.toggle('has-isolation', scene.isolated !== undefined);
  }

  function select(nodeId: string | undefined): void {
    selectedId = nodeId;
    scene.select(nodeId);
    refresh();
  }

  scene.onSelect = (nodeId) => {
    selectedId = nodeId;
    refresh();
  };

  function act(action: string): void {
    if (action === 'hide' && selectedId) scene.hide(selectedId);
    else if (action === 'isolate' && selectedId) scene.isolate(selectedId);
    else if (action === 'show-all') scene.showAll();
    else if (action === 'focus' && selectedId) scene.focus(selectedId);
    refresh();
  }

  const VIEW_KEYS: Record<string, StandardView> = {
    '1': 'iso', '2': 'front', '3': 'back', '4': 'left', '5': 'right', '6': 'top', '7': 'bottom',
  };

  actions.addEventListener('click', (event) => {
    const target = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-action]');
    if (target) act(target.dataset.action ?? '');
  });

  window.addEventListener('keydown', (event) => {
    const focused = document.activeElement;
    if (focused instanceof HTMLInputElement || focused instanceof HTMLTextAreaElement) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;

    if (event.key === 'h' || event.key === 'H') {
      act(event.shiftKey ? 'show-all' : 'hide');
      event.preventDefault();
    } else if (event.key === 'i' || event.key === 'I') {
      act('isolate');
      event.preventDefault();
    } else if (event.key === 'f' || event.key === 'F') {
      act('focus');
      event.preventDefault();
    } else if (event.key === 'e' || event.key === 'E') {
      // The same as the rail's icon, reframing included.
      rail.toggleExplode();
      event.preventDefault();
    } else if (event.key === 's' || event.key === 'S') {
      rail.toggleSection();
      event.preventDefault();
    } else if (event.key === 'Home' || event.key === '0') {
      scene.fit();
      event.preventDefault();
    } else if (VIEW_KEYS[event.key]) {
      scene.setView(VIEW_KEYS[event.key]!);
      event.preventDefault();
    } else if (event.key === 'Escape') {
      if (scene.isolated) scene.clearIsolation();
      else select(undefined);
      refresh();
    }
  });

  try {
    const [definitionPayload, catalog] = await Promise.all([
      fetchJson<{ definition: unknown; label: string }>(`${twinUrl}/definition`),
      fetchJson<AssetManifest[]>(`${twinUrl}/catalog.json`),
    ]);

    const definition = parseAssemblyDefinition(definitionPayload.definition);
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
    tree.render(definition);
    label.textContent = `${definition.assemblyId} v${definition.version}`;
    refresh();
    // A new document can give Modules a meaning it did not have.
    rail.render();

    const state = await fetchJson<TwinState>(`${twinUrl}/state`);
    scene.applyPose(state.joints);
    counter.textContent = state.frames > 0 ? `${state.joints.length} nodes · ${state.frames} frames` : `${state.joints.length} nodes · no telemetry yet`;
    status.textContent = state.frames > 0 ? 'live' : 'idle';
    status.dataset.tone = state.frames > 0 ? 'ok' : 'warn';

    const source = new EventSource(`${twinUrl}/events`);
    source.addEventListener('state', (event) => {
      const payload = JSON.parse((event as MessageEvent).data) as TwinState;
      scene.applyPose(payload.joints);
      counter.textContent = payload.frames > 0 ? `${payload.joints.length} nodes · ${payload.frames} frames` : `${payload.joints.length} nodes · no telemetry yet`;
      status.textContent = payload.frames > 0 ? 'live' : 'idle';
      status.dataset.tone = payload.frames > 0 ? 'ok' : 'warn';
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
      rows: () => tree.order,
      selected: () => selectedId,
      hidden: () => scene.hiddenCount,
      isolated: () => scene.isolated,
      section: () => scene.sectionState,
      explode: () => scene.explode,
    };
  } catch (error) {
    label.textContent = 'twin unavailable';
    status.textContent = 'offline';
    status.dataset.tone = 'error';

    // A bare "Failed to fetch" in a 12px HUD leaves the operator with an empty
    // screen and no way out. Say what failed, and offer both retry and editor.
    const retry = el('button', 'stage-error-action', 'Retry');
    retry.type = 'button';
    retry.addEventListener('click', () => window.location.reload());
    const editor = el('a', 'stage-error-action', 'Open editor');
    editor.href = new URL('../', window.location.href).href;
    const actions = el('div', 'stage-error-actions');
    actions.append(retry, editor);
    stageError.append(
      el('strong', undefined, 'Cannot reach the twin service'),
      el('p', undefined, 'The viewer loaded, but the service did not answer. Check that it is running and reachable from this page.'),
      el('code', undefined, twinUrl),
      el('p', 'stage-error-detail', (error as Error).message),
      actions,
    );
    stageError.hidden = false;
    hint.hidden = true;
    tree.element.append(
      el('p', 'tree-note', 'No parts loaded. The twin service did not answer.'),
    );
    // No document means no tools; a rail and cube over an empty stage imply
    // there is something to cut or orbit.
    rail.element.hidden = true;
    cube.element.hidden = true;
  }
}

void main();
