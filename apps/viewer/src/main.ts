/**
 * TwinKit viewer.
 *
 * Opens a twin service and shows what it is running: the definition, the assets
 * and the pose after each telemetry frame. Live frames carry a local matrix per
 * node and are rendered verbatim; the local control panel can take over with a
 * slider or a preview of the published action, using the same joint maths the
 * twin uses. A local preview never travels back to the twin or to equipment.
 *
 * What it does own is *looking*: an assembly tree, click-to-select, hide /
 * isolate / focus. All of that is presentation state; nothing here edits the
 * document.
 *
 * The stage chrome — the tool rail with its hover panels, the orientation cube —
 * is the same one Studio wears, from `@twinkit/viewport`: an operator moving
 * between the two should not have to learn the section tool twice.
 *
 *   http://127.0.0.1:5182/?twin=http://127.0.0.1:8791
 */
import { ToolRail, ViewCube, type StandardView } from '@twinkit/viewport';
import { parseSceneSnapshot, parseTwinState, SceneSync, type TwinState } from './scene-sync';

import { TwinControls } from './controls';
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

async function fetchScene() {
  const response = await fetch(`${twinUrl}/scene`, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`Scene request returned HTTP ${response.status}.`);
  return parseSceneSnapshot(await response.json());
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
    el('span', 'hud-readonly', 'No editing'),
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

  // Local sliders and action preview live in the viewport, next to the model
  // they move. They never post to the twin: taking control is a preview, and
  // "Follow live" is the explicit way back to what the twin reports.
  const controls = new TwinControls({
    mount: stage,
    onPose: (joints) => scene.applyPose(joints),
    onHighlight: (nodeId) => select(nodeId),
    controlUrl: `${twinUrl}/control`,
    motionUrl: `${twinUrl}/motion`,
  });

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

  const notice = el('div', 'scene-notice');
  notice.setAttribute('role', 'status');
  notice.hidden = true;
  tree.element.insertBefore(notice, actions);
  const noticeText = el('p');
  const retry = el('button', 'stage-error-action', 'Retry');
  retry.type = 'button';
  notice.append(noticeText, retry);

  let displayed: TwinState | undefined;
  let connected = false;
  let phase: 'loading' | 'current' | 'failed' = 'loading';
  function showStatus(): void {
    if (phase === 'failed') {
      status.textContent = displayed ? 'update failed' : 'unavailable';
      status.dataset.tone = 'error';
    } else if (phase === 'loading') {
      status.textContent = displayed ? 'updating' : 'loading';
      status.dataset.tone = 'warn';
    } else if (!connected) {
      status.textContent = 'reconnecting';
      status.dataset.tone = 'warn';
    } else {
      const freshness = displayed?.telemetryStatus;
      // Prefix with "twin": this badge reports the stream, not what the local
      // preview is currently showing on screen.
      status.textContent = freshness === 'fresh' ? 'twin live' : freshness === 'idle' ? 'twin idle' :
        freshness === 'stale' ? 'twin stale' : 'freshness unavailable';
      status.dataset.tone = freshness === 'fresh' ? 'ok' : 'warn';
    }
  }

  function apply(pose: TwinState): void {
    controls.receive(pose);
    displayed = pose;
    const detail = pose.telemetryStatus === 'idle'
      ? 'no bound telemetry yet'
      : `${pose.frames} frame${pose.frames === 1 ? '' : 's'}`;
    counter.textContent = `${pose.joints.length} nodes · ${detail}`;
  }

  const sync = new SceneSync({
    load: fetchScene,
    async prepare(snapshot) {
      const assets = snapshot.catalog.map((manifest) => {
        const hash = manifest.glb.sha256;
        if (!hash || !/^[a-f0-9]{64}$/.test(hash) || manifest.glb.uri !== `assets/${hash}.glb`) {
          throw new Error(`Invalid GLB reference for ${manifest.assetId}.`);
        }
        return { assetId: manifest.assetId, glbUrl: new URL(manifest.glb.uri, `${twinUrl}/`).href, manifest };
      });
      const replacement = await scene.prepareScene(snapshot.definition, assets);
      return { definition: snapshot.definition, ...replacement };
    },
      commit(candidate, pose) {
        candidate.commit();
        selectedId = undefined;
        controls.setDefinition(candidate.definition, pose.control);
        // A placed document shows north on the floor; an unplaced one does not.
        // The viewer reads the same `site` the runtime validated, so a twin that
        // is served to an operator points at the same compass bearing it was
        // authored with.
        scene.setSite(candidate.definition.site?.heading);
        tree.render(candidate.definition);
      label.textContent = `${pose.assemblyId} v${pose.version}`;
      label.title = label.textContent;
      apply(pose);
      refresh();
      const empty = candidate.definition.nodes.length === 0;
      hint.hidden = rail.element.hidden = cube.element.hidden = empty;
      rail.render();
    },
    discard: (candidate) => candidate.discard(),
    apply,
    onStatus(next) {
      phase = next.kind;
      showStatus();
      notice.hidden = next.kind === 'current' || !displayed;
      stageError.hidden = next.kind !== 'failed' || !!displayed;
      retry.hidden = next.kind !== 'failed';
      if (next.kind === 'current') return;
      const version = next.target ? `v${next.target.version}` : 'the latest scene';
      if (next.kind === 'loading') {
        noticeText.textContent = `Loading ${version}. Showing the previous scene.`;
        notice.title = '';
        return;
      }
      noticeText.textContent = `Could not load ${version}. Showing the previous scene.`;
      notice.title = next.message;
      if (!displayed) errorDetail.textContent = next.message;
    },
  });

  const initialRetry = el('button', 'stage-error-action', 'Retry');
  initialRetry.type = 'button';
  const editor = el('a', 'stage-error-action', 'Open editor');
  editor.href = new URL('../', window.location.href).href;
  const errorActions = el('div', 'stage-error-actions');
  errorActions.append(initialRetry, editor);
  const errorDetail = el('p', 'stage-error-detail');
  stageError.append(el('strong', undefined, 'Cannot load the twin scene'),
    el('p', undefined, 'Check the service and its assets, then retry.'), el('code', undefined, twinUrl), errorDetail, errorActions);
  for (const button of [retry, initialRetry]) button.addEventListener('click', () => void sync.retry());
  hint.hidden = rail.element.hidden = cube.element.hidden = true;
  refresh();

  const source = new EventSource(`${twinUrl}/events`);
  const receive = (event: MessageEvent<string>): void => {
    try {
      const pose = parseTwinState(JSON.parse(event.data));
      connected = true;
      void sync.receive(pose);
    } catch {
      connected = false;
      showStatus();
    }
  };
  source.addEventListener('ready', receive);
  source.addEventListener('state', receive);
  source.addEventListener('error', () => { connected = false; showStatus(); });
  window.addEventListener('pagehide', (event) => { if (!event.persisted) source.close(); });

  (window as unknown as { __viewer?: unknown }).__viewer = {
    scene,
    state: () => displayed,
    nodeMatrix: (nodeId: string) => scene.nodeMatrix(nodeId),
    skipped: () => scene.skippedNodes,
    rows: () => tree.order,
    selected: () => selectedId,
    hidden: () => scene.hiddenCount,
    isolated: () => scene.isolated,
    section: () => scene.sectionState,
    explode: () => scene.explode,
    controls: () => controls.snapshot(),
  };
  await sync.retry();
}

void main();
