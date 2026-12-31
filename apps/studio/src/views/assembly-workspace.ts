/**
 * Assembly workspace: tree, viewport, inspector, publish.
 *
 * The three panels never disagree because they all read the same draft and the
 * viewport is re-posed from it after every edit. Publishing is the only path
 * out, and it runs the runtime's own validator before offering a file.
 */
import {
  anchorsOf,
  bindingOf,
  authoredAxisAngle,
  buildCatalog,
  previewBatchUpgrade,
  upgradableTargets,
  countLabel,
  formatCount,
  bumpVersion,
  clampKeyValue,
  isDescendant,
  lastKeyTime,
  measureAnchors,
  motionOf,
  instanceInterfaces,
  nodeIdFromName,
  occurrenceCode,
  overrideSlots,
  previewRebind,
  serializeDefinition,
  trackOf,
  worldPose,
} from '@twinkit/authoring';
import type { AssemblyDraft, ConstraintKind, DraftNode } from '@twinkit/authoring';
import {
  axisAngleToQuaternion,
  composeLocalMatrix,
  conjugateQuaternion,
  rotateVectorByQuaternion,
  sampleMotionClip,
  summarizeHidden,
} from '@twinkit/core';
import type { HiddenSummary } from '@twinkit/core';
import { parseAssemblyDefinition } from '@twinkit/protocol';
import type { MotionEasing, Vec3 } from '@twinkit/protocol';

import type { StudioApp } from '../app';
import type { StandardView, StudioViewport } from '../render/viewport';
import { ToolRail, ViewCube } from '@twinkit/viewport';
import { confirmPopover } from '../ui/confirm';
import { deleteDocument } from '../ui/document-actions';
import { badge, button, clear, el, field, numberInput, selectInput } from '../ui/dom';
import { eyeIcon, trashIcon } from '../ui/icons';
import { COLLAPSE_KEY, collapseIcon, panelCollapseRail, readCollapsed, writeCollapsed } from '../ui/panel-collapse';
import { columnResizer } from '../ui/splitter';

const EASE_OPTIONS: readonly { value: MotionEasing; label: string }[] = [
  { value: 'linear', label: 'linear' },
  { value: 'ease-in', label: 'ease in' },
  { value: 'ease-out', label: 'ease out' },
  { value: 'ease-in-out', label: 'ease in-out' },
  { value: 'step', label: 'hold' },
];

/**
 * Scene-tree view state lives at module scope, not inside the view factory.
 * Adding an asset navigates to the library and back, which tears down and
 * remounts this view; without this the tree would forget every fold and the
 * user's carefully arranged branches would spring open on every import.
 */
const treeView = {
  folded: new Set<string>(),
  knownNodeIds: new Set<string>(),
  activeId: '',
  /** View-only search term; survives navigation like the fold state. */
  query: '',
  /** False until the first assembly render adopts a baseline. */
  seeded: false,
};

/** Camera presets, matching the viewer's keys so the two apps feel the same. */
const VIEWS: { view: StandardView; label: string; key: string }[] = [
  { view: 'iso', label: 'Iso', key: '1' },
  { view: 'front', label: 'Front', key: '2' },
  { view: 'back', label: 'Back', key: '3' },
  { view: 'left', label: 'Left', key: '4' },
  { view: 'right', label: 'Right', key: '5' },
  { view: 'top', label: 'Top', key: '6' },
  { view: 'bottom', label: 'Bottom', key: '7' },
];

const VIEW_KEYS: Record<string, StandardView> = Object.fromEntries(
  VIEWS.map((item) => [item.key, item.view]),
) as Record<string, StandardView>;

const CONSTRAINT_LABELS: { value: ConstraintKind; label: string }[] = [
  { value: 'fixed', label: 'Fixed' },
  { value: 'revolute', label: 'Revolute (rotation)' },
  { value: 'prismatic', label: 'Prismatic (travel)' },
];

const AXES: { value: 'x' | 'y' | 'z'; label: string; vector: Vec3 }[] = [
  { value: 'x', label: 'X', vector: [1, 0, 0] },
  { value: 'y', label: 'Y', vector: [0, 1, 0] },
  { value: 'z', label: 'Z', vector: [0, 0, 1] },
];

/** Registry connection, kept in the browser: it is a deployment detail. */
const REGISTRY_STORAGE = 'twinkit.studio.registry.v1';
/**
 * A write credential is not a preference. Keeping it in `sessionStorage`
 * means it dies with the tab and is not copied into another tab or restored
 * after a restart; it is still readable by script on this origin, so the
 * threat model in the deployment guide remains mandatory.
 */
const REGISTRY_TOKEN_STORAGE = 'twinkit.studio.registry.token.v1';

interface RegistryConfig {
  url: string;
  token: string;
}

interface RegistryVersion {
  version: string;
  seq: number;
  publishedAt: string;
  note?: string;
  active: boolean;
}

/**
 * Where a registry lives when the operator has not picked one.
 *
 * A hosted Studio and its registry share an origin, so the default is the
 * sibling path of whatever page is being served — that also holds behind a path
 * prefix and behind an SSH tunnel, where the host is 127.0.0.1 but the registry
 * is on the far end of the tunnel. Only the Vite dev server gets the local
 * port, because there is no registry next to it.
 */
function defaultRegistryUrl(): string {
  const configured = import.meta.env.VITE_REGISTRY_URL;
  if (typeof configured === 'string' && configured.length > 0) return configured;
  if (import.meta.env.DEV) return 'http://127.0.0.1:8790';
  return new URL('api/registry', new URL('./', window.location.href)).href;
}

function readRegistryConfig(): RegistryConfig {
  try {
    const raw = localStorage.getItem(REGISTRY_STORAGE);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<RegistryConfig>;
      // Migrate the old shape: a token saved by an earlier build must not stay
      // in localStorage after this one opens.
      if (typeof parsed.token === 'string' && parsed.token.length > 0) {
        sessionStorage.setItem(REGISTRY_TOKEN_STORAGE, parsed.token);
        localStorage.setItem(REGISTRY_STORAGE, JSON.stringify({ url: parsed.url ?? '' }));
      }
      return {
        url: typeof parsed.url === 'string' ? parsed.url : '',
        token: sessionStorage.getItem(REGISTRY_TOKEN_STORAGE) ?? '',
      };
    }
  } catch {
    // A malformed entry must not stop the editor from opening.
  }
  return { url: defaultRegistryUrl(), token: '' };
}

function writeRegistryConfig(config: RegistryConfig): void {
  try {
    // URL is a preference and survives a reload; the credential is not.
    localStorage.setItem(REGISTRY_STORAGE, JSON.stringify({ url: config.url }));
    if (config.token) sessionStorage.setItem(REGISTRY_TOKEN_STORAGE, config.token);
    else sessionStorage.removeItem(REGISTRY_TOKEN_STORAGE);
  } catch {
    // Storage full: the connection still works for this session.
  }
}

/** A published id has to survive being typed and read, so the node id is cleaned. */
function moduleIdOf(nodeId: string): string {
  const clean = nodeId.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  if (!clean) return 'module';
  return /^[a-z]/.test(clean) ? clean : `m_${clean}`;
}

export function mountAssemblyWorkspace(root: HTMLElement, app: StudioApp): () => void {
  const { store } = app;
  /** Design-time joint angles. Deliberately not part of the draft: they must
   * never reach the published document. */
  const previews = new Map<string, number>();
  /** Last pivot that was not obviously wrong, so a bad edit can be undone in place. */
  const lastGoodPivots = new Map<string, Vec3>();
  let pivotPickArmed = false;
  /** Inline feedback for a pivot edit, instead of a toast in the corner. */
  let pivotStatus: { text: string; token: number } | undefined;
  let pivotStatusToken = 0;
  /** Live readout while the viewport handle is being dragged. */
  let pivotLive: ((point: Vec3) => void) | undefined;
  /** Whether the selected node's pivot is outside its part (drives the preview dock). */
  let pivotStray = false;
  let hasPreflightWarnings = false;

  function setPivotStatus(text: string): void {
    const token = ++pivotStatusToken;
    pivotStatus = { text, token };
    // A status is news about what just happened, not a permanent caption.
    setTimeout(() => {
      if (pivotStatus?.token === token) {
        pivotStatus = undefined;
        renderInspector();
      }
    }, 5000);
  }

  /**
   * Playback state.
   *
   * `elapsed` is the clock handed to the sampler; `time` is where that lands
   * inside the clip after looping, which is what the scrubber and the key
   * markers show. Keeping them apart is what lets ping-pong read correctly:
   * folding the clock back into [0, duration] would lose the return leg.
   */
  const motionUi = {
    elapsed: 0,
    time: 0,
    playing: false,
    frame: 0,
    /** Wall clock when play started (or was last re-anchored by a seek). */
    anchorStamp: 0,
    /** Clip seconds at that anchor. */
    anchorElapsed: 0,
    scrubbing: false,
    /** False until the first frame of a clip has been shown for this mount. */
    seeded: false,
  };

  /**
   * Live handles on the selected joint's preview slider.
   *
   * Playback moves the joint; the slider is the readout of that joint's value,
   * so it has to move with it. Rebuilding the inspector per frame would fight
   * a drag, so the loop writes into these two nodes instead.
   */
  let previewSlider: HTMLInputElement | undefined;
  let previewReadout: HTMLElement | undefined;
  /** The Joint section's own value readout, kept in step with the slider. */
  let jointReadout: { nodeId: string; element: HTMLElement } | undefined;

  /** Anchor pair chosen in the inspector, as `nodeId|anchorId`. Not saved. */
  const measureChoice = { a: '', b: '', visible: false };
  /**
   * Module id/version per node, kept across inspector re-renders. Publishing a
   * module only writes the library, but the re-render that follows must not
   * throw away what the operator typed.
   */
  const moduleDrafts = new Map<string, { partId: string; version: string }>();
  /** Last successful publish per node, so the form is not the only record of it. */
  const moduleStatus = new Map<string, string>();
  let moduleError: { nodeId: string; message: string } | undefined;
  let measureReadout: HTMLElement | undefined;
  /** The document the presentation state belongs to; switching resets it. */
  let lastActiveId = store.state.activeId;
  /** Scene-tree branches folded by the user. View state only: never saved.
   * Module-scoped so it survives navigation to the asset library and back. */
  const folded = treeView.folded;
  /** Node ids seen on the previous render; the delta reveals a fresh import. */
  let knownNodeIds = new Set(treeView.knownNodeIds);
  /** Node to focus once the tree is rebuilt after an import. */
  let pendingFocusId: string | undefined;

  let viewport: StudioViewport | undefined;
  let viewportError: string | undefined;
  const treeOutHint = el('div', { class: 'tree-out-hint', role: 'status', 'aria-live': 'polite' });
  treeOutHint.hidden = true;

  // A key for the two dots at the end of a row. Six pixels of colour is not a
  // word, and the tooltip only answers for the row under the pointer; the counts
  // make the line worth its height instead of pure chrome.
  const treeLegend = el('div', { class: 'tree-legend' });
  treeLegend.hidden = true;

  const treeBody = el('div', { class: 'tree-body' });
  const treeSearch = el('input', {
    class: 'input tree-search',
    type: 'search',
    placeholder: 'Filter by name or occurrence id…',
    'aria-label': 'Filter scene tree nodes by name or occurrence id',
    value: treeView.query,
  });
  const treeResultCount = el('span', { class: 'tree-result-count' });
  const treeSearchBar = el(
    'div',
    { class: 'tree-search-bar' },
    treeSearch,
    treeResultCount,
  );
  /**
   * Template upgrades as a strip under the search bar.
   *
   * The header only has room for icons; a text entry there was both cramped and
   * easy to miss. The strip carries two states: how many upgrades are waiting,
   * and — after a batch — a result that stays put instead of a toast that
   * vanishes before an operator can check which instances moved.
   */
  const upgradeBar = el('div', { class: 'upgrade-bar', role: 'status', 'aria-live': 'polite' });
  upgradeBar.hidden = true;
  const stage = el('div', { class: 'stage' });
  const overlay = el('div', { class: 'stage-toolbar' });
  const inspector = el('div', { class: 'inspector' });
  // The joint pose is the one control that must never scroll out of reach,
  // so it lives in a dock beside the scroll container, not inside it.
  const previewDock = el('div', { class: 'preview-dock' });

  // Section and explode live in a left rail: one icon per tool, its controls
  // hovering out beside it. Hover is how the controls are found; the click is
  // still what turns the tool on and off. The orientation cube is the only
  // view control: two tools and one diagram, instead of nine text buttons.
  // Both come from the shared viewport package, so the viewer wears the same.
  const rail = new ToolRail();
  const cube = new ViewCube({
    onView: (view) => viewport?.setView(view),
    onIso: () => viewport?.setView('iso'),
    onFit: () => viewport?.frameAll(true),
  });

  stage.append(rail.element, cube.element);

  // A blank viewport is a dead end; say what to do instead of showing a void.
  /**
   * Parts the operator has hidden, and the isolation they last asked for.
   *
   * Presentation, not document: nothing here is written to a definition, and a
   * reload starts with everything visible. An explicit toggle ends isolation,
   * the way it does in every outliner — otherwise the next eye click would mean
   * "hide" in a view where everything else is already hidden.
   */
  let hidden = new Set<string>();
  let isolated: string | undefined;

  /**
   * The rows the operator has picked, when there is more than one.
   *
   * `store.selectedId` stays the *active* row: it is what the inspector edits
   * and what the viewport outlines. The rest of the selection is view state,
   * like the hidden set — an assembly has forty identical bolts, and doing
   * anything to them one at a time is why nobody hides anything.
   */
  let selection = new Set<string>();
  /** Where a shift-click range starts. */
  let selectionAnchor: string | undefined;
  /** Row order of the last tree render, for shift-click ranges. */
  let rowOrder: string[] = [];

  const stageEmpty = el(
    'div',
    { class: 'stage-empty', hidden: true },
    el('strong', { text: 'This document is empty' }),
    el('p', { class: 'muted', text: 'Add a part from the asset library, then place it in the scene.' }),
    button('Browse assets', () => app.navigate('#/assets'), 'primary'),
  );
  stage.append(stageEmpty);

  // ---------------------------------------------------------- motion timeline
  // The timeline is a document-level control, so it sits with the viewport
  // rather than in the inspector: playing an action is about watching the
  // assembly, and the inspector is where one node's keys are edited.

  const motionPlay = el('button', { class: 'motion-btn motion-play', type: 'button' });
  const motionRewind = el('button', {
    class: 'motion-btn motion-rewind',
    type: 'button',
    title: 'Back to the start',
    'aria-label': 'Back to the start of the action sequence',
  });
  const motionAddKey = el('button', {
    class: 'btn btn-ghost motion-add',
    type: 'button',
    text: '+ Key',
  });
  const motionTime = el('span', { class: 'motion-time', text: '0.00 s' });
  const motionKeys = el('div', { class: 'motion-keys' });
  const motionScrub = el('input', {
    class: 'motion-scrub',
    type: 'range',
    min: '0',
    max: '4',
    step: '0.01',
    value: '0',
    'aria-label': 'Action sequence playhead',
  });
  const motionDuration = el('span', { class: 'motion-duration', text: '/ 4.00 s' });
  const motionLoop = selectInput(
    [
      { value: 'once', label: 'Once' },
      { value: 'loop', label: 'Loop' },
      { value: 'pingpong', label: 'Ping-pong' },
    ],
    'loop',
    (next) => runMotionEdit(() => store.setMotionSettings({ loop: next })),
  );
  motionLoop.title = 'What happens when the action reaches its end';
  const motionSummary = el('span', { class: 'motion-summary' });
  const motionBar = el(
    'div',
    { class: 'motion-bar', role: 'group', 'aria-label': 'Action sequence', hidden: true },
    motionRewind,
    motionPlay,
    motionTime,
    el('div', { class: 'motion-track' }, motionKeys, motionScrub),
    motionDuration,
    el('span', { class: 'motion-label', text: 'Mode' }),
    motionLoop,
    motionSummary,
    motionAddKey,
  );
  stage.append(motionBar);
  motionRewind.append(rewindIcon());

  motionPlay.addEventListener('click', () => {
    if (motionUi.playing) pauseMotion();
    else playMotion();
  });
  motionRewind.addEventListener('click', () => {
    pauseMotion();
    seekMotion(0, true);
  });
  motionAddKey.addEventListener('click', () => addKeyAtPlayhead());
  motionScrub.addEventListener('pointerdown', () => {
    motionUi.scrubbing = true;
    pauseMotion();
  });
  motionScrub.addEventListener('input', () => {
    // Dragging the playhead is a seek, not an edit: pose the scene without
    // rebuilding the inspector on every pixel.
    motionUi.scrubbing = true;
    seekMotion(Number(motionScrub.value), false);
  });
  motionScrub.addEventListener('change', () => {
    motionUi.scrubbing = false;
    seekMotion(Number(motionScrub.value), true);
  });

  // One primary way into the library: the header shortcut steps aside while
  // the empty viewport already offers it.
  const browseButton = button('Assets', () => app.navigate('#/assets'), 'ghost');
  browseButton.title = 'Browse the asset library';

  /** Bulk fold/unfold with a text label so the action is explicit, not a
   * bare chevron the user must decode against the per-node arrows. */
  const foldAllLabel = el('span', { class: 'fold-all-label', text: 'Collapse' });
  // Clearing is the one action that can undo an afternoon's work in a click, so
  // it says what it did when it did it, and the toast names the way back. It is
  // an icon: a third text button does not fit the 270 px header, and a
  // destructive verb in the title row invites the mis-click its neighbours do
  // not.
  const clearNodesButton = el(
    'button',
    {
      class: 'icon-btn tree-clear is-destructive',
      type: 'button',
      title: 'Remove every node in this document (Ctrl+Z restores them)',
      'aria-label': 'Remove every node in this document',
    },
    trashIcon(),
  );
  clearNodesButton.disabled = true;
  clearNodesButton.addEventListener('click', () => {
    const total = store.state.draft.nodes.length;
    if (total === 0) return;
    // One click away from an afternoon's layout: the count and the way back are
    // part of the question, not a toast that arrives after the damage.
    confirmPopover({
      anchor: clearNodesButton,
      title: 'Clear scene tree',
      // The document survives, and undo is the way back: both belong in the
      // question, because the next thing the operator asks is "can I get it".
      message: `Remove all ${total} ${total === 1 ? 'node' : 'nodes'} from "${store.state.draft.assemblyId}"? The document stays; Ctrl+Z restores the nodes.`,
      confirmLabel: 'Clear',
      onConfirm: () => {
        const removed = store.clearNodes();
        if (!removed) return;
        app.toast(`Cleared ${removed} ${removed === 1 ? 'node' : 'nodes'} — Ctrl+Z restores them`, 'info');
      },
    });
  });

  const foldAllButton = el(
    'button',
    {
      class: 'icon-btn tree-fold-all',
      type: 'button',
      title: 'Collapse all nodes in the scene tree',
      'aria-label': 'Collapse all nodes in the scene tree',
    },
    el('span', { class: 'fold-all-icon-slot' }),
    foldAllLabel,
  );

  /**
   * The last batch result, kept across renders so it does not vanish like a
   * toast. Tied to a document id: switching documents must not show a result
   * that belongs to another assembly.
   */
  let lastUpgrade: {
    count: number;
    documentId: string;
    nodeId?: string;
    instanceId?: string;
    fromVersion?: string;
    toVersion?: string;
    undone?: boolean;
  } | undefined;

  /** Unfold every ancestor of `nodeId` so a selection cannot land out of sight. */
  function expandedFromSelection(nodeId: string): void {
    const byId = new Map(store.state.draft.nodes.map((node) => [node.id, node]));
    let cursor = byId.get(nodeId);
    while (cursor?.parentId) {
      folded.delete(cursor.parentId);
      cursor = byId.get(cursor.parentId);
    }
  }

  function renderUpgradeBar(): void {
    if (lastUpgrade && lastUpgrade.documentId !== store.state.activeId) lastUpgrade = undefined;
    if (lastUpgrade) {
      // An icon, not a fourth word: the strip is ~200px wide, and "Dismiss"
      // pushed the primary action into a squeeze. The tooltip carries the word.
      const dismiss = button('×', () => { lastUpgrade = undefined; renderUpgradeBar(); }, 'ghost', 'Dismiss this result');
      dismiss.classList.add('btn-compact', 'upgrade-bar-dismiss');
      dismiss.setAttribute('aria-label', 'Dismiss upgrade result');
      if (lastUpgrade.undone) {
        // The rollback is reported on the same strip the upgrade was, so the
        // two outcomes share one channel instead of a strip and a toast.
        const back = lastUpgrade.fromVersion ? ` → back to ${lastUpgrade.fromVersion}` : '';
        const undone = lastUpgrade.instanceId
          ? `↶ Undid ${lastUpgrade.instanceId} upgrade${back}`
          : `↶ Undid ${lastUpgrade.count} ${lastUpgrade.count === 1 ? 'upgrade' : 'upgrades'}${back}`;
        // The next available upgrade must stay reachable from this strip, or
        // undoing looks like it also removed the remaining entry point.
        const stillLeft = upgradableTargets(store.state.draft, store.parts).length;
        const reviewAfterUndo = stillLeft > 0
          ? button(`Review remaining ${stillLeft}`, openBatchUpgrade, 'primary')
          : undefined;
        reviewAfterUndo?.classList.add('btn-compact', 'upgrade-bar-more');
        upgradeBar.className = 'upgrade-bar is-undone';
        upgradeBar.hidden = false;
        upgradeBar.replaceChildren(
          el('span', {
            class: 'upgrade-bar-text',
            title: stillLeft > 0 ? `${undone} · ${stillLeft} ${stillLeft === 1 ? 'upgrade' : 'upgrades'} available` : undone,
            text: undone,
          }),
          el('div', { class: 'upgrade-bar-actions' }, ...(reviewAfterUndo ? [reviewAfterUndo] : []), dismiss),
        );
        return;
      }
      const upgradedNode = lastUpgrade.nodeId;
      // "Undo upgrade", not "Undo": the toolbar has its own global Undo, and two
      // identical labels on one screen read as the same action.
      const undo = button('Undo upgrade', () => {
        const label = store.undo();
        // Undo restores the selection from before the edit; bring it back to
        // the instance whose version just reverted, or the Part template
        // readout — the only place to check the rollback — disappears.
        if (upgradedNode && store.state.draft.nodes.some((node) => node.id === upgradedNode)) {
          store.select(upgradedNode);
        }
        // Report the rollback on the same durable strip, not a toast that is
        // gone before the operator can read which instance reverted.
        if (lastUpgrade) lastUpgrade = { ...lastUpgrade, undone: true };
        renderUpgradeBar();
        if (!label) lastUpgrade = undefined;
      }, 'primary');
      undo.classList.add('btn-compact', 'upgrade-bar-undo');
      const stillAvailable = upgradableTargets(store.state.draft, store.parts).length;
      // Primary for the next useful step, quiet for the two closing actions:
      // three equally weighted buttons in a 200px strip invite a misclick on
      // Dismiss, which throws away the undo receipt.
      const reviewMore = stillAvailable > 0
        ? button(`Review remaining ${stillAvailable}`, openBatchUpgrade, 'ghost')
        : undefined;
      reviewMore?.classList.add('btn-compact', 'upgrade-bar-more');
      upgradeBar.className = 'upgrade-bar is-done';
      upgradeBar.hidden = false;
      // Say how many remain in the same line: a count that drops from 2 to 1
      // without explanation reads as a lost upgrade, not a completed one.
      const remainingText = stillAvailable > 0
        ? ` · ${stillAvailable} ${stillAvailable === 1 ? 'upgrade' : 'upgrades'} left`
        : ' · all up to date';
      // Name the instance and the version it moved to: "Upgraded 1 instance"
      // leaves the operator to guess which row moved and where it landed.
      const named = lastUpgrade.count === 1 && lastUpgrade.instanceId ? lastUpgrade.instanceId : undefined;
      const target = lastUpgrade.count === 1 && lastUpgrade.toVersion ? ` → ${lastUpgrade.toVersion}` : '';
      const doneLabel = `✓ Upgraded ${named ?? `${lastUpgrade.count} ${lastUpgrade.count === 1 ? 'instance' : 'instances'}`}${target}${remainingText}`;
      upgradeBar.replaceChildren(
        el('span', { class: 'upgrade-bar-text', title: doneLabel, text: doneLabel }),
        el('div', { class: 'upgrade-bar-actions' }, ...(reviewMore ? [reviewMore] : []), undo, dismiss),
      );
      return;
    }
    const available = upgradableTargets(store.state.draft, store.parts);
    if (available.length === 0) {
      upgradeBar.hidden = true;
      upgradeBar.replaceChildren();
      return;
    }
    const review = button(`Review ${available.length} ${available.length === 1 ? 'upgrade' : 'upgrades'}`, openBatchUpgrade, 'primary');
    review.classList.add('upgrade-bar-review');
    // Short label: the longer "template upgrades are available" truncated at
    // the default panel width, and a clipped sentence reads as a broken strip.
    // When every target lands on the same version, name it; a mixed set keeps
    // just the count and carries the detail in the tooltip.
    const targetVersions = new Set(available.map((target) => target.toVersion));
    const commonVersion = targetVersions.size === 1 ? [...targetVersions][0] : undefined;
    const availableLabel = `${available.length} ${available.length === 1 ? 'upgrade' : 'upgrades'} available`
      + (commonVersion ? ` · to ${commonVersion}` : '');
    upgradeBar.className = 'upgrade-bar is-available';
    upgradeBar.hidden = false;
    upgradeBar.replaceChildren(
      el('span', { class: 'upgrade-bar-text', title: availableLabel, text: availableLabel }),
      el('div', { class: 'upgrade-bar-actions' }, review),
    );
  }

  function openBatchUpgrade(): void {
    const targets = upgradableTargets(store.state.draft, store.parts);
    if (targets.length === 0) return;
    showBatchUpgradeDialog(targets, (chosen) => {
      const beforeVersion = bindingOf(store.state.draft, chosen[0]!.instanceId)?.template.version;
      store.upgradeParts(chosen);
      // Select the first upgraded instance so the inspector's Part template
      // section shows the new version: the result has to be checkable where
      // the operator looks, not only in a toast.
      const first = bindingOf(store.state.draft, chosen[0]!.instanceId);
      if (first?.nodeIds[0]) {
        expandedFromSelection(first.nodeIds[0]);
        store.select(first.nodeIds[0]);
      }
      lastUpgrade = {
        count: chosen.length,
        documentId: store.state.activeId,
        instanceId: chosen[0]!.instanceId,
        ...(beforeVersion ? { fromVersion: beforeVersion } : {}),
        toVersion: chosen[0]!.toVersion,
        ...(first?.nodeIds[0] ? { nodeId: first.nodeIds[0] } : {}),
      };
      // No toast here: the strip already states the result and stays put. Two
      // channels saying the same thing briefly made the durable one look like a
      // second, unrelated notice.
      renderUpgradeBar();
    });
  }

  /**
   * Collapse/expand for the tree column. The rail is a grid child of
   * `.view-workspace`; the toggle lives in the panel header so the control is
   * where the operator's eye already is. Collapsing writes a class on the
   * workspace and hides the panel; the resizer's width is untouched, so
   * expanding restores exactly the width the operator chose.
   */
  const treeCollapsed = readCollapsed(COLLAPSE_KEY.tree);
  const treeCollapseButton = el(
    'button',
    {
      class: 'icon-btn tree-collapse',
      type: 'button',
      title: 'Collapse the scene tree',
      'aria-label': 'Collapse the scene tree',
      'aria-expanded': 'true',
      'aria-controls': 'scene-tree-panel',
    },
    collapseIcon(false),
  );

  const treePanel = el(
    'aside',
    { class: 'panel panel-tree', id: 'scene-tree-panel' },
    el(
      'header',
      { class: 'panel-head' },
      el('h2', { text: 'Scene tree' }),
      // Destructive last: away from the title, where the eye lands first.
      el('div', { class: 'panel-head-actions' }, foldAllButton, browseButton, clearNodesButton, treeCollapseButton),
    ),
    treeSearchBar,
    upgradeBar,
    treeBody,
    treeLegend,
    // A footer, not a strip stuck inside the scroller: pinned to the bottom
    // of the panel it never covers the row it is talking about.
    treeOutHint,
  );

  const workspace = el(
    'div',
    { class: 'view view-workspace' },
    treePanel,
    el('section', { class: 'panel panel-stage' }, stage, overlay),
    el('aside', { class: 'panel panel-inspector' }, inspector, previewDock),
  );

  const treeRail = panelCollapseRail('Scene tree', COLLAPSE_KEY.tree, (collapsed) => {
    writeCollapsed(COLLAPSE_KEY.tree, collapsed);
    applyTreeCollapsed(collapsed);
  });
  // The rail takes the tree's grid column; the panel and the rail share it.
  workspace.insertBefore(treeRail, workspace.firstChild);

  function applyTreeCollapsed(collapsed: boolean): void {
    workspace.classList.toggle('tree-collapsed', collapsed);
    treePanel.hidden = collapsed;
    treeRail.hidden = !collapsed;
    treeCollapseButton.replaceChildren(collapseIcon(collapsed));
    treeCollapseButton.title = collapsed ? 'Expand the scene tree' : 'Collapse the scene tree';
    treeCollapseButton.setAttribute('aria-label', treeCollapseButton.title);
    treeCollapseButton.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    // No manual redraw: luma.gl observes the canvas host and resizes the
    // drawing buffer itself, the same path the splitter's drag uses.
  }

  treeCollapseButton.addEventListener('click', () => {
    const collapsed = !treePanel.hidden;
    writeCollapsed(COLLAPSE_KEY.tree, collapsed);
    applyTreeCollapsed(collapsed);
  });

  // Apply the persisted state before the first paint: a tree the operator
  // collapsed last session must not flash open and then shut.
  if (treeCollapsed) applyTreeCollapsed(true);

  // The tree, the viewport and the inspector share one row; the first column is
  // the one with rows in it, so it is the one that has to be resizable.
  workspace.append(
    columnResizer({
      container: workspace,
      cssVar: '--tree-w',
      storageKey: 'twinkit.studio.treeWidth.v1',
      // 360, not 320: at the old default a depth-3 row had ~27px left for the
      // name once indent, icons and the occurrence badge took theirs, so every
      // nested part read as "valve_…". The viewport keeps its 380px floor.
      fallback: 360,
      // 300 is the width at which the panel still has its own name: narrower,
      // the header title was the first thing to go ("SCENE TR…") while the two
      // buttons beside it kept their full labels, which reads as a broken
      // layout rather than a narrow panel. It is also the width below which the
      // bin used to be pushed past the edge and clipped out of existence.
      min: 300,
      // Everything the divider is not allowed to squeeze: the inspector plus the
      // two 1 px seams of `.view-workspace`. Measured, not assumed — the
      // inspector narrows with the window.
      reserve: () => (inspector.getBoundingClientRect().width || 348) + 2,
      minViewport: 380,
      label: 'Resize the scene tree',
    }),
  );
  root.append(workspace);

  // ---------------------------------------------------------------- viewport

  void app
    .ensureViewport(stage)
    .then((created) => {
      viewport = created;
      created.onCameraChange = (camera) => cube.update(camera.yaw, camera.pitch);
      // A click on a part selects it in the document; the viewport only reports
      // the hit, it does not own the selection.
      created.onSelect = (nodeId) => store.select(nodeId);
      created.onPivotMove = (point) => {
        const local = pivotWorldToLocal(point);
        if (local) pivotLive?.(local);
      };
      created.onPivotMoveEnd = (point) => commitPivotWorld(point, 'Pivot moved to');
      created.onNodePlaceMove = (nodeId, delta) => previewNodePlacement(nodeId, delta);
      created.onNodePlaceEnd = (nodeId, delta) => {
        const moved = commitNodePlacement(nodeId, delta);
        created.armNodePlacement(false);
        renderInspector();
        if (moved) app.toast(`Moved ${nodeId}`);
      };
      created.onNodePlaceCancel = () => applyScene();
      created.onPivotPick = (point) => {
        pivotPickArmed = false;
        created.armPivotPick(false);
        commitPivotWorld(point, 'Pivot picked at');
        renderInspector();
      };
      created.onPivotRecover = () => {
        const node = store.state.draft.nodes.find((item) => item.id === store.state.selectedId);
        const good = node ? lastGoodPivots.get(node.id) : undefined;
        if (!node || !good) return;
        // Pointing the camera at the part cannot bring it back: the bad pivot
        // is what flung it. Restore the last valid centre first, then frame it.
        setPivotStatus('Pivot restored to the last valid centre');
        store.setConstraint(node.id, { pivot: [...good] as Vec3 });
        const world = worldPose(store.state.draft, node.id);
        const offset = rotateVectorByQuaternion(world.rotation, good);
        viewport?.focusPoint([
          world.position[0] + offset[0],
          world.position[1] + offset[1],
          world.position[2] + offset[2],
        ], 0.55);
        renderInspector();
      };
      created.onPressureChange = () => rail.render();
      created.onPressureAdjust = () => rail.openPressurePanel();
      rail.follow(created);
      applyScene();
      created.frameAll();
      // The first template is built before the scene exists; refresh it now
      // so the sample box is derived from real bounds, not the empty fallback.
      rail.refreshPressureTemplate();
      renderOverlay();
      rail.render();
      cube.update(created.cameraState.yaw, created.cameraState.pitch);
    })
    .catch((error: Error) => {
      viewportError = error.message;
      renderOverlay();
    });


  /**
   * Project the selected revolute joint's stem, axis and swept angle onto the
   * viewport overlay. Runs on every structural edit and on every playback /
   * scrub frame: the guide must report the pose the scene is actually in, not
   * the last slider edit.
   */
  function syncPivotGuide(): void {
    const selected = store.state.draft.nodes.find((node) => node.id === store.state.selectedId);
    if (!selected || !selected.pivot || selected.constraint !== 'revolute') {
      viewport?.setPivotMarker(undefined);
      return;
    }
    const centre = focusPointOf(selected);
    const world = worldPose(store.state.draft, selected.id);
    const rotated = rotateVectorByQuaternion(world.rotation, selected.axis);
    const axis: Vec3 = [rotated[0] ?? 0, rotated[1] ?? 0, rotated[2] ?? 0];
    const value = previews.get(selected.id) ?? 0;
    const box = viewport?.worldBox(selected.id);
    // The protractor rides at the part's own reach: for a lever that is about
    // the grip radius, which a bounding-box diagonal measures well. A fixed
    // 0.35 m arm dwarfed small valves and vanished on large parts.
    const arm = box
      ? Math.max(0.02, 0.9 * Math.hypot(box.max[0] - box.min[0], box.max[1] - box.min[1], box.max[2] - box.min[2]))
      : 0.35;
    // The 0 degree ray points from the joint at the part's mass: the centre of
    // the node it turns. Keeping it tied to the part (instead of an arbitrary
    // perpendicular basis vector) is what makes the drawn wedge sit on the
    // handle's own sweep — a fixed basis put it a quarter turn away.
    let ref: Vec3 | undefined;
    if (box) {
      const partCentre: Vec3 = [
        (box.min[0] + box.max[0]) / 2, (box.min[1] + box.max[1]) / 2, (box.min[2] + box.max[2]) / 2,
      ];
      let reach: Vec3 = [partCentre[0] - centre[0], partCentre[1] - centre[1], partCentre[2] - centre[2]];
      const along = reach[0] * axis[0] + reach[1] * axis[1] + reach[2] * axis[2];
      reach = [reach[0] - axis[0] * along, reach[1] - axis[1] * along, reach[2] - axis[2] * along];
      const length = Math.hypot(...reach);
      if (length > 1e-4) {
        // The box is the posited part; turn its reach back by the current value
        // so the ray is the same 0 degree direction at every angle.
        const back = rotateVectorByQuaternion(axisAngleToQuaternion(axis, -value), [
          reach[0] / length, reach[1] / length, reach[2] / length,
        ]);
        ref = [back[0], back[1], back[2]];
      }
    }
    if (!ref) {
      // Symmetric part (a wheel): its box centre sits on the axis. Fall back to
      // a perpendicular basis vector.
      const reference: Vec3 = Math.abs(axis[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
      const refBasis: Vec3 = [
        (axis[1] ?? 0) * reference[2] - (axis[2] ?? 0) * reference[1],
        (axis[2] ?? 0) * reference[0] - (axis[0] ?? 0) * reference[2],
        (axis[0] ?? 0) * reference[1] - (axis[1] ?? 0) * reference[0],
      ];
      const length = Math.hypot(...refBasis) || 1;
      ref = [refBasis[0] / length, refBasis[1] / length, refBasis[2] / length];
    }
    const from: Vec3 = [
      centre[0] + ref[0] * arm, centre[1] + ref[1] * arm, centre[2] + ref[2] * arm,
    ];
    const spun = rotateVectorByQuaternion(axisAngleToQuaternion(axis, value), ref);
    const to: Vec3 = [
      centre[0] + spun[0] * arm, centre[1] + spun[1] * arm, centre[2] + spun[2] * arm,
    ];
    viewport?.setPivotMarker(centre, { axis, from, to, degrees: value });
  }

  function applyScene(): void {
    viewport?.setScene(store.state.draft.nodes, Object.fromEntries(previews));
    // Every rebuild recreates the geometry the shell borrows, so the selection
    // is re-applied rather than assumed to survive.
    viewport?.setSelection(store.state.selectedId);
    syncPivotGuide();
    // Anchors live on the draft, so the measurement follows an edit like any
    // other view of it.
    refreshMeasure();
  }

  // ------------------------------------------------------------- motion clock

  /** An edit that can be refused by the model; say why instead of failing mute. */
  function runMotionEdit(edit: () => void): void {
    try {
      edit();
    } catch (error) {
      app.toast((error as Error).message, 'error');
    }
  }

  function playbackIcon(playing: boolean): SVGElement {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    // Pause is two bars, play is a triangle: the shape alone says what the
    // button will do next, which a label at this width cannot.
    path.setAttribute('d', playing ? 'M4.6 3h2.2v10H4.6zM9.2 3h2.2v10H9.2z' : 'M5.2 3.1 12.6 8 5.2 12.9z');
    path.setAttribute('fill', 'currentColor');
    svg.append(path);
    return svg;
  }

  /** Bar plus a left-pointing triangle: "back to the start", not "previous frame". */
  function rewindIcon(): SVGElement {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M4.2 3.2h1.9v9.6H4.2zM12.8 3.4 7.1 8l5.7 4.6z');
    path.setAttribute('fill', 'currentColor');
    svg.append(path);
    return svg;
  }

  function formatJointValue(nodeId: string, value: number): string {
    const node = store.state.draft.nodes.find((item) => item.id === nodeId);
    return formatPreviewValue(node, value);
  }

  /** One unit rule for every readout: millimetres for travel, degrees for rotation. */
  function formatPreviewValue(node: DraftNode | undefined, value: number): string {
    // Metres, not millimetres: the Travel field right above is in metres, and a
    // joint that reports a different unit from the one it is set in invites a
    // factor-of-1000 misread.
    return node?.constraint === 'prismatic' ? `${value.toFixed(3)} m` : `${value.toFixed(1)}°`;
  }

  /**
   * Key the selected joint at the playhead, with the pose the Preview slider
   * shows. This is the primary way in: it lives on the timeline, where the
   * playhead is, so adding a key never requires scrolling the inspector.
   */
  function currentJointValue(node: DraftNode): number {
    const [min, max] = node.limits ?? (node.constraint === 'prismatic' ? [0, 0.1] : [0, 90]);
    return clampKeyValue(node, Math.min(max, Math.max(min, previews.get(node.id) ?? min)));
  }

  function addKeyAtPlayhead(): void {
    const node = store.selected;
    const clip = motionOf(store.state.draft);
    if (!clip || !node || node.constraint === 'fixed') return;
    runMotionEdit(() => store.addMotionKey(node.id, motionUi.time, currentJointValue(node)));
  }

  /** Write sampled joint values into the preview map and the scene. */
  function applyMotionValues(values: Record<string, number>): void {
    for (const [nodeId, value] of Object.entries(values)) previews.set(nodeId, value);
    viewport?.setPoses(values);
  }

  function updateMotionClock(): void {
    motionTime.textContent = `${motionUi.time.toFixed(2)} s`;
    motionScrub.value = String(motionUi.time);
    const cursor = motionKeys.querySelector<HTMLElement>('.motion-cursor');
    const clipDuration = motionOf(store.state.draft)?.duration ?? 0;
    if (cursor && clipDuration > 0) cursor.style.setProperty('--pos', String(motionUi.time / clipDuration));
    // Keep the inspector's readout on the same value the scene is posed at.
    const selected = store.state.selectedId;
    const value = selected ? previews.get(selected) : undefined;
    if (selected && value !== undefined) {
      const node = store.state.draft.nodes.find((item) => item.id === selected);
      if (previewSlider) previewSlider.value = String(value);
      if (previewReadout) previewReadout.textContent = formatPreviewValue(node, value);
      if (jointReadout?.nodeId === selected) {
        jointReadout.element.textContent = formatPreviewValue(node, value);
      }
    }
    // The sweep arc and its degrees badge follow playback and scrubbing too,
    // not just slider edits.
    syncPivotGuide();
  }

  /** Rebuild the timeline strip. Cheap, and only runs on an edit, not per frame. */
  function renderMotionBar(): void {
    const clip = motionOf(store.state.draft);
    const empty = store.state.draft.nodes.length === 0;
    const visible = Boolean(clip) && !empty;
    motionBar.hidden = !visible;
    // The strip owns the bottom edge; the orientation cube steps up while it
    // is there instead of hiding behind it.
    stage.classList.toggle('has-motion', visible);
    if (!clip) return;

    const keyCount = clip.tracks.reduce((sum, track) => sum + track.keys.length, 0);
    const label = motionUi.playing ? 'Pause action sequence' : 'Play action sequence';
    motionPlay.setAttribute('aria-label', label);
    motionPlay.title = keyCount === 0 ? 'Add a keyframe to the selected part first' : label;
    motionPlay.disabled = keyCount === 0;
    clear(motionPlay);
    motionPlay.append(playbackIcon(motionUi.playing));
    motionPlay.dataset.playing = String(motionUi.playing);
    // A quiet frame around the whole strip reads as "the document is running",
    // which one icon on one button cannot say on its own.
    motionBar.dataset.playing = String(motionUi.playing);

    motionScrub.max = String(clip.duration);
    motionScrub.value = String(motionUi.time);
    motionDuration.textContent = `/ ${clip.duration.toFixed(2)} s`;
    motionLoop.value = clip.loop ?? 'once';
    // Two glyphs per count, with the full wording in the tooltip: the strip is
    // already carrying six controls and the point is the rhythm, not the tally.
    motionSummary.textContent = keyCount === 0 ? '' : `${clip.tracks.length}t · ${keyCount}k`;
    motionSummary.title = `${clip.tracks.length} track${clip.tracks.length === 1 ? '' : 's'}, ${keyCount} keyframe${keyCount === 1 ? '' : 's'}`;

    syncAddKeyButton();

    // One marker per key, so the strip shows the rhythm of the whole clip;
    // the selected part's own keys are the ones that stand out.
    clear(motionKeys);
    const selected = store.state.selectedId;
    for (const track of clip.tracks) {
      // One lane per track: ten keys on two joints no longer collapse into a
      // single unreadable row, and the selected part's lane is visually tied
      // to the keys in the inspector.
      const lane = el('div', {
        class: 'motion-lane',
        'data-node': track.nodeId,
        'data-active': track.nodeId === selected ? 'true' : 'false',
        title: track.nodeId,
      });
      for (const key of track.keys) {
        const dot = el('button', {
          class: 'motion-key',
          type: 'button',
          title: `${track.nodeId} · ${key.time.toFixed(2)} s · ${formatJointValue(track.nodeId, key.value)} — double-click to delete`,
          'data-active': track.nodeId === selected ? 'true' : 'false',
          'aria-label': `Key on ${track.nodeId} at ${key.time.toFixed(2)} seconds`,
        });
        dot.style.setProperty('--pos', String(key.time / clip.duration));
        dot.addEventListener('click', () => {
          pauseMotion();
          store.select(track.nodeId);
          seekMotion(key.time, true);
        });
        // Jumping to a key is the common gesture; deleting one has to be
        // possible without scrolling to a list, so it gets the second click.
        dot.addEventListener('dblclick', (event) => {
          event.preventDefault();
          runMotionEdit(() => store.removeMotionKey(track.nodeId, key.time));
        });
        lane.append(dot);
      }
      motionKeys.append(lane);
    }
    const cursor = el('div', { class: 'motion-cursor' });
    cursor.style.setProperty('--pos', String(clip.duration > 0 ? motionUi.time / clip.duration : 0));
    motionKeys.append(cursor);
    if (keyCount === 0) {
      motionKeys.append(
        el('span', { class: 'motion-empty', text: 'No keyframes — set the pose in Preview, then add a key' }),
      );
    }
    updateMotionClock();
  }

  /** The timeline's key button names the instant it will write to. */
  function syncAddKeyButton(): void {
    const node = store.selected;
    // Keying while the clip runs would write to an instant that is already
    // moving, so the button steps aside until playback pauses.
    const canKey =
      !motionUi.playing && Boolean(motionOf(store.state.draft)) && Boolean(node) && node?.constraint !== 'fixed';
    motionAddKey.disabled = !canKey;
    if (motionUi.playing) {
      motionAddKey.textContent = '+ Key';
      motionAddKey.title = 'Pause playback to add a keyframe';
      return;
    }
    motionAddKey.title = canKey
      ? `Key ${node?.id} at ${motionUi.time.toFixed(2)} s with the Preview value`
      : node
        ? `${node.id} has no joint; set a joint type first`
        : 'Select a joint in the scene tree first';
    motionAddKey.textContent = canKey ? `+ Key at ${motionUi.time.toFixed(2)} s` : '+ Key';
  }

  /** Move the playhead and pose the scene there. */
  function seekMotion(seconds: number, syncInspector: boolean): void {
    const clip = motionOf(store.state.draft);
    if (!clip) return;
    motionUi.elapsed = Math.max(0, Math.min(seconds, clip.duration));
    if (motionUi.playing) {
      // Dragging the playhead mid-playback moves the anchor with it.
      motionUi.anchorElapsed = motionUi.elapsed;
      motionUi.anchorStamp = performance.now();
    }
    const frame = sampleMotionClip(clip, motionUi.elapsed);
    motionUi.time = frame.time;
    applyMotionValues(frame.values);
    updateMotionClock();
    syncAddKeyButton();
    if (syncInspector) renderInspector();
  }

  function playMotion(): void {
    const clip = motionOf(store.state.draft);
    if (!clip || clip.tracks.length === 0) return;
    // A one-shot clip that already ran out restarts instead of sitting still.
    if ((clip.loop ?? 'once') === 'once' && motionUi.elapsed >= clip.duration - 1e-3) {
      motionUi.elapsed = 0;
    }
    motionUi.playing = true;
    motionUi.anchorElapsed = motionUi.elapsed;
    motionUi.anchorStamp = performance.now();
    renderMotionBar();
    syncAddKeyButton();
    // One rebuild, not one per frame: the inspector's own add-key control has
    // to switch to its disabled wording for the duration of the playback.
    renderInspector();
    motionUi.frame = requestAnimationFrame(tickMotion);
  }

  function tickMotion(stamp: number): void {
    const clip = motionOf(store.state.draft);
    if (!clip || !motionUi.playing) {
      motionUi.playing = false;
      motionUi.frame = 0;
      renderMotionBar();
      return;
    }
    // The clip runs on the wall clock from the moment play started, so a slow
    // frame rate — software rendering, screen capture, a busy machine — never
    // stretches a 4 s sequence into 8 s: each frame renders wherever the clip
    // is at that instant. (Summing per-frame deltas with a clamp was the bug:
    // every long frame silently lost the time it was capped away.)
    motionUi.elapsed = motionUi.anchorElapsed + Math.max(0, (stamp - motionUi.anchorStamp) / 1000);

    const frame = sampleMotionClip(clip, motionUi.elapsed);
    motionUi.time = frame.time;
    applyMotionValues(frame.values);
    updateMotionClock();

    if (frame.finished) {
      motionUi.playing = false;
      motionUi.frame = 0;
      renderMotionBar();
      syncAddKeyButton();
      // The sliders settle on the final pose, so the next edit continues from
      // what the operator can see.
      renderInspector();
      return;
    }
    motionUi.frame = requestAnimationFrame(tickMotion);
  }

  function pauseMotion(): void {
    if (motionUi.frame !== 0) cancelAnimationFrame(motionUi.frame);
    motionUi.frame = 0;
    if (!motionUi.playing) return;
    motionUi.playing = false;
    renderMotionBar();
    syncAddKeyButton();
    renderInspector();
  }

  /**
   * Drop the poses a clip imposed, so the parts return to where the designer
   * placed them. Called before the clip itself is deleted: once it is gone,
   * the track list that says which nodes to release is gone with it.
   */
  function releaseMotionPose(): void {
    const clip = motionOf(store.state.draft);
    if (!clip) return;
    for (const track of clip.tracks) previews.delete(track.nodeId);
  }

  // ------------------------------------------------------------- measurement

  function anchorOptions(): { value: string; label: string }[] {
    const { draft, catalog } = store.state;
    const manifests = catalog.map((entry) => entry.manifest);
    const options: { value: string; label: string }[] = [];
    for (const node of draft.nodes) {
      for (const anchor of anchorsOf(draft, manifests, node.id)) {
        options.push({
          value: `${node.id}|${anchor.id}`,
          label: `${node.id} · ${anchor.name ?? anchor.id}${anchor.derived ? ' ≈' : ''}`,
        });
      }
    }
    return options;
  }

  function parseAnchor(value: string): { nodeId: string; anchorId: string } | undefined {
    const index = value.indexOf('|');
    if (index <= 0 || index === value.length - 1) return undefined;
    return { nodeId: value.slice(0, index), anchorId: value.slice(index + 1) };
  }

  /** Drop choices whose node or anchor disappeared with an edit. */
  function normalizeMeasure(): void {
    const options = anchorOptions();
    const values = options.map((option) => option.value);
    if (!values.includes(measureChoice.a)) measureChoice.a = values[0] ?? '';
    if (!values.includes(measureChoice.b)) {
      measureChoice.b = values.find((value) => value !== measureChoice.a) ?? values[0] ?? '';
    }
  }

  function formatDistance(metres: number): string {
    return `${metres.toFixed(3)} m`;
  }

  /**
   * Recompute the chosen span and hand the two world points to the viewport.
   * A measurement is never stored in the draft: it describes the model, it is
   * not part of it.
   */
  function refreshMeasure(): void {
    normalizeMeasure();
    const a = parseAnchor(measureChoice.a);
    const b = parseAnchor(measureChoice.b);

    let result: ReturnType<typeof measureAnchors> | undefined;
    if (a && b) {
      try {
        result = measureAnchors(store.state.draft, store.state.catalog.map((entry) => entry.manifest), a, b);
      } catch {
        // The picker offered the pair, so a failure here means the draft moved
        // under it; the next render normalises the choice.
        result = undefined;
      }
    }

    if (!result) {
      viewport?.setMeasure(undefined);
      if (measureReadout) {
        clear(measureReadout);
        measureReadout.textContent = 'No anchor pair to measure.';
      }
      return;
    }

    const label = formatDistance(result.distance);
    if (measureReadout) {
      clear(measureReadout);
      measureReadout.append(
        el('strong', { class: 'measure-value', text: label }),
        el('span', {
          class: 'measure-delta',
          text: `Δ ${result.delta.map((value) => value.toFixed(3)).join(', ')} m`,
        }),
      );
    }
    // The readout stays visible; the line is optional and can clutter the
    // viewport while assembling.
    viewport?.setMeasure(
      measureChoice.visible ? { from: result.from, to: result.to, label } : undefined,
    );
  }

  function measureSection(): HTMLElement {
    const options = anchorOptions();
    if (options.length < 2) {
      return section(
        'Measure',
        el('p', {
          class: 'muted note',
          text:
            options.length === 0
              ? 'These parts carry no anchors. The STEP pipeline authors them; derived face anchors are the fallback.'
              : 'Only one anchor in the assembly — measuring needs two.',
        }),
      );
    }

    const aSelect = selectInput(options, measureChoice.a, (next) => {
      measureChoice.a = next;
      refreshMeasure();
    });
    const bSelect = selectInput(options, measureChoice.b, (next) => {
      measureChoice.b = next;
      refreshMeasure();
    });

    const showLine = el('input', { class: 'measure-toggle', type: 'checkbox' });
    showLine.checked = measureChoice.visible;
    showLine.addEventListener('change', () => {
      measureChoice.visible = showLine.checked;
      refreshMeasure();
    });

    measureReadout = el('div', { class: 'measure-readout' });
    return section(
      'Measure',
      el('p', {
        class: 'muted note',
        text: 'Anchor-to-anchor distance through the parent chain — not a scale bar. Nothing is written to the document.',
      }),
      field('From', aSelect),
      field('To', bSelect),
      field('Show line', showLine),
      measureReadout,
      el('p', {
        class: 'muted note',
        text: '≈ marks an anchor derived from the part’s bounds rather than authored in CAD. Both anchors may sit on one part.',
      }),
    );
  }

  // ------------------------------------------------------------------- tree

  /** 叠层矩形表示批量操作，加号表示展开动作，减号表示折叠动作。 */
  function foldAllIcon(folded: boolean): SVGElement {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('class', 'fold-all-icon');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.6');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    const layer = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    layer.setAttribute('d', 'M4.5 1.5 H13 A1.5 1.5 0 0 1 14.5 3 V11.5');
    const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    rect.setAttribute('x', '1.5');
    rect.setAttribute('y', '4.5');
    rect.setAttribute('width', '10');
    rect.setAttribute('height', '10');
    rect.setAttribute('rx', '1.5');
    const action = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    action.setAttribute('d', folded ? 'M4.5 9.5 H8.5 M6.5 7.5 V11.5' : 'M4.5 9.5 H8.5');
    svg.append(layer, rect, action);
    return svg;
  }

  /** Every node that can be folded — the set "collapse all" acts on. */
  function branchIds(): string[] {
    const withChildren = new Set<string>();
    for (const node of store.state.draft.nodes) {
      if (node.parentId) withChildren.add(node.parentId);
    }
    return [...withChildren];
  }

  /** Root branches. Folding every root hides the whole tree, so the bulk
   * button should already offer "expand" at that point. */
  function rootBranchIds(): string[] {
    const ids = new Set(store.state.draft.nodes.map((node) => node.id));
    return branchIds().filter((id) => {
      const node = store.state.draft.nodes.find((n) => n.id === id);
      return !node?.parentId || !ids.has(node.parentId);
    });
  }

  function allFolded(): boolean {
    const roots = rootBranchIds();
    return roots.length > 0 && roots.every((id) => folded.has(id));
  }

  function syncFoldAllButton(): void {
    const collapsed = allFolded();
    const label = collapsed ? 'Expand' : 'Collapse';
    const title = `${label} all nodes in the scene tree`;
    foldAllButton.title = title;
    foldAllButton.setAttribute('aria-label', title);
    foldAllButton.disabled = branchIds().length === 0;
    foldAllLabel.textContent = label;
    const slot = foldAllButton.querySelector('.fold-all-icon-slot');
    if (slot) {
      clear(slot as HTMLElement);
      (slot as HTMLElement).append(foldAllIcon(collapsed));
    }
  }

  foldAllButton.addEventListener('click', () => {
    if (allFolded()) {
      folded.clear();
    } else {
      for (const id of branchIds()) folded.add(id);
    }
    renderTree();
    syncFoldAllButton();
  });

  /**
   * Apply a query change.
   *
   * Searching is navigation, not editing: typing must never move the selection,
   * because the selection is what `Apply`, `Remove node` and `Add this joint`
   * act on. The filter narrows the tree and highlights the matched text; the
   * operator clicks the row they actually mean.
   *
   * Clearing the filter reveals the current selection again, expanding its
   * ancestors: the located part is where the user left it, not wherever the
   * scroll happens to be.
   */
  function applyQuery(next: string): void {
    const wasFiltering = treeView.query.trim() !== '';
    treeView.query = next;
    treeSearch.value = next;

    let revealId: string | undefined;
    if (!next.trim() && wasFiltering) {
      const selected = store.state.selectedId;
      if (selected) {
        const byId = new Map(store.state.draft.nodes.map((node) => [node.id, node]));
        let cursor = byId.get(selected);
        while (cursor?.parentId) {
          folded.delete(cursor.parentId);
          cursor = byId.get(cursor.parentId);
        }
        revealId = selected;
      }
    }

    renderTree();
    syncFoldAllButton();
    if (revealId) {
      treeBody
        .querySelector<HTMLElement>(`[data-node-id="${CSS.escape(revealId)}"]`)
        ?.scrollIntoView({ block: 'center' });
    }
  }

  treeSearch.addEventListener('input', () => applyQuery(treeSearch.value));
  treeSearch.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && treeSearch.value) {
      event.preventDefault();
      applyQuery('');
    }
  });

  /**
   * Nodes to show for the current filter: every match plus its ancestor chain.
   * Returning undefined means "no filter", so the caller keeps fold state.
   */
  function matchingNodeIds(query: string): { visible: Set<string>; matched: Set<string> } | undefined {
    const q = query.trim().toLowerCase();
    if (!q) return undefined;
    const nodes = store.state.draft.nodes;
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const matched = new Set<string>();
    for (const node of nodes) {
      // The tree shows labels, but a label is not an identity: 32 parts of the
      // pressure-regulation skid are `unnamed`. Searching the occurrence id is
      // how a part named in a ticket or a script becomes selectable here.
      if (node.id.toLowerCase().includes(q) || node.assetNodeId?.toLowerCase().includes(q)) {
        matched.add(node.id);
      }
    }
    const visible = new Set<string>();
    for (const id of matched) {
      let cursor: DraftNode | undefined = byId.get(id);
      while (cursor) {
        visible.add(cursor.id);
        cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
      }
    }
    return { visible, matched };
  }

  /** Highlight the matching substring inside a node name. */
  function nameWithHighlight(label: string, title: string, query: string): HTMLElement {
    const q = query.trim();
    if (!q) return el('span', { class: 'tree-name', title, text: label });
    const at = label.toLowerCase().indexOf(q.toLowerCase());
    if (at < 0) return el('span', { class: 'tree-name', title, text: label });
    const span = el('span', { class: 'tree-name', title });
    span.append(
      document.createTextNode(label.slice(0, at)),
      el('mark', { class: 'tree-match', text: label.slice(at, at + q.length) }),
      document.createTextNode(label.slice(at + q.length)),
    );
    return span;
  }

  function treeRows(summary: HiddenSummary): HTMLElement[] {
    const { draft, selectedId } = store.state;
    // Root nodes of instances that can move to a newer template. Marking the
    // row is what lets an operator find the upgradable parts in the tree
    // instead of opening the review dialog to discover them.
    const upgradeByRoot = new Map<string, string>();
    for (const binding of draft.partBindings ?? []) {
      const latest = store.parts.latest(binding.template.partId);
      const rootId = binding.nodeIds[0];
      if (rootId && latest && latest.version !== binding.template.version) {
        upgradeByRoot.set(rootId, latest.version);
      }
    }
    const filter = matchingNodeIds(treeView.query);
    const byParent = new Map<string | undefined, DraftNode[]>();
    for (const node of draft.nodes) {
      if (filter && !filter.visible.has(node.id)) continue;
      const bucket = byParent.get(node.parentId) ?? [];
      bucket.push(node);
      byParent.set(node.parentId, bucket);
    }

    const rows: HTMLElement[] = [];
    const visited = new Set<string>();
    // Rebuilt on every render: a shift-click range is defined over the rows
    // that are on screen now, not over the ones that were when it started.
    rowOrder = [];

    /** Chevron drawn as SVG so the glyph is identical across fonts and platforms. */
    const foldIcon = (expanded: boolean): SVGElement => {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('class', 'tree-fold-icon');
      svg.setAttribute('viewBox', '0 0 16 16');
      svg.setAttribute('aria-hidden', 'true');
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', expanded ? 'M4.5 6.25 L8 9.75 L11.5 6.25' : 'M6.25 4.5 L9.75 8 L6.25 11.5');
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', 'currentColor');
      path.setAttribute('stroke-width', '1.6');
      path.setAttribute('stroke-linecap', 'round');
      path.setAttribute('stroke-linejoin', 'round');
      svg.append(path);
      return svg;
    };

    /** One vertical guide per ancestor level: the indent reads as a hierarchy, not as padding. */
    const guides = (depth: number): HTMLElement => {
      const rail = el('span', { class: 'tree-guides', 'aria-hidden': 'true' });
      for (let level = 0; level < depth; level += 1) rail.append(el('i'));
      return rail;
    };

    /**
     * Node glyph. A module, a part and a joint are three different things and
     * the tree was using text badges to say so; an icon says it in the space the
     * indent already reserves, and survives the panel being narrow.
     */
    const nodeIcon = (node: DraftNode, hasChildren: boolean): SVGElement => {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 16 16');
      svg.setAttribute('class', 'tree-icon');
      svg.setAttribute('aria-hidden', 'true');
      const shapes: { d: string; fill?: boolean }[] = hasChildren
        ? [
            { d: 'M8 1.9 14 5v6L8 14.1 2 11V5z' },
            { d: 'M2 5 8 8.1 14 5M8 8.1v6' },
          ]
        : node.constraint === 'revolute'
          ? [
              { d: 'M12.9 8a4.9 4.9 0 1 1-1.5-3.5' },
              { d: 'M11.3 2.4v3.2H8.1' },
            ]
          : node.constraint === 'prismatic'
            ? [
                { d: 'M2.6 8h10.8' },
                { d: 'M5.2 5.4 2.6 8l2.6 2.6' },
                { d: 'M10.8 5.4 13.4 8l-2.6 2.6' },
              ]
            : [
                { d: 'M3.1 3.1h9.8v9.8H3.1z' },
                { d: 'M3.1 6.2h9.8' },
              ];
      for (const shape of shapes) {
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('d', shape.d);
        path.setAttribute('fill', 'none');
        path.setAttribute('stroke', 'currentColor');
        path.setAttribute('stroke-width', '1.3');
        path.setAttribute('stroke-linecap', 'round');
        path.setAttribute('stroke-linejoin', 'round');
        svg.append(path);
      }
      const label = hasChildren
        ? 'Module'
        : node.constraint === 'revolute'
          ? 'Revolute joint'
          : node.constraint === 'prismatic'
            ? 'Prismatic joint'
            : 'Part';
      svg.classList.add(`is-${hasChildren ? 'module' : node.constraint}`);
      svg.append(el('title', { text: label }));
      return svg;
    };

    const walk = (parentId: string | undefined, depth: number, parentHidden = false): void => {
      for (const node of byParent.get(parentId) ?? []) {
        if (visited.has(node.id)) continue;
        visited.add(node.id);

        const joint = node.constraint !== 'fixed';
        const animated = trackOf(store.state.draft, node.id) !== undefined;
        const children = byParent.get(node.id) ?? [];
        const hasChildren = children.length > 0;
        // Filtering implies expansion of every visible branch so matches are
        // reachable; the user's fold state stays untouched in `folded`.
        const isFolded = filter ? false : folded.has(node.id);
        const dots: HTMLElement[] = [];
        if (animated) dots.push(el('i', { class: 'tree-dot is-act', title: 'Drives the action sequence' }));
        if (node.dataBinding) dots.push(el('i', { class: 'tree-dot is-bind', title: node.dataBinding }));

        // `dn80_vana_flan_2_9f207f10` is a label with an occurrence code glued
        // to it. Split them: the label scans, the code is what distinguishes
        // the five identical valves, and it must not live inside the ellipsis.
        // A renamed node has no code in its id any more, but the part it came
        // from still has an occurrence — keep showing it, or renaming would
        // erase the only way to tell two parts apart.
        const { label, code } = idParts(node);
        const title = `${node.assetNodeId ? `${node.id} · ${node.assetNodeId}` : node.id} — double-click to rename`;
        // A query that matches the id must light up the id, not the label: the
        // label did not match, and a silent hit reads as "search is broken".
        const query = treeView.query.trim().toLowerCase();
        const codeHit = Boolean(code && query && node.assetNodeId?.toLowerCase().includes(query));

        // An isolation hides five hundred rows in one act. Those rows are in
        // the hidden set, but nobody closed their eyes one by one, and a screen
        // of amber eyes reads as five hundred problems to fix. They are out
        // because the operator asked for one part, and the footer is where that
        // is answered — the row only needs to look out, not switched off.
        const byIsolation = isolated !== undefined && hidden.has(node.id);
        const selfHidden = hidden.has(node.id) && !byIsolation;
        // A part inside a hidden module is out of the scene without an eye of
        // its own: the row says so, and the eye explains it rather than
        // offering a click that would change nothing on screen.
        const inheritedHidden = parentHidden || byIsolation;
        // Only a folded row needs the badge: unfolded, the hidden rows below it
        // are on screen with their own closed eyes.
        const foldedOut = hasChildren && isFolded ? summary.under.get(node.id) ?? 0 : 0;
        // A picked row that is not the active one: the active row keeps the
        // strong wash and the inspector, the rest show they are coming with it.
        const picked = node.id !== selectedId && selection.has(node.id);
        const row = el(
          'div',
          {
            class: `tree-row${node.id === selectedId ? ' is-selected' : ''}${picked ? ' is-picked' : ''}${selfHidden || inheritedHidden ? ' is-out' : ''}`,
            role: 'treeitem',
            'aria-selected': picked || node.id === selectedId ? 'true' : null,
            'data-node-id': node.id,
            'aria-expanded': hasChildren ? String(!isFolded) : null,
            tabindex: '0',
          },
          ...(depth > 0 ? [guides(depth)] : []),
          hasChildren
            ? el(
                'button',
                {
                  class: 'tree-fold',
                  type: 'button',
                  title: isFolded ? 'Expand' : 'Collapse',
                  'aria-label': isFolded ? 'Expand' : 'Collapse',
                },
                foldIcon(!isFolded),
              )
            : el('span', { class: 'tree-fold-spacer' }),
          nodeIcon(node, hasChildren),
          nameWithHighlight(label, title, treeView.query),
          // The code sits against the label it disambiguates, not at the far
          // edge of the panel: across 95 rows, a 200 px gap makes the pair
          // unreadable. The name shrinks (ellipsis) before the code gives way.
          code ? el('code', { class: `tree-code${codeHit ? ' is-match' : ''}`, title: `Occurrence ${node.assetNodeId}`, text: code }) : null,
          el('span', { class: 'tree-badges' }, ...dots),
          // A shape, not a colour: the tree already uses dots for hidden state,
          // and a second coloured dot would be read as more of the same.
          upgradeByRoot.has(node.id)
            ? el('span', {
                class: 'tree-upgrade-mark',
                title: `Part template can upgrade to ${upgradeByRoot.get(node.id)}`,
                'aria-label': `Can upgrade to ${upgradeByRoot.get(node.id)}`,
                text: '▲',
              })
            : null,
          // Folding a module away hides the rows that would have shown what is
          // missing inside it, so the folded row carries the count itself: the
          // viewport has a hole in it and the tree must be able to explain it.
          foldedOut > 0
            ? el(
                'span',
                {
                  class: 'tree-folded-out',
                  title: `${foldedOut} ${foldedOut === 1 ? 'row is' : 'rows are'} hidden inside ${node.id}`,
                },
                eyeIcon(false, 11),
                el('span', { text: String(foldedOut) }),
              )
            : null,
          (() => {
            const eye = el('button', {
              class: `tree-eye${selfHidden ? ' is-off' : ''}`,
              type: 'button',
              title: byIsolation
                ? `Hidden by the isolation — press I to bring everything back`
                : inheritedHidden
                  ? `Hidden with its parent — show that to bring this back`
                  : selfHidden
                    ? `Show ${node.id}`
                    : `Hide ${node.id}`,
              'aria-label': selfHidden ? `Show ${node.id}` : `Hide ${node.id}`,
              'aria-pressed': String(selfHidden),
            });
            eye.disabled = inheritedHidden;
            eye.append(eyeIcon(!selfHidden));
            eye.addEventListener('click', (event) => {
              event.stopPropagation();
              toggleHidden(node.id);
            });
            return eye;
          })(),
          el(
            'button',
            { class: 'tree-remove', type: 'button', title: `Remove ${node.id}`, text: '×' },
          ),
        );

        const toggleFold = (): void => {
          if (isFolded) folded.delete(node.id);
          else folded.add(node.id);
          renderTree();
          syncFoldAllButton();
        };
        row.querySelector('.tree-fold')?.addEventListener('click', (event) => {
          event.stopPropagation();
          toggleFold();
        });
        const selectManually = (): void => selectSingle(node.id);
        row.addEventListener('click', (event) => {
          if ((event.target as HTMLElement).closest('.tree-remove, .tree-fold, .tree-eye')) return;
          // Three gestures, the ones every outliner has: plain click replaces
          // the selection, ctrl/⌘ adds one row, shift takes the run between.
          // Without them, "hide the forty bolts" is forty clicks and forty
          // separate states to undo.
          if (event.shiftKey) extendSelectionTo(node.id);
          else if (event.metaKey || event.ctrlKey) toggleSelected(node.id);
          else selectManually();
        });
        // Double-click is what a CAD tree does, and it is the second way into
        // the rename field for anyone who never looks at the identity bar.
        row.addEventListener('dblclick', (event) => {
          if ((event.target as HTMLElement).closest('.tree-remove, .tree-fold, .tree-eye')) return;
          event.preventDefault();
          selectManually();
          requestAnimationFrame(() => {
            const field = inspector.querySelector<HTMLInputElement>('.node-identity .node-name');
            field?.focus();
            field?.select();
          });
        });
        row.addEventListener('keydown', (event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            selectManually();
          } else if (hasChildren && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
            event.preventDefault();
            const shouldFold = event.key === 'ArrowLeft';
            if (shouldFold !== isFolded) toggleFold();
          }
        });
        row.querySelector('.tree-remove')?.addEventListener('click', (event) => {
          event.stopPropagation();
          store.remove(node.id);
        });

        rows.push(row);
        rowOrder.push(node.id);
        if (!isFolded) walk(node.id, depth + 1, selfHidden || inheritedHidden);
      }
    };

    walk(undefined, 0);
    return rows;
  }

  /** `id` and everything under it. */
  function subtreeOf(id: string): Set<string> {
    const ids = new Set([id]);
    for (const node of store.state.draft.nodes) {
      if (node.id !== id && isDescendant(store.state.draft, node.id, id)) ids.add(node.id);
    }
    return ids;
  }

  // ----------------------------------------------------------- multi-select

  /**
   * Adopt a new selection set and make `active` the row the inspector edits.
   *
   * `store.select` is a no-op when the id is already active, and a no-op fires
   * no listeners — so the rows and the inspector have to be told directly in
   * that case or a ctrl-click on the active row would change nothing on screen.
   */
  function commitSelection(next: Set<string>, active: string | undefined): void {
    selection = next;
    const changed = active !== store.state.selectedId;
    store.select(active);
    if (!changed) {
      renderTree();
      renderInspector();
    }
  }

  /** One row, and the rest of the selection goes away. */
  function selectSingle(id: string): void {
    selectionAnchor = id;
    commitSelection(new Set([id]), id);
  }

  /** Ctrl/⌘-click: add or drop one row without losing the others. */
  function toggleSelected(id: string): void {
    const next = new Set(selection);
    const dropping = next.has(id) && next.size > 1;
    if (dropping) next.delete(id);
    else next.add(id);
    selectionAnchor = id;
    // Adding makes the clicked row active. Dropping keeps whoever was active,
    // unless that was the row that just left — then the inspector moves to the
    // last one still in the batch rather than blanking out.
    let active = store.state.selectedId;
    if (!dropping) active = id;
    else if (active === id) active = [...next][next.size - 1];
    commitSelection(next, active);
  }

  /** Shift-click: everything between the anchor and this row, in row order. */
  function extendSelectionTo(id: string): void {
    const anchor = selectionAnchor && rowOrder.includes(selectionAnchor) ? selectionAnchor : id;
    const from = rowOrder.indexOf(anchor);
    const to = rowOrder.indexOf(id);
    if (from < 0 || to < 0) {
      selectSingle(id);
      return;
    }
    const [lo, hi] = from <= to ? [from, to] : [to, from];
    // The anchor stays put: a second shift-click re-scopes the range from the
    // same row instead of growing it by one.
    commitSelection(new Set(rowOrder.slice(lo, hi + 1)), id);
  }

  /**
   * Keep the selection honest against the document.
   *
   * Called at the top of every render: an undo or a delete can take rows out
   * from under it, and a viewport click selects a row the tree never saw.
   */
  function syncSelection(): void {
    const live = new Set(store.state.draft.nodes.map((node) => node.id));
    for (const id of selection) if (!live.has(id)) selection.delete(id);
    if (selectionAnchor && !live.has(selectionAnchor)) selectionAnchor = undefined;
    const active = store.state.selectedId;
    if (!active) {
      selection.clear();
      return;
    }
    if (!selection.has(active)) {
      selection = new Set([active]);
      selectionAnchor = active;
    }
  }

  /** The selection that still exists, in row order when it can be. */
  function selectedIds(): string[] {
    const live = new Set(store.state.draft.nodes.map((node) => node.id));
    const picked = [...selection].filter((id) => live.has(id));
    const ordered = rowOrder.filter((id) => picked.includes(id));
    const rest = picked.filter((id) => !ordered.includes(id));
    return [...ordered, ...rest];
  }

  /** Take every selected row out of the scene in one pass. */
  function hideSelection(): void {
    const ids = selectedIds();
    if (ids.length === 0) return;
    for (const id of ids) hidden.add(id);
    isolated = undefined;
    applyHidden();
  }

  /** Bring back whichever of them are out of the scene. */
  function showSelection(): void {
    let changed = false;
    for (const id of selectedIds()) if (hidden.delete(id)) changed = true;
    if (!changed) return;
    isolated = undefined;
    applyHidden();
  }

  /**
   * The ids this view holds, so a rename can be followed through them.
   *
   * Taking the snapshot *before* the store edit matters: the rename fires a
   * render in between, and that render prunes the selection and the hidden set
   * of every id that no longer resolves — which is exactly the ids being
   * renamed. Remapping afterwards from what survived would restore one row.
   */
  function captureIds(): { selection: string[]; hidden: string[]; isolated: string | undefined } {
    return { selection: [...selection], hidden: [...hidden], isolated };
  }

  /**
   * Follow a rename through the view's own bookkeeping.
   *
   * The document renames the id; the selection, the hidden set and the
   * isolation are keyed by it here and would otherwise point at nodes that no
   * longer exist — which reads as "renaming a hidden part brings it back" and
   * "renaming inside a batch drops the batch".
   */
  function remapNodeIds(
    pairs: readonly [string, string][],
    before: { selection: string[]; hidden: string[]; isolated: string | undefined },
  ): void {
    const mapping = new Map(pairs);
    if (mapping.size === 0) return;
    selection = new Set(before.selection.map((id) => mapping.get(id) ?? id));
    if (selectionAnchor) selectionAnchor = mapping.get(selectionAnchor) ?? selectionAnchor;
    hidden = new Set(before.hidden.map((id) => mapping.get(id) ?? id));
    isolated = before.isolated ? mapping.get(before.isolated) ?? before.isolated : undefined;
    viewport?.setHidden(hidden);
    // The view was rendered from the pre-rename draft, and nothing else will
    // repaint it: the store's own notification ran before this remap.
    renderTree();
    renderInspector();
  }

  /** The parent links, in the shape the core tree walks take. */
  function parentMap(): Map<string, string | undefined> {
    return new Map(store.state.draft.nodes.map((node) => [node.id, node.parentId]));
  }

  /**
   * What the eyes actually took out of the scene.
   *
   * One click can be forty parts, and the viewport is the only place that shows
   * it; both the footer and the folded rows read from this one count so they
   * cannot disagree about how much is gone.
   */
  function outOfScene(): HiddenSummary {
    return summarizeHidden(hidden, parentMap());
  }

  function applyHidden(): void {
    // The stage expands a module into its parts; the document is the only place
    // that knows what hangs under it.
    viewport?.setHidden(hidden);
    renderTree();
    // Isolation changes what the inspector's own button says, and it is view
    // state: nothing here reaches the store, so nothing else would redraw it.
    renderInspector();
  }

  function toggleHidden(id: string): void {
    if (hidden.has(id)) hidden.delete(id);
    else hidden.add(id);
    isolated = undefined;
    applyHidden();
  }

  function isolate(id: string): void {
    const keep = subtreeOf(id);
    // The ancestor chain has to stay visible. Hiding a module hides everything
    // under it, so "hide everything except this part" would take the part with
    // it the moment one of its parents were in the hiding set — which for an
    // imported skid is always, two levels up.
    const byId = new Map(store.state.draft.nodes.map((node) => [node.id, node]));
    const guard = new Set<string>();
    let cursor = byId.get(id)?.parentId;
    while (cursor && !guard.has(cursor)) {
      guard.add(cursor);
      keep.add(cursor);
      cursor = byId.get(cursor)?.parentId;
    }
    hidden = new Set(
      store.state.draft.nodes.filter((node) => !keep.has(node.id)).map((node) => node.id),
    );
    isolated = id;
    applyHidden();
    // The framing that fitted five hundred parts leaves one part a speck.
    // Isolating is an act of "show me this", so the camera reframes on what
    // survived — `focus` would not do, because a module carries no geometry of
    // its own to frame. Home still returns to the whole assembly.
    viewport?.frameAll(true);
  }

  /**
   * What is out of the scene, in the panel's own footer.
   *
   * Isolation and hiding are two different states and the line says which: one
   * is a viewing choice about a module, the other is a part someone switched
   * off. "Still in the document" belongs to the second and is wrong for the
   * first — nothing was ever taken out of it.
   *
   * The number is parts, not clicks. Hiding a module is one click and forty
   * parts leave the viewport; a footer reading "1 part hidden" beside a missing
   * sub-assembly sends the operator looking for the other thirty-nine.
   */
  /**
   * The key for the row dots, with the counts that make it worth a line.
   *
   * `3 keyframed · 2 bound` answers both questions at once: what those dots
   * mean, and whether any row in five hundred has one.
   */
  function renderTreeLegend(): void {
    const { draft } = store.state;
    let keyed = 0;
    let bound = 0;
    for (const node of draft.nodes) {
      if (trackOf(draft, node.id) !== undefined) keyed += 1;
      if (node.dataBinding) bound += 1;
    }
    const item = (tone: string, text: string, title: string): HTMLElement =>
      el('span', { class: 'tree-legend-item', title }, el('i', { class: `tree-dot ${tone}` }), text);
    let upgradable = 0;
    for (const binding of draft.partBindings ?? []) {
      const latest = store.parts.latest(binding.template.partId);
      if (latest && latest.version !== binding.template.version) upgradable += 1;
    }
    if (keyed === 0 && bound === 0 && upgradable === 0) {
      treeLegend.hidden = true;
      treeLegend.replaceChildren();
      return;
    }
    treeLegend.hidden = false;
    treeLegend.replaceChildren(
      ...(keyed > 0
        ? [item('is-act', `${keyed} keyframed`, 'Amber dot on a row: this part drives the action sequence')]
        : []),
      ...(bound > 0
        ? [item('is-bind', `${bound} bound`, 'Green dot on a row: this part is bound to a telemetry signal')]
        : []),
      // A shape key for the upgrade marker, which is not a coloured dot.
      ...(upgradable > 0
        ? [el('span', { class: 'tree-legend-item', title: 'Up-arrow badge on a row: this part template has a newer version' },
            el('i', { class: 'tree-legend-upgrade', text: '▲' }), `${upgradable} upgradable`)]
        : []),
    );
  }

  function renderOutHint(summary: HiddenSummary): void {
    const { parts, modules } = summary;
    if (parts === 0 && modules === 0 && isolated === undefined) {
      treeOutHint.hidden = true;
      treeOutHint.replaceChildren();
      return;
    }
    // The label without its occurrence code: the code is on the row, and the
    // footer is 270 px wide. The title still carries the full id.
    const isolatedNode = isolated === undefined
      ? undefined
      : store.state.draft.nodes.find((node) => node.id === isolated);
    const isolateLabel = isolatedNode ? idParts(isolatedNode).label : isolated ?? '';
    const partText = `${parts} ${parts === 1 ? 'part' : 'parts'}`;
    const moduleText = `${modules} ${modules === 1 ? 'module' : 'modules'}`;
    treeOutHint.hidden = false;
    treeOutHint.replaceChildren(
      el(
        'div',
        { class: 'tree-out-line' },
        el('strong', {
          text: isolated === undefined
            ? `${partText} out of the scene`
            : `Isolated to ${isolateLabel}`,
          title: isolated ?? undefined,
        }),
        button('Show all', showEveryNode, 'ghost'),
      ),
      el('span', {
        class: 'muted',
        text: isolated !== undefined
          ? parts === 0
            ? 'Nothing else was in the scene.'
            : `${partText} hidden by the isolation.`
          : modules > 0
            ? `${moduleText} hidden, with everything under ${modules === 1 ? 'it' : 'them'}. Still in the document.`
            : 'Still in the document.',
      }),
    );
  }

  function showEveryNode(): void {
    if (hidden.size === 0 && isolated === undefined) return;
    const wasIsolated = isolated !== undefined;
    hidden = new Set();
    isolated = undefined;
    viewport?.showAllNodes();
    renderTree();
    // The isolation is also a line in the inspector ("Exit isolation (I)"). It
    // is view state, so nothing in the store fires and the button would keep
    // offering to leave a state that has already been left.
    renderInspector();
    // Isolating reframed the camera onto one part; leaving it has to hand the
    // assembly back, or the operator is left staring at a close-up of a flange
    // with no idea that everything is visible again.
    if (wasIsolated) viewport?.frameAll(true);
  }

  function renderTree(): void {
    clear(treeBody);
    const query = treeView.query.trim();
    const filter = matchingNodeIds(treeView.query);
    const total = store.state.draft.nodes.length;
    // A removed node must not leave a hidden entry behind: it would come back
    // invisible if undo handed it to the tree again, with no eye to explain it.
    if (hidden.size > 0) {
      const live = new Set(store.state.draft.nodes.map((node) => node.id));
      for (const id of hidden) if (!live.has(id)) hidden.delete(id);
      if (isolated && !live.has(isolated)) isolated = undefined;
    }
    // Counted once per render: the footer, the folded rows and the empty state
    // all quote the same numbers.
    const summary = outOfScene();
    // Nothing to clear is the one state where the button must not be offered;
    // set here, before the early return for the empty document. Folding an
    // empty tree is equally pointless. Disabled rather than hidden: the header
    // keeps its width, so the two remaining buttons do not shift between states.
    clearNodesButton.disabled = total === 0;
    foldAllButton.disabled = total === 0;
    renderUpgradeBar();
    // Before the early returns: an emptied or over-filtered tree must not leave
    // the legend of the previous document under it.
    renderTreeLegend();

    // Filter status lives in the bar, above the scrollable tree. Zero results
    // is not a success state: in the accent colour it reads like the teal
    // "everything is fine" dot, and the operator's next move is to change the
    // query, not to feel reassured.
    if (filter) {
      const count = filter.matched.size;
      treeResultCount.textContent = `${count} ${count === 1 ? 'match' : 'matches'}`;
      treeResultCount.hidden = false;
      treeResultCount.classList.toggle('is-none', count === 0);
    } else {
      treeResultCount.hidden = true;
    }
    treeSearchBar.classList.toggle('is-filtering', Boolean(filter));

    if (total === 0) {
      // An empty document is a state an operator arrives at on purpose (they
      // cleared it) or by accident (they deleted the last part). Both need a
      // way out, and the document itself is one of them.
      treeBody.append(
        el(
          'div',
          { class: 'empty-state small tree-empty' },
          el('p', { text: 'This document has no parts.' }),
          el('p', { class: 'muted', text: 'Import an asset to fill it, or delete the document and start over.' }),
          el(
            'div',
            { class: 'tree-empty-actions' },
            // Secondary on purpose: the empty viewport already shows the
            // primary "Browse assets", and two solid buttons for one action make
            // the operator stop and compare them. The destructive one is red,
            // the same red as "Remove node": one language for "this deletes".
            button('Import assets', () => app.navigate('#/assets'), 'ghost'),
            (() => {
              // Anchored to itself: the confirmation has to come from the
              // control that asked, not from the middle of the window.
              const remove = button('Delete document', () => deleteDocument(app, remove), 'danger',
                'Delete this document and its undo history');
              return remove;
            })(),
          ),
        ),
      );
      return;
    }
    if (filter && filter.matched.size === 0) {
      const clearFilter = el('button', {
        type: 'button',
        class: 'btn btn-ghost btn-compact',
        text: 'Clear filter',
      });
      clearFilter.addEventListener('click', () => {
        applyQuery('');
        treeSearch.focus();
      });
      treeBody.append(
        el(
          'div',
          { class: 'empty-state small tree-no-match' },
          el('p', { text: `No nodes match “${query}”.` }),
          el('p', { class: 'muted', text: 'Try a shorter name, or clear the filter.' }),
          el('p', { class: 'muted', text: 'The inspector still shows the last selected node.' }),
          clearFilter,
        ),
      );
      return;
    }

    treeBody.append(...treeRows(summary));
    // A freshly imported asset starts collapsed. Without a hint the tree looks
    // empty next to a status bar counting hundreds of nodes. The header button
    // is the single expand/collapse entry, so the hint only informs — no second
    // button competing for the same action.
    renderOutHint(summary);
    if (!filter && allFolded()) {
      // The card says what happened and does the one thing there is to do:
      // a hint that names a button in the header is a riddle at 300 px wide.
      const expand = el('button', { class: 'tree-collapsed-hint', type: 'button', title: `Expand all ${total} nodes` },
        el('strong', { text: `${total} nodes hidden` }),
        el('span', { class: 'muted', text: 'Expand' }));
      expand.addEventListener('click', () => {
        folded.clear();
        renderTree();
        syncFoldAllButton();
      });
      treeBody.append(expand);
    }
  }

  // -------------------------------------------------------------- inspector

  /**
   * Snap one part onto another's anchor. Only appears when the pipeline gave the
   * selected part anchors — an asset without them cannot be snapped, and a
   * disabled control would just be a riddle.
   */
  function snapSection(): HTMLElement | undefined {
    const selected = store.selected;
    if (!selected) return undefined;

    const manifests = store.state.catalog.map((entry) => entry.manifest);
    const anchorLabel = (anchor: { name?: string; id: string; socket?: { role: string; radius: number }; derived?: boolean }): string =>
      `${anchor.derived ? '≈ ' : ''}${anchor.name ?? anchor.id}`
      + (anchor.socket ? ` · socket ${anchor.socket.role} r=${anchor.socket.radius} m` : '');
    const sources = anchorsOf(store.state.draft, manifests, selected.id);
    const catalog = buildCatalog(manifests);
    const declared = new Map<string, { nodeId: string; anchorId: string }>();
    // Declared interfaces are assembly-facing names; they may resolve to an
    // anchor on a different node inside the instance, so keep the mapping here
    // instead of pretending the interface id is an anchor id.
    const interfaceOptions = (nodeId: string, prefix: string) =>
      instanceInterfaces(store.state.draft, nodeId, catalog, store.parts).map((item) => {
        const value = `${prefix}${item.name}`;
        declared.set(value, item.target);
        return { value, label: `${item.name} · declared interface` };
      });

    const sourceInterfaces = interfaceOptions(selected.id, 'src:');
    const sourceOptions = [
      ...sourceInterfaces,
      ...sources.map((anchor) => ({ value: `raw:${anchor.id}`, label: anchorLabel(anchor) })),
    ];
    if (sourceOptions.length === 0) return undefined;

    const targets = store.state.draft.nodes
      .filter((node) => node.id !== selected.id)
      .flatMap((node) => [
        ...interfaceOptions(node.id, `dst:${node.id}|`),
        ...anchorsOf(store.state.draft, manifests, node.id).map((anchor) => ({
          value: `raw:${node.id}|${anchor.id}`,
          label: `${node.id} · ${anchor.name ?? anchor.id}`,
        })),
      ]);
    if (targets.length === 0) return undefined;

    const resolveSource = (value: string): { nodeId: string; anchorId: string } => {
      const fromInterface = declared.get(value);
      if (fromInterface) return fromInterface;
      return { nodeId: selected.id, anchorId: value.slice('raw:'.length) };
    };
    const resolveTarget = (value: string): { nodeId: string; anchorId: string } => {
      const fromInterface = declared.get(value);
      if (fromInterface) return fromInterface;
      const [nodeId, anchorId] = value.slice('raw:'.length).split('|');
      return { nodeId: nodeId ?? '', anchorId: anchorId ?? '' };
    };

    const sourceSelect = selectInput(sourceOptions, sourceOptions[0]?.value ?? '', () => {});
    const targetSelect = selectInput(targets, targets[0]?.value ?? '', () => {});

    return section(
      'Snap',
      el('p', {
        class: 'muted note',
        text: 'Bare anchors translate only; socket anchors also align the plug to the port.',
      }),
      field('This anchor', sourceSelect),
      field('To', targetSelect),
      // Aligning and connecting are different decisions. Snap only moves the
      // part; Connect snaps, makes it a child and sets its joint. Connect comes
      // first because it is the action an assembly task is actually for.
      el('div', { class: 'snap-connect' },
        el('p', {
          class: 'muted note',
          text: 'Connect snaps, then parents this part under the target and sets its mounting joint.',
        }),
        (() => {
          const joint = selectInput<'fixed' | 'revolute' | 'prismatic'>([
            { value: 'fixed', label: 'Fixed mount' },
            { value: 'revolute', label: 'Rotation' },
            { value: 'prismatic', label: 'Slide' },
          ], 'fixed', () => {});
          const connect = button('Connect', () => {
            const target = resolveTarget(targetSelect.value);
            const source = resolveSource(sourceSelect.value);
            if (!target.nodeId || !target.anchorId || !source.anchorId) return;
            try {
              store.connect(selected.id, source.anchorId, target, {
                constraint: joint.value as 'fixed' | 'revolute' | 'prismatic',
                axis: [0, 1, 0],
              });
              // The new child sits under a parent that may have been folded;
              // unfold it so the connection is visible where it happened.
              folded.delete(target.nodeId);
              app.toast(`Connected ${selected.id} under ${target.nodeId}`);
            } catch (error) {
              app.toast((error as Error).message, 'error');
            }
          }, 'primary', 'Snap, parent under the target, and set the joint');
          return el('div', { class: 'button-row' }, joint, connect);
        })(),
      ),
      // Placement without a structural change: same motion, no parent, no
      // joint. It stays available for a trial fit that is not a decision yet.
      el(
        'div',
        { class: 'button-row snap-align' },
        button(
          'Align only',
          () => {
            const target = resolveTarget(targetSelect.value);
            const source = resolveSource(sourceSelect.value);
            if (!target.nodeId || !target.anchorId || !source.anchorId) return;
            try {
              const result = store.snap(selected.id, source.anchorId, target);
              app.toast(result.rotation
                ? `Mated ${result.nodeId} to ${result.target.nodeId} (no connection)`
                : `Moved ${result.nodeId} onto ${result.target.nodeId} (no connection)`);
            } catch (error) {
              app.toast((error as Error).message, 'error');
            }
          },
          'ghost',
          'Move this part onto the anchor without parenting or a joint',
        ),
      ),
      el('p', {
        class: 'muted note',
        text: '≈ marks an anchor derived from the part’s bounds rather than authored in CAD.',
      }),
    );
  }

  function section(title: string, ...children: (HTMLElement | string)[]): HTMLElement {
    return el('section', { class: 'inspector-section' }, el('h3', { class: 'section-title', text: title }), ...children);
  }

  /**
   * The occurrence id is what motion tracks, anchors and the twin bind to, so
   * it must leave the editor intact. Retyping 36 characters from a screenshot
   * is not a workflow.
   */
  function copyOccurrence(id: string): HTMLElement {
    const control = el(
      'button',
      { class: 'copy-code', type: 'button', title: `Copy ${id}`, 'aria-label': `Copy occurrence id ${id}` },
      el('code', { text: id }),
    );
    control.addEventListener('click', () => {
      const write = navigator.clipboard?.writeText(id);
      if (!write) {
        app.toast('Clipboard unavailable in this browser', 'error');
        return;
      }
      void write.then(
        () => app.toast('Occurrence id copied'),
        () => app.toast('Clipboard blocked by the browser', 'error'),
      );
    });
    return control;
  }

  function assemblySection(): HTMLElement {
    const { draft } = store.state;
    const idInput = el('input', { class: 'input', type: 'text', value: draft.assemblyId });
    idInput.addEventListener('change', () => store.setMeta({ assemblyId: idInput.value }));

    const versionInput = el('input', { class: 'input', type: 'text', value: draft.version });
    versionInput.addEventListener('change', () => store.setMeta({ version: versionInput.value }));

    return section(
      'Assembly',
      field('Assembly id', idInput),
      field('Version', versionInput),
      el(
        'div',
        { class: 'button-row' },
        button('Bump minor', () => {
          try {
            store.setMeta({ version: bumpVersion(store.state.draft.version, 'minor') });
          } catch (error) {
            app.toast((error as Error).message, 'error');
          }
        }, 'ghost'),
        button('New document', () => app.beginDocument(), 'ghost'),
        (() => {
          const remove = button('Delete document', () => deleteDocument(app, remove), 'danger',
            'Delete this document and its undo history');
          return remove;
        })(),
      ),
    );
  }

  function positionRow(node: DraftNode): HTMLElement {
    const [x, y, z] = node.position;
    const write = (index: 0 | 1 | 2, next: number): void => {
      const position: Vec3 = [node.position[0], node.position[1], node.position[2]];
      position[index] = next;
      store.setPosition(node.id, position);
    };
    // Match the world readout's millimetre precision. Showing more digits in
    // the input than in the readout two lines below looked like two positions.
    const shown = (value: number): string => String(Number(value.toFixed(3)));
    const axisInput = (axis: string, input: HTMLInputElement): HTMLElement =>
      el('label', { class: 'axis-input' }, el('span', { text: axis }), input);

    return el(
      'div',
      { class: 'triplet' },
      axisInput('X', numberInput(Number(shown(x)), (next) => write(0, next), 0.001)),
      axisInput('Y', numberInput(Number(shown(y)), (next) => write(1, next), 0.001)),
      axisInput('Z', numberInput(Number(shown(z)), (next) => write(2, next), 0.001)),
    );
  }

  function rotationEditor(node: DraftNode): HTMLElement {
    const current = authoredAxisAngle(store.state.draft, node.id);
    let axisKey: 'x' | 'y' | 'z' = 'y';
    let degrees = current.degrees;
    if (current.degrees > 0) {
      const dominant = current.axis.map(Math.abs);
      const index = dominant.indexOf(Math.max(...dominant));
      axisKey = index === 0 ? 'x' : index === 2 ? 'z' : 'y';
    }

    const axisSelect = selectInput(AXES.map(({ value, label }) => ({ value, label })), axisKey, (next) => {
      axisKey = next;
    });
    const degreesInput = numberInput(current.degrees, (next) => {
      degrees = next;
    }, 1);

    const apply = button(
      'Apply',
      () => {
        const axis = AXES.find((item) => item.value === axisKey)?.vector ?? [0, 1, 0];
        store.setRotation(node.id, axis as Vec3, degrees);
      },
      'ghost',
    );

    return el(
      'div',
      { class: 'inline-row' },
      axisSelect,
      degreesInput,
      apply,
      button('Reset', () => store.setRotation(node.id, [0, 1, 0], 0), 'ghost'),
    );
  }

  /**
   * Where a revolute joint turns.
   *
   * A baked STEP export gives every part the machine origin, so rotating one
   * about its own origin swings it across the skid. The pivot is the point the
   * joint actually turns about, expressed in the part's own frame. Three states
   * have to be distinguishable at a glance, because they all print numbers:
   * taken from the asset, typed by hand, and "never set" (which is the origin).
   */
  /**
   * Where this part actually is.
   *
   * A baked STEP export gives every part `position: [0, 0, 0]`, so framing the
   * node frame puts the camera on the machine origin with the part off-screen.
   * The recorded pivot is the part's own geometry centre: rotate it into world
   * space and that is the point on the model worth looking at.
   */
  function focusPointOf(node: DraftNode): Vec3 {
    const world = worldPose(store.state.draft, node.id);
    if (!node.pivot) return world.position;
    const offset = rotateVectorByQuaternion(world.rotation, node.pivot);
    return [
      world.position[0] + offset[0],
      world.position[1] + offset[1],
      world.position[2] + offset[2],
    ];
  }

  /**
   * A world point from the viewport becomes a pivot in the part's own frame.
   * Undo the authored placement: translate by the world position, then undo
   * the authored rotation.
   */
  function pivotWorldToLocal(point: Vec3): Vec3 | undefined {
    const node = store.state.draft.nodes.find((item) => item.id === store.state.selectedId);
    if (!node || !node.pivot || node.constraint !== 'revolute') return undefined;
    const world = worldPose(store.state.draft, node.id);
    const offset: Vec3 = [
      point[0] - world.position[0],
      point[1] - world.position[1],
      point[2] - world.position[2],
    ];
    const inverse = conjugateQuaternion(world.rotation);
    const local = rotateVectorByQuaternion(inverse, offset);
    return [local[0], local[1], local[2]];
  }

  function commitPivotWorld(point: Vec3, action = 'Pivot set to'): void {
    const local = pivotWorldToLocal(point);
    if (!local) return;
    setPivotStatus(
      `${action} X ${local[0].toFixed(3)} · Y ${local[1].toFixed(3)} · Z ${local[2].toFixed(3)} m`,
    );
    store.setConstraint(store.state.selectedId!, { pivot: local });
  }

  /**
   * A world-space drag becomes a local translation. The parent's rotation is
   * the only thing between the two frames; a root node has no parent.
   */
  function nodePlacementLocal(nodeId: string, delta: Vec3): Vec3 | undefined {
    const draft = store.state.draft;
    const node = draft.nodes.find((item) => item.id === nodeId);
    if (!node) return undefined;
    const parent = node.parentId ? worldPose(draft, node.parentId) : undefined;
    const local = parent
      ? rotateVectorByQuaternion(conjugateQuaternion(parent.rotation), delta)
      : delta;
    return [node.position[0] + local[0], node.position[1] + local[1], node.position[2] + local[2]];
  }

  function previewNodePlacement(nodeId: string, delta: Vec3): void {
    const node = store.state.draft.nodes.find((item) => item.id === nodeId);
    const position = nodePlacementLocal(nodeId, delta);
    if (!node || !position) return;
    viewport?.setNodeMatrix(nodeId, composeLocalMatrix(position, node.rotation));
  }

  function commitNodePlacement(nodeId: string, delta: Vec3): boolean {
    const position = nodePlacementLocal(nodeId, delta);
    if (!position) return false;
    store.setPosition(nodeId, position);
    return true;
  }

  function pivotEditor(node: DraftNode): HTMLElement {
    const entry = store.state.catalog.find((item) => item.assetId === node.assetId);
    const part =
      entry?.parts.find((item) => item.id === node.assetNodeId) ??
      entry?.parts.find((item) => item.meshIndex !== null);
    const centre = part?.pivot;
    const pivot: Vec3 = node.pivot ? ([...node.pivot] as Vec3) : [0, 0, 0];
    const isOrigin = !node.pivot || (pivot[0] === 0 && pivot[1] === 0 && pivot[2] === 0);

    const isAsset = Boolean(
      centre &&
        node.pivot &&
        Math.abs(pivot[0] - centre[0]) < 1e-6 &&
        Math.abs(pivot[1] - centre[1]) < 1e-6 &&
        Math.abs(pivot[2] - centre[2]) < 1e-6,
    );
    const source = isAsset
      ? badge('from asset', 'ok')
      : isOrigin
        // "unset · origin" read as two juxtaposed labels; spell out that zero
        // means unset and where that leaves the joint.
        ? badge('not set — at origin', 'warn')
        : badge('custom', 'accent');

    // Millimetre precision is what a pivot is set to; six decimals made the
    // input scroll its own integer part off-screen. The document keeps whatever
    // the operator typed, this is only the display.
    const show = (value: number): number => Number(value.toFixed(3));

    const write = (index: 0 | 1 | 2, next: number): void => {
      const point: Vec3 = [pivot[0], pivot[1], pivot[2]];
      point[index] = next;
      store.setConstraint(node.id, { pivot: point });
    };

    const liveInputs: HTMLInputElement[] = [];
    pivotLive = (local) => {
      for (let index = 0; index < 3; index += 1) {
        const input = liveInputs[index];
        if (input) input.value = Number(local[index]?.toFixed(3) ?? 0).toString();
      }
    };
    const coordinate = (label: string, value: number, index: 0 | 1 | 2): HTMLElement => {
      const input = el('input', {
        class: `input${index === strayAxis ? ' is-invalid' : ''}`,
        type: 'number',
        step: 0.001,
        // An unset pivot prints nothing instead of a zero it does not mean: a
        // visible 0/0/0 reads as "the centre is the machine origin", which is
        // the one value that throws the part across the skid.
        ...(node.pivot ? { value: String(show(value)) } : { placeholder: '—' }),
      });
      input.addEventListener('change', () => {
        const parsed = Number(input.value);
        if (Number.isFinite(parsed)) write(index, parsed);
        else input.value = node.pivot ? String(show(value)) : '';
      });
      liveInputs[index] = input;
      return el('label', { class: 'axis-input' }, el('span', { text: label }), input);
    };

    // A pivot far outside the part is legal JSON and an obvious mistake. Say so
    // where it was typed; the part itself has already left the frame, so a toast
    // in the corner would be the only explanation and the wrong place for it.
    const reference = centre ?? [0, 0, 0];
    const distance = Math.hypot(pivot[0] - reference[0], pivot[1] - reference[1], pivot[2] - reference[2]);
    const bounds = entry?.bounds;
    const span = bounds
      ? Math.hypot(bounds.max[0] - bounds.min[0], bounds.max[1] - bounds.min[1], bounds.max[2] - bounds.min[2])
      : 0;
    const stray = Boolean(centre && span > 0 && distance > Math.max(1, span));
    pivotStray = stray;
    // Only the coordinate that left the part is at fault; painting all three
    // red tells the operator to fix values that were already right.
    const deviations: Vec3 = [
      Math.abs(pivot[0] - reference[0]),
      Math.abs(pivot[1] - reference[1]),
      Math.abs(pivot[2] - reference[2]),
    ];
    const strayAxis = stray ? deviations.indexOf(Math.max(...deviations)) : -1;
    const lastGood = lastGoodPivots.get(node.id);
    if (!stray && node.pivot) lastGoodPivots.set(node.id, [...node.pivot] as Vec3);

    const useCentre = button(
      centre ? 'Use part centre' : 'No part centre recorded',
      () => {
        if (!centre) return;
        setPivotStatus('Pivot set to the part centre');
        store.setConstraint(node.id, { pivot: [centre[0], centre[1], centre[2]] });
      },
      'ghost',
      centre
        ? `Set the pivot to ${centre.map((value) => value.toFixed(3)).join(', ')} m`
        : 'This asset has no geometry centre. Type the coordinates, or re-import it with the current pipeline.',
    );
    if (!centre) useCentre.disabled = true;
    // Already at the asset's centre: a button that would write the same three
    // numbers is a button that appears broken when clicked.
    else if (isAsset) {
      useCentre.disabled = true;
      useCentre.title = 'Already at the part centre';
    }

    // Two states deserve a warning and both end the same way: the part leaves
    // the assembly. Say which one happened, above the buttons, in one line.
    const note = stray
      ? el('p', {
          class: 'note is-warn',
          text: `${Math.round(distance)} m away from the part: the joint swings it out of the assembly.`,
        })
      : isOrigin
        ? el('p', {
            class: 'note is-warn',
            // "Machine origin" is only the same point for a baked part; the
            // contract's pivot lives in the node's own geometry frame. Name the
            // general case and the common consequence.
            text: centre
              ? 'The pivot is not set, so the joint turns about the node origin (the machine origin for baked parts) and will throw the part across the skid. Type a point, or use the part centre.'
              : 'The pivot is not set, so the joint turns about the node origin (the machine origin for baked parts) and will throw the part across the skid. Type the three coordinates above.',
          })
        : el('p', {
            class: 'muted note',
            text: "Centre in the part's own frame. Drag the orange crosshair to move it; hold Shift to lock one screen axis.",
          });

    return el(
      'div',
      {},
      field(
        'Pivot (m)',
        el(
          'div',
          { class: `triplet pivot-triplet${stray ? ' is-stray' : ''}` },
          coordinate('X', pivot[0], 0),
          coordinate('Y', pivot[1], 1),
          coordinate('Z', pivot[2], 2),
        ),
      ),
      note,
      ...(pivotStatus && !stray
        ? [el('p', { class: 'pivot-status', text: pivotStatus.text })]
        : []),
      // The chip answers "where did these numbers come from?" without a
      // paragraph: the asset, a human, or nothing at all (the machine origin).
      el(
        'div',
        { class: 'button-row pivot-actions' },
        useCentre,
        ...(stray && lastGood
          ? [
              button('Restore previous', () => {
                setPivotStatus('Pivot restored to the last valid centre');
                store.setConstraint(node.id, { pivot: [...lastGood] as Vec3 });
              }, 'ghost', `Restore ${lastGood.map((value) => value.toFixed(3)).join(', ')} m`),
            ]
          : []),
        (() => {
          const pick = button(
            pivotPickArmed ? 'Cancel pick' : 'Pick in viewport',
            () => {
              pivotPickArmed = !pivotPickArmed;
              viewport?.armPivotPick(pivotPickArmed);
              renderInspector();
            },
            'ghost',
            'Place the rotation centre by clicking the 3D view',
          );
          if (pivotPickArmed) pick.classList.add('is-active');
          return pick;
        })(),
        el('span', { class: `pivot-source${stray ? ' is-error' : ''}` }, source),
      ),
    );
  }

  function constraintEditor(node: DraftNode): HTMLElement {
    const typeSelect = selectInput(CONSTRAINT_LABELS, node.constraint, (next) => {
      // A preview value is meaningful only in the unit system it was set in.
      previews.delete(node.id);
      store.setConstraint(node.id, { constraint: next });
    });

    const axisWrite = (index: 0 | 1 | 2, next: number): void => {
      const axis: Vec3 = [node.axis[0], node.axis[1], node.axis[2]];
      axis[index] = next;
      store.setConstraint(node.id, { axis });
    };

    const rows: HTMLElement[] = [field('Joint type', typeSelect)];

    if (node.constraint !== 'fixed') {
      const prismatic = node.constraint === 'prismatic';
      const limits = node.limits ?? (prismatic ? [0, 0.1] : [0, 90]);
      const step = prismatic ? 0.001 : 0.1;
      const limitsInput = el(
        'div',
        { class: 'inline-row' },
        numberInput(limits[0], (next) => store.setConstraint(node.id, { limits: [next, limits[1]] }), step),
        el('span', { class: 'unit', text: 'to' }),
        numberInput(limits[1], (next) => store.setConstraint(node.id, { limits: [limits[0], next] }), step),
      );

      const bindingInput = el('input', {
        class: 'input',
        type: 'text',
        placeholder: 'PLC.valve_01_status',
        value: node.dataBinding ?? '',
      });
      bindingInput.addEventListener('change', () => store.setConstraint(node.id, { dataBinding: bindingInput.value }));

      // What the joint is at right now. Without it the only way to know the
      // pose is the Preview slider, which can sit below the fold.
      const current = el('span', {
        class: 'preview-value',
        text: formatPreviewValue(node, previews.get(node.id) ?? limits[0]),
      });
      jointReadout = { nodeId: node.id, element: current };

      rows.push(
        field('Axis', el('div', { class: 'triplet' }, numberInput(node.axis[0], (n) => axisWrite(0, n), 0.1), numberInput(node.axis[1], (n) => axisWrite(1, n), 0.1), numberInput(node.axis[2], (n) => axisWrite(2, n), 0.1))),
        field(prismatic ? 'Travel (m)' : 'Travel (°)', limitsInput),
        field('Telemetry signal', bindingInput),
        field('Current', current),
      );

      // A prismatic joint slides; it has no centre to turn about, and showing
      // a pivot it ignores would be a lie dressed as a control. Say so instead
      // of letting the row vanish, which reads as "did I lose my settings?".
      rows.push(
        prismatic
          ? el('p', {
              class: 'muted note',
              text: 'Rotation centre applies to revolute joints only; the value is kept.',
            })
          : pivotEditor(node),
      );
    }

    // The action section lives below Preview, which can be under the fold on a
    // short window; the entry point has to be where the joint is being edited.
    if (node.constraint !== 'fixed' && !motionOf(store.state.draft)) {
      rows.push(
        el(
          'div',
          { class: 'button-row' },
          button('Animate this joint', () => runMotionEdit(() => store.startMotion(node.id, currentJointValue(node))), 'ghost'),
        ),
      );
    }

    return section('Joint', ...rows);
  }

  function previewEditor(node: DraftNode): HTMLElement | undefined {
    if (node.constraint === 'fixed') return undefined;
    const prismatic = node.constraint === 'prismatic';
    const [min, max] = node.limits ?? (prismatic ? [0, 0.1] : [0, 90]);
    // Switching a joint from revolute to prismatic leaves a value in the old
    // unit behind; clamp instead of rendering a slider the limits exclude.
    const value = Math.min(max, Math.max(min, previews.get(node.id) ?? min));
    const format = (next: number): string => formatPreviewValue(node, next);
    const readout = el('span', { class: 'preview-value', text: format(value) });

    const slider = el('input', {
      class: 'slider',
      type: 'range',
      min: String(min),
      max: String(max),
      step: prismatic ? '0.001' : '0.5',
      value: String(value),
    });

    // Playback writes through these, so the readout follows the action instead
    // of freezing at whatever the slider held when the inspector was built.
    previewSlider = slider;
    previewReadout = readout;

    slider.addEventListener('input', () => {
      const next = Number(slider.value);
      previews.set(node.id, next);
      readout.textContent = format(next);
      if (jointReadout?.nodeId === node.id) jointReadout.element.textContent = format(next);
      applyScene();
    });

    // Kept deliberately short: this section stays pinned at the bottom of the
    // inspector, so a paragraph here would cover the Pivot fields behind it.
    // The action section below already says the value is design-time only.
    const block = section(
      'Preview',
      el('div', { class: 'inline-row' }, slider, readout),
    );
    block.classList.add('is-preview');
    return block;
  }

  /**
   * Keyframes for the selected joint.
   *
   * The loop is deliberately: playhead → preview slider → add key. The slider
   * is already the "pose this joint" control, so a key is just that pose
   * remembered at an instant; a second value editor would be a second truth.
   */
  function motionSection(node: DraftNode): HTMLElement {
    const draft = store.state.draft;
    const clip = motionOf(draft);
    if (!clip) {
      // One entry point, not two: the same button under Joint starts a
      // sequence, and duplicating it here made the panel look like it had two
      // different actions with one name. When the joint is fixed there is no
      // such button, so the paragraph must not send anyone looking for it.
      return section(
        'Action sequence',
        el('p', {
          class: 'muted note',
          text: node.constraint === 'fixed'
            ? 'This joint is Fixed, so there is nothing to keyframe. Change Joint type to revolute or prismatic to animate it; the sequence travels with the published document as data, and nothing is sent to equipment.'
            : 'Keyframe this joint over time to preview a preset motion. Start with Animate this joint above; the sequence travels with the published document as data, and nothing is sent to equipment.',
        }),
      );
    }

    const track = trackOf(draft, node.id);

    if (node.constraint === 'fixed') {
      return section(
        'Action sequence',
        el('p', {
          class: 'muted note',
          text: `This part has no joint, so a keyframe would not move it. The sequence belongs to the assembly: ${clip.tracks.length} track${clip.tracks.length === 1 ? '' : 's'}, ${clip.duration.toFixed(2)} s.`,
        }),
        ...(track
          ? [
              el(
                'div',
                { class: 'button-row' },
                button(
                  'Stop animating this part',
                  () => runMotionEdit(() => store.removeMotionTrack(node.id)),
                  'ghost',
                ),
              ),
            ]
          : []),
      );
    }

    // Two rows, then the keys. Anything longer pushes the controls under the
    // inspector's fold on a 900px window, and a control nobody scrolls to is a
    // control that does not exist.
    const lengthInput = numberInput(
      clip.duration,
      (next) => runMotionEdit(() => store.setMotionSettings({ duration: next })),
      0.1,
    );
    lengthInput.classList.add('motion-length');
    lengthInput.title = 'Action length in seconds';
    lengthInput.setAttribute('aria-label', 'Action length in seconds');

    // The fixed case returned above, so the only reason to disable it is playback.
    const canKey = !motionUi.playing;
    const inspectorKey = button(
      motionUi.playing ? 'Playing — keys locked' : 'Add key at playhead',
      () => addKeyAtPlayhead(),
      'ghost',
      'Writes the value on the Preview slider at the playhead',
    );
    inspectorKey.disabled = !canKey;

    const rows: HTMLElement[] = [
      el('div', { class: 'motion-row' }, lengthInput, el('span', { class: 'unit', text: 's' }), inspectorKey),
    ];

    if (track) {
      const list = el('ul', { class: 'motion-key-list' });
      for (const key of track.keys) {
        const remove = button(
          '×',
          () => runMotionEdit(() => store.removeMotionKey(node.id, key.time)),
          'ghost',
          `Remove the key at ${key.time.toFixed(2)} s`,
        );
        const ease = selectInput(EASE_OPTIONS, key.ease ?? 'linear', (next) => {
          runMotionEdit(() => store.addMotionKey(node.id, key.time, key.value, next));
        });
        ease.classList.add('motion-ease');
        ease.title = `Interpolation from ${key.time.toFixed(2)} s to the next key`;
        const row = el(
          'li',
          {},
          el('code', { text: `${key.time.toFixed(2)} s` }),
          el('span', { class: 'motion-key-value', text: formatJointValue(node.id, key.value) }),
          ease,
          remove,
        );
        row.dataset.time = String(key.time);
        list.append(row);
      }
      rows.push(list);
    } else {
      rows.push(
        el('p', {
          class: 'muted note',
          text: 'No keys on this part. Set the pose with the Preview slider, then press Add key.',
        }),
      );
    }

    rows.push(
      el(
        'div',
        { class: 'button-row' },
        ...(track
          ? [button('Stop animating this part', () => runMotionEdit(() => store.removeMotionTrack(node.id)), 'ghost')]
          : []),
        button(
          'Remove sequence',
          () => {
            pauseMotion();
            releaseMotionPose();
            runMotionEdit(() => store.clearMotion());
            app.toast('Action sequence removed — Undo brings it back');
          },
          'danger',
        ),
      ),
    );

    return section('Action sequence', ...rows);
  }

  /**
   * Template upgrades are explicit: a dialog shows what would be replaced and
   * the safe action keeps focus by default. The native modal makes the rest of
   * the page inert without a hand-written focus trap.
   */
  function partSection(node: DraftNode): HTMLElement | undefined {
    const { draft } = store.state;
    const binding = draft.partBindings?.find((item) => item.nodeIds.includes(node.id));
    if (!binding) return undefined;
    const latest = store.parts.latest(binding.template.partId);
    const canUpgrade = latest !== undefined && latest.version !== binding.template.version;
    // A composite pins its children; showing the lock is what makes an upgrade
    // reviewable — otherwise "same parent version" hides a child moving.
    let includes: { partId: string; version: string }[] = [];
    try {
      includes = store.parts.dependencyLock(binding.template.partId, binding.template.version);
    } catch { includes = []; }
    const upgrade = button('Review upgrade', () => {
      if (!latest) return;
      const catalog = buildCatalog(store.state.catalog.map((entry) => entry.manifest));
      let preview;
      try {
        preview = previewRebind(draft, bindingOf(draft, binding.instanceId) ?? binding, store.parts, catalog, latest.version);
      } catch (error) {
        app.toast((error as Error).message, 'error');
        return;
      }
      showUpgradeDialog(preview, () => {
        store.upgradePart(binding.instanceId, latest.version);
        app.toast(`Upgraded ${binding.instanceId}: ${binding.template.partId} ${binding.template.version} → ${latest.version} (${preview.nodeCountAfter} nodes)`);
      });
    }, 'ghost', canUpgrade
      ? `${binding.template.partId}@${binding.template.version} can move to ${latest?.version}`
      : `${binding.template.partId}@${binding.template.version} is up to date`);
    upgrade.disabled = !canUpgrade;
    return section(
      'Part template',
      el('p', { class: 'part-version-readout' },
        el('span', { text: binding.template.partId }),
        // "pinned", not just "@1.0.0": the number beside "latest 3.0.0" otherwise
        // reads as the template's own version rather than this instance's lock.
        el('code', { text: `pinned @${binding.template.version}`, title: 'The exact template version this instance is locked to' }),
      ),
      // The instance id is the only exact handle when the node name is clipped
      // in the tree; without it a reviewer cannot say which instance moved.
      el('p', { class: 'part-instance-id', text: `Instance ${binding.instanceId}` }),
      ...(includes.length > 0
        ? [el('p', { class: 'part-deps', text: `Includes ${includes.map((item) => `${item.partId}@${item.version}`).join(', ')}` })]
        : []),
      // State, not just a number: after an undo the section must say the
      // instance is behind, or "1.0.0" beside a live Review button is the only
      // evidence that the rollback happened.
      ...(canUpgrade && latest
        ? [
            el('p', { class: 'part-version-state', text: `Outdated: pinned ${binding.template.version}, latest ${latest.version}` }),
            el('div', { class: 'button-row' }, upgrade),
          ]
        : [el('p', { class: 'part-up-to-date', text: '✓ Up to date — no newer version' })]),
      ...overrideRow(binding),
    );
  }

  /**
   * Inherited parameters an instance may override. Each row states where the
   * value comes from, because "the joint limit is 90" is ambiguous until you
   * know whether that came from the template or from this instance.
   */
  function overrideRow(binding: NonNullable<AssemblyDraft['partBindings']>[number]): HTMLElement[] {
    let slots;
    try {
      slots = overrideSlots(store.state.draft, binding.instanceId, store.parts);
    } catch {
      return [];
    }
    if (slots.length === 0) return [];
    const rows = slots.map((slot) => {
      const controls: HTMLElement[] = [];
      const bound = store.state.draft.nodes.find((node) => node.id === slot.draftNodeId);
      // A fixed joint has no travel; offering limits on it invites an edit that
      // cannot mean anything.
      if (slot.fields.includes('limits') && bound?.constraint !== 'fixed') {
        const inherited = slot.inherited.limits ?? [0, 0];
        const current = slot.overriding.limits ?? inherited;
        const overridden = slot.overriding.limits !== undefined;
        const low = numberInput(current[0], (next) => {
          try {
            store.overridePart(binding.instanceId, slot.templateNodeId, { limits: [next, current[1]] });
          } catch (error) { app.toast((error as Error).message, 'error'); }
        });
        const high = numberInput(current[1], (next) => {
          try {
            store.overridePart(binding.instanceId, slot.templateNodeId, { limits: [current[0], next] });
          } catch (error) { app.toast((error as Error).message, 'error'); }
        });
        controls.push(field('Limits', el('div', { class: 'override-limits' }, low, el('span', { class: 'muted', text: 'to' }), high)));
        controls.push(el('div', { class: 'override-state' },
          badge(overridden ? 'overridden' : 'inherited', overridden ? 'warn' : 'neutral'),
          overridden
            ? button('Restore', () => {
                store.clearPartOverride(binding.instanceId, slot.templateNodeId, 'limits');
              }, 'ghost', 'Return to the template limit')
            : null,
        ));
      }
      if (slot.fields.includes('dataBinding')) {
        const inherited = slot.inherited.dataBinding ?? '';
        const current = slot.overriding.dataBinding ?? inherited;
        const overridden = slot.overriding.dataBinding !== undefined;
        const input = el('input', { class: 'input', type: 'text', value: current, autocomplete: 'off' });
        input.addEventListener('change', () => {
          try {
            store.overridePart(binding.instanceId, slot.templateNodeId, { dataBinding: input.value.trim() });
          } catch (error) { app.toast((error as Error).message, 'error'); }
        });
        controls.push(field('Signal', input));
        controls.push(el('div', { class: 'override-state' },
          badge(overridden ? 'overridden' : 'inherited', overridden ? 'warn' : 'neutral'),
          overridden
            ? button('Restore', () => {
                store.clearPartOverride(binding.instanceId, slot.templateNodeId, 'dataBinding');
              }, 'ghost', 'Return to the template binding')
            : null,
        ));
      }
      return el('div', { class: 'override-row' }, ...controls);
    });
    return [section('Instance parameters', ...rows)];
  }

  /**
   * Publishing a module: the selected subtree becomes a reusable part. Its own
   * geometry stays in the template; part instances inside it become pinned
   * child templates, so their internal motion and versions stay addressable
   * instead of being baked into the parent.
   */
  function moduleSection(node: DraftNode): HTMLElement | undefined {
    // A part instance cannot be a module root (its nodes belong to a template),
    // so the action is not offered at all rather than offered and refused.
    if (store.state.draft.partBindings?.some((binding) => binding.nodeIds.includes(node.id))) return undefined;
    const stored = moduleDrafts.get(node.id);
    const partId = stored?.partId ?? moduleIdOf(node.id);
    const latest = store.parts.latest(partId);
    const version = stored?.version ?? (latest ? bumpVersion(latest.version, 'patch') : '1.0.0');

    const versionInput = el('input', { class: 'input', type: 'text', autocomplete: 'off', value: version });
    const idInput = el('input', { class: 'input', type: 'text', autocomplete: 'off', value: partId });
    const failed = (): boolean => moduleError?.nodeId === node.id;
    // The button names the version it will create, so "the form says 1.0.1 but
    // the last publish was 1.0.0" cannot be read as "already published".
    let publishButton: HTMLButtonElement;
    const syncLabel = (): void => {
      if (!publishButton) return;
      publishButton.textContent = `Publish module ${versionInput.value.trim() || '…'}`;
    };
    const remember = (): void => {
      moduleDrafts.set(node.id, { partId: idInput.value.trim(), version: versionInput.value.trim() });
      syncLabel();
      // Editing the fields is the only way out of a rejection, so clear it and
      // give the button back instead of leaving a dead control on screen.
      if (failed()) {
        moduleError = undefined;
        renderInspector();
      }
    };
    idInput.addEventListener('change', remember);
    versionInput.addEventListener('change', remember);

    const publish = button(`Publish module ${versionInput.value}`, () => {
      try {
        const template = store.publishComponent({
          partId: idInput.value.trim(),
          version: versionInput.value.trim(),
          rootNodeId: node.id,
        });
        const pinned = template.components?.length ?? 0;
        moduleError = undefined;
        moduleStatus.set(node.id, `Published ${template.partId}@${template.version}${pinned > 0 ? ` · ${pinned} pinned part${pinned > 1 ? 's' : ''}` : ''}`);
        // Point the form at the next publish, like the Parts editor does; the
        // status line and the button label keep the fact of this one.
        moduleDrafts.set(node.id, { partId: template.partId, version: bumpVersion(template.version, 'patch') });
        app.toast(`Published ${template.partId}@${template.version}${pinned > 0 ? ` · ${pinned} pinned part${pinned > 1 ? 's' : ''}` : ''}`);
        renderInspector();
      } catch (cause) {
        moduleError = { nodeId: node.id, message: cause instanceof Error ? cause.message : String(cause) };
        moduleStatus.delete(node.id);
        // A green "Published" left over from the last attempt would sit right
        // next to this rejection and read as "it published anyway".
        for (const stale of document.querySelectorAll('.toasts .toast-info')) stale.remove();
        renderInspector();
      }
    }, 'primary');
    publishButton = publish;
    publish.disabled = failed();

    const status = moduleStatus.get(node.id);
    // A version clash is the one rejection with an obvious next step; offering
    // it beats telling the operator to "publish a new version instead".
    const suggestion = latest ? bumpVersion(latest.version, 'patch') : undefined;
    const useSuggestion = failed() && suggestion && suggestion !== versionInput.value.trim()
      // "Set version to" reads as an edit of the field, not as a publish: the
      // filled button next to a disabled publish used to look like the action.
      ? button(`Set version to ${suggestion}`, () => {
          versionInput.value = suggestion;
          versionInput.dispatchEvent(new Event('change'));
        }, 'primary', `Fills in the next free version, ${suggestion}`)
      : undefined;

    return section(
      'Module',
      el('p', { class: 'muted note', text: 'Publish this subtree as a reusable part. Part instances inside it are recorded as pinned child templates.' }),
      // Same rule as the Parts editor, stated before the click rather than as a
      // rejection: two publish surfaces must not teach different rules.
      el('p', { class: 'hint', text: 'Versions are immutable — republish with a new number.' }),
      field('Part id', idInput),
      // After a successful publish the box points at the next version, so it
      // must not be labelled as the version that was just written.
      field(latest ? 'Next version' : 'Version', versionInput),
      ...(status ? [el('p', { class: 'module-status', text: `✓ ${status}${suggestion ? ` · next ${suggestion}` : ''}` })] : []),
      ...(failed()
        ? [el('p', { class: 'module-error', role: 'alert', text: moduleError!.message })]
        : []),
      el('div', { class: 'button-row' }, ...(useSuggestion ? [useSuggestion] : []), publish),
    );
  }

  function showUpgradeDialog(preview: ReturnType<typeof previewRebind>, onConfirm: () => void): void {
    // A "Published v2" toast left over from the Parts view contradicts the
    // dialog's statement that the published definition is untouched.
    for (const stale of document.querySelectorAll('.toasts .toast-info')) stale.remove();
    const id = `part-upgrade-${Math.random().toString(36).slice(2, 9)}`;
    const cancel = el('button', {
      class: 'btn btn-ghost btn-compact', type: 'submit', value: 'cancel', text: 'Keep current', autofocus: '',
    });
    const confirm = el('button', {
      class: 'btn btn-danger btn-compact', type: 'submit', value: 'confirm', text: 'Upgrade',
    });
    const dialog = el('dialog', {
      class: 'confirm-popover', 'aria-labelledby': `${id}-title`, 'aria-describedby': `${id}-detail`,
    },
      el('h1', { id: `${id}-title`, class: 'confirm-title', text: 'Upgrade part template' }),
      el('div', { class: 'upgrade-version-row' },
        el('code', { class: 'upgrade-version-from', text: `${preview.instanceId}@${preview.from.version}` }),
        el('span', { class: 'upgrade-arrow', 'aria-hidden': 'true', text: '→' }),
        el('code', { class: 'upgrade-version-to', text: preview.to.version }),
      ),
      el('dl', { id: `${id}-detail`, class: 'upgrade-detail' },
        el('dt', { text: 'Replaced nodes' }),
        el('dd', { text: `${preview.nodeCountBefore} before, ${preview.nodeCountAfter} after. Replaced: ${preview.removedNodeIds.join(', ')}` }),
        el('dt', { text: 'Motion tracks' }),
        el('dd', { text: preview.replacedTrackIds.length ? preview.replacedTrackIds.join(', ') : 'None' }),
        el('dt', { text: 'Dropped overrides' }),
        el('dd', { text: preview.droppedOverrides.join(', ') || 'None' }),
        ...(preview.dependencyChanges.length === 0 ? [] : [
          el('dt', { text: 'Pinned sub-assemblies' }),
          el('dd', {
            class: 'upgrade-dependency-change',
            text: preview.dependencyChanges
              .map((item) => `${item.partId}: ${item.from || 'new'} → ${item.to || 'removed'}`)
              .join(', '),
          }),
        ]),
      ),
      el('p', { class: 'upgrade-risk', text: 'Undo returns to the previous version. The published definition is not touched until you export.' }),
      el('form', { method: 'dialog', class: 'confirm-actions' }, cancel, confirm),
    );
    dialog.addEventListener('close', () => {
      const accepted = dialog.returnValue === 'confirm';
      dialog.returnValue = '';
      dialog.remove();
      if (accepted) onConfirm();
    }, { once: true });
    document.body.append(dialog);
    dialog.showModal();
  }

  /**
   * Review every available upgrade in one native modal. Each row is a real
   * labelled checkbox; the safe action keeps focus so a stray Enter cannot
   * commit a batch nobody read.
   */
  function showBatchUpgradeDialog(
    targets: readonly { instanceId: string; toVersion: string }[],
    onConfirm: (selected: typeof targets) => void,
  ): void {
    for (const stale of document.querySelectorAll('.toasts .toast-info')) stale.remove();
    const id = `batch-upgrade-${Math.random().toString(36).slice(2, 9)}`;
    const catalog = buildCatalog(store.state.catalog.map((entry) => entry.manifest));
    let review;
    try {
      review = previewBatchUpgrade(store.state.draft, targets, store.parts, catalog);
    } catch (error) {
      app.toast((error as Error).message, 'error');
      return;
    }

    const cancel = el('button', {
      class: 'btn btn-ghost btn-compact', type: 'submit', value: 'cancel', text: 'Keep current', autofocus: '',
    });
    // Upgrading is reversible and never touches the published definition, so it
    // is the primary action here — not the solid red reserved for removal.
    const confirm = el('button', {
      class: 'btn btn-primary btn-compact', type: 'submit', value: 'confirm', text: `Upgrade ${targets.length} instances`,
    });
    const checkboxes: HTMLInputElement[] = [];
    const scopeBefore = review.items.reduce((sum, item) => sum + item.nodeCountBefore, 0);
    const scopeAfter = review.items.reduce((sum, item) => sum + item.nodeCountAfter, 0);
    const scopeNode = el('dd', {
      text: `${scopeBefore} → ${scopeAfter} nodes · ${review.replacedTracks} motion tracks`,
    });
    const intro = el('p', {
      class: 'confirm-message',
      text: `${review.items.length} instances can move to a newer template version.`,
    });
    // Select-all mirrors the rows both ways: checked when every row is on,
    // indeterminate when some are. Without it a long batch means ticking each
    // row and no way to say "just the three I unchecked".
    const selectAll = el('input', {
      type: 'checkbox', id: `${id}-all`, checked: true, 'aria-label': 'Select all upgrades',
    });
    const selectedCount = el('span', { class: 'batch-selected-count', 'aria-live': 'polite' });
    selectAll.addEventListener('change', () => {
      for (const box of checkboxes) {
        box.checked = selectAll.checked;
        box.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
    const syncConfirm = (): void => {
      const chosen = review.items.filter((_, index) => checkboxes[index]?.checked);
        confirm.textContent = chosen.length === 0 ? 'Select upgrades'
        : `Upgrade ${chosen.length} ${chosen.length === 1 ? 'instance' : 'instances'}`;
      confirm.disabled = chosen.length === 0;
      const total = checkboxes.length;
      selectAll.checked = chosen.length === total && total > 0;
      selectAll.indeterminate = chosen.length > 0 && chosen.length < total;
      selectedCount.textContent = `${chosen.length} of ${total} selected`;
      // The scope is what the operator is about to commit, not what was
      // initially offered. Leaving it at the all-selected total would hide
      // the consequence of unchecking a row.
      const before = chosen.reduce((sum, item) => sum + item.nodeCountBefore, 0);
      const after = chosen.reduce((sum, item) => sum + item.nodeCountAfter, 0);
      const tracks = chosen.reduce((sum, item) => sum + item.replacedTrackIds.length, 0);
      scopeNode.textContent = chosen.length === 0
        ? 'No upgrades selected'
        : `${before} → ${after} nodes · ${tracks} motion tracks`;
      intro.textContent = chosen.length === review.items.length
        ? `${review.items.length} bound instances can move to a newer template version.`
        : `${chosen.length} of ${review.items.length} bound instances selected.`;
    };
    const rows = review.items.map((item, index) => {
      const input = el('input', { type: 'checkbox', id: `${id}-${index}`, checked: true });
      const skipped = el('span', { class: 'batch-skipped', text: 'Skipped', hidden: true });
      input.addEventListener('change', () => {
        const row = input.closest('tr');
        row?.classList.toggle('is-excluded', !input.checked);
        // A 14px checkbox is a weak signal for "this row will not be applied";
        // name the state so the table cannot be read as "all rows upgrade".
        skipped.hidden = input.checked;
        syncConfirm();
      });
      checkboxes.push(input);
      // Cost as a delta, not two numbers joined by an arrow: on a same-shaped
      // part "1 → 1 nodes" says nothing about what changes.
      const delta = item.nodeCountAfter - item.nodeCountBefore;
      const nodeCost = delta === 0
        ? 'same node count'
        : `${delta > 0 ? '+' : ''}${delta} ${Math.abs(delta) === 1 ? 'node' : 'nodes'}`;
      // Say what else changes: a bare node count leaves the operator without a
      // reason to review one row over another.
      // What actually changed inside the template: a node count alone hides a
      // moved pivot or a widened limit, which is the part that changes motion.
      // Exact before → after for each field that moved: "1 limits" still leaves
      // the operator guessing, and the pivot is what changes how it moves.
      const changed = [...item.fieldChanges.notes];
      if (item.fieldChanges.addedNodes) changed.push(`+${item.fieldChanges.addedNodes} nodes`);
      if (item.fieldChanges.removedNodes) changed.push(`-${item.fieldChanges.removedNodes} nodes`);
      const detail = [
        changed.length ? changed.join('; ') : nodeCost,
        item.replacedTrackIds.length ? `${item.replacedTrackIds.length} motion ${item.replacedTrackIds.length === 1 ? 'track' : 'tracks'}` : '',
        item.droppedOverrides.length ? `${item.droppedOverrides.length} overrides dropped` : '',
        item.movesDependencies
          ? `sub-assemblies: ${item.dependencyChanges.map((change) => `${change.partId} ${change.from || 'new'}→${change.to || 'removed'}`).join(', ')}`
          : '',
      ].filter(Boolean).join(' · ');
      return el('tr', {},
        el('td', {}, el('label', { for: input.id }, input)),
        el('th', { scope: 'row' },
          // Show the expanded node id so the row can be matched to the scene
          // tree; an instance id alone is not visible anywhere in the UI.
          // Instance id first (what the tree and the upgrade bar name), then the
          // expanded root id (what the tree row actually carries). Two similar
          // node ids alone are too easy to confuse.
          el('span', { class: 'batch-instance' },
            el('strong', { class: 'batch-instance-id', text: item.instanceId }),
            el('code', { class: 'batch-node-id', text: item.removedNodeIds[0] ?? '' }),
            skipped,
          ),
          el('span', { class: 'batch-part' },
            el('span', { text: item.partId }),
            el('strong', { class: 'batch-version-span', text: `${item.from.version} → ${item.to.version}` }),
          ),
        ),
        el('td', { class: 'batch-cost', text: detail }),
      );
    });
    const table = el('table', { class: 'batch-upgrade-table' },
      el('caption', { class: 'sr-only', text: 'Available part template upgrades' }),
      el('thead', {}, el('tr', {},
        el('th', { scope: 'col' }, el('label', { for: selectAll.id, class: 'batch-select-all' }, selectAll,
          el('span', { class: 'sr-only', text: 'Select all' }))),
        el('th', { scope: 'col', text: 'Instance / version' }),
        // "Changes", not "Cost": the column lists what moves in the template
        // (limits, pivot, signal), and "cost" reads as a price to pay.
        el('th', { scope: 'col', text: 'Changes' }),
      )),
      el('tbody', {}, ...rows),
    );
    const wrapper = el('div', {
      class: 'batch-table-wrapper', role: 'region', 'aria-labelledby': `${id}-title`, tabindex: '0',
    }, table);
    const dialog = el('dialog', {
      class: 'confirm-popover batch-upgrade-dialog',
      'aria-labelledby': `${id}-title`, 'aria-describedby': `${id}-detail`,
    },
      el('div', { class: 'batch-title-row' },
        el('h1', { id: `${id}-title`, class: 'confirm-title', text: 'Review part upgrades' }),
        selectedCount,
      ),
      intro,
      wrapper,
      el('dl', { id: `${id}-detail`, class: 'batch-summary' },
        el('dt', { text: 'Scope' }),
        scopeNode,
        ...(review.droppedOverrides || review.dependencyChanges ? [
          el('dt', { text: 'Review' }),
          el('dd', { text: `${review.droppedOverrides} overrides dropped · ${review.dependencyChanges} sub-assembly version changes` }),
        ] : []),
      ),
      // "Every upgrade" read as "all upgrades in the assembly"; this batch is
      // the scope, and saying so keeps the undo promise exact.
      el('p', { class: 'upgrade-risk', text: 'One undo reverts this batch. Published definitions are not touched until you export.' }),
      el('form', { method: 'dialog', class: 'confirm-actions' }, cancel, confirm),
    );
    dialog.addEventListener('close', () => {
      const accepted = dialog.returnValue === 'confirm';
      dialog.returnValue = '';
      dialog.remove();
      if (!accepted) return;
      const chosen = targets.filter((_, index) => checkboxes[index]?.checked);
      if (chosen.length) onConfirm(chosen);
    }, { once: true });
    // Seed the count and the select-all state before the first paint.
    syncConfirm();
    document.body.append(dialog);
    dialog.showModal();
  }

  function nodeSection(): HTMLElement {
    const node = store.selected;
    if (!node) {
      return section('Node', el('p', { class: 'muted', text: 'Select a node in the scene tree to edit its placement and joint.' }));
    }

    const { draft } = store.state;
    const parentOptions: { value: string; label: string }[] = [{ value: '', label: '— root —' }];
    for (const candidate of draft.nodes) {
      if (candidate.id === node.id) continue;
      if (isDescendant(draft, candidate.id, node.id)) continue;
      parentOptions.push({ value: candidate.id, label: candidate.id });
    }

    const parentSelect = selectInput(parentOptions, node.parentId ?? '', (next) => {
      try {
        // The node disappears under a folded parent, so the change looks like
        // a deletion until the new branch is opened.
        if (next) folded.delete(next);
        store.move(node.id, next || undefined);
        // A stale "Connected …" line would contradict the new parent shown in
        // this very panel; an info toast replaces the previous result.
        app.toast(next ? `Moved ${node.id} under ${next}` : `Moved ${node.id} to the root`);
      } catch (error) {
        app.toast((error as Error).message, 'error');
      }
    });

    const world = worldPose(draft, node.id);
    const sections = [
      section(
        'Node',
        // The bar pinned above this section already carries the name, its
        // occurrence code and the joint type, 40 px away and always in view.
        // Repeating the three of them here spent a third of the first screen on
        // the same identity twice, and the panel read as two panels.
        el(
          'p',
          { class: 'muted note node-source' },
          el('span', { class: 'node-source-label', text: 'Source' }),
          el('span', { text: node.assetId }),
          // The occurrence id is 32 characters and the panel is 318: it gets its
          // own line rather than wrapping after the slash, which read as a
          // broken path.
          node.assetNodeId
            ? el('span', { class: 'node-source-copy' }, copyOccurrence(node.assetNodeId))
            : null,
        ),
        field('Parent', parentSelect),
        field('Position (m)', positionRow(node)),
        field('Authored rotation (°)', rotationEditor(node)),
        el('p', {
          class: 'muted note',
          text: `World: X ${world.position[0].toFixed(3)} · Y ${world.position[1].toFixed(3)} · Z ${world.position[2].toFixed(3)} m`,
        }),
        el(
          'div',
          { class: 'button-row' },
          (() => {
            const armed = viewport?.isNodePlacementArmed ?? false;
            const move = button(
              'Move',
              () => {
                const next = !(viewport?.isNodePlacementArmed ?? false);
                viewport?.armNodePlacement(next);
                app.toast(next
                  ? 'Move mode on — drag the part; empty space still orbits'
                  : 'Move mode off');
                renderInspector();
              },
              armed ? 'primary' : 'ghost',
              armed
                ? 'Move mode is on: drag the part, or click to cancel'
                : 'Drag the selected part on a horizontal plane; its rotation is kept',
            );
            move.setAttribute('aria-pressed', String(armed));
            return move;
          })(),
          button('Focus', () => viewport?.focusPoint(focusPointOf(node), 0.55), 'ghost', 'Frame this part where its geometry is'),
          // The eye is a hover control on the row; these are where an operator
          // who has never hovered finds the same two actions, with their keys.
          (() => {
            const hiddenNow = hidden.has(node.id);
            return button(
              hiddenNow ? 'Show (H)' : 'Hide (H)',
              () => toggleHidden(node.id),
              'ghost',
              hiddenNow ? 'Bring this part back into the scene' : 'Take this part out of the scene, keeping it in the document',
            );
          })(),
          (() => {
            const isolating = isolated === node.id;
            return button(
              isolating ? 'Exit isolation (I)' : 'Isolate (I)',
              () => (isolating ? showEveryNode() : isolate(node.id)),
              'ghost',
              isolating ? 'Bring every other part back' : 'Hide every part that is not in this one’s module',
            );
          })(),
        ),
        // On its own line, always. Sharing the row above meant "Isolate (I)"
        // turning into "Exit isolation (I)" pushed the delete onto a second row
        // and moved every section below it down 26 px — under the pointer that
        // had just clicked it.
        // A wrong connection must be undoable without deleting the part:
        // detaching keeps the nodes and the world pose, and only clears the
        // parent that Connect created.
        ...(node.parentId
          ? [el('div', { class: 'button-row' },
            button('Detach from parent', () => {
              try {
                store.move(node.id, undefined);
                app.toast(`Detached ${node.id} — keeps its world position`);
              } catch (error) {
                app.toast((error as Error).message, 'error');
              }
            }, 'ghost', 'Clear the parent while keeping this part where it is'),
          )]
          : []),
        el(
          'div',
          { class: 'button-row is-destructive' },
          button('Remove node', () => store.remove(node.id), 'danger'),
        ),
      ),
      constraintEditor(node),
    ];

    const part = partSection(node);
    if (part) sections.push(part);
    // Publishing a module is a structural action on the selected node, like
    // Detach and Remove, so it belongs next to Node rather than under a long
    // scroll: a rejected publish has to be visible where it was attempted.
    // Part instances do not offer it at all, so the common instance-editing
    // flow keeps Joint/Preview where they were.
    const module = moduleSection(node);
    if (module) sections.splice(1, 0, module);
    sections.push(motionSection(node));
    return el('div', {}, ...sections);
  }

  function publishSection(): HTMLElement {
    const result = store.preflight();
    const empty = result.stats.nodes === 0;
    const blockedByPivot = pivotStray;
    hasPreflightWarnings = result.warnings.length > 0;
    const ready = result.ok && !empty && result.warnings.length === 0 && !blockedByPivot;
    const warningsOnly = result.ok && !empty && !blockedByPivot && !ready;
    const items: HTMLElement[] = [
      el(
        'div',
        {
          class: 'publish-verdict',
          'data-tone': ready ? 'ok' : warningsOnly && !blockedByPivot ? 'warn' : 'error',
        },
        el('strong', {
          text: empty
            ? 'Empty assembly'
            : ready
              ? 'Ready to publish'
              : blockedByPivot
                ? 'Blocked — pivot outside the part'
                : warningsOnly
                  ? 'Ready with warnings'
                  : 'Blocked',
        }),
        el('span', {
          text: empty
            ? 'Add at least one part before exporting or publishing.'
            : blockedByPivot
              ? 'Restore the pivot in Joint, or use Focus part in the viewport. Local export stays available.'
              : `${countLabel(result.stats.nodes, 'node')} · ${countLabel(result.stats.joints, 'joint')} · ${countLabel(result.stats.bindings, 'binding')} · ${countLabel(result.stats.triangles, 'triangle')}`,
        }),
      ),
      el(
        'div',
        { class: 'kv-grid compact' },
        kv('Nodes', String(result.stats.nodes)),
        kv('Joints', String(result.stats.joints)),
        kv('Bindings', String(result.stats.bindings)),
        kv('Keys', String(result.stats.motionKeys)),
        kv('Assets', String(result.stats.assets)),
        kv('Triangles', formatCount(result.stats.triangles)),
        kv('Units', 'm'),
      ),
    ];

    if (result.validation.issues.length > 0) {
      items.push(el('h4', { class: 'subhead', text: 'Validation' }));
      items.push(
        el(
          'ul',
          { class: 'issue-list' },
          ...result.validation.issues.map((issue) =>
            el('li', {}, el('code', { text: issue.path || '(document)' }), el('span', { text: issue.message })),
          ),
        ),
      );
    }

    if (result.unresolved.length > 0) {
      items.push(el('h4', { class: 'subhead', text: 'Unresolved assets' }));
      items.push(
        el(
          'ul',
          { class: 'issue-list' },
          ...result.unresolved.map((item) =>
            el('li', {}, el('code', { text: item.nodeId }), el('span', { text: `${item.assetId} (${item.reason})` })),
          ),
        ),
      );
    }

    // The verdict already says the assembly is empty; repeating it as a warning
    // makes one condition look like two.
    const warnings = result.warnings.filter((warning) => !(empty && warning.code === 'empty-assembly'));
    if (warnings.length > 0) {
      items.push(el('h4', { class: 'subhead', text: 'Warnings' }));
      items.push(el('ul', { class: 'issue-list warn' }, ...warnings.map((warning) => el('li', { text: warning.message }))));
    }

    const filePicker = el('input', { class: 'file-picker', type: 'file', accept: 'application/json,.json' });
    filePicker.addEventListener('change', () => {
      const file = filePicker.files?.[0];
      if (file) void importDocument(file);
      filePicker.value = '';
    });

    const exportButton = button('Export JSON', () => exportDocument(), 'primary');
    // Export is local: a bad pivot blocks publishing, not saving a copy for
    // debugging. Only the registry release is gated.
    exportButton.disabled = empty;
    if (empty) exportButton.title = 'Add a part before exporting';
    const copyButton = button('Copy', () => {
      const text = serializeDefinition(store.preflight().definition);
      void navigator.clipboard.writeText(text).then(
        () => app.toast('Definition copied'),
        () => app.toast('Clipboard unavailable', 'warn'),
      );
    }, 'ghost');
    copyButton.disabled = empty;
    if (empty) copyButton.title = 'Add a part before copying';

    items.push(
      el(
        'div',
        { class: 'button-row' },
        exportButton,
        button('Import JSON', () => filePicker.click(), 'ghost'),
        copyButton,
        app.exampleUrl
          ? button('Load example', () => {
              void loadExample();
            }, 'ghost')
          : el('span'),
        filePicker,
      ),
    );

    return section('Publish', ...items);
  }

  // --------------------------------------------------------------- registry
  //
  // Publishing is optional: without a URL, Export JSON is still the whole
  // story. With one, the panel becomes the version list a runtime reads.

  const registryConfig = readRegistryConfig();
  let registryView: { versions: RegistryVersion[]; error?: string; busy?: boolean } = { versions: [] };

  function registryBase(): string {
    return registryConfig.url.replace(/\/+$/, '');
  }

  async function registryFetch(path: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
    const base = registryBase();
    if (!base) throw new Error('Set the registry URL first.');

    const headers: Record<string, string> = {};
    if (init.body) headers['content-type'] = 'application/json';
    if (registryConfig.token) headers.authorization = `Bearer ${registryConfig.token}`;

    const response = await fetch(`${base}${path}`, { ...init, headers });
    const text = await response.text();
    let body: Record<string, unknown> | undefined;
    try {
      body = (text ? JSON.parse(text) : undefined) as Record<string, unknown> | undefined;
    } catch {
      // A dev server or a wrong URL answers with its HTML shell. Reporting
      // "Unexpected token '<'" tells the operator nothing.
      throw new Error(
        response.ok
          ? 'That URL returned HTML, not the registry API. Check the registry URL.'
          : `Registry returned ${response.status} and no JSON. Check the registry URL.`,
      );
    }
    if (!response.ok) {
      const detail = (body?.error as { message?: string } | undefined)?.message;
      throw new Error(detail ?? `${response.status} ${response.statusText}`);
    }
    return body ?? {};
  }

  async function refreshRegistry(quiet = false): Promise<void> {
    if (!registryBase()) {
      registryView = { versions: [] };
      renderInspector();
      return;
    }
    try {
      const payload = await registryFetch(
        `/assemblies/${encodeURIComponent(store.state.draft.assemblyId)}/versions`,
      );
      registryView = { versions: (payload.versions as RegistryVersion[]) ?? [] };
    } catch (error) {
      // "Not found" is the normal state for a document that was never
      // published; showing it as an error would be noise on first open.
      // The first probe is quiet for the same reason: a dev server that
      // answers HTML should not greet an empty document with a red parser error.
      const message = (error as Error).message;
      registryView = {
        versions: [],
        ...(quiet || /(404|Unknown assembly)/.test(message) ? {} : { error: message }),
      };
    }
    renderInspector();
  }

  async function publishToRegistry(): Promise<void> {
    const result = store.preflight();
    if (!result.ok) {
      app.toast('Fix the validation issues before publishing — the registry checks the same contract.', 'warn');
      return;
    }

    try {
      const payload = await registryFetch('/assemblies', {
        method: 'POST',
        body: JSON.stringify({ definition: result.definition }),
      });
      const record = payload.assembly as { version: string; active: boolean };
      app.toast(
        `Published v${record.version}${record.active ? ' (live)' : ' (dormant — activate it when ready)'}`,
      );
      await refreshRegistry();
    } catch (error) {
      app.toast(`Publish failed — ${(error as Error).message}`, 'error');
    }
  }

  async function activateVersion(version: string): Promise<void> {
    try {
      await registryFetch(`/assemblies/${encodeURIComponent(store.state.draft.assemblyId)}/activate`, {
        method: 'POST',
        body: JSON.stringify({ version }),
      });
      app.toast(`Activated v${version} — a runtime picks it up on reload`);
      await refreshRegistry();
    } catch (error) {
      app.toast(`Activation failed — ${(error as Error).message}`, 'error');
    }
  }

  function registrySection(): HTMLElement {
    const urlInput = el('input', {
      class: 'input',
      type: 'text',
      placeholder: 'http://127.0.0.1:8790',
      value: registryConfig.url,
    });
    const tokenInput = el('input', {
      class: 'input',
      type: 'password',
      placeholder: 'optional bearer token',
      value: registryConfig.token,
    });

    const apply = (): void => {
      registryConfig.url = urlInput.value.trim();
      registryConfig.token = tokenInput.value.trim();
      writeRegistryConfig(registryConfig);
      void refreshRegistry();
    };
    urlInput.addEventListener('change', apply);
    tokenInput.addEventListener('change', apply);

    const rows = registryView.versions.map((item) =>
      el(
        'div',
        { class: 'version-row' },
        el('code', { text: `v${item.version}` }),
        el('span', { class: 'muted', text: new Date(item.publishedAt).toLocaleString() }),
        item.active ? badge('live', 'ok') : button('Activate', () => void activateVersion(item.version), 'ghost'),
      ),
    );

    const empty = store.state.draft.nodes.length === 0;
    const publishButton = button(
      'Publish',
      () => void publishToRegistry(),
      registryBase() && !pivotStray && !hasPreflightWarnings ? 'primary' : 'ghost',
    );
    publishButton.disabled = empty || !registryBase() || pivotStray;
    if (empty) publishButton.title = 'Add a part before publishing';
    else if (pivotStray) publishButton.title = 'Restore the pivot before publishing';
    else if (!registryBase()) publishButton.title = 'Set a registry URL first';

    const publishNote = hasPreflightWarnings
      ? el('span', {
          class: 'note is-warn',
          text: `${store.preflight().warnings.length} warning${store.preflight().warnings.length === 1 ? '' : 's'} — review Publish before releasing`,
          title: hasPreflightWarnings
            ? store.preflight().warnings.map((item) => item.message).join('\n')
            : '',
        })
      : el('span');

    return section(
      'Registry',
      field('URL', urlInput),
      field('Token', tokenInput),
      el('p', {
        class: 'muted note',
        text: 'The token is kept in this tab only and is cleared when the tab closes. Use a least-privilege registry token over HTTPS.',
      }),
      el(
        'div',
        { class: 'button-row' },
        publishButton,
        el('span', {
          class: 'muted note',
          text: empty
            ? 'Add a part before publishing.'
            : registryBase()
              ? registryView.versions.length === 0
                ? 'No published versions yet.'
                : `${registryView.versions.length} published version(s)`
              : 'Optional. Publishing makes this version loadable by a twin.',
        }),
      ),
      ...(rows.length > 0 ? [el('div', { class: 'version-list' }, ...rows)] : []),
      ...(registryView.error
        ? [el('p', { class: 'issue', text: `Registry — ${registryView.error}` })]
        : []),
    );
  }

  function exportDocument(): void {    const result = store.preflight();
    if (!result.ok) app.toast('Exporting a document the runtime will reject — see the issues above.', 'warn');
    const blob = new Blob([serializeDefinition(result.definition)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = el('a', { href: url, download: 'Assembly_Definition.json' });
    link.click();
    URL.revokeObjectURL(url);
    // The marker means "changed since this document left Studio".
    store.markExported();
  }

  async function loadExample(): Promise<void> {
    if (!app.exampleUrl) return;
    try {
      const response = await fetch(app.exampleUrl);
      if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
      const document_ = parseAssemblyDefinition(await response.json());
      store.openDocument(document_);
      app.toast(`Opened ${document_.assemblyId} v${document_.version} as a document`);
    } catch (error) {
      app.toast(`Could not load the example — ${(error as Error).message}`, 'error');
    }
  }

  /**
   * Open a document the runtime already accepts. Export is only half a round
   * trip: without this, a definition could leave Studio and never come back.
   * It opens as its own document rather than overwriting what is on screen.
   */
  async function importDocument(file: File): Promise<void> {
    try {
      const definition = parseAssemblyDefinition(JSON.parse(await file.text()));
      store.openDocument(definition);

      const known = new Set(store.state.catalog.map((entry) => entry.assetId));
      const missing = [...new Set(definition.nodes.map((node) => node.assetId))].filter(
        (assetId) => !known.has(assetId),
      );
      if (missing.length > 0) {
        // The document is valid, but the viewport cannot mount these parts.
        app.toast(
          `Opened ${definition.assemblyId} v${definition.version} — assets missing from the library: ${missing.join(', ')}`,
          'warn',
        );
      } else {
        app.toast(`Opened ${definition.assemblyId} v${definition.version}`);
      }
    } catch (error) {
      app.toast(`Could not import — ${(error as Error).message}`, 'error');
    }
  }

  function kv(key: string, value: string): HTMLElement {
    return el('div', { class: 'kv' }, el('span', { class: 'kv-key', text: key }), el('span', { class: 'kv-value', text: value }));
  }

  /**
   * The two halves of a node id: the name an operator reads, and the occurrence
   * code that tells five identical valves apart.
   *
   * Imports glue them together (`dn80_vana_flan_2_9f207f10`) because the id has
   * to be unique on its own; the code is split back off here so it can render as
   * a tag against the name instead of vanishing into an ellipsis. After a rename
   * the glue is gone, but the code still comes from `assetNodeId` — the link back
   * to the CAD part must survive the operator's naming.
   */
  function idParts(node: DraftNode): { label: string; code: string } {
    const code = node.assetNodeId ? occurrenceCode(node.assetNodeId) : '';
    const glued = code !== '' && node.id.endsWith(`_${code}`);
    return { label: glued ? node.id.slice(0, -(code.length + 1)) : node.id, code };
  }

  /**
   * The pinned identity bar doubles as the rename control.
   *
   * An id is written into `Assembly_Definition.json`, so it cannot carry CJK or
   * punctuation; the input therefore names the rule rather than silently
   * mangling what was typed. `size` tracks the content because a fixed-width
   * field either clips a long name or floats far from a short one.
   */
  function nodeIdentity(node: DraftNode): HTMLElement {
    const { label, code } = idParts(node);
    const input = el('input', {
      class: 'node-name',
      type: 'text',
      value: label,
      size: Math.max(4, label.length),
      spellcheck: 'false',
      autocomplete: 'off',
      'aria-label': 'Node name',
      title: `Rename ${node.id} — Enter to save, Esc to cancel`,
    });
    // One note slot, two jobs: the key hints while the field has focus, the
    // reason once a name is refused. Two stacked rows would push the whole
    // inspector down for a message that is gone a second later.
    const note = el('p', { class: 'node-identity-note', id: 'node-name-note' });
    const showNote = (text: string, tone: 'muted' | 'error' | 'hint'): void => {
      note.textContent = text;
      note.dataset.tone = tone;
    };
    // No rule summary here: a hint that lists the wrong characters is worse than
    // no hint. The rule is stated when a name is actually refused.
    const HINT = 'Enter to save · Esc to cancel';
    // The bar always says what it is for. A prompt that only appears on focus is
    // a prompt nobody reads before deciding where to click.
    const PROMPT = 'Click the name to rename it';
    showNote(PROMPT, 'hint');
    const fit = (): void => {
      input.size = Math.max(4, input.value.length);
    };
    // `inFlight` only guards re-entry: a successful rename re-renders the
    // inspector, and the detached input's blur must not start a second edit.
    // It is cleared on failure, because a refused name is the one case where
    // the operator has to be able to try again in the same field.
    let inFlight = false;

    const commit = (): void => {
      if (inFlight || !input.isConnected) return;
      const typed = input.value;
      if (typed === label) return;
      // Captured before the draft is touched: `renameNode` rewrites `node.id` in
      // place, so comparing afterwards always says "nothing changed" — and the
      // view's own ids (selection, hidden, isolation) have to be carried across
      // the render that fires in between.
      const previousId = node.id;
      const before = captureIds();
      inFlight = true;
      try {
        const newId = store.rename(previousId, typed);
        // Fold state, a posed preview and the import baseline are UI state keyed
        // by id, so the rename cannot move them: an unfolded branch would snap
        // shut and a previewed pose would forget it ever existed.
        const preview = previews.get(previousId);
        if (preview !== undefined && newId !== previousId) {
          previews.delete(previousId);
          previews.set(newId, preview);
        }
        if (folded.delete(previousId)) folded.add(newId);
        if (knownNodeIds.delete(previousId)) knownNodeIds.add(newId);
        if (newId !== previousId) remapNodeIds([[previousId, newId]], before);
        // The name now appears in the tree, the inspector, the viewport card and
        // the export, all of which repaint without saying anything. One line
        // confirms the edit landed, and names the value it landed as.
        // Display names, not a synthesised `label_code` that the panel never
        // shows next to the name it replaced.
        app.toast(
          newId === previousId ? `Kept the name ${newId}` : `Renamed ${label} to ${newId}`,
          'info',
        );
      } catch (error) {
        // Inline, not a toast: the reason belongs against the field that was
        // refused. The corner toast also lands on the assembly controls here.
        input.classList.add('is-invalid');
        input.value = typed;
        fit();
        // Caret to the end rather than select-all: a selection paints over the
        // red field and hides exactly the state the operator needs to see.
        input.setSelectionRange(typed.length, typed.length);
        showNote((error as Error).message, 'error');
        input.setAttribute('aria-invalid', 'true');
      } finally {
        inFlight = false;
      }
    };

    input.addEventListener('input', () => {
      input.classList.remove('is-invalid');
      input.removeAttribute('aria-invalid');
      showNote(HINT, 'hint');
      fit();
    });
    input.addEventListener('focus', () => {
      input.select();
      if (!input.classList.contains('is-invalid')) showNote(HINT, 'hint');
    });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        commit();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        input.value = label;
        fit();
        input.classList.remove('is-invalid');
        input.removeAttribute('aria-invalid');
        input.blur();
        // Cancelling used to be pixel-identical to never having typed, so
        // "Escape worked" and "Escape was ignored" looked the same.
        showNote(`Reverted to ${label}`, 'muted');
        setTimeout(() => {
          if (input.isConnected && !input.classList.contains('is-invalid')) showNote(PROMPT, 'hint');
        }, 1400);
      }
    });
    input.addEventListener('blur', () => {
      commit();
      // A successful rename re-renders the bar and this element goes with it;
      // restoring the prompt here only matters for the refused case.
      if (input.isConnected && !input.classList.contains('is-invalid')) showNote(PROMPT, 'hint');
    });

    return el(
      'div',
      { class: 'node-identity', 'data-node-id': node.id },
      el(
        'div',
        { class: 'node-identity-row' },
        // "Name", not "Editing": the bar is not a mode, it is the one place this
        // part's id can be changed, and the field beside it already says so.
        el('span', { class: 'node-identity-label', text: 'Name' }),
        pencilIcon(),
        input,
        code
          ? el('code', {
              class: 'node-identity-code',
              text: code,
              title: `Occurrence ${node.assetNodeId} — kept from CAD, so the part stays traceable after a rename`,
            })
          : null,
        badge(node.constraint, node.constraint === 'fixed' ? 'neutral' : 'accent'),
      ),
      note,
    );
  }

  /** A pencil, because a dashed underline alone was not read as "editable". */
  function pencilIcon(): SVGSVGElement {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'node-name-icon');
    svg.setAttribute('viewBox', '0 0 12 12');
    svg.setAttribute('width', '12');
    svg.setAttribute('height', '12');
    svg.setAttribute('aria-hidden', 'true');
    const stroke = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    stroke.setAttribute('d', 'M2.2 9.8l.3-1.9 5.2-5.2 1.6 1.6-5.2 5.2-1.9.3z');
    stroke.setAttribute('fill', 'none');
    stroke.setAttribute('stroke', 'currentColor');
    stroke.setAttribute('stroke-width', '1.2');
    stroke.setAttribute('stroke-linejoin', 'round');
    const tip = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    tip.setAttribute('d', 'M7 3.4l1.6 1.6');
    tip.setAttribute('stroke', 'currentColor');
    tip.setAttribute('stroke-width', '1.2');
    svg.append(stroke, tip);
    return svg;
  }

  /**
   * What the inspector shows when more than one row is picked.
   *
   * The per-node sections all edit *one* node — a joint, a pivot, a pair of
   * anchors — so they are not narrowed down here, they are put away. What
   * survives is what a set of parts can answer together: how many, which ones,
   * and the three things you do to a batch.
   */
  function multiSelectionSection(ids: readonly string[]): HTMLElement {
    const { draft } = store.state;
    const byId = new Map(draft.nodes.map((node) => [node.id, node]));
    const parentIds = new Set(draft.nodes.map((node) => node.parentId).filter(Boolean));
    const parts = ids.filter((id) => !parentIds.has(id)).length;
    const nodes = ids.flatMap((id) => {
      const node = byId.get(id);
      return node ? [node] : [];
    });
    const shown = nodes.slice(0, 6);
    const rest = nodes.length - shown.length;
    // Counted from the rows themselves, not from `selectedId`: a batch can be
    // half out of the scene, and a button that says "Hide 7" when seven of them
    // are already gone reads as a click that did nothing.
    const outCount = nodes.filter((node) => hidden.has(node.id)).length;
    const inCount = nodes.length - outCount;
    // A removed node hands its children to its own parent; say how many before
    // the click, because the document changes shape without the viewport moving.
    const lifted = nodes.reduce((sum, node) => {
      if (!parentIds.has(node.id)) return sum;
      return sum + draft.nodes.filter(
        (child) => child.parentId === node.id && !ids.includes(child.id),
      ).length;
    }, 0);

    const remove = button('Remove…', () => {}, 'danger');
    remove.addEventListener('click', () => {
      const count = ids.length;
      const emphasis =
        lifted > 0
          ? `${count} ${count === 1 ? 'node leaves' : 'nodes leave'} the document, and ${lifted} ${lifted === 1 ? 'child moves' : 'children move'} up a level with them.`
          : `${count} ${count === 1 ? 'node leaves' : 'nodes leave'} the document.`;
      confirmPopover({
        anchor: remove,
        title: `Remove ${count} ${count === 1 ? 'node' : 'nodes'}?`,
        message: emphasis,
        detail:
          outCount > 0
            ? `${outCount} of them ${outCount === 1 ? 'is' : 'are'} already out of the scene, so the viewport will not change. Ctrl+Z brings the whole batch back in one step.`
            : 'Ctrl+Z brings the whole batch back in one step.',
        confirmLabel: `Remove ${count}`,
        onConfirm: () => {
          // The selection is view state keyed by id; the ids are about to stop
          // resolving, so let it go before the store redraws around it.
          selection = new Set();
          selectionAnchor = undefined;
          const removed = store.removeMany(ids);
          app.toast(`Removed ${removed} ${removed === 1 ? 'node' : 'nodes'} — Ctrl+Z restores them`, 'info');
        },
      });
    });

    const lines: (HTMLElement | string)[] = [
      el(
        'p',
        { class: 'multi-count' },
        el('strong', { text: `${nodes.length} ${nodes.length === 1 ? 'node' : 'nodes'}` }),
        el('span', {
          class: 'muted',
          text: parts === nodes.length ? ' selected' : ` selected · ${parts} parts, ${nodes.length - parts} modules`,
        }),
      ),
    ];
    lines.push(
      el(
        'ul',
        { class: 'multi-list' },
        ...(() => {
          // Grouped by parent without grouping the markup: the path is printed
          // when it changes, so seven siblings show it once and a batch that
          // spans two modules shows both. Repeating `ball_valve_2inch_flange_s150 ›`
          // down seven rows is noise, and dropping it entirely would make the
          // batch a column of hashes.
          let lastParentId = '\u0000';
          return shown.map((node) => {
            const { label, code } = idParts(node);
            const parentId = node.parentId ?? '';
            const parent = parentId !== lastParentId && node.parentId ? byId.get(node.parentId) : undefined;
            lastParentId = parentId;
            return el(
              'li',
              { title: node.id },
              parent
                ? el('span', { class: 'multi-list-parent', text: `${idParts(parent).label} ›` })
                : null,
              el('span', { class: 'multi-list-name', text: label }),
              code ? el('code', { text: code }) : null,
            );
          });
        })(),
      ),
    );
    if (rest > 0) lines.push(el('p', { class: 'muted note', text: `and ${rest} more` }));

    // Renaming a batch is the answer to a CAD export where forty parts are all
    // called `unnamed`: one word turns the tree from a column of hashes into
    // something scannable, and the occurrence code stays on the row as the
    // traceable half. The preview is what makes it safe to press.
    const labels = new Set(nodes.map((node) => idParts(node).label));
    const uniform = labels.size === 1 ? [...labels][0] : undefined;
    const pad = Math.max(2, String(nodes.length).length);
    const base = el('input', {
      class: 'input multi-rename-input',
      type: 'text',
      value: uniform && uniform !== 'unnamed' ? uniform : '',
      placeholder: 'name for these, e.g. bolt',
      'aria-label': 'Name for the batch',
      spellcheck: 'false',
      autocomplete: 'off',
    });
    const preview = el('p', { class: 'multi-rename-preview', 'aria-live': 'polite' });
    const plan = (value: string): string[] | Error => {
      try {
        return nodes.map((_, index) =>
          nodeIdFromName(`${value}_${String(index + 1).padStart(pad, '0')}`),
        );
      } catch (error) {
        return error as Error;
      }
    };
    const rename = button('Rename', () => {}, 'ghost', 'Give every selected node this name plus a number');
    const refreshRename = (): void => {
      const value = base.value.trim();
      if (!value) {
        preview.dataset.tone = 'hint';
        preview.textContent = `numbers them _01 to _${String(nodes.length).padStart(pad, '0')}`;
        rename.disabled = true;
        return;
      }
      const names = plan(value);
      if (names instanceof Error) {
        preview.dataset.tone = 'error';
        preview.textContent = names.message;
        rename.disabled = true;
        return;
      }
      preview.dataset.tone = 'hint';
      preview.textContent =
        names.length <= 4
          ? names.join(' · ')
          : `${names.slice(0, 3).join(' · ')} … ${names[names.length - 1]}`;
      rename.disabled = false;
    };
    rename.addEventListener('click', () => {
      const value = base.value.trim();
      // Snapshot first: the store's render runs between the edit and the remap.
      const before = captureIds();
      try {
        const pairs = store.renameMany(nodes.map((node) => node.id), value);
        if (pairs.length === 0) return;
        remapNodeIds(pairs, before);
        app.toast(
          `Renamed ${pairs.length} nodes — ${pairs[0]?.[1]} to ${pairs[pairs.length - 1]?.[1]}`,
          'info',
        );
      } catch (error) {
        preview.dataset.tone = 'error';
        preview.textContent = (error as Error).message;
      }
    });
    base.addEventListener('input', refreshRename);
    base.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      if (!rename.disabled) rename.click();
    });
    refreshRename();
    lines.push(el('div', { class: 'multi-rename' }, base, rename), preview);

    // Each button says how many it would move and refuses when that is none:
    // "Hide 7" beside seven rows that are already gone is a click with no reply.
    const hide = button(
      inCount === 0 ? 'All out of the scene' : `Hide ${inCount} (H)`,
      hideSelection,
      'ghost',
      'Take all of these out of the scene, keeping them in the document',
    );
    hide.disabled = inCount === 0;
    const show = button(
      outCount === 0 ? 'All in the scene' : `Show ${outCount}`,
      showSelection,
      'ghost',
      'Bring back whichever of these are out of the scene',
    );
    show.disabled = outCount === 0;

    lines.push(
      el('div', { class: 'button-row' }, hide, show),
      el('div', { class: 'button-row is-destructive' }, remove),
      el('p', {
        class: 'muted note',
        text: 'Position, rotation, joint and anchors belong to one part. Pick a single row to edit them.',
      }),
    );

    return section('Selection', ...lines);
  }

  /** Which node the inspector last rendered; a change resets the scroll. */
  let inspectorSelection: string | undefined;

  function renderInspector(): void {
    // Keeping the scroll is right for an edit to the same part, but wrong when
    // the operator selects a different one: they land mid-panel with Parent and
    // the joint above the fold. A new selection starts at the identity bar.
    const selectionChanged = inspectorSelection !== store.state.selectedId;
    inspectorSelection = store.state.selectedId;
    const scroll = selectionChanged ? 0 : inspector.scrollTop;
    // The old nodes are about to be discarded; a stale handle would write the
    // playhead's value into a detached input.
    previewSlider = undefined;
    previewReadout = undefined;
    jointReadout = undefined;
    pivotLive = undefined;
    pivotStray = false;
    // A field may be focused while its own change handler asks for a redraw.
    // Blur it first, while it is still attached, so its blur handlers run
    // against a live DOM instead of a subtree that is being detached.
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && inspector.contains(focused)) focused.blur();
    clear(inspector);
    clear(previewDock);
    const picked = selectedIds();
    const multi = picked.length > 1;
    const selected = store.state.draft.nodes.find((node) => node.id === store.state.selectedId);
    const identity = selected && !multi ? nodeIdentity(selected) : undefined;
    // The joint is what the operator came here to edit; document metadata is
    // still present, but it no longer owns the first screen.
    const blocks = multi
      ? [multiSelectionSection(picked), assemblySection(), publishSection(), registrySection()]
      : [
          ...(identity ? [identity] : []),
          nodeSection(),
          assemblySection(),
          snapSection(),
          measureSection(),
          publishSection(),
          registrySection(),
        ];
    inspector.append(
      ...blocks.filter((block): block is HTMLElement => block !== undefined),
    );
    inspector.scrollTop = scroll;

    const preview = selected && !multi ? previewEditor(selected) : undefined;
    previewDock.hidden = !preview;
    previewDock.classList.toggle('is-invalid', pivotStray);
    app.statusOverride = pivotStray
      ? { text: 'blocked: pivot outside the part', tone: 'error' }
      : undefined;
    app.refreshStatus();
    if (preview) previewDock.append(preview);
    if (pivotStray) {
      previewDock.append(
        el('div', {
          class: 'preview-error',
          text: 'Preview paused — restore the pivot before posing this joint.',
        }),
      );
    }
  }

  // ---------------------------------------------------------------- overlay

  function renderOverlay(): void {
    clear(overlay);
    if (!viewportError) return;

    overlay.append(
      el(
        'div',
        { class: 'stage-error' },
        el('strong', { text: 'Renderer unavailable' }),
        el('p', { text: viewportError }),
        el('p', { class: 'muted', text: 'Studio needs WebGL2. The library and publish panel still work.' }),
      ),
    );
  }

  // ------------------------------------------------------------------ wiring

  function renderAll(): void {
    const empty = store.state.draft.nodes.length === 0;
    stageEmpty.hidden = !empty;
    browseButton.hidden = empty;
    // No parts, no tools: section and explode on an empty document are dead
    // controls, and a fly-out left open from the previous document is worse.
    rail.element.hidden = empty;
    cube.element.hidden = empty;

    if (viewport && (empty || lastActiveId !== store.state.activeId)) {
      viewport.setSection({ enabled: false, offset: 0 });
      viewport.setExplode(0);
      viewport.setExplodeMode('parts');
    }
    // treeView.activeId is module-scoped: it distinguishes a real document
    // switch from a remount after visiting the asset library, where the draft
    // grew while this view was unmounted and IS an import.
    // An empty activeId means this is the first mount, not a document switch:
    // assets may have been imported while the view was unmounted, so those
    // nodes are a genuine import and must be folded. Only a *known* document
    // changing resets the baseline.
    const docChanged = treeView.activeId !== '' && treeView.activeId !== store.state.activeId;
    if (docChanged) {
      inspector.scrollTop = 0;
      folded.clear();
      treeView.query = '';
      treeSearch.value = '';
      // A different document's nodes are not an import: adopt them as the new
      // baseline so opening a document never folds its tree behind the user.
      knownNodeIds = new Set(store.state.draft.nodes.map((node) => node.id));
      treeView.activeId = store.state.activeId;
      // Visibility is view state, like the cut and the explosion: carrying a
      // hidden set into another assembly would hide parts nobody touched.
      hidden = new Set();
      isolated = undefined;
      selection = new Set();
      selectionAnchor = undefined;
      viewport?.showAllNodes();
      // Poses and the playhead belong to the document that authored them.
      previews.clear();
      // So does a computed field: its samples were placed against the geometry
      // that is no longer on screen, and an in-flight run must not land on it.
      viewport?.clearPressure(false);
      if (motionUi.frame !== 0) cancelAnimationFrame(motionUi.frame);
      motionUi.frame = 0;
      motionUi.playing = false;
      motionUi.elapsed = 0;
      motionUi.time = 0;
    } else {
      // An import happens while this view is unmounted (the library is a
      // different route), so the delta is computed from the persisted baseline.
      // Only the new subtree roots are folded; existing branches keep their
      // state. addAllParts selects the first new root, which is where focus goes.
      const current = store.state.draft.nodes;
      const added = current.filter((node) => !knownNodeIds.has(node.id));
      if (added.length > 0) {
        const addedIds = new Set(added.map((node) => node.id));
        for (const node of added) {
          const parentIsNew = node.parentId !== undefined && addedIds.has(node.parentId);
          if (!parentIsNew) folded.add(node.id);
        }
        const selected = store.state.selectedId;
        if (selected && addedIds.has(selected)) pendingFocusId = selected;
      }
      knownNodeIds = new Set(current.map((node) => node.id));
    }
    lastActiveId = store.state.activeId;
    // Adopt the document this view opened with. Until this was set, the first
    // switch after mount compared against '' and took the import path, so the
    // presentation state of the previous assembly (including a computed field)
    // survived one document change.
    if (treeView.activeId === '') treeView.activeId = store.state.activeId;
    treeView.knownNodeIds = knownNodeIds;

    previews.forEach((_, nodeId) => {
      if (!store.state.draft.nodes.some((node) => node.id === nodeId)) previews.delete(nodeId);
    });
    // The measurement pickers are built from the draft, so settle the choice
    // before rendering them rather than showing a stale node for one frame.
    normalizeMeasure();
    // Before the tree renders: a row that undo or a delete took away must not
    // stay in the selection, and a viewport click selects a row this view has
    // never heard of.
    syncSelection();
    renderTree();
    syncFoldAllButton();
    if (pendingFocusId) {
      // The import selected its first new root; put keyboard focus there and
      // scroll it into view so the user lands on what they just added.
      const row = treeBody.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(pendingFocusId)}"]`);
      pendingFocusId = undefined;
      row?.focus({ preventScroll: true });
      row?.scrollIntoView({ block: 'nearest' });
    }
    renderInspector();
    renderOverlay();
    applyScene();
    renderMotionBar();
    // Show what the document's clip starts with, so an opened action reads as
    // posed rather than as a static assembly that happens to have keyframes.
    if (motionOf(store.state.draft) && (docChanged || !motionUi.seeded)) {
      motionUi.seeded = true;
      seekMotion(0, true);
    }
    // A reparenting can make Modules mean something it did not a moment ago.
    rail.render();
  }

  renderAll();

  // Views and fit: the same keys as the viewer. Removed when the route changes,
  // otherwise every visit would add another listener.
  const onKey = (event: KeyboardEvent): void => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target instanceof HTMLElement ? event.target : undefined;
    if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;

    const view = VIEW_KEYS[event.key];
    if (view) {
      event.preventDefault();
      viewport?.setView(view);
    } else if (event.key === 'Home' || event.key === '0') {
      event.preventDefault();
      viewport?.frameAll(true);
    } else if (event.key === 's' || event.key === 'S') {
      event.preventDefault();
      rail.toggleSection();
    } else if (event.key === 'e' || event.key === 'E') {
      event.preventDefault();
      rail.toggleExplode();
    } else if (event.key === 'p' || event.key === 'P') {
      event.preventDefault();
      rail.togglePressure();
    } else if (event.key === 'h' || event.key === 'H') {
      // `H` hides what is selected, `Shift+H` brings everything back — the same
      // pair the viewer uses, so muscle memory crosses the two front-ends.
      event.preventDefault();
      if (event.shiftKey) showEveryNode();
      // A batch is hidden, not toggled: half of forty rows being out is not a
      // state a single key should try to invert.
      else if (selection.size > 1) hideSelection();
      else if (store.state.selectedId) toggleHidden(store.state.selectedId);
    } else if (event.key === 'i' || event.key === 'I') {
      event.preventDefault();
      const selected = store.state.selectedId;
      if (!selected) return;
      // Pressing it again leaves the mode rather than re-isolating the same
      // part: a toggle is what a bare key is expected to be.
      if (isolated === selected) showEveryNode();
      else isolate(selected);
    } else if (event.key === ' ' || event.code === 'Space') {
      // Space is the transport, but only when there is an action to play:
      // swallowing scroll on a static document would be a surprise.
      if (motionOf(store.state.draft)) {
        event.preventDefault();
        if (motionUi.playing) pauseMotion();
        else playMotion();
      }
    }
  };
  document.addEventListener('keydown', onKey);

  const unsubscribe = store.subscribe(renderAll);

  // Fetch the version list once per visit when a registry is configured; the
  // inspector renders immediately with what it has.
  if (registryBase()) void refreshRegistry(true);

  return () => {
    document.removeEventListener('keydown', onKey);
    unsubscribe();
    // Both loops outlive the view otherwise: the motion player keeps writing
    // poses, and the renderer keeps drawing a canvas nobody can see. The stage
    // itself is reused — only its frame loop is stopped — so returning to this
    // route does not rebuild the device or decode every GLB again.
    if (motionUi.frame !== 0) cancelAnimationFrame(motionUi.frame);
    motionUi.frame = 0;
    motionUi.playing = false;
    viewport?.suspend();
    viewport?.element.remove();
  };
}
