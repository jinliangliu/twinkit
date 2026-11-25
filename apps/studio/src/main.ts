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
import { el } from './ui/dom';
import { mountAssetLibrary } from './views/asset-library';
import { mountAssemblyWorkspace } from './views/assembly-workspace';

import './styles.css';

const ROUTES = {
  '#/assets': 'Assets',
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
 * published; a restored draft always wins over the seed.
 */
async function seedFirstRun(store: StudioStore, exampleUrl: string | undefined): Promise<void> {
  if (!exampleUrl || store.state.dirty || store.state.draft.nodes.length > 0) return;
  try {
    const response = await fetch(exampleUrl);
    if (!response.ok) return;
    store.loadDefinition(parseAssemblyDefinition(await response.json()), { markClean: true });
  } catch {
    // An empty draft is a valid place to start.
  }
}

async function main(): Promise<void> {
  const library = await loadLibrary();
  const store = new StudioStore(library.assets, library.issues);
  await seedFirstRun(store, library.exampleUrl);

  const toastHost = el('div', { class: 'toasts' });

  function toast(message: string, tone: 'info' | 'warn' | 'error' = 'info'): void {
    const item = el('div', { class: `toast toast-${tone}`, text: message });
    toastHost.append(item);
    window.setTimeout(() => item.classList.add('is-out'), 3600);
    window.setTimeout(() => item.remove(), 4200);
  }

  const statusText = el('span', { class: 'status-text' });
  const dirtyDot = el('span', { class: 'dirty-dot', title: 'Unsaved draft changes' });
  const identity = el('span', { class: 'status-id' });

  // The renderer is a heavy dependency (luma.gl + loaders.gl). Loading it on
  // demand keeps the asset library interactive before a device exists.
  let renderer: Promise<typeof import('./render/viewport')> | undefined;
  let viewportPromise: Promise<StudioViewport> | undefined;

  async function ensureViewport(container: HTMLElement): Promise<StudioViewport> {
    renderer ??= import('./render/viewport');
    viewportPromise ??= renderer.then(async ({ StudioViewport }) => {
      const viewport = await StudioViewport.create(container);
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
    return viewport;
  }

  const app: StudioApp = {
    store,
    exampleUrl: library.exampleUrl,
    toast,
    navigate(hash) {
      if (window.location.hash === hash) render();
      else window.location.hash = hash;
    },
    ensureViewport,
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
    el('div', { class: 'app-bar-meta' }, dirtyDot, identity),
  );

  const viewHost = el('main', { class: 'view-host' });
  const statusBar = el(
    'footer',
    { class: 'status-bar' },
    statusText,
    el('span', { class: 'status-safety', text: 'Design-time only · no equipment path' }),
  );

  mountRoot.append(header, viewHost, toastHost, statusBar);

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
    identity.textContent = `${store.state.draft.assemblyId} v${store.state.draft.version}`;
    dirtyDot.classList.toggle('is-on', store.state.dirty);
    statusText.textContent = describePreflight(preflight);
    statusText.dataset.tone = preflight.ok ? 'ok' : 'error';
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
    } else {
      teardown = mountAssemblyWorkspace(viewHost, app);
    }

    updateStatus();
  }

  store.subscribe(updateStatus);
  window.addEventListener('hashchange', render);
  render();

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

  if (store.state.catalogIssues.length > 0) {
    toast(store.state.catalogIssues[0]?.message ?? 'Library issues', 'warn');
  }
}

void main();
