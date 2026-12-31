/**
 * Mario — Studio's design-time assistant.
 *
 * Ported from a "building assistant" robot design used in an internal agent
 * platform: the same 48×48 grouped SVG, the same robot → rocket → launch →
 * land motion, and the same drawer conventions.
 *
 * What is deliberately *not* ported: the LLM conversation, the studio_*
 * management tools, approvals and audit. Those need a server, an identity and
 * a tool gateway; Studio is a design-time-only front end with no backend and
 * no equipment path. Instead Mario answers from the workspace that is already
 * in the browser — preflight, documents, assets — and offers navigation and
 * undo. Every answer is local and deterministic; nothing here calls a network
 * endpoint or touches a PLC.
 */
import type { StudioApp } from '../app';
import { el } from './dom';

const OPEN_KEY = 'twinkit.studio.mario.hidden.v1';
const SIZE_KEY = 'twinkit.studio.mario.expanded.v1';
const MOTION_KEY = 'twinkit.studio.mario.motion.v1';

type Entry = { text: string; tone: 'info' | 'warn' | 'error' | 'ok'; detail?: string };

function read(key: string): string | undefined {
  try { return localStorage.getItem(key) ?? undefined; } catch { return undefined; }
}
function write(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* storage disabled: session-only state */ }
}

/** The same part layout as the source robot: eyes are siblings of the head so
 *  the porthole stays round when the head is squeezed into a rocket body. */
function robotSvg(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'bot-svg');
  svg.setAttribute('viewBox', '0 0 48 48');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');

  const part = (tag: string, cls: string, attrs: Record<string, string>): SVGElement => {
    const node = document.createElementNS(ns, tag);
    node.setAttribute('class', cls);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    return node;
  };
  const antenna = part('g', 'bot-antenna', {});
  antenna.append(
    part('line', '', { x1: '24', y1: '13.4', x2: '24', y2: '9.8', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round' }),
    part('circle', 'bot-antenna-dot', { cx: '24', cy: '7.4', r: '1.9', fill: 'currentColor' }),
  );
  svg.append(
    antenna,
    part('rect', 'bot-ear bot-ear-l', { x: '5.2', y: '19', width: '5', height: '10', rx: '2.5', fill: 'currentColor' }),
    part('rect', 'bot-ear bot-ear-r', { x: '37.8', y: '19', width: '5', height: '10', rx: '2.5', fill: 'currentColor' }),
    part('rect', 'bot-head', { x: '10', y: '13', width: '28', height: '22', rx: '7', fill: 'currentColor' }),
  );
  for (const side of ['l', 'r'] as const) {
    const eye = part('g', `bot-eye bot-eye-${side}`, {});
    eye.append(part('circle', 'bot-eye-dot', { cx: side === 'l' ? '18' : '30', cy: '22.4', r: '2.4', fill: 'var(--panel)' }));
    svg.append(eye);
  }
  svg.append(
    part('rect', 'bot-mouth', { x: '20.6', y: '27.5', width: '6.8', height: '1.9', rx: '.95', fill: 'var(--panel)' }),
  );
  const flame = part('g', 'bot-flame', {});
  flame.append(
    part('path', '', { d: 'M24 48c-3.4-2.6-5.4-6.2-5.4-9.6 0-1.4 2.4-2.6 5.4-2.6s5.4 1.2 5.4 2.6c0 3.4-2 7-5.4 9.6z', fill: '#f0883e' }),
    part('path', '', { d: 'M24 45.2c-1.7-1.3-2.7-3.1-2.7-4.8 0-.7 1.2-1.3 2.7-1.3s2.7.6 2.7 1.3c0 1.7-1 3.5-2.7 4.8z', fill: '#fbbf24' }),
  );
  svg.append(flame);
  return svg;
}

function bot(): HTMLSpanElement {
  const host = el('span', { class: 'mario-bot', 'aria-hidden': 'true' });
  host.append(robotSvg());
  return host;
}

function icon(paths: string[], size = 15): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('aria-hidden', 'true');
  for (const d of paths) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    node.setAttribute('d', d);
    svg.append(node);
  }
  return svg;
}

/** Build one deterministic answer from the current, in-browser workspace. */
function answer(app: StudioApp): Entry[] {
  const { store } = app;
  const { draft, documents, catalog, catalogIssues } = store.state;
  const preflight = store.preflight();
  const out: Entry[] = [];

  const blocking = preflight.validation.issues.length + preflight.unresolved.length;
  const problems = blocking + preflight.warnings.length;
  if (problems === 0 && draft.nodes.length > 0) {
    out.push({ text: `Ready — ${draft.nodes.length} ${draft.nodes.length === 1 ? 'node' : 'nodes'}, ${catalog.length} assets. No blocking issues.`, tone: 'ok' });
  } else if (blocking > 0) {
    out.push({
      text: `${blocking} ${blocking === 1 ? 'problem' : 'problems'} block publishing this assembly.`,
      tone: 'error',
      detail: preflight.validation.issues.slice(0, 3).map((issue) => `${issue.path || 'document'}: ${issue.message}`).join('\n'),
    });
  } else if (preflight.warnings.length > 0) {
    out.push({
      text: `${preflight.warnings.length} ${preflight.warnings.length === 1 ? 'warning' : 'warnings'} on this assembly.`,
      tone: 'warn',
      detail: preflight.warnings.slice(0, 3).map((warning) => `${warning.code}: ${warning.message}`).join('\n'),
    });
  } else {
    out.push({ text: `This document is empty. Add parts from the Asset library or publish a Part template first.`, tone: 'info' });
  }

  if (catalogIssues.length > 0) {
    out.push({
      text: `${catalogIssues.length} ${catalogIssues.length === 1 ? 'catalog problem' : 'catalog problems'} found.`,
      tone: 'warn',
      detail: catalogIssues.slice(0, 3).map((issue) => `${issue.code}: ${issue.message}`).join('\n'),
    });
  }
  out.push({ text: `${documents.length} ${documents.length === 1 ? 'document' : 'documents'} in this workspace.`, tone: 'info' });
  if (store.state.selectedId) {
    out.push({ text: `Current object: ${store.state.selectedId}.`, tone: 'info' });
  }
  return out;
}

function entryNode(entry: Entry): HTMLElement {
  return el('div', { class: `mario-note is-${entry.tone}` },
    el('p', { class: 'mario-note-text', text: entry.text }),
    ...(entry.detail ? [el('pre', { class: 'mario-note-detail', text: entry.detail })] : []));
}

/**
 * Mount Mario into `host`. Returns a teardown that removes only Mario's DOM;
 * no timers or listeners survive it.
 */
export function mountMario(host: HTMLElement, app: StudioApp): () => void {
  const fab = el('button', {
    class: 'mario-fab', type: 'button',
    title: 'Mario — design-time assistant',
    'aria-label': 'Open Mario, the design-time assistant',
  }, bot(), el('span', { class: 'mario-fab-label', text: 'Mario' }));
  const drawer = el('aside', { class: 'mario-drawer', hidden: true, 'aria-label': 'Mario assistant' });

  const badge = el('span', { class: 'mario-badge' }, bot());
  const title = el('div', { class: 'mario-title' },
    el('strong', { text: 'Mario' }), el('span', { text: 'Design-time assistant' }));
  const refresh = el('button', { class: 'mario-act', type: 'button', title: 'Scroll to latest', 'aria-label': 'Scroll to latest' },
    icon(['M20.5 12a8.5 8.5 0 1 1-2.6-6.1', 'M20.7 4.6v4.9h-4.9']));
  const expand = el('button', { class: 'mario-act mario-expand', type: 'button', title: 'Enlarge panel', 'aria-label': 'Enlarge panel' },
    icon(['M4 9V4h5M20 9V4h-5M20 15v5h-5M4 15v5h5']));
  const close = el('button', { class: 'mario-act', type: 'button', title: 'Close', 'aria-label': 'Close Mario' },
    icon(['M6 6l12 12M18 6L6 18']));
  const motionToggle = el('button', {
    class: 'mario-act', type: 'button',
    title: 'Pause idle animation', 'aria-label': 'Pause idle animation',
  }, icon(['M8 5v14l11-7z']));
  const head = el('header', { class: 'mario-head' }, badge, title,
    el('div', { class: 'mario-acts' }, refresh, motionToggle, expand, close));

  const log = el('div', { class: 'mario-log', role: 'log', 'aria-live': 'polite' });
  const question = el('textarea', {
    class: 'mario-input', rows: '2', placeholder: 'Ask about this assembly, or type a shortcut…',
    'aria-label': 'Ask Mario',
  });
  const send = el('button', { class: 'mario-send', type: 'button', title: 'Send', 'aria-label': 'Send' },
    icon(['M12 19V5M5 12l7-7 7 7']));
  const shortcuts = el('div', { class: 'mario-shortcuts' },
    el('button', { class: 'btn btn-ghost btn-compact', type: 'button', text: 'Check assembly' }),
    el('button', { class: 'btn btn-ghost btn-compact', type: 'button', text: 'Go to assets' }),
    el('button', { class: 'btn btn-ghost btn-compact', type: 'button', text: 'Go to parts' }),
    el('button', { class: 'btn btn-ghost btn-compact mario-undo', type: 'button', text: 'Undo last edit' }),
  );
  const footer = el('div', { class: 'mario-foot' },
    shortcuts,
    el('div', { class: 'mario-composer' }, question,
      el('div', { class: 'mario-tools' }, send)),
  );
  drawer.append(head, log, footer);

  let open = false;
  let expanded = read(SIZE_KEY) === '1';
  let motion = read(MOTION_KEY) !== 'off';
  let animTimer: ReturnType<typeof setTimeout> | undefined;
  let noteCount = 0;

  const motionOff = (): boolean =>
    !motion || (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches);

  function paintMotion(): void {
    host.classList.toggle('motion-off', !motion);
    motionToggle.title = motion ? 'Pause idle animation' : 'Resume idle animation';
    motionToggle.setAttribute('aria-label', motionToggle.title);
    motionToggle.setAttribute('aria-pressed', motion ? 'false' : 'true');
    motionToggle.classList.toggle('is-paused', !motion);
  }

  function clearAnim(): void {
    if (animTimer !== undefined) clearTimeout(animTimer);
    animTimer = undefined;
    fab.classList.remove('is-rocket', 'is-launch', 'is-landing');
  }

  function land(): void {
    clearAnim();
    if (motionOff()) return;
    fab.classList.add('is-rocket', 'is-landing');
    animTimer = setTimeout(() => { fab.classList.remove('is-rocket', 'is-landing'); animTimer = undefined; }, 520);
  }

  function setOpen(next: boolean): void {
    open = next;
    drawer.hidden = !open;
    // Assembly is a three-column inspection workspace. Dock Mario over the
    // viewport's lower-left, between the tree and the inspector, so it covers
    // neither the property panel nor the tree. Other routes use the full drawer.
    const inAssembly = window.location.hash === '#/assembly';
    drawer.classList.toggle('compact', inAssembly);
    fab.classList.toggle('compact', inAssembly);
    fab.classList.toggle('hidden', open);
    write(OPEN_KEY, open ? '0' : '1');
    if (open) {
      paintUndo();
      if (log.childElementCount === 0) push(...answer(app));
      scrollLatest();
      question.focus();
    } else {
      land();
    }
  }

  function launch(): void {
    if (open) return;
    clearAnim();
    if (motionOff()) { setOpen(true); return; }
    // 200 ms morph, 580 ms flight, then the drawer appears in the same spot.
    // Both at once reads as "the panel squashed the rocket".
    fab.classList.add('is-rocket');
    animTimer = setTimeout(() => {
      fab.classList.add('is-launch');
      animTimer = setTimeout(() => {
        fab.classList.remove('is-rocket', 'is-launch');
        animTimer = undefined;
        setOpen(true);
      }, 580);
    }, 200);
  }

  function paintUndo(): void {
    const undoButton = shortcuts.querySelector<HTMLButtonElement>('.mario-undo');
    if (undoButton) undoButton.disabled = !app.store.canUndo;
  }

  function scrollLatest(): void {
    log.scrollTop = log.scrollHeight;
    refresh.classList.remove('spinning');
    void refresh.offsetWidth;
    refresh.classList.add('spinning');
  }

  function push(...entries: Entry[]): void {
    for (const entry of entries) {
      // Consecutive identical notices collapse; a count keeps the evidence
      // without ten red cards pushing the answer out of view.
      const last = log.lastElementChild;
      if (last?.classList.contains(`is-${entry.tone}`) && last.textContent === entry.text + (entry.detail ?? '')) {
        noteCount += 1;
        const count = last.querySelector('.mario-note-count') ?? el('span', { class: 'mario-note-count' });
        count.textContent = `×${noteCount + 1}`;
        last.append(count);
        continue;
      }
      noteCount = 0;
      log.append(entryNode(entry));
    }
    scrollLatest();
  }

  function respond(text: string): void {
    const query = text.trim().toLowerCase();
    if (!query) return;
    if (/undo|撤销/.test(query)) {
      const label = app.store.undo();
      push({ text: label ? `Undid ${label}.` : 'Nothing to undo.', tone: label ? 'ok' : 'info' });
      return;
    }
    if (/preflight|check|预检|检查/.test(query)) {
      push(...answer(app));
      return;
    }
    if (/asset|资产/.test(query)) {
      push({ text: `The library has ${app.store.state.catalog.length} assets.`, tone: 'info' });
      app.navigate('#/assets');
      setOpen(false);
      return;
    }
    if (/part|零件/.test(query)) {
      push({ text: `There are ${app.store.parts.partIds.length} published part ids.`, tone: 'info' });
      app.navigate('#/parts');
      setOpen(false);
      return;
    }
    if (/assembly|装配|document|文档/.test(query)) {
      app.navigate('#/assembly');
      setOpen(false);
      return;
    }
    push({
      text: 'Mario works locally in this design-time workspace. I can check the assembly, report documents and assets, undo an edit, or take you to a panel.',
      tone: 'info',
      detail: 'Try: "check assembly", "go to parts", "undo last edit". I never contact equipment or change the published contract.',
    });
  }

  const unsubscribe = app.store.subscribe(() => { if (open) paintUndo(); });

  const onFab = (): void => launch();
  const onClose = (): void => setOpen(false);
  const onRefresh = (): void => scrollLatest();
  const onExpand = (): void => {
    expanded = !expanded;
    drawer.classList.toggle('expanded', expanded);
    expand.title = expanded ? 'Restore panel size' : 'Enlarge panel';
    expand.setAttribute('aria-label', expand.title);
    write(SIZE_KEY, expanded ? '1' : '0');
  };
  const onMotion = (): void => { motion = !motion; write(MOTION_KEY, motion ? 'on' : 'off'); paintMotion(); };
  const onSend = (): void => { const value = question.value; question.value = ''; respond(value); };
  const onKey = (event: KeyboardEvent): void => {
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); onSend(); }
  };
  const onHash = (): void => {
    const inAssembly = window.location.hash === '#/assembly';
    fab.classList.toggle('compact', inAssembly);
    drawer.classList.toggle('compact', inAssembly);
  };
  const onShortcut = (event: MouseEvent): void => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const label = target.textContent ?? '';
    if (label === 'Check assembly') respond('check assembly');
    else if (label === 'Go to assets') respond('go to assets');
    else if (label === 'Go to parts') respond('go to parts');
    else if (label === 'Undo last edit') respond('undo');
  };

  fab.addEventListener('click', onFab);
  close.addEventListener('click', onClose);
  refresh.addEventListener('click', onRefresh);
  expand.addEventListener('click', onExpand);
  motionToggle.addEventListener('click', onMotion);
  send.addEventListener('click', onSend);
  question.addEventListener('keydown', onKey);
  shortcuts.addEventListener('click', onShortcut);
  window.addEventListener('hashchange', onHash);

  drawer.classList.toggle('expanded', expanded);
  expand.title = expanded ? 'Restore panel size' : 'Enlarge panel';
  paintMotion();
  const inAssemblyOnMount = window.location.hash === '#/assembly';
  fab.classList.toggle('compact', inAssemblyOnMount);
  // The robot is the entry point: it stays visible until the operator asks for
  // the panel. Auto-opening would cover the inspector or the viewport on first
  // load, which is worse than a small entry point nobody has clicked yet.
  // The persisted preference only remembers a panel the operator opened.
  const wasOpen = read(OPEN_KEY) === '0';
  if (wasOpen) setOpen(true);

  host.append(fab, drawer);
  // A first run lands on the seeded example: the hash is empty while Mario
  // mounts and `render()` normalises it to #/assembly with replaceState, which
  // fires no hashchange. Re-read the route once after that so the entry point
  // docks between the tree and the inspector instead of over the inspector.
  let disposed = false;
  queueMicrotask(() => { if (!disposed) onHash(); });
  return () => {
    disposed = true;
    clearAnim();
    fab.removeEventListener('click', onFab);
    close.removeEventListener('click', onClose);
    refresh.removeEventListener('click', onRefresh);
    expand.removeEventListener('click', onExpand);
    motionToggle.removeEventListener('click', onMotion);
    send.removeEventListener('click', onSend);
    question.removeEventListener('keydown', onKey);
    shortcuts.removeEventListener('click', onShortcut);
    window.removeEventListener('hashchange', onHash);
    unsubscribe();
    fab.remove();
    drawer.remove();
  };
}
