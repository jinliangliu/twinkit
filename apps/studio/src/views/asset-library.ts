/**
 * Asset library view.
 *
 * Design-time only: it lists what the pipeline produced, and what a part's
 * authored offset is. It never reads telemetry and never opens a socket.
 */
import type { CatalogPart } from '@twinkit/authoring';

import type { StudioApp } from '../app';
import type { LibraryAsset } from '../library';
import { badge, button, clear, el, formatBytes } from '../ui/dom';

export function mountAssetLibrary(root: HTMLElement, app: StudioApp): () => void {
  const { store } = app;
  let selectedId = store.state.catalog[0]?.assetId;
  let filter = '';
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

  const list = el('div', { class: 'asset-list' });
  const details = el('div', { class: 'asset-details' });
  const search = el('input', { class: 'input', type: 'search', placeholder: 'Filter assets…' });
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
        el('header', { class: 'panel-head' }, el('h2', { text: 'Asset library' }), badge(String(store.state.catalog.length), 'accent')),
        el('div', { class: 'panel-body' }, search,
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

  function visibleEntries(): LibraryAsset[] {
    return store.state.catalog.filter((entry) => !filter ||
      `${entry.assetId} ${entry.displayName}`.toLowerCase().includes(filter));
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
    syncChecks();

    if (entries.length === 0) {
      list.append(el('p', { class: 'muted', text: 'No assets match.' }));
      return;
    }

    for (const entry of entries) {
      const card = el(
        'button',
        { class: `asset-card${entry.assetId === selectedId ? ' is-active' : ''}`, type: 'button' },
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
          el('span', { text: `${entry.triangleCount} tris` }),
          el('span', { text: formatBytes(entry.glb.bytes) }),
          el('span', { text: `${entry.parts.length} parts` }),
        ),
      );
      // Rebuilding the list here would remove the clicked button from the DOM
      // and drop keyboard focus. Toggle the active class in place instead.
      card.addEventListener('click', () => {
        selectedId = entry.assetId;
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
      list.append(el('div', { class: `asset-item${check.checked ? ' is-checked' : ''}` },
        el('label', { class: 'asset-check-hit', title: `Select ${entry.displayName}` }, check), card));
    }
  }

  function detailRow(label: string, value: string): HTMLElement {
    return el('div', { class: 'kv' }, el('span', { class: 'kv-key', text: label }), el('span', { class: 'kv-value', text: value }));
  }

  function partRow(entry: LibraryAsset, part: CatalogPart): HTMLElement {
    const hasChildren = entry.manifest.nodes.some((node) => node.parentId === part.id);
    const add = button(hasChildren ? 'Add whole' : 'Add', () => addPart(entry, part), 'ghost');
    add.disabled = app.creatingDocument;
    add.title = hasChildren
      ? 'Add this subtree as one scene node. Use Add all parts for an exploded view of individual parts.'
      : 'Add this part to the assembly';
    add.classList.add('btn-compact');
    return el(
      'tr',
      {},
      el('td', {}, el('code', { text: part.name ?? part.id })),
      el('td', {}, badge(part.kind, part.kind === 'part' ? 'neutral' : 'accent')),
      el('td', { class: 'num', text: part.offset.map((value) => value.toFixed(2)).join(', ') }),
      el('td', { class: 'num', text: part.meshIndex === null ? '—' : String(part.meshIndex) }),
      el('td', { class: 'right' }, add),
    );
  }

  function addPart(entry: LibraryAsset, part: CatalogPart): void {
    store.addPart(entry, part.id, store.state.selectedId);
    app.navigate('#/assembly');
  }

  function renderDetails(): void {
    clear(details);
    const entry = store.state.catalog.find((item) => item.assetId === selectedId);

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
    const parts = entry.parts;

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
          ...(!app.creatingDocument ? [button('Add all parts', () => {
            store.addAllParts(entry);
            app.navigate('#/assembly');
          }, 'primary')] : []),
        ),
      ),
      el(
        'div',
        { class: 'kv-grid' },
        detailRow('Version', entry.version),
        detailRow('Units', entry.units),
        detailRow('Triangles', String(entry.triangleCount)),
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
      el('h3', { class: 'section-title', text: `Parts (${parts.length})` }),
      el(
        'table',
        { class: 'table' },
        el('thead', {}, el('tr', {}, el('th', { text: 'Part' }), el('th', { text: 'Kind' }), el('th', { text: 'Offset' }), el('th', { text: 'Mesh' }), el('th', {}))),
        el('tbody', {}, ...parts.map((part) => partRow(entry, part))),
      ),
      el('p', {
        class: 'muted note',
        text: 'Offsets are the authored translations inside the asset. Adding a part copies its offset, so the assembly starts in the same shape as the source CAD.',
      }),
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

  return store.subscribe(() => {
    // Draft edits and selection changes should not replace the card buttons:
    // doing so steals focus mid-interaction. Only a catalog swap needs a
    // fresh list.
    if (store.state.catalog !== lastCatalog) {
      lastCatalog = store.state.catalog;
      for (const id of checkedIds) {
        if (!store.state.catalog.some((entry) => entry.assetId === id)) checkedIds.delete(id);
      }
      if (!store.state.catalog.some((entry) => entry.assetId === selectedId)) {
        selectedId = store.state.catalog[0]?.assetId;
      }
      renderList();
    }
    renderDetails();
  });
}
