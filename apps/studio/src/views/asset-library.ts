/**
 * Asset library view.
 *
 * Design-time only: it lists what the pipeline produced, and what a part's
 * authored offset is. It never reads telemetry and never opens a socket.
 */
import { formatCount, occurrenceCode, partDisplayName, type CatalogPart } from '@twinkit/authoring';

import type { StudioApp } from '../app';
import type { LibraryAsset } from '../library';
import { REMOVED_ASSETS_CHANGED, REMOVED_ASSETS_KEY, readRemovedAssets, writeRemovedAssets } from '../removed-assets';
import { confirmPopover, dismissConfirm } from '../ui/confirm';
import { badge, button, clear, el, formatBytes } from '../ui/dom';
import { COLLAPSE_KEY, collapseIcon, panelCollapseRail, readCollapsed, writeCollapsed } from '../ui/panel-collapse';
import { PartPreviewCard } from '../ui/part-preview';

/** Bumped per mount; see REMOVED_ASSETS_CHANGED. */
let libraryMounts = 0;

export function mountAssetLibrary(root: HTMLElement, app: StudioApp): () => void {  const { store } = app;
  // The alert names the action that failed, so "Nothing was changed" can only
  // ever be read against the thing the operator just tried to do.
  const storageErrorText = el('span', { class: 'asset-storage-error-text' });
  const dismissStorageError = button('Dismiss', () => { storageError.hidden = true; }, 'ghost');
  dismissStorageError.classList.add('btn-compact');
  // "…and try again" has to be a control, not an instruction to open another
  // panel: Retry repeats the exact write that just failed.
  let retryStorage: (() => void) | undefined;
  const retryStorageError = button('Retry', () => retryStorage?.(), 'ghost');
  retryStorageError.classList.add('btn-compact');
  retryStorageError.hidden = true;
  const storageError = el(
    'div',
    { class: 'issue asset-storage-error', role: 'alert' },
    storageErrorText,
    el('div', { class: 'asset-storage-error-actions' }, retryStorageError, dismissStorageError),
  );
  storageError.hidden = true;
  let removedIds = new Set<string>();
  // Identifies this mount in REMOVED_ASSETS_CHANGED, so a write made here does
  // not render the list twice (once by the caller, once by the listener).
  const instanceId = ++libraryMounts;
  try {
    removedIds = readRemovedAssets();
  } catch {
    showStorageError('Could not read removed assets in this browser. No saved removals have been applied.');
  }
  let selectedId = availableEntries()[0]?.assetId;
  let filter = '';
  /** Per-asset part filter. Reset on selection: a query from another asset's parts means nothing here. */
  let partFilter = '';
  const checkedIds = new Set<string>();
  const selectionCount = el('span', { class: 'asset-selection-count', role: 'status', 'aria-live': 'polite' });
  const selectionError = el('p', { class: 'issue', role: 'alert' });
  selectionError.hidden = true;
  const createSelected = button('Create document', () => {
    try {
      store.createDocumentFromAssets([...checkedIds]);
      app.creatingDocument = false;
      app.navigate('#/assembly');
    } catch (error) {
      selectionError.textContent = error instanceof Error ? error.message : String(error);
      selectionError.hidden = false;
    }
  }, 'ghost');
  createSelected.disabled = true;
  const selectVisible = button('Select visible', () => {
    for (const entry of visibleEntries()) checkedIds.add(entry.assetId);
    syncChecks();
  }, 'ghost');
  const clearSelection = button('Clear selection', () => {
    checkedIds.clear();
    syncChecks();
  }, 'ghost');
  const blankDocument = button('Start blank', () => {
    store.createDocument();
    app.creatingDocument = false;
    app.navigate('#/assembly');
  }, 'ghost');
  const cancel = button('Cancel', () => {
    app.creatingDocument = false;
    app.navigate(store.state.draft.nodes.length ? '#/assembly' : '#/assets');
  }, 'ghost');
  cancel.hidden = !app.creatingDocument;

  // One card for the whole view: at most one part is hovered, and the renderer
  // behind it holds a GPU device that must be released with the view.
  const partPreview = new PartPreviewCard();

  const list = el('div', { class: 'asset-list' });
  const details = el('div', { class: 'asset-details' });
  /** The scope pill in the details header; kept in sync without rebuilding it. */
  let scopeBadge: HTMLElement | undefined;
  const search = el('input', { class: 'input', type: 'search', placeholder: 'Filter assets…', 'aria-label': 'Filter assets' });
  const assetCount = badge('', 'accent');
  /**
   * Catalog problems have a permanent home in the panel that owns them.
   *
   * They used to appear only in the "No asset library" empty state, plus one
   * startup toast quoting the first message. A library with 20 healthy assets
   * and one broken manifest therefore looked clean: the toast was gone before
   * anyone asked why a part was missing. A closed `<details>` keeps the row
   * compact and readable by screen readers; expanding it lists every issue.
   */
  const issueCount = store.state.catalogIssues.length;
  /**
   * The report lives in a popover, not inline in the 300 px sidebar.
   *
   * Six rounds of UI review converged on one structural problem: any detail
   * expanded inside the sidebar pushed asset cards off screen, so the panel
   * stopped being able to show the very assets the error was about. A popover
   * keeps the list intact and dismisses with Esc / outside click (native
   * `popover="auto"`), while still being a permanent, visible entry point.
   */
  const issuesButton = button(
    `⚠ ${issueCount} library issue${issueCount === 1 ? '' : 's'} — review`,
    () => {}, 'ghost',
    'Open the catalog problem report',
  );
  issuesButton.classList.add('asset-issues-button');
  issuesButton.hidden = issueCount === 0;
  const issueList = el('div', { class: 'asset-issue-list' });
  const issuesPopover = el('div', {
    class: 'asset-issues-popover',
    id: 'asset-issues-report',
    popover: 'auto',
    'aria-label': 'Catalog problems',
  });
  issuesButton.setAttribute('popovertarget', issuesPopover.id);
  const copyLibraryCommand = button('Copy rebuild command', () => {
    void navigator.clipboard?.writeText('pnpm --filter @twinkit/studio library').catch(() => {});
    copyLibraryCommand.textContent = 'Copied';
    window.setTimeout(() => { copyLibraryCommand.textContent = 'Copy rebuild command'; }, 1500);
  }, 'primary', 'Copy the command that rebuilds the asset catalog');
  copyLibraryCommand.classList.add('btn-compact');
  const closeIssues = button('Close', () => issuesPopover.hidePopover(), 'ghost', 'Close this report');
  closeIssues.classList.add('btn-compact', 'asset-issues-close');
  issuesPopover.append(
    el('div', { class: 'asset-issues-head' },
      el('h3', { text: `${issueCount} rejected manifest${issueCount === 1 ? '' : 's'}` }),
      closeIssues),
    el('p', { class: 'muted note', text: 'Rejected manifests never enter the list, so there is no card to select. Fix the source manifest and rebuild the catalog.' }),
  );
  for (const issue of store.state.catalogIssues) {
    // Each problem is a disclosure: the outer line names the asset, opening it
    // shows the full validator detail. Nothing is truncated or hidden behind
    // an ambiguous scroll region.
    const [heading, ...detail] = issue.message.split('\n');
    const item = el('details', { class: 'asset-issue' });
    item.append(el('summary', { class: 'asset-issue-head' },
      issue.assetId ? el('code', { text: `${issue.assetId} — ` }) : null,
      el('span', { text: heading ?? issue.code })));
    if (detail.length > 0) {
      item.append(el('pre', { class: 'asset-issue-detail', text: detail.join('\n').trim() }));
    }
    issueList.append(item);
  }
  issuesPopover.append(issueList, el('div', { class: 'asset-issue-actions' }, copyLibraryCommand));
  const restoreRemoved = button('Restore removed', () => restoreAll(), 'ghost');
  restoreRemoved.classList.add('asset-restore');
  search.addEventListener('input', () => {
    filter = search.value.trim().toLowerCase();
    renderList();
    // The preview says whether it survived the filter and whether its bulk
    // action is still allowed; both are decided from `filter`.
    renderDetails();
  });

  /**
   * Collapse/expand for the library sidebar. Same rail as the scene tree: a
   * 36 px column with the panel's name and one control that brings it back.
   * Collapsing hides the panel and shows the rail in the same grid column, so
   * the main panel keeps its width — only its left neighbour changes identity.
   */
  const libraryCollapsed = readCollapsed(COLLAPSE_KEY.library);
  const libraryCollapseButton = el(
    'button',
    {
      class: 'icon-btn library-collapse',
      type: 'button',
      title: 'Collapse the asset library',
      'aria-label': 'Collapse the asset library',
      'aria-expanded': 'true',
      'aria-controls': 'asset-library-panel',
    },
    collapseIcon(false),
  );

  const libraryPanel = el(
    'aside',
    { class: 'panel panel-side', id: 'asset-library-panel' },
    el('header', { class: 'panel-head' },
      el('h2', { text: 'Asset library' }),
      assetCount,
      el('div', { class: 'panel-head-actions' }, libraryCollapseButton)),
    el('div', { class: 'panel-body' }, search, issuesButton, restoreRemoved, storageError,
      el('div', { class: 'asset-bulk-actions' }, selectVisible, clearSelection, selectionCount), list),
  );

  const libraryRail = panelCollapseRail('Asset library', COLLAPSE_KEY.library, (collapsed) => {
    writeCollapsed(COLLAPSE_KEY.library, collapsed);
    applyLibraryCollapsed(collapsed);
  });

  function applyLibraryCollapsed(collapsed: boolean): void {
    libraryPanel.hidden = collapsed;
    libraryRail.hidden = !collapsed;
    libraryCollapseButton.replaceChildren(collapseIcon(collapsed));
    libraryCollapseButton.title = collapsed ? 'Expand the asset library' : 'Collapse the asset library';
    libraryCollapseButton.setAttribute('aria-label', libraryCollapseButton.title);
    libraryCollapseButton.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  }

  libraryCollapseButton.addEventListener('click', () => {
    const collapsed = !libraryPanel.hidden;
    writeCollapsed(COLLAPSE_KEY.library, collapsed);
    applyLibraryCollapsed(collapsed);
  });

  // The rail shares the sidebar's grid column: when the panel is hidden the
  // rail takes the column, and the grid's auto-placement keeps the main panel
  // at the same width either way.
  const libraryView = el(
    'div',
    { class: 'view view-library' },
    libraryPanel,
    libraryRail,
    el('section', { class: 'panel panel-main' },
      el('div', { class: 'asset-create-bar' },
        el('div', { class: 'asset-create-intro' },
          el('h2', { text: app.creatingDocument ? 'New document' : 'Create from assets' }),
          el('p', { class: 'muted note', text: 'Check multiple assets to import all their parts into a new document. Existing documents stay unchanged.' })),
        el('div', { class: 'details-actions' }, createSelected, blankDocument, cancel), selectionError), details),
    issuesPopover,
  );
  // Apply the persisted state before the first paint.
  if (libraryCollapsed) applyLibraryCollapsed(true);

  root.append(libraryView);

  function showStorageError(message: string): void {
    storageErrorText.textContent = message;
    retryStorageError.hidden = !retryStorage;
    storageError.hidden = false;
  }

  function persistRemoved(next: Set<string>, action: 'remove' | 'restore', retry?: () => void): boolean {
    try {
      writeRemovedAssets(next);
    } catch {
      retryStorage = retry;
      showStorageError(action === 'restore'
        ? 'Could not save the restore in this browser. The asset list is unchanged.'
        : 'Could not save the removal in this browser. Nothing was changed.');
      return false;
    }
    removedIds = next;
    retryStorage = undefined;
    storageError.hidden = true;
    // Another mount may be holding the list on screen — an Undo in a toast
    // outlives its view. Tell it; `storage` does not fire in this window.
    window.dispatchEvent(new CustomEvent(REMOVED_ASSETS_CHANGED, { detail: instanceId }));
    return true;
  }

  /**
   * Put every hidden asset back. One path for the sidebar button and the empty
   * state: an empty state that names the way out has to offer it, not describe
   * a button in another panel.
   */
  function restoreAll(): void {
    const count = removedIds.size;
    if (!persistRemoved(new Set(), 'restore', () => restoreAll())) return;
    refreshRemoved();
    search.focus();
    app.toast(`Restored ${count} ${count === 1 ? 'asset' : 'assets'} on this device.`);
  }

  function availableEntries(): LibraryAsset[] {
    return store.state.catalog.filter((entry) => !removedIds.has(entry.assetId));
  }

  function visibleEntries(): LibraryAsset[] {
    return availableEntries().filter((entry) => !filter ||
      `${entry.assetId} ${entry.displayName}`.toLowerCase().includes(filter));
  }

  function reconcileSelection(): void {
    const available = availableEntries();
    for (const id of checkedIds) {
      if (!available.some((entry) => entry.assetId === id)) checkedIds.delete(id);
    }
    if (!available.some((entry) => entry.assetId === selectedId)) {
      selectedId = available[0]?.assetId;
      partFilter = '';
    }
  }

  function refreshRemoved(): void {
    dismissConfirm();
    partFilter = '';
    reconcileSelection();
    renderList();
    renderDetails();
  }

  function restoreOne(entry: LibraryAsset): void {
    let next: Set<string>;
    try {
      next = readRemovedAssets();
    } catch {
      showStorageError('Could not read removed assets in this browser. Nothing was changed.');
      return;
    }
    next.delete(entry.assetId);
    if (!persistRemoved(next, 'restore', () => restoreOne(entry))) return;
    refreshRemoved();
    app.toast(`Restored “${entry.displayName}” on this device only.`);
  }

  function performRemove(entry: LibraryAsset): void {
    const entries = visibleEntries();
    const nextId = entries[entries.findIndex((item) => item.assetId === entry.assetId) + 1]?.assetId;
    let next: Set<string>;
    try {
      next = readRemovedAssets();
    } catch {
      showStorageError('Could not read removed assets in this browser. Nothing was changed.');
      return;
    }
    next.add(entry.assetId);
    if (!persistRemoved(next, 'remove', () => performRemove(entry))) return;
    refreshRemoved();
    const nextCard = [...list.querySelectorAll<HTMLButtonElement>('.asset-card')]
      .find((card) => card.dataset.assetId === nextId);
    (nextCard ?? search).focus();
    // The way back belongs on the message that reports the change; the sidebar
    // button restores everything, which is not what a single mistake needs.
    app.toast(`Removed “${entry.displayName}” on this device only.`, 'info', { label: 'Undo', run: () => restoreOne(entry) });
  }

  function removeAsset(entry: LibraryAsset, anchor: HTMLButtonElement): void {
    const alsoChecked = [...checkedIds].filter((id) => id !== entry.assetId).length;
    confirmPopover({
      anchor,
      title: `Remove ${entry.displayName}?`,
      // The name is already the title; repeating it here doubled the height of
      // the question and pushed the buttons out of the popover.
      message: 'Remove this asset from the Asset Library in this browser on this device only?',
      // Say what the question does *not* cover: with two assets ticked, the
      // operator has to be able to tell "remove this one" from "remove both".
      detail: `${alsoChecked
        ? `Only this asset is removed — the other ${alsoChecked} checked ${alsoChecked === 1 ? 'asset stays' : 'assets stay'} checked. `
        : ''}Files and existing assemblies stay unchanged; Restore removed brings it back.`,
      confirmLabel: 'Remove',
      onConfirm: () => performRemove(entry),
    });
  }

  function syncChecks(): void {
    for (const input of list.querySelectorAll<HTMLInputElement>('.asset-check')) {
      input.checked = checkedIds.has(input.value);
      input.closest('.asset-item')?.classList.toggle('is-checked', input.checked);
    }
    const hiddenCount = [...checkedIds].filter((id) => !visibleEntries().some((entry) => entry.assetId === id)).length;
    selectionCount.textContent = `${checkedIds.size} selected${hiddenCount ? ` · ${hiddenCount} hidden by filter` : ''}`;
    createSelected.textContent = checkedIds.size ? `Create document (${checkedIds.size})` : 'Create document';
    createSelected.disabled = checkedIds.size === 0;
    // Two jobs live on this page: adding to the open draft (browse mode) and
    // importing assets into a new one (create mode). Only the mode's own job
    // gets the accent, so the two never compete for the same click.
    const creating = app.creatingDocument && checkedIds.size > 0;
    createSelected.classList.toggle('btn-primary', creating);
    createSelected.classList.toggle('btn-ghost', !creating);
    createSelected.title = checkedIds.size === 0
      ? 'Tick at least one asset to import its parts into a new document'
      : `Create a document from ${checkedIds.size} asset${checkedIds.size === 1 ? '' : 's'}`;
    // Ticking a box is exactly the moment the previewed asset changes meaning;
    // the pill must follow without waiting for the next details render.
    if (scopeBadge && selectedId) {
      const isSelected = checkedIds.has(selectedId);
      scopeBadge.textContent = isSelected ? 'Selected — will be imported' : 'Preview only — not selected';
      scopeBadge.classList.toggle('is-selected', isSelected);
    }
    clearSelection.disabled = checkedIds.size === 0;
    selectVisible.disabled = visibleEntries().length === 0;
  }

  function renderList(): void {
    clear(list);
    const entries = visibleEntries();
    assetCount.textContent = String(availableEntries().length);
    restoreRemoved.hidden = removedIds.size === 0;
    restoreRemoved.textContent = `Restore removed (${removedIds.size})`;
    syncChecks();

    if (entries.length === 0) {
      const message = store.state.catalog.length === 0 ? 'No asset catalog.'
        : availableEntries().length === 0 ? 'All assets removed.'
          : `No assets match — ${availableEntries().length} in the library.`;
      list.append(el('div', { class: 'asset-list-empty' },
        el('p', { class: 'muted', text: message }),
        // The list is where the assets went away; the way back belongs here
        // too, not only in the empty state on the other side of the window.
        availableEntries().length === 0
          ? button(`Restore ${removedIds.size} removed`, () => restoreAll(), 'ghost')
          : filter ? button('Clear filter', () => {
            filter = '';
            search.value = '';
            renderList();
            renderDetails();
            search.focus();
          }, 'ghost') : null));
      return;
    }

    for (const entry of entries) {
      const card = el(
        'button',
        { class: `asset-card${entry.assetId === selectedId ? ' is-active' : ''}`, type: 'button', 'data-asset-id': entry.assetId },
        el('div', { class: 'asset-card-title', text: entry.displayName, title: entry.displayName }),
        el(
          'div',
          { class: 'asset-card-meta' },
          el('code', { text: entry.assetId }),
          el('span', { text: `v${entry.version}` }),
        ),
        el(
          'div',
          { class: 'asset-card-stats' },
          el('span', { text: `${formatCount(entry.triangleCount)} tris` }),
          el('span', { text: formatBytes(entry.glb.bytes) }),
          el('span', { text: `${formatCount(entry.parts.length)} parts` }),
        ),
      );
      // Rebuilding the list here would remove the clicked button from the DOM
      // and drop keyboard focus. Toggle the active class in place instead.
      card.addEventListener('click', () => {
        selectedId = entry.assetId;
        // A query typed for another asset's parts means nothing here.
        partFilter = '';
        for (const other of list.querySelectorAll('.asset-card')) {
          other.classList.toggle('is-active', other === card);
        }
        renderDetails();
      });
      const check = el('input', { class: 'asset-check', type: 'checkbox', value: entry.assetId,
        'aria-label': `Select ${entry.displayName}` });
      check.checked = checkedIds.has(entry.assetId);
      check.addEventListener('change', () => {
        if (check.checked) checkedIds.add(entry.assetId);
        else checkedIds.delete(entry.assetId);
        syncChecks();
      });
      const remove = button('Remove', () => removeAsset(entry, remove), 'ghost');
      remove.classList.add('asset-remove');
      remove.setAttribute('aria-label', `Remove ${entry.displayName} (${entry.assetId}) from this browser's Asset Library`);
      list.append(el('div', { class: `asset-item${check.checked ? ' is-checked' : ''}` },
        el('label', { class: 'asset-check-hit', title: `Select ${entry.displayName}` }, check), card, remove));
    }
  }

  function detailRow(label: string, value: string): HTMLElement {
    return el('div', { class: 'kv' }, el('span', { class: 'kv-key', text: label }), el('span', { class: 'kv-value', text: value }));
  }

  /** Wrap the fragment the query matched, so a row says *why* it is here. */
  function appendMarked(node: HTMLElement, text: string, query: string): void {
    const q = query.trim();
    const at = q ? text.toLowerCase().indexOf(q) : -1;
    if (at < 0) {
      node.textContent = text;
      return;
    }
    node.append(
      document.createTextNode(text.slice(0, at)),
      el('mark', { class: 'tree-match', text: text.slice(at, at + q.length) }),
      document.createTextNode(text.slice(at + q.length)),
    );
  }

  /** The occurrence id is the only stable handle on a part; make it copyable. */
  function copyableId(id: string, label: string, query: string): HTMLElement {
    const code = el('code', {});
    appendMarked(code, label, query);
    const control = el(
      'button',
      { class: 'copy-code', type: 'button', title: `Copy ${id}`, 'aria-label': `Copy occurrence id ${id}` },
      code,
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

  /** `occ_…` in the row and in the hover card, from one rule. */
  function occurrenceLabel(part: CatalogPart): string {
    return part.id.startsWith('occ_') ? `occ_${occurrenceCode(part.id)}` : part.id;
  }

  function partRow(entry: LibraryAsset, part: CatalogPart, query: string, depth: number, paused = false): HTMLElement {
    const hasChildren = entry.manifest.nodes.some((node) => node.parentId === part.id);
    // One GLB node cannot be rendered twice: `publish` rejects a second
    // reference. Say so on the row instead of letting the click create a
    // duplicate the preflight has to explain later.
    const placed = !app.creatingDocument && store.state.draft.nodes.some(
      (node) => node.assetId === entry.assetId && (node.assetNodeId ?? entry.manifest.rootId) === part.id,
    );
    const add = button(
      placed ? 'In assembly' : hasChildren ? 'Add whole' : 'Add',
      () => addPart(entry, part),
      'ghost',
    );
    // A row whose asset is hidden by the filter must not stay clickable: the
    // bulk button is paused for that reason, and per-row Add is the same scope.
    add.disabled = app.creatingDocument || placed || paused;
    add.title = paused
      ? 'Hidden by the asset filter — clear the filter to add parts'
      : placed
        ? 'Already placed in this document. Select it in the scene tree to edit it.'
        : hasChildren
          ? 'Add this subtree as one scene node. Use Add all parts for an exploded view of individual parts.'
          : 'Add this part to the assembly';
    add.classList.add('btn-compact');
    // A CAD export repeats names and writes `unnamed` where it has none, so the
    // occurrence id is the only thing that tells those rows apart. It gets its
    // own line: the name answers "what is it", the id answers "which one".
    const occurrence = occurrenceLabel(part);
    const indent = depth > 0 ? { style: `padding-left:${depth * 12}px` } : {};
    const name = el('code', {});
    appendMarked(name, partDisplayName(entry, part), query);
    return el(
      'tr',
      { 'data-part-id': part.id },
      el(
        'td',
        {},
        el('div', { class: 'part-name', ...indent }, name),
        el('div', { class: 'part-occ', ...indent }, copyableId(part.id, occurrence, query)),
      ),
      el('td', {}, badge(part.kind, part.kind === 'part' ? 'neutral' : 'accent')),
      el('td', { class: 'num', text: part.offset.map((value) => value.toFixed(2)).join(', ') }),
      el('td', { class: 'num', text: part.meshIndex === null ? '—' : String(part.meshIndex) }),
      el('td', { class: 'right' },
        paused
          ? el('span', { class: 'part-action-paused', text: 'Paused', title: 'Hidden by the asset filter' })
          : add),
    );
  }

  /**
   * Parts table with its own filter.
   *
   * A skid carries ~95 parts, of which 32 are literally `unnamed`; without a
   * filter the only way to add the right flange is to scroll and guess. The
   * filter matches the occurrence id as well as the name, so a part pasted
   * from a script or an issue can be located here.
   */
  function partsSection(entry: LibraryAsset, paused = false): HTMLElement {
    const parts = entry.parts;
    const body = el('tbody', {});
    const count = el('span', { class: 'tree-result-count', role: 'status', 'aria-live': 'polite' });
    const input = el('input', {
      class: 'input',
      type: 'search',
      placeholder: 'Filter parts by name or occurrence id…',
      value: partFilter,
      'aria-label': 'Filter parts by name or occurrence id',
    });
    const resetFilter = (): void => {
      partFilter = '';
      input.value = '';
      draw();
      input.focus();
    };
    const clearFilter = button('Clear', resetFilter, 'ghost');
    clearFilter.classList.add('btn-compact');
    clearFilter.title = 'Clear the part filter';

    // Depth from the manifest, not from row order: a sub-assembly owns the rows
    // that follow it, and 95 flat rows hide that structure.
    const parents = new Map(entry.manifest.nodes.map((node) => [node.id, node.parentId]));
    const depthOf = (id: string): number => {
      let depth = 0;
      let cursor = parents.get(id);
      while (cursor && depth < 64) {
        depth += 1;
        cursor = parents.get(cursor);
      }
      return depth;
    };

    const draw = (): void => {
      clear(body);
      const query = partFilter.trim().toLowerCase();
      const rows = query
        ? parts.filter((part) =>
            `${partDisplayName(entry, part)} ${part.id}`.toLowerCase().includes(query))
        : parts;
      // Indentation describes ownership, so it only makes sense while the
      // parents are on screen. A filtered row is not "under" anything visible.
      body.append(...rows.map((part) => partRow(entry, part, query, query ? 0 : depthOf(part.id), paused)));
      if (rows.length === 0) {
        body.append(
          el(
            'tr',
            {},
            el(
              'td',
              { colspan: '5' },
              el(
                'div',
                { class: 'parts-empty' },
                el('p', { text: `No part matches “${partFilter.trim()}”.` }),
                el('p', { class: 'muted note', text: 'Search a name, or the occ_… id printed under each part.' }),
              ),
            ),
          ),
        );
      }
      count.textContent = query ? `${rows.length} of ${parts.length}` : '';
      clearFilter.hidden = !query;
    };

    // Delegated, and on the body rather than the rows: the table is redrawn on
    // every filter keystroke, and per-row listeners would die with the rows.
    const rowOf = (event: Event): HTMLElement | undefined => {
      const target = event.target;
      if (!(target instanceof Element)) return undefined;
      return target.closest<HTMLElement>('tr[data-part-id]') ?? undefined;
    };
    const rowPart = (event: Event): CatalogPart | undefined => {
      const id = rowOf(event)?.getAttribute('data-part-id');
      return id ? parts.find((item) => item.id === id) : undefined;
    };
    body.addEventListener('pointerover', (event) => {
      const part = rowPart(event);
      if (!part) {
        partPreview.hide();
        return;
      }
      partPreview.hover(
        {
          asset: entry,
          nodeId: part.id,
          label: partDisplayName(entry, part),
          occurrence: occurrenceLabel(part),
        },
        event,
        rowOf(event),
      );
    });
    body.addEventListener('pointermove', (event) => partPreview.move(event, rowOf(event)));
    // A grace, not an immediate hide: crossing the gap between two rows would
    // otherwise flash the card off and on for every row the pointer passes.
    body.addEventListener('pointerleave', () => partPreview.leave());

    input.addEventListener('input', () => {
      partFilter = input.value;
      draw();
    });
    draw();

    return el(
      'div',
      {},
      el('h3', { class: 'section-title', text: `Parts (${parts.length})` }),
      el('div', { class: 'parts-filter' }, input, count, clearFilter),
      // A hover-only affordance is found by accident, and this one answers
      // "which of these thirty `unnamed` rows is the flange". It gets its own
      // line, above the binding rule, because it says what the table can do
      // rather than how to read it.
      el('p', { class: 'parts-hover-hint', text: 'Hover a row to see the part before you add it.' }),
      el('p', {
        class: 'muted note parts-hint',
        text: 'Bind by the occ_… id under each name, not the name: CAD labels repeat, and some parts are only called “unnamed”.',
      }),
      el(
        'table',
        { class: 'table' },
        el('thead', {}, el('tr', {}, el('th', { text: 'Part' }), el('th', { text: 'Kind' }), el('th', { text: 'Offset' }), el('th', { text: 'Mesh' }), el('th', {}))),
        body,
      ),
      el('p', {
        class: 'muted note',
        text: 'Offsets are the authored translations inside the asset. Adding a part copies its offset, so the assembly starts in the same shape as the source CAD.',
      }),
    );
  }

  function addPart(entry: LibraryAsset, part: CatalogPart): void {
    store.addPart(entry, part.id, store.state.selectedId);
    app.navigate('#/assembly');
  }

  function renderDetails(): void {
    // The panel is rebuilt here, so a card left open would describe a row that
    // no longer exists.
    partPreview.hide();
    clear(details);
    const entry = availableEntries().find((item) => item.assetId === selectedId);

    if (!entry && store.state.catalog.length > 0) {
      details.append(el('div', { class: 'empty-state' },
        el('h2', { text: 'All assets removed in this browser' }),
        el('p', { text: 'Files and existing assemblies are unchanged. Restoring brings the list back; the scene tree and open documents are untouched.' }),
        button(`Restore ${removedIds.size} removed ${removedIds.size === 1 ? 'asset' : 'assets'}`, () => restoreAll(), 'primary')));
      return;
    }

    if (!entry) {
      details.append(
        el(
          'div',
          { class: 'empty-state' },
          el('h2', { text: 'No asset library' }),
          el('p', {
            text: 'Studio reads its catalog from public/library/. Generate it with:',
          }),
          el('pre', { text: 'pnpm --filter @twinkit/studio library' }),
          ...(store.state.catalogIssues.length > 0
            ? [el('p', { class: 'muted note', text: `The ${store.state.catalogIssues.length} catalog problem${store.state.catalogIssues.length === 1 ? '' : 's'} are listed above, next to the asset list.` })]
            : []),
        ),
      );
      return;
    }

    const compression = entry.compression?.reductionPercent;
    // A filter narrows the list, not the preview. Say which one is on screen
    // when it is not in the filtered list, or the two panels contradict.
    const filteredOut = !!filter && !visibleEntries().some((item) => item.assetId === entry.assetId);

    details.append(
      el(
        'div',
        { class: 'details-head' },
        el(
          'div',
          {},
          el('h2', { text: entry.displayName, title: entry.displayName }),
          el('div', { class: 'asset-scope-row' },
            el('code', { class: 'muted', text: entry.assetId }),
            // "0 selected" next to a full detail panel reads as a contradiction
            // unless the panel says which of the two states it is in.
            scopeBadge = el('span', {
              class: `asset-scope${checkedIds.has(entry.assetId) ? ' is-selected' : ''}`,
              text: checkedIds.has(entry.assetId) ? 'Selected — will be imported' : 'Preview only — not selected',
            })),
          filteredOut
            ? el('p', { class: 'muted note', text: 'Shown here, but hidden from the list by the current filter.' })
            : null,
          store.state.selectedId && !app.creatingDocument
            ? el('p', { class: 'muted note', text: `New parts are added under "${store.state.selectedId}".` })
            : null,
        ),
        el(
          'div',
          { class: 'details-actions' },
          ...(!app.creatingDocument && !filteredOut ? [(() => {
            // Say the number out loud: with the parts filter showing 31 of 95,
            // a bare "Add all parts" reads as "add what I see".
            const addAll = button(`Add all ${entry.parts.length} parts`, () => {
              store.addAllParts(entry);
              app.navigate('#/assembly');
            }, 'primary');
            addAll.title = `Adds every part in ${entry.displayName}, ignoring the parts filter.`;
            return addAll;
          })()] : []),
          // Two different jobs sit under one heading; the caption says which
          // asset the accent button touches, so "0 selected" and a live
          // "Add all" stop reading as a contradiction.
          !app.creatingDocument
            ? el('p', {
              class: 'muted note details-action-note',
              text: filteredOut
                ? 'Hidden by the filter, so its bulk add is paused.'
                : 'Add all touches this asset only; ticked assets become a new document.',
            })
            : null,
        ),
      ),
      el(
        'div',
        { class: 'kv-grid' },
        detailRow('Version', entry.version),
        detailRow('Units', entry.units),
        detailRow('Triangles', formatCount(entry.triangleCount)),
        detailRow('GLB', formatBytes(entry.glb.bytes)),
        detailRow('Compression', compression === undefined ? entry.compression?.preset ?? 'none' : `${compression}% smaller`),
        detailRow('Root node', entry.manifest.rootId),
        detailRow(
          'Bounds',
          entry.bounds
            ? `${entry.bounds.min.map((value) => value.toFixed(2)).join(', ')} → ${entry.bounds.max.map((value) => value.toFixed(2)).join(', ')}`
            : 'not measured',
        ),
        detailRow('Source', `${entry.manifest.source.type} · ${entry.manifest.source.name}`),
      ),
      partsSection(entry, filteredOut),
    );

    if (entry.compression) {
      details.append(
        el('p', {
          class: 'muted note',
          text: `Compression preset "${entry.compression.preset}": ${formatBytes(entry.compression.glbBytes)}${
            entry.compression.baselineBytes ? ` from ${formatBytes(entry.compression.baselineBytes)}` : ''
          }.`,
        }),
      );
    }
  }

  let lastCatalog = store.state.catalog;
  renderList();
  renderDetails();

  const unsubscribe = store.subscribe(() => {
    // Draft edits and selection changes should not replace the card buttons:
    // doing so steals focus mid-interaction. Only a catalog swap needs a
    // fresh list.
    if (store.state.catalog !== lastCatalog) {
      lastCatalog = store.state.catalog;
      dismissConfirm();
      const hadFocus = list.contains(document.activeElement);
      reconcileSelection();
      renderList();
      if (hadFocus) search.focus();
    }
    renderDetails();
  });

  function onStorage(event: StorageEvent): void {
    if (event.key !== null && event.key !== REMOVED_ASSETS_KEY) return;
    try {
      if (event.storageArea !== localStorage) return;
      removedIds = readRemovedAssets();
    } catch {
      showStorageError('Could not sync removed assets from this browser. The current view was kept unchanged.');
      return;
    }
    storageError.hidden = true;
    dismissConfirm();
    const hadFocus = list.contains(document.activeElement) || details.contains(document.activeElement) || document.activeElement === restoreRemoved;
    refreshRemoved();
    if (hadFocus) search.focus();
  }
  window.addEventListener('storage', onStorage);

  /** A write from another mount in this window: adopt it, keep focus in place. */
  function onRemovedChanged(event: Event): void {
    if ((event as CustomEvent<number>).detail === instanceId) return;
    try {
      removedIds = readRemovedAssets();
    } catch {
      showStorageError('Could not sync removed assets from this browser. The current view was kept unchanged.');
      return;
    }
    storageError.hidden = true;
    dismissConfirm();
    const hadFocus = list.contains(document.activeElement) || details.contains(document.activeElement) || document.activeElement === restoreRemoved;
    refreshRemoved();
    if (hadFocus) search.focus();
  }
  window.addEventListener(REMOVED_ASSETS_CHANGED, onRemovedChanged);

  return () => {
    dismissConfirm();
    window.removeEventListener('storage', onStorage);
    window.removeEventListener(REMOVED_ASSETS_CHANGED, onRemovedChanged);
    unsubscribe();
    partPreview.destroy();
  };
}
