import type { AssemblyDefinition, AssemblyViewSpec } from '@twinkit/protocol';
import { VIEW_ANGLES, type Stage, type CardViewSpec } from '@twinkit/viewport';

type Layout = { id: string; target: string; number?: number; x: number; y: number; width: number; height: number };
const MAX = 8;

/** DOM owns card geometry. The stage receives measured, canvas-local rectangles. */
export class CardLayer {
  readonly element = document.createElement('div');
  private readonly tools = document.createElement('div');
  private readonly list = document.createElement('div');
  private readonly message = document.createElement('span');
  private readonly live = document.createElement('span');
  private readonly group = document.createElement('select');
  private layouts: Layout[] = [];
  private recommendations: AssemblyViewSpec[] = [];
  private nodes: string[] = [];
  private key = '';
  private grid = true;
  private collapsed = false;
  private closed?: { layout: Layout; index: number };
  private readonly collapse = this.button('Collapse views', () => {
    this.collapsed = !this.collapsed;
    this.message.textContent = this.collapsed ? 'Views collapsed · assembly unobstructed' : 'Views expanded · Collapse views reveals the assembly';
    this.render();
  });
  private readonly undo = this.button('Restore closed', () => {
    if (!this.closed || this.layouts.length >= MAX) return;
    this.layouts.splice(this.closed.index, 0, this.closed.layout);
    this.closed = undefined;
    this.message.textContent = 'Closed view restored';
    this.render();
  });
  private scheduled = 0;
  private sequence = 0;
  private readonly observer: ResizeObserver;
  onVisibilityChange?: (visible: boolean) => void;

  constructor(private readonly host: HTMLElement, private readonly stage: Stage) {
    this.element.className = 'card-layer';
    this.tools.className = 'card-tools';
    this.list.className = 'card-list is-grid';
    this.message.className = 'card-message';
    this.message.setAttribute('role', 'status');
    this.live.className = 'card-live';
    this.live.setAttribute('aria-live', 'polite');
    this.tools.append(this.button('Add view', () => this.add()), this.button('Grid / free', () => {
      if (this.grid) this.leaveGrid();
      else this.grid = true;
      this.render();
      this.schedule(); this.save();
    }), this.button('Reset layout', () => { this.grid = true; this.message.textContent = 'Grid layout restored'; this.render(); }),
    this.collapse, this.undo, this.button('Hide views', () => { this.toggle(); }));
    this.group.setAttribute('aria-label', 'Inspection highlight group');
    this.group.hidden = true;
    this.tools.append(this.group);
    this.element.append(this.tools, this.message, this.list, this.live);
    this.element.hidden = true;
    host.append(this.element);
    this.observer = new ResizeObserver(() => this.schedule());
    this.observer.observe(host);
    window.addEventListener('scroll', () => this.schedule(), { passive: true });
  }

  load(definition: AssemblyDefinition): void {
    const key = `twinkit.viewer.cards.v1:${definition.assemblyId}`;
    this.nodes = definition.nodes.map((node) => node.id);
    this.group.replaceChildren(new Option('No group highlight', ''));
    for (const group of definition.viewGroups ?? []) this.group.add(new Option(group.id, group.id));
    this.group.hidden = !definition.viewGroups?.length;
    this.group.onchange = () => this.stage.setHighlights(definition.viewGroups?.find((group) => group.id === this.group.value)?.nodeIds ?? []);
    this.recommendations = definition.views ?? [];
    if (key !== this.key) {
      this.key = key;
      this.layouts = [];
      this.closed = undefined;
      this.collapsed = false;
      this.grid = true;
      try {
        const saved = JSON.parse(localStorage.getItem(key) ?? 'null');
        if (saved && Array.isArray(saved.cards)) {
          const seen = new Set<string>();
          this.layouts = saved.cards.filter((c: Layout) => {
            if (!c || typeof c.id !== 'string' || !c.id || seen.has(c.id) || typeof c.target !== 'string'
              || ![c.x, c.y, c.width, c.height].every(Number.isFinite) || c.width < 200 || c.height < 140) return false;
            seen.add(c.id);
            return true;
          }).slice(0, MAX);
          this.grid = saved.grid !== false;
        } else this.layouts = this.recommendations.slice(0, 4).map((view, i) => this.layout(view.target, i, view.id));
      } catch { /* Storage is optional; a corrupt preference cannot block the scene. */ }
    }
    this.render();
  }

  toggle(): void {
    this.element.hidden = !this.element.hidden;
    if (this.element.hidden) this.stage.setCards([]);
    if (!this.element.hidden && this.layouts.length === 0) this.add();
    this.onVisibilityChange?.(!this.element.hidden);
    this.schedule();
  }

  /** Larger layers shrink each card: eight 264x208 plates would cover half the assembly. */
  private size(count = this.layouts.length): { width: number; height: number } {
    return count <= 2 ? { width: 288, height: 216 }
      : count <= 4 ? { width: 258, height: 202 }
        : count <= 6 ? { width: 222, height: 172 }
          : { width: 198, height: 152 };
  }

  private layout(target: string, index: number, id = `card-${++this.sequence}-${Date.now()}`): Layout {
    const { width, height } = this.size();
    return { id, target, x: 16 + (index % 2) * 280, y: 58 + Math.floor(index / 2) * 224, width, height };
  }

  private add(): void {
    if (this.layouts.length >= MAX) { this.message.textContent = 'Maximum 8 views. Close a card to add another.'; return; }
    const candidates = [...this.recommendations.map((view) => view.target), ...this.nodes];
    const target = candidates.find((id) => !this.layouts.some((layout) => layout.target === id)) ?? candidates[0] ?? '';
    this.collapsed = false;
    // Adding cards returns to the non-overlapping grid; free layout is an explicit action.
    this.grid = true;
    this.layouts.push(this.layout(target, this.layouts.length));
    this.message.textContent = 'View added · arranged in grid. Use Move for free layout.';
    this.render();
  }

  private button(text: string, click: () => void): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button'; button.textContent = text;
    button.addEventListener('click', click);
    return button;
  }

  private render(): void {
    for (const card of this.list.children) this.observer.unobserve(card);
    this.list.replaceChildren();
    this.list.classList.toggle('is-grid', this.grid);
    this.list.style.setProperty('--card-rows', String(Math.max(1, Math.ceil(this.layouts.length / (window.innerWidth <= 900 ? 1 : 2)))));
    const add = this.tools.children[0] as HTMLButtonElement;
    add.disabled = this.layouts.length >= MAX;
    add.title = add.disabled ? 'Maximum 8 views. Close a card to add another.' : 'Add a fixed view';
    const missing = this.layouts.filter((layout) => !this.nodes.includes(layout.target)).length;
    if (add.disabled) this.message.textContent = 'Maximum 8 views · Collapse views to reveal the assembly.';
    if (missing) this.message.textContent = `${missing} unavailable target${missing === 1 ? '' : 's'} · choose another part in the highlighted card${add.disabled ? ' · Maximum 8 views' : ''}`;
    this.collapse.textContent = this.collapsed ? 'Expand views' : 'Collapse views';
    this.collapse.setAttribute('aria-expanded', String(!this.collapsed));
    this.undo.hidden = !this.closed;
    this.undo.disabled = this.layouts.length >= MAX;
    this.list.hidden = this.collapsed;
    const mode = this.tools.children[1];
    if (mode) mode.textContent = this.grid ? `Grid · ${this.layouts.length}/8` : `Free · ${this.layouts.length}/8`;
    const usedNumbers = new Set(this.layouts.map((layout) => layout.number).filter((number) => Number.isInteger(number) && number! > 0));
    for (const layout of this.layouts) {
      if (!Number.isInteger(layout.number) || layout.number! < 1) {
        let number = 1;
        while (usedNumbers.has(number)) number += 1;
        layout.number = number; usedNumbers.add(number);
      }
      const card = document.createElement('section');
      card.className = 'fixed-card'; card.dataset.cardId = layout.id;
      const header = document.createElement('header');
      const grip = this.button('Move', () => {});
      grip.className = 'card-grip';
      grip.setAttribute('aria-label', 'Move view. Use arrow keys, or Dock to reposition.');
      grip.title = 'Drag to move; arrow keys move 15 px';
      const select = document.createElement('select');
      select.setAttribute('aria-label', 'View target');
      const options = this.nodes.includes(layout.target) ? this.nodes : [layout.target, ...this.nodes];
      for (const id of options) {
        const option = document.createElement('option'); option.value = id; option.textContent = id || 'Choose a part'; select.append(option);
      }
      select.value = layout.target;
      select.title = layout.target;
      select.addEventListener('change', () => {
        layout.target = select.value;
        this.message.textContent = this.nodes.includes(layout.target) ? 'View target updated' : 'Target unavailable · choose another part in the highlighted card';
        this.render();
      });
      const dock = this.button('Dock', () => {
        this.leaveGrid();
        layout.x = Math.max(8, this.host.clientWidth - layout.width - 16);
        layout.y = 58;
        this.render();
        this.live.textContent = 'View docked right';
      });
      const close = this.button('×', () => {
        this.closed = { layout: { ...layout }, index: this.layouts.indexOf(layout) };
        this.layouts = this.layouts.filter((entry) => entry !== layout);
        this.message.textContent = 'View closed · Restore closed brings it back.';
        this.render();
        this.tools.querySelector('button')?.focus();
      });
      close.setAttribute('aria-label', 'Close view');
      const identity = document.createElement('div');
      identity.className = 'card-identity';
      identity.textContent = `${String(layout.number).padStart(2, '0')} · ${layout.target || 'Choose a part'}`;
      identity.title = layout.target;
      card.setAttribute('aria-label', `Fixed view ${this.layouts.indexOf(layout) + 1}: ${layout.target || 'no target'}`);
      header.append(grip, select, dock, close);
      const surface = document.createElement('div'); surface.className = 'card-surface';
      const empty = document.createElement('p'); empty.className = 'card-empty';
      empty.textContent = !layout.target ? 'Choose a part above' : 'Target not in this assembly — choose another part';
      empty.hidden = this.nodes.includes(layout.target);
      if (!empty.hidden) empty.append(this.button('Choose target ↑', () => { select.focus(); select.showPicker?.(); }));
      surface.append(empty);
      const caption = document.createElement('span'); caption.className = 'card-caption'; caption.textContent = 'FIXED VIEW · no rotate / zoom';
      surface.append(caption);
      card.append(identity, header, surface);
      this.list.append(card);
      this.position(card, layout);
      this.drag(grip, card, layout);
      this.observer.observe(card);
    }
    this.schedule(); this.save();
  }

  /** Read every grid box before changing CSS; otherwise untouched cards jump to stale free positions. */
  private leaveGrid(): void {
    if (!this.grid) return;
    const host = this.host.getBoundingClientRect();
    const boxes = Array.from(this.list.children, (element) => ({
      element: element as HTMLElement, box: element.getBoundingClientRect(),
    }));
    for (const { element, box } of boxes) {
      const layout = this.layouts.find((entry) => entry.id === element.dataset.cardId);
      if (!layout) continue;
      Object.assign(layout, { x: box.left - host.left, y: box.top - host.top, width: box.width, height: box.height });
    }
    this.grid = false;
    this.message.textContent = 'Free layout · Move with arrow keys or drag; Grid restores order';
    this.list.classList.remove('is-grid');
    for (const { element } of boxes) {
      const layout = this.layouts.find((entry) => entry.id === element.dataset.cardId);
      if (layout) this.position(element, layout);
    }
    const mode = this.tools.children[1];
    if (mode) mode.textContent = `Free · ${this.layouts.length}/8`;
  }

  private position(card: HTMLElement, layout: Layout): void {
    const maxX = Math.max(0, this.host.clientWidth - layout.width);
    const maxY = Math.max(52, this.host.clientHeight - layout.height - 110);
    layout.x = Math.max(Math.min(92, maxX), Math.min(layout.x, maxX));
    layout.y = Math.max(52, Math.min(layout.y, maxY));
    Object.assign(card.style, { left: `${layout.x}px`, top: `${layout.y}px`, width: `${layout.width}px`, height: `${layout.height}px` });
  }

  private drag(grip: HTMLButtonElement, card: HTMLElement, layout: Layout): void {
    let start: { x: number; y: number; left: number; top: number } | undefined;
    grip.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      window.getSelection()?.removeAllRanges();
      this.leaveGrid();
      start = { x: event.clientX, y: event.clientY, left: layout.x, top: layout.y };
      grip.setPointerCapture(event.pointerId);
    });
    grip.addEventListener('pointermove', (event) => {
      if (!start) return;
      layout.x = start.left + event.clientX - start.x; layout.y = start.top + event.clientY - start.y;
      this.position(card, layout); this.schedule();
    });
    grip.addEventListener('lostpointercapture', () => { start = undefined; this.save(); this.live.textContent = 'View moved'; });
    grip.addEventListener('keydown', (event) => {
      const deltas: Record<string, [number, number]> = { ArrowLeft: [-15, 0], ArrowRight: [15, 0], ArrowUp: [0, -15], ArrowDown: [0, 15] };
      const delta = deltas[event.key]; if (!delta) return;
      event.preventDefault(); window.getSelection()?.removeAllRanges(); this.leaveGrid();
      layout.x += delta[0]; layout.y += delta[1]; this.position(card, layout); this.schedule(); this.save();
      this.live.textContent = `View moved ${event.key.slice(5).toLowerCase()}`;
    });
  }

  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = requestAnimationFrame(() => { this.scheduled = 0; this.measure(); });
  }

  private measure(): void {
    if (this.element.hidden) return;
    if (this.collapsed) { this.stage.setCards([]); return; }
    const canvas = this.host.querySelector('canvas')?.getBoundingClientRect();
    if (!canvas) return;
    const specs: CardViewSpec[] = [];
    if (!this.element.hidden) for (const layout of this.layouts) {
      const card = Array.from(this.list.children).find((el) => (el as HTMLElement).dataset.cardId === layout.id) as HTMLElement | undefined;
      const box = card?.querySelector('.card-surface')?.getBoundingClientRect();
      if (!box) continue;
      const recommended = this.recommendations.find((view) => view.id === layout.id || view.target === layout.target)?.camera;
      const angles = VIEW_ANGLES[recommended?.view ?? 'iso'];
      specs.push({ id: layout.id, target: layout.target, rect: { x: box.left - canvas.left, y: box.top - canvas.top, width: box.width, height: box.height },
        yaw: recommended?.yaw ?? angles.yaw, pitch: recommended?.pitch ?? angles.pitch, framing: recommended?.framing, projection: recommended?.projection, outline: false });
    }
    this.stage.setCards(specs);
  }

  private save(): void {
    if (!this.key) return;
    try { localStorage.setItem(this.key, JSON.stringify({ grid: this.grid, cards: this.layouts })); } catch { /* private mode / quota */ }
  }
}
