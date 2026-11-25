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
 *   http://127.0.0.1:5182/?twin=http://127.0.0.1:8791
 */
import { parseAssemblyDefinition, type AssemblyDefinition, type AssetManifest } from '@twinkit/protocol';

import { ViewerScene, type SectionState, type StandardView } from './scene';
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
  title.append(el('span', 'hud-mark', 'TK'), el('span', 'hud-name', 'TwinKit viewer'), label);

  const meta = el('div', 'hud-meta');
  meta.append(counter, backendLabel, status);
  header.append(title, meta);

  const workspace = el('div', 'workspace');
  const stage = el('div', 'stage');
  const hint = el('div', 'hint', 'Click a part · drag to orbit · 1–7 views · Home fits · S section · E explode');

  const selectionLine = el('div', 'stage-hud');
  selectionLine.hidden = true;

  const viewBar = el('div', 'view-bar');
  const VIEW_BUTTONS: { view: StandardView; label: string; key: string }[] = [
    { view: 'iso', label: 'Iso', key: '1' },
    { view: 'front', label: 'Front', key: '2' },
    { view: 'back', label: 'Back', key: '3' },
    { view: 'left', label: 'Left', key: '4' },
    { view: 'right', label: 'Right', key: '5' },
    { view: 'top', label: 'Top', key: '6' },
    { view: 'bottom', label: 'Bottom', key: '7' },
  ];
  for (const item of VIEW_BUTTONS) {
    const element = el('button', 'view-button', item.label);
    element.type = 'button';
    element.dataset.view = item.view;
    element.title = `${item.label} view (${item.key})`;
    viewBar.append(element);
  }
  const fitButton = el('button', 'view-button is-fit', 'Fit');
  fitButton.type = 'button';
  fitButton.title = 'Frame every visible part (Home)';
  viewBar.append(fitButton);

  const sectionButton = el('button', 'view-button is-section', 'Section');
  sectionButton.type = 'button';
  sectionButton.title = 'Cut the assembly with a plane (S)';
  viewBar.append(sectionButton);

  const sectionBar = el('div', 'section-bar');
  const axisButtons = (['x', 'y', 'z'] as const).map((axis) => {
    const element = el('button', 'section-axis', axis.toUpperCase());
    element.type = 'button';
    element.dataset.axis = axis;
    element.title = `Cut along ${axis.toUpperCase()}`;
    return element;
  });

  const offsetInput = el('input', 'section-offset');
  offsetInput.type = 'range';
  offsetInput.min = '-1';
  offsetInput.max = '1';
  offsetInput.step = '0.01';
  offsetInput.value = '0';
  offsetInput.title = 'Move the plane through the model';

  sectionBar.append(...axisButtons, offsetInput);
  sectionBar.hidden = true;

  const explodeButton = el('button', 'view-button is-section', 'Explode');
  explodeButton.type = 'button';
  explodeButton.title = 'Separate the parts along their assembly axis (E)';
  viewBar.append(explodeButton);

  const explodeBar = el('div', 'section-bar explode-bar');
  const explodeInput = el('input', 'explode-offset');
  explodeInput.type = 'range';
  explodeInput.min = '0';
  explodeInput.max = '1';
  explodeInput.step = '0.01';
  explodeInput.value = '0';
  explodeInput.title = 'How far the parts separate';
  explodeBar.append(explodeInput);
  explodeBar.hidden = true;

  mount.append(header, workspace);
  workspace.append(stage);
  stage.append(hint, selectionLine, viewBar, sectionBar, explodeBar);

  let definition: AssemblyDefinition | undefined;
  let selectedId: string | undefined;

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

  const scene = await ViewerScene.create(stage);
  backendLabel.textContent = scene.backend === 'webgpu' ? 'WebGPU' : 'WebGL2';
  backendLabel.dataset.backend = scene.backend;
  backendLabel.title = 'Rendering backend';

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

  function renderSection(state: SectionState): void {
    sectionBar.hidden = !state.enabled;
    sectionButton.classList.toggle('is-active', state.enabled);
    for (const element of axisButtons) {
      element.classList.toggle('is-active', element.dataset.axis === state.axis);
    }
    offsetInput.value = String(state.offset);
  }

  scene.onSectionChange = renderSection;
  renderSection(scene.sectionState);

  function renderExplode(amount: number): void {
    explodeBar.hidden = amount === 0 && !explodeButton.classList.contains('is-on');
    explodeButton.classList.toggle('is-active', amount > 0);
    if (Number(explodeInput.value) !== amount) explodeInput.value = String(amount);
  }

  scene.onExplodeChange = (amount) => renderExplode(amount);

  explodeButton.addEventListener('click', () => {
    const next = scene.explode > 0 ? 0 : 1;
    scene.setExplode(next);
    // Exploding moves parts outward; reframe so nothing leaves the viewport.
    if (next > 0) scene.fit();
  });

  explodeInput.addEventListener('input', () => {
    scene.setExplode(Number(explodeInput.value));
  });

  sectionButton.addEventListener('click', () => {
    scene.setSection({ enabled: !scene.sectionState.enabled });
  });

  for (const element of axisButtons) {
    element.addEventListener('click', () => {
      scene.setSection({ axis: element.dataset.axis as SectionState['axis'], enabled: true });
    });
  }

  offsetInput.addEventListener('input', () => {
    scene.setSection({ offset: Number(offsetInput.value) });
  });

  scene.onViewChange = (view) => {
    for (const element of viewBar.querySelectorAll<HTMLButtonElement>('button[data-view]')) {
      element.classList.toggle('is-active', element.dataset.view === view);
    }
  };

  viewBar.addEventListener('click', (event) => {
    const target = (event.target as HTMLElement).closest<HTMLButtonElement>('button');
    if (!target) return;
    if (target === fitButton) scene.fit();
    else if (target.dataset.view) scene.setView(target.dataset.view as StandardView);
  });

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
      scene.setExplode(scene.explode > 0 ? 0 : 1);
      event.preventDefault();
    } else if (event.key === 's' || event.key === 'S') {
      scene.setSection({ enabled: !scene.sectionState.enabled });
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

    definition = parseAssemblyDefinition(definitionPayload.definition);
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
      rows: () => tree.order,
      selected: () => selectedId,
      hidden: () => scene.hiddenCount,
      isolated: () => scene.isolated,
      section: () => scene.sectionState,
      explode: () => scene.explode,
    };
  } catch (error) {
    label.textContent = `twin ${twinUrl}`;
    status.textContent = (error as Error).message;
    status.dataset.tone = 'error';
  }
}

void main();
