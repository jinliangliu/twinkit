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
import { boundsRadius, classifyView } from '@twinkit/runtime';
import { isViewIntent } from '@twinkit/protocol';
import { axisTriad, ToolRail, ViewCube, type CameraPose, type StandardView } from '@twinkit/viewport';
import { fetchViewerGeo, type ViewerGeo } from './site';
import { createMacroLayer, type MacroLayer } from './macro';
import { parseSceneSnapshot, parseTwinState, SceneSync, type TwinState } from './scene-sync';

import { TwinControls } from './controls';
import { ViewerScene } from './scene';
import { SubViewShell } from './subview-shell';
import { CardLayer } from './card-layer';
import { ViewerTree } from './tree';
import { mountFlowOverlay } from './flow-overlay';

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
  const viewSwitch = el('div', 'view-switch');
  const assemblyTab = el('button', 'view-tab is-active', 'Assembly');
  const globeTab = el('button', 'view-tab is-entry', 'Globe ↗');
  for (const tab of [assemblyTab, globeTab]) tab.type = 'button';
  viewSwitch.append(assemblyTab, globeTab);
  title.append(
    el('span', 'hud-mark', 'TK'),
    el('span', 'hud-name', 'TwinKit viewer'),
    el('span', 'hud-readonly', 'Local preview'),
    viewSwitch,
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

  // The globe is an optional overlay: a twin without a site never loads Cesium.
  const macroHost = el('div', 'macro-host');
  macroHost.hidden = true;
  const macroToggle = el('button', 'macro-toggle', 'Globe');
  macroToggle.type = 'button';
  macroToggle.hidden = true;
  macroToggle.title = 'Show the site on a globe (G)';

  const macroHud = el('div', 'macro-hud', 'Assembly');
  macroHud.hidden = true;
  const macroNav = el('div', 'macro-nav');
  macroNav.hidden = true;
  for (const [label, title, action] of [
    ['+', 'Zoom in', 'in'],
    ['−', 'Zoom out', 'out'],
    ['⌂', 'Frame the site', 'home'],
  ] as const) {
    const navButton = el('button', 'macro-nav-button', label);
    navButton.type = 'button';
    navButton.title = title;
    navButton.dataset.action = action;
    macroNav.append(navButton);
  }

  mount.append(header, workspace);
  workspace.append(stage);
  stage.append(hint, selectionLine, stageError, macroHost, macroHud, macroNav, macroToggle);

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

  // A second camera on the selected part, in the same canvas. Off by default:
  // the window costs a second scene traversal, and a first-time operator has
  // more to read than a diagram of what they just clicked.
  const subToggle = el('button', 'hud-switch subview-toggle');
  subToggle.append(el('span', 'hud-switch-label', 'Sub view'));
  subToggle.setAttribute('aria-label', 'Sub view');
  subToggle.type = 'button';
  subToggle.title = 'Show a second camera on the selected part (V)';
  subToggle.setAttribute('aria-pressed', 'false');
  // In the status cluster, not the ASSEMBLY/GLOBE breadcrumb: a control that
  // sits in a trail of tabs reads as a location.
  meta.prepend(subToggle);
  const cards = new CardLayer(stage, scene);
  const cardsToggle = el('button', 'hud-switch', 'Views');
  cardsToggle.type = 'button';
  cardsToggle.addEventListener('click', () => {
    setSubEnabled(false);
    cards.toggle();
    cardsToggle.setAttribute('aria-expanded', String(!cards.element.hidden));
  });
  cardsToggle.setAttribute('aria-expanded', 'false');
  meta.prepend(cardsToggle);
  cards.onVisibilityChange = (visible) => cardsToggle.setAttribute('aria-expanded', String(visible));

  const subShell = new SubViewShell(stage, {
    onClose: () => setSubEnabled(false),
    onResize: (widthPx) => {
      scene.setSubView({ widthPx });
      placeSubShell();
    },
    onResizeEnd: () => {
      // A wider window should show the part bigger, not leave it the same size
      // with more empty space around it.
      scene.refitSubView(true);
      placeSubShell();
    },
  });
  scene.onSubViewChange = () => placeSubShell();
  scene.onSubCameraChange = (camera) => subShell.setAxes(axisTriad(camera.yaw, camera.pitch));
  // The canvas resizes with its host; the frame has to follow without waiting
  // for the next selection.
  const stageObserver = new ResizeObserver(() => placeSubShell());
  stageObserver.observe(stage);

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
  const treeLegend = el('div', 'tree-legend', '≈ derived · R revolute · P prismatic\nS section · ⚡ telemetry\nClick a part to select');
  tree.element.insertBefore(treeLegend, actions);
  const treeMacroNote = el('div', 'tree-macro-note');
  treeMacroNote.hidden = true;
  treeMacroNote.append(
    el('span', undefined, 'Globe mode hides the parts. Return to Assembly to inspect them.'),
  );
  const treeMacroBack = el('button', 'tree-macro-back', 'Return to Assembly');
  treeMacroBack.type = 'button';
  treeMacroNote.append(treeMacroBack);
  tree.element.insertBefore(treeMacroNote, treeLegend);
  const treeHeading = tree.element.querySelector<HTMLElement>('.tree-heading');

  // The rail owns the section / explode reporting; the cube follows the camera.
  rail.follow(scene);
  let flowRedraw: (() => void) | undefined;
  scene.onCameraChange = (camera) => {
    cube.update(camera.yaw, camera.pitch);
    // The replay ramp is drawn in screen space; orbiting must reproject it
    // instead of leaving the last camera's line behind.
    flowRedraw?.();
  };

  // ------------------------------------------------------------- macro view
  // The site comes from the twin, never from the document. Without it there is
  // no honest way to draw the assembly on a globe, so the controls stay absent
  // and the micro view behaves exactly as before.
  const geo: ViewerGeo | undefined = await fetchViewerGeo(twinUrl).catch(() => undefined);
  macroToggle.hidden = !geo;
  globeTab.disabled = !geo;
  macroHud.hidden = !geo;
  macroHud.textContent = 'Assembly · select GLOBE above to see the site\nWheel out over the model for auto handoff';
  if (!geo) {
    macroToggle.title = 'This twin was started without a site origin.';
    globeTab.title = 'This twin was started without a site origin.';
  }

  const imageryEnabled = typeof import.meta.env.VITE_TIANDITU_TOKEN === 'string'
    && import.meta.env.VITE_TIANDITU_TOKEN.length > 0;

  let macro: MacroLayer | undefined;
  let viewMode: 'micro' | 'macro' = 'micro';
  let switching = false;
  // The globe camera is ECEF and looks kilometres from the site; converting it
  // straight back put the micro view on empty space. Keep the framed micro pose
  // we left and restore it, so returning always shows the assembly.
  let savedMicroPose: CameraPose | undefined;
  let autoMacro = false;
  let macroHudTimer: number | undefined;

  const sceneRadius = (): number => {
    const box = scene.bounds;
    // `classifyView` refuses a non-positive radius instead of flooring it to a
    // micron scale, so a scene whose box collapsed to a point (or whose nodes
    // all resolved to nothing) falls back to a metre. A metre is the size the
    // fallback already used for a missing box: the handoff keeps a sane scale,
    // and the refusal in `classifyView` stays a signal rather than a crash.
    const radius = box ? boundsRadius({ min: box.min, max: box.max }) : 1;
    return radius > 0 ? radius : 1;
  };

  async function ensureMacro(): Promise<MacroLayer> {
    if (!geo) throw new Error('This twin has no site origin.');
    if (!macro) macro = await createMacroLayer(macroHost, geo.origin, sceneRadius());
    return macro;
  }

  function enterMacro(): void {
    if (!geo || switching || viewMode === 'macro') return;
    switching = true;
    savedMicroPose = scene.cameraPose;
    window.clearTimeout(macroHudTimer);
    void ensureMacro().then((layer) => {
      layer.onCameraChange = (distance) => {
        if (viewMode === 'macro' && classifyView(distance, sceneRadius(), 'macro') === 'micro') {
          exitMacro();
        }
      };
      layer.setVisible(true);
      layer.focusSite();
      stage.classList.add('is-macro');
      workspace.classList.add('is-macro');
      viewMode = 'macro';
      macroToggle.textContent = 'Assembly';
      macroToggle.title = 'Return to the assembly (G)';
      macroHud.classList.toggle('is-auto', autoMacro);
      macroHud.classList.toggle('is-manual', !autoMacro);
      macroHud.textContent =
        `GLOBE · ${autoMacro ? 'AUTO' : 'MANUAL'}\n` +
        (imageryEnabled ? 'Tianditu basemap · site locator\n' : 'Schematic site locator · no live imagery\n') +
        `N up · grid 5 deg · ${geo.origin.latitude.toFixed(4)}N ${geo.origin.longitude.toFixed(4)}E\n` +
        (autoMacro
          ? 'Shortcut: wheel in on the globe to return'
          : 'Manual view · select ASSEMBLY above or Return to leave');
      globeTab.textContent = autoMacro ? 'GLOBE · AUTO' : 'GLOBE · MANUAL';
      macroNav.hidden = false;
      treeMacroNote.hidden = false;
      const noteLine = treeMacroNote.firstElementChild;
      if (noteLine) {
        noteLine.textContent =
          `Site ${geo.origin.latitude.toFixed(4)}°N ${geo.origin.longitude.toFixed(4)}°E · ` +
          `heading ${geo.origin.heading ?? 0}° · ` +
          `${imageryEnabled ? 'Tianditu basemap' : 'schematic site locator'}. ` +
          'No site geometry published; return to inspect parts.';
      }
      if (treeHeading) treeHeading.textContent = 'GLOBE';
      assemblyTab.classList.remove('is-active');
      globeTab.classList.add('is-active');
      hint.hidden = true;
    }).catch((error: unknown) => {
      macroToggle.title = error instanceof Error ? error.message : 'Could not start the globe.';
      macroToggle.hidden = true;
    }).finally(() => { switching = false; });
  }

  function exitMacro(): void {
    if (!geo || !macro || switching || viewMode === 'micro') return;
    switching = true;
    const wasAuto = autoMacro;
    try {
      // A wheel handoff starts from an arbitrarily zoomed-out pose; reframing
      // on return is more predictable than restoring that far-away view. A
      // deliberate Globe click restores the pose the operator left behind.
      if (wasAuto) scene.frameAll();
      else if (savedMicroPose) scene.setCameraPose(savedMicroPose);
      else scene.frameAll();
      autoMacro = false;
      macro.setVisible(false);
      stage.classList.remove('is-macro');
      workspace.classList.remove('is-macro');
      viewMode = 'micro';
      macroToggle.textContent = 'Globe';
      macroToggle.title = 'Show the site on a globe (G)';
      macroHud.classList.remove('is-auto', 'is-manual');
      macroHud.textContent = wasAuto
        ? 'Assembly · returned automatically'
        : 'Assembly · returned from Globe';
      macroHudTimer = window.setTimeout(() => {
        if (viewMode === 'micro') {
          macroHud.textContent = 'Assembly · select GLOBE above to see the site\nWheel out over the model for auto handoff';
        }
      }, 3500);
      macroNav.hidden = true;
      treeMacroNote.hidden = true;
      if (treeHeading) treeHeading.textContent = 'ASSEMBLY';
      assemblyTab.classList.add('is-active');
      globeTab.classList.remove('is-active');
      globeTab.textContent = 'Globe ↗';
      macroToggle.blur();
      hint.hidden = false;
    } catch {
      // The camera was in a degenerate pose; hold the macro view rather than
      // dropping the operator at an arbitrary orientation.
      macro.focusSite();
    } finally {
      switching = false;
    }
  }

  macroToggle.addEventListener('click', () => {
    autoMacro = false;
    if (viewMode === 'macro') exitMacro();
    else enterMacro();
  });

  assemblyTab.addEventListener('click', () => {
    autoMacro = false;
    if (viewMode === 'macro') exitMacro();
  });
  globeTab.addEventListener('click', () => {
    autoMacro = false;
    if (viewMode === 'micro') enterMacro();
  });
  treeMacroBack.addEventListener('click', () => {
    autoMacro = false;
    exitMacro();
  });

  macroNav.addEventListener('click', (event) => {
    const target = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-action]');
    if (!macro || viewMode !== 'macro' || !target) return;
    if (target.dataset.action === 'in') macro.zoom(0.5);
    else if (target.dataset.action === 'out') macro.zoom(2);
    else macro.focusSite();
  });

  // Stage's wheel handler runs first, so the distance read here is the one the
  // operator just asked for. Hysteresis lives in `classifyView`, not here: the
  // return threshold is deliberately closer in than the entry threshold.
  stage.addEventListener('wheel', () => {
    if (viewMode === 'micro' && geo) {
      const distance = scene.cameraState.distance;
      if (classifyView(distance, sceneRadius(), 'micro') === 'macro') {
        autoMacro = true;
        enterMacro();
      }
    }
  }, { passive: true });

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
    // The window follows the selection: that is what "click a core component"
    // means once there is no separate notion of one.
    if (scene.subView.enabled) scene.setSubViewTarget(nodeId);
    placeSubShell();
    refresh();
  }

  /** Open or close the window. Enabling with a selection already shows it. */
  function setSubEnabled(enabled: boolean): void {
    if (enabled && !cards.element.hidden) cards.toggle();
    scene.setSubView({ enabled });
    subToggle.setAttribute('aria-pressed', String(enabled));
    subToggle.classList.toggle('is-active', enabled);
    if (enabled) scene.setSubViewTarget(selectedId);
    placeSubShell();
  }

  /** Put the DOM frame exactly over the pixels the stage draws into. */
  function placeSubShell(): void {
    const status = scene.subViewStatus;
    // Too small for a window: keep a strip so "on" does not look like "broken".
    const collapsed = status.reason === 'too-small';
    const rect = status.reason === 'disabled'
      ? undefined
      : collapsed ? scene.subViewStripRect() : scene.subViewRect();
    subShell.setCollapsed(collapsed);
    subShell.place(rect);
    subShell.update(status);
    // The orientation cube keeps its corner by moving aside, not by being
    // covered: it is the only view switcher and neither the window nor the
    // collapsed strip may hide it.
    stage.classList.toggle('has-subview', Boolean(rect) && !collapsed);
    stage.classList.toggle('has-subview-strip', Boolean(rect) && collapsed);
    subToggle.classList.toggle('is-blocked', collapsed);
    subToggle.title = collapsed
      ? 'Sub view is on, but the viewport is too narrow for a second camera'
      : 'Show a second camera on the selected part (V)';
    subToggle.classList.toggle('is-blocked', collapsed);
    subToggle.title = collapsed
      ? 'Sub view is on, but the viewport is too narrow for a second camera'
      : 'Show a second camera on the selected part (V)';
    if (rect && !collapsed) stage.style.setProperty('--subview-w', `${rect.width}px`);
  }

  subToggle.addEventListener('click', () => setSubEnabled(!scene.subView.enabled));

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
    } else if (event.key === 'v' || event.key === 'V') {
      setSubEnabled(!scene.subView.enabled);
      event.preventDefault();
    } else if (event.key === 'Home' || event.key === '0') {
      scene.fit();
      event.preventDefault();
    } else if (VIEW_KEYS[event.key]) {
      scene.setView(VIEW_KEYS[event.key]!);
      event.preventDefault();
    } else if ((event.key === 'g' || event.key === 'G') && geo) {
      autoMacro = false;
      if (viewMode === 'macro') exitMacro();
      else enterMacro();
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
      ? 'no telemetry'
      : `${pose.frames} frame${pose.frames === 1 ? '' : 's'}`;
    counter.textContent = `${pose.joints.length} nodes · ${detail}`;
    counter.title = `${pose.joints.length} nodes · telemetry ${pose.telemetryStatus} · ${pose.frames} frames`;
  }

  // Optional offline flow replay. `?flow=<url>` points at a directory with
  // flow-network.json + flow-series.bin. No parameter: nothing is mounted,
  // so the viewer's default read-only path is byte-for-byte unchanged.
  const flowBase = params.get('flow');
  let disposeFlow: (() => void) | undefined;
  let flowGeneration = 0;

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
        tree.render(candidate.definition);
        cards.load(candidate.definition);
      label.textContent = `${pose.assemblyId} v${pose.version}`;
      label.title = label.textContent;
      apply(pose);
      refresh();
      // The commit emptied the window: the target belonged to the previous
      // document. Show that state rather than a frame around stale pixels.
      placeSubShell();
      const empty = candidate.definition.nodes.length === 0;
      hint.hidden = rail.element.hidden = cube.element.hidden = empty;
      rail.render();

      // Bind the overlay to the scene that was just committed. A new version
      // gets a fresh overlay; a stale one is removed before the next load.
      disposeFlow?.();
      disposeFlow = undefined;
      flowRedraw = undefined;
      const generation = ++flowGeneration;
      if (flowBase && !empty) {
        void mountFlowOverlay(stage, scene, {
          base: new URL(flowBase, window.location.href).href.replace(/\/+$/, ''),
          document: {
            version: candidate.definition.version,
            nodeIds: new Set(candidate.definition.nodes.map((node) => node.id)),
          },
          onReady: (redraw) => { if (generation === flowGeneration) flowRedraw = redraw; },
        }).then((dispose) => {
          // A later scene commit superseded this one while the fetch was in
          // flight; drop the late overlay instead of showing the wrong version.
          if (generation !== flowGeneration) dispose();
          else disposeFlow = dispose;
        });
      }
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
  source.addEventListener('view', (event: MessageEvent<string>) => {
    try {
      const payload = JSON.parse(event.data);
      if (!payload || payload.sceneId !== displayed?.sceneId || phase !== 'current') return;
      const { sceneId: _sceneId, ...intent } = payload;
      if (!isViewIntent(intent) || intent.assemblyId !== displayed?.assemblyId || intent.version !== displayed?.version) return;
      const age = Date.now() - Date.parse(intent.issuedAt);
      if (age > 60_000 || age < -5_000 || !scene.nodeIds.includes(intent.nodeId)) return;
      select(intent.nodeId);
      setSubEnabled(true);
    } catch { /* Invalid presentation must not interrupt pose streaming. */ }
  });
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
    subView: () => scene.subViewStatus,
    setSubView: (patch: { enabled?: boolean; widthPx?: number; side?: 'bottom-right' | 'bottom-left' | 'top-right' | 'top-left' }) => {
      scene.setSubView(patch);
      placeSubShell();
    },
    subViewRect: () => scene.subViewRect(),
    subCamera: () => scene.subCameraState,
    controls: () => controls.snapshot(),
    geo: () => geo,
    viewMode: () => viewMode,
    sceneRadius: () => sceneRadius(),
    macroDistance: () => macro?.distanceToSite(),
    setMacroDistance: (metres: number) => macro?.setDistance(metres),
    macroDebug: () => macro?.debugState(),
    enterMacro,
    exitMacro,
  };
  await sync.retry();
  if (params.get('sub') === '1') setSubEnabled(true);
}

void main();
