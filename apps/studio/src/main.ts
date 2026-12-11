/**
 * Studio shell: header, hash router, status bar.
 *
 * Two views, one draft. The router is a hash so the app works from any static
 * host (and from `vite preview`) without a server rewrite rule.
 */
import { describePreflight } from '@twinkit/authoring';
import { parseAssemblyDefinition } from '@twinkit/protocol';

import type { StudioApp } from './app';
import { loadLibrary } from './library';
import type { StudioViewport } from './render/viewport';
import { StudioStore } from './store';
import { dismissConfirm } from './ui/confirm';
import { deleteDocument } from './ui/document-actions';
import { el, button } from './ui/dom';
import { documentMinusIcon } from './ui/icons';
import { mountMario } from './ui/mario';
import { mountAssetLibrary } from './views/asset-library';
import { mountCadImport } from './views/cad-import';
import { mountPartsLibrary } from './views/parts-library';
import { mountAssemblyWorkspace } from './views/assembly-workspace';

import './styles.css';

const ROUTES = {
  '#/assets': 'Assets',
  '#/parts': 'Parts',
  '#/convert': 'CAD Import',
  '#/assembly': 'Assembly',
} as const;

type Route = keyof typeof ROUTES;

const root = document.getElementById('app');
if (!root) throw new Error('Studio is missing its #app root.');
// Narrowing does not survive into a closure, so the bootstrapper gets its own
// non-null binding.
const mountRoot: HTMLElement = root;

/**
 * Open the reference assembly the first time Studio runs. An empty canvas is a
 * worse starting point than a real document that can be inspected, edited and
 * published; a restored draft always wins over the seed — including an empty
 * one, which is what New leaves behind.
 */
async function seedFirstRun(store: StudioStore, exampleUrl: string | undefined): Promise<void> {
  if (!exampleUrl || store.sessionRestored || store.state.draft.nodes.length > 0) return;
  try {
    const response = await fetch(exampleUrl);
    if (!response.ok) return;
    store.resetActive(parseAssemblyDefinition(await response.json()));
  } catch {
    // An empty draft is a valid place to start.
  }
}

async function main(): Promise<void> {
  const library = await loadLibrary();
  const store = new StudioStore(library.assets, library.issues);
  await seedFirstRun(store, library.exampleUrl);

  const toastHost = el('div', { class: 'toasts' });

  function toast(message: string, tone: 'info' | 'warn' | 'error' = 'info', action?: { label: string; run(): void }): void {
    // Info toasts report a result, and a result is only true until the next one:
    // two "renamed" lines stacked read as a log, and on this panel they also
    // cover the registry form underneath. Warnings and errors can accumulate —
    // they are separate problems, not superseded states.
    if (tone === 'info') {
      // A result is superseded by the next result, but an offer to undo is not:
      // a later "Copied id" must not remove the only way back from a removal.
      for (const stale of toastHost.querySelectorAll('.toast-info:not(.toast-with-action)')) stale.remove();
    }
    const item = el('div', { class: `toast toast-${tone}`, title: message });
    // The clamp lives on the text, not the toast: a toast with an action is a
    // flex row, and clamping the row would clip the button with the name.
    item.append(el('span', { class: 'toast-text', text: message }));
    if (action) {
      // A result that can be undone must offer it before it disappears; the
      // keyboard route (Ctrl+Z) does not cover a removal from this list.
      item.classList.add('toast-with-action');
      const run = button(action.label, () => {
        item.remove();
        action.run();
      }, 'ghost');
      run.classList.add('toast-action');
      item.append(run);
    }
    toastHost.append(item);
    while (toastHost.children.length > 3) toastHost.firstElementChild?.remove();
    // An action needs time to be read and hit; a statement does not.
    const life = action ? 7000 : 2800;
    window.setTimeout(() => item.classList.add('is-out'), life);
    window.setTimeout(() => item.remove(), life + 600);
  }

  const statusText = el('span', { class: 'status-text' });
  const backendText = el('span', {
    class: 'status-backend',
    text: 'renderer …',
    title: 'Rendering backend: WebGPU, or WebGL2 when the browser does not expose it',
  });
  const dirtyDot = el('span', { class: 'dirty-dot', title: 'Changes not yet exported' });

  // The switcher doubles as the identity readout: one list, one active value,
  // so there is no second label to fall out of sync with the workspace.
  const picker = el('select', { class: 'input doc-picker', title: 'Open document' });
  picker.addEventListener('change', () => store.activate(picker.value));
  const newDocument = el('button', {
    class: 'btn btn-ghost',
    type: 'button',
    text: '+',
    title: 'New document',
  });
  newDocument.addEventListener('click', () => app.beginDocument());

  // Next to the list it removes from: the question "why is this document still
  // in the switcher" has one answer, and it belongs here rather than three
  // panels away. A page with a minus, not the tree's bin: same place on screen,
  // different scope, so they must not look the same.
  const deleteDocumentButton = el(
    'button',
    {
      class: 'icon-btn doc-delete is-destructive',
      type: 'button',
      title: 'Delete the open document',
      'aria-label': 'Delete the open document',
    },
    documentMinusIcon(15),
  );
  deleteDocumentButton.addEventListener('click', () => deleteDocument(app, deleteDocumentButton));

  let pickerSignature = '';

  const undoButton = el('button', { class: 'btn btn-ghost', type: 'button', text: 'Undo' });
  const redoButton = el('button', { class: 'btn btn-ghost', type: 'button', text: 'Redo' });

  function undo(): void {
    // The label is the only proof that something happened: after a rename the
    // panel snaps back to a state that looks exactly like "nothing was ever
    // changed", so an unchanged screen and a successful undo are the same
    // picture. The toast also replaces the stale "Renamed …" line.
    const label = store.undo();
    if (label) toast(`Undid ${label}`, 'info');
  }

  function redo(): void {
    const label = store.redo();
    if (label) toast(`Redid ${label}`, 'info');
  }

  undoButton.addEventListener('click', undo);
  redoButton.addEventListener('click', redo);

  // The renderer is a heavy dependency (luma.gl + loaders.gl). Loading it on
  // demand keeps the asset library interactive before a device exists.
  let renderer: Promise<typeof import('./render/viewport')> | undefined;
  let viewportPromise: Promise<StudioViewport> | undefined;

  async function ensureViewport(container: HTMLElement): Promise<StudioViewport> {
    renderer ??= import('./render/viewport');
    viewportPromise ??= renderer.then(async ({ StudioViewport }) => {
      const viewport = await StudioViewport.create(container);
      backendText.textContent = viewport.backend === 'webgpu' ? 'WebGPU' : 'WebGL2';
      backendText.dataset.backend = viewport.backend;
      const failures = await viewport.loadAssets(
        store.state.catalog.map((entry) => ({
          assetId: entry.assetId,
          glbUrl: entry.glbUrl,
          manifest: entry.manifest,
        })),
      );
      for (const failure of failures) toast(`Asset failed to load — ${failure}`, 'error');
      return viewport;
    });

    const viewport = await viewportPromise;
    container.append(viewport.element);
    // The stage is shared across routes and is suspended when a view leaves.
    // Re-attach first so the first resumed frame measures the new host.
    viewport.resume();
    return viewport;
  }

  const app: StudioApp = {
    store,
    creatingDocument: false,
    beginDocument() {
      app.creatingDocument = true;
      app.navigate('#/assets');
    },
    exampleUrl: library.exampleUrl,
    toast,
    navigate(hash) {
      if (window.location.hash === hash) render();
      else window.location.hash = hash;
    },
    ensureViewport,
    refreshStatus: () => updateStatus(),
  };

  const header = el(
    'header',
    { class: 'app-bar' },
    el(
      'div',
      { class: 'brand' },
      el('span', { class: 'brand-mark', text: 'TK' }),
      el('span', { class: 'brand-name', text: 'TwinKit' }),
      el('span', { class: 'brand-suffix', text: 'Studio' }),
    ),
    el('nav', { class: 'tabs' }),
    el('div', { class: 'app-bar-meta' }, undoButton, redoButton, dirtyDot, newDocument, picker, deleteDocumentButton),
  );

  const viewHost = el('main', { class: 'view-host' });
  const statusBar = el(
    'footer',
    { class: 'status-bar' },
    statusText,
    backendText,
    el('span', { class: 'status-safety', text: 'Design-time only · no equipment path' }),
  );

  mountRoot.append(header, viewHost, toastHost, statusBar);

  // Mario lives outside the routed view host: it is an entry point to Studio's
  // own state, not a view, so switching tabs must not tear it down. It reads the
  // same store the status bar does and never opens a network path.
  mountMario(mountRoot, app);

  const tabs = header.querySelector('nav.tabs') as HTMLElement;

  function renderTabs(current: Route): void {
    tabs.replaceChildren(
      ...(Object.entries(ROUTES) as [Route, string][]).map(([hash, label]) => {
        const link = el('a', {
          class: `tab${hash === current ? ' is-active' : ''}`,
          href: hash,
          text: label,
        });
        return link;
      }),
    );
  }

  function updateStatus(): void {
    const preflight = store.preflight();
    const { documents, activeId, dirty } = store.state;

    // Rebuild the options only when the list itself changes; rebuilding on
    // every keystroke would close the menu the operator is using.
    const signature = `${activeId}|${documents
      .map((item) => `${item.id}:${item.name}:${item.version}:${item.dirty ? 1 : 0}`)
      .join(',')}`;
    if (signature !== pickerSignature) {
      picker.replaceChildren(
        ...documents.map((item) =>
          el('option', {
            value: item.id,
            text: `${item.name} v${item.version}${item.dirty ? ' •' : ''}`,
          }),
        ),
      );
      picker.value = activeId;
      pickerSignature = signature;
    }

    dirtyDot.classList.toggle('is-on', dirty);
    const override = app.statusOverride;
    statusText.textContent = override?.text ?? describePreflight(preflight);
    statusText.dataset.tone = override?.tone ?? (preflight.ok ? 'ok' : 'error');

    undoButton.disabled = !store.canUndo;
    redoButton.disabled = !store.canRedo;
    undoButton.title = store.undoLabel ? `Undo ${store.undoLabel} (Ctrl+Z)` : 'Nothing to undo';
    redoButton.title = store.redoLabel ? `Redo ${store.redoLabel} (Ctrl+Shift+Z)` : 'Nothing to redo';
  }

  let teardown: (() => void) | undefined;

  function currentRoute(): Route {
    const hash = window.location.hash as Route;
    if (hash in ROUTES) return hash;
    // An empty draft has nothing to assemble, so start in the library.
    return store.state.draft.nodes.length === 0 ? '#/assets' : '#/assembly';
  }

  function render(): void {
    const route = currentRoute();
    teardown?.();
    viewHost.replaceChildren();
    renderTabs(route);
    // Normalise an empty or unknown hash without firing another hashchange.
    if (window.location.hash !== route) window.history.replaceState(null, '', route);

    if (route === '#/assets') {
      teardown = mountAssetLibrary(viewHost, app);
    } else if (route === '#/parts') {
      teardown = mountPartsLibrary(viewHost, app);
    } else if (route === '#/convert') {
      teardown = mountCadImport(viewHost, app);
    } else {
      teardown = mountAssemblyWorkspace(viewHost, app);
    }

    updateStatus();
  }

  store.subscribe(updateStatus);
  // A question about the current document must not outlive it: switching or
  // editing under an open confirmation makes the answer apply to something the
  // operator is no longer looking at.
  store.subscribe(() => dismissConfirm());
  window.addEventListener('hashchange', render);
  render();

  // Undo/redo keys. Inside a form control the browser's own undo is what the
  // operator means, so the shortcut deliberately stays out of the way there.
  window.addEventListener('keydown', (event) => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
    // A modal owns the keyboard while it is open. Without this, Ctrl+Z under
    // "Remove this asset?" undoes a document edit behind the question, and the
    // document change dismisses the confirmation the operator was reading.
    if (document.querySelector('dialog[open]')) return;
    const target = event.target instanceof HTMLElement ? event.target : undefined;
    if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;

    const key = event.key.toLowerCase();
    if (key === 'z') {
      event.preventDefault();
      if (event.shiftKey) redo();
      else undo();
    } else if (key === 'y') {
      event.preventDefault();
      redo();
    }
  });

  // Exposed for the headless smoke test and for DevTools.
  (window as unknown as { __studio?: unknown }).__studio = {
    store,
    get viewport() {
      return viewportPromise;
    },
    get preflight() {
      return store.preflight();
    },
  };

  if (store.state.catalogIssues.length > 0 && window.location.hash !== '#/assets') {
    // A toast is a pointer to the panel that holds the report, not the report:
    // quoting only the first issue made one bad manifest stand in for all of
    // them. Skip it when Assets is already open — telling an operator to open
    // the panel they are looking at reads as a second, unrelated warning.
    const count = store.state.catalogIssues.length;
    toast(`${count} library issue${count === 1 ? '' : 's'} found — open Assets to review`, 'warn');
  }
}

void main();
