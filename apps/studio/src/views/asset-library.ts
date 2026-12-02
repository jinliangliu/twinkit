/**
 * Asset library view.
 *
 * Design-time only: it lists what the pipeline produced, and what a part's
 * authored offset is. It never reads telemetry and never opens a socket.
 */
import { formatCount, occurrenceCode, partDisplayName, type CatalogPart } from '@twinkit/authoring';

import type { StudioApp } from '../app';
import type { LibraryAsset } from '../library';
import { REMOVED_ASSETS_KEY, readRemovedAssets, writeRemovedAssets } from '../removed-assets';
import { confirmPopover, dismissConfirm } from '../ui/confirm';
import { badge, button, clear, el, formatBytes } from '../ui/dom';
import { PartPreviewCard } from '../ui/part-preview';

export function mountAssetLibrary(root: HTMLElement, app: StudioApp): () => void {
  const { store } = app;
  const storageError = el('p', { class: 'issue asset-storage-error', role: 'alert' });
  storageError.hidden = true;
  let removedIds = new Set<string>();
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
  }, 'primary');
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
  const search = el('input', { class: 'input', type: 'search', placeholder: 'Filter assets…', 'aria-label': 'Filter assets' });
  const assetCount = badge('', 'accent');
  const restoreRemoved = button('Restore removed', () => {
    if (!persistRemoved(new Set())) return;
    refreshRemoved();
    search.focus();
    app.toast('Removed assets restored in this browser.');
  }, 'ghost');
  restoreRemoved.classList.add('asset-restore');
  search.addEventListener('input', () => {
    filter = search.value.trim().toLowerCase();
    renderList();
  });

  root.append(
    el(
      'div',
      { class: 'view view-library' },
      el(
        'aside',
        { class: 'panel panel-side' },
        el('header', { class: 'panel-head' }, el('h2', { text: 'Asset library' }), assetCount),
        el('div', { class: 'panel-body' }, search, restoreRemoved, storageError,
          el('div', { class: 'asset-bulk-actions' }, selectVisible, clearSelection, selectionCount), list),
      ),
      el('section', { class: 'panel panel-main' },
        el('div', { class: 'asset-create-bar' },
          el('div', { class: 'asset-create-intro' },
            el('h2', { text: app.creatingDocument ? 'New document' : 'Create from assets' }),
            el('p', { class: 'muted note', text: 'Check multiple assets to import all their parts into a new document. Existing documents stay unchanged.' })),
          el('div', { class: 'details-actions' }, createSelected, blankDocument, cancel), selectionError), details),
    ),
  );

  function showStorageError(message: string): void {
    storageError.textContent = message;
    storageError.hidden = false;
  }

  function persistRemoved(next: Set<string>): boolean {
    try {
      writeRemovedAssets(next);
    } catch {
      showStorageError('Could not save removed assets in this browser. Nothing was changed. Check browser storage permissions and try again.');
      return false;
    }
    removedIds = next;
    storageError.hidden = true;
    return true;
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

  function removeAsset(entry: LibraryAsset, anchor: HTMLButtonElement): void {
    confirmPopover({
      anchor,
      title: `Remove ${entry.displayName}?`,
      message: `Remove “${entry.displayName}” from the Asset Library in this browser on this device only?`,
      detail: 'Files and existing assemblies stay unchanged. Use Restore removed to bring it back.',
      confirmLabel: 'Remove',
      onConfirm: () => {
        const entries = visibleEntries();
        const nextId = entries[entries.findIndex((item) => item.assetId === entry.assetId) + 1]?.assetId;
        let next: Set<string>;
        try {
          next = readRemovedAssets();
        } catch {
          showStorageError('Could not read removed assets in this browser. Nothing was changed. Check browser storage permissions and saved data before trying again.');
          return;
        }
        next.add(entry.assetId);
        if (!persistRemoved(next)) return;
        refreshRemoved();
        const nextCard = [...list.querySelectorAll<HTMLButtonElement>('.asset-card')]
          .find((card) => card.dataset.assetId === nextId);
        (nextCard ?? search).focus();
        app.toast(`${entry.displayName} removed in this browser only.`);
      },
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
        : availableEntries().length === 0 ? 'All assets removed in this browser. Use Restore removed to bring them back.'
          : 'No assets match.';
      list.append(el('p', { class: 'muted', text: message }));
      return;
    }

    for (const entry of entries) {
      const card = el(
        'button',
        { class: `asset-card${entry.assetId === selectedId ? ' is-active' : ''}`, type: 'button', 'data-asset-id': entry.assetId },
        el('div', { class: 'asset-card-title', text: entry.displayName }),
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

  function partRow(entry: LibraryAsset, part: CatalogPart, query: string, depth: number): HTMLElement {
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
    add.disabled = app.creatingDocument || placed;
    add.title = placed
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
      el('td', { class: 'right' }, add),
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
  function partsSection(entry: LibraryAsset): HTMLElement {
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
      body.append(...rows.map((part) => partRow(entry, part, query, query ? 0 : depthOf(part.id))));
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
        el('p', { text: 'Files and existing assemblies are unchanged. Use Restore removed to show these assets again.' })));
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
          ...store.state.catalogIssues.map((issue) => el('p', { class: 'issue', text: `${issue.code}: ${issue.message}` })),
        ),
      );
      return;
    }

    const compression = entry.compression?.reductionPercent;

    details.append(
      el(
        'div',
        { class: 'details-head' },
        el(
          'div',
          {},
          el('h2', { text: entry.displayName }),
          el('code', { class: 'muted', text: entry.assetId }),
          store.state.selectedId && !app.creatingDocument
            ? el('p', { class: 'muted note', text: `New parts are added under "${store.state.selectedId}".` })
            : null,
        ),
        el(
          'div',
          { class: 'details-actions' },
          ...(!app.creatingDocument ? [(() => {
            // Say the number out loud: with the parts filter showing 31 of 95,
            // a bare "Add all parts" reads as "add what I see".
            const addAll = button(`Add all ${entry.parts.length} parts`, () => {
              store.addAllParts(entry);
              app.navigate('#/assembly');
            }, 'primary');
            addAll.title = `Adds every part in ${entry.displayName}, ignoring the parts filter.`;
            return addAll;
          })()] : []),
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
      partsSection(entry),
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

  return () => {
    dismissConfirm();
    window.removeEventListener('storage', onStorage);
    unsubscribe();
    partPreview.destroy();
  };
}
