/**
 * Tool rail: Section and Explode, each an icon whose controls fly out beside it.
 *
 * Hovering an icon reveals its panel; nothing is applied until the icon is
 * clicked or a control in the panel is moved. That order matters in a tool
 * that is used all day: the panels are how the controls are *found*, and a
 * click that both opened and applied a cut would make browsing the tools
 * destructive. A tap has no hover, so on touch the click still comes first.
 *
 * The rail knows no scene. It talks to a `RailTarget` — which a `Stage`
 * satisfies — and mirrors whatever that reports, so a change made by a
 * keyboard shortcut, or by the document being replaced, is reflected here
 * without the app having to describe it.
 */
import type { ExplodeMode } from '@twinkit/core';

import type { SectionState, Stage } from './stage.js';

type Tool = 'section' | 'explode';

/** What the rail drives and reads. A `Stage` is one; so is a test double. */
export interface RailTarget {
  readonly sectionState: SectionState;
  /** Plane position on its axis, in metres; undefined until a scene exists. */
  readonly sectionPosition: number | undefined;
  readonly explode: number;
  readonly explodeMode: ExplodeMode;
  /** True when some node has a parent. Without one, module mode cannot differ. */
  readonly hasModules: boolean;
  readonly explodeHint?: string;
  setSection(patch: Partial<SectionState>): void;
  setExplode(amount: number): void;
  setExplodeMode(mode: ExplodeMode): void;
  /** Reframe the scene; asked for when an explosion would push parts out of view. */
  frameAll(animate?: boolean): void;
}

/** Hover intent: open without flashing, then leave time to cross from the icon onto the panel. */
const FLYOUT_OPEN_DELAY = 80;
const FLYOUT_CLOSE_DELAY = 160;

/** One unit everywhere in Studio: metres, matching the protocol. */
function formatMetres(value: number): string {
  return `${value.toFixed(3)} m`;
}

const ICONS: Record<Tool, { label: string; title: string; paths: string }> = {
  section: {
    label: 'Section (S)',
    title: 'Cut the assembly with a plane',
    paths:
      '<path d="M3 3h14v14H3z" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M3 17 17 3v14z" fill="currentColor" opacity=".28"/>',
  },
  explode: {
    label: 'Explode (E)',
    title: 'Separate parts or whole modules',
    paths:
      '<rect x="3" y="3" width="7" height="7" fill="none" stroke="currentColor" stroke-width="1.4"/><rect x="10" y="7" width="7" height="7" fill="none" stroke="currentColor" stroke-width="1.4"/><rect x="5" y="11" width="7" height="7" fill="none" stroke="currentColor" stroke-width="1.4"/>',
  },
};

let instanceCount = 0;

function html<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

export class ToolRail {
  readonly element: HTMLDivElement;

  private target: RailTarget | undefined;
  /** Which fly-outs the pointer, or keyboard focus inside them, is holding open. */
  private readonly held: Record<Tool, boolean> = { section: false, explode: false };
  private readonly buttons = {} as Record<Tool, HTMLButtonElement>;
  private readonly flyouts = {} as Record<Tool, HTMLDivElement>;
  private readonly sectionAxes: HTMLButtonElement[];
  private readonly sectionOffset: HTMLInputElement;
  private readonly sectionValue: HTMLSpanElement;
  private readonly sectionState: HTMLSpanElement;
  private readonly sectionReset: HTMLButtonElement;
  private readonly explodeModes: HTMLButtonElement[];
  private readonly explodeRange: HTMLInputElement;
  private readonly explodeValue: HTMLSpanElement;
  private readonly explodeState: HTMLSpanElement;
  private readonly explodeReset: HTMLButtonElement;
  private readonly moduleHint: HTMLSpanElement;

  constructor() {
    // Two rails on one page (Studio keeps its viewport across views) must not
    // share the ids the icons point at.
    const ids = {} as Record<Tool, string>;
    const suffix = `twinkit-rail-${++instanceCount}`;

    this.sectionAxes = (['x', 'y', 'z'] as const).map((axis) => {
      const element = html('button', 'stage-axis', axis.toUpperCase());
      element.type = 'button';
      element.dataset.axis = axis;
      element.title = `Cut along ${axis.toUpperCase()}`;
      element.addEventListener('click', () => {
        // Picking an axis is a request to cut, not only to arm one.
        this.target?.setSection({ axis, enabled: true });
      });
      return element;
    });
    this.sectionOffset = html('input', 'stage-range section-offset');
    this.sectionOffset.type = 'range';
    this.sectionOffset.min = '-1';
    this.sectionOffset.max = '1';
    this.sectionOffset.step = '0.01';
    this.sectionOffset.value = '0';
    this.sectionOffset.title = 'Move the plane through the model';
    this.sectionOffset.setAttribute('aria-label', 'Section plane position');
    this.sectionOffset.addEventListener('input', () => {
      // A hovered panel shows the slider before the cut is on; moving the
      // plane is what turns it on, or the slider would look dead.
      this.target?.setSection({ offset: Number(this.sectionOffset.value), enabled: true });
    });
    const sectionBar = html('div', 'stage-bar section-bar');
    this.sectionValue = html('span', 'stage-bar-value', '—');
    this.sectionValue.title = 'Cut position on the selected axis';
    this.sectionState = html('span', 'stage-bar-state', 'Off');
    this.sectionState.title = 'Whether the cut is applied';
    this.sectionReset = html('button', 'stage-reset', 'Reset');
    this.sectionReset.type = 'button';
    this.sectionReset.title = 'Put the plane back at the middle';
    this.sectionReset.addEventListener('click', () => {
      this.target?.setSection({ offset: 0, enabled: true });
    });
    sectionBar.append(
      html('span', 'stage-bar-label', 'Cut'),
      this.sectionState,
      ...this.sectionAxes,
      this.sectionOffset,
      this.sectionValue,
      this.sectionReset,
    );

    this.explodeModes = ([['parts', 'Parts'], ['modules', 'Modules']] as const).map(([mode, label]) => {
      const element = html('button', 'stage-mode', label);
      element.type = 'button';
      element.dataset.mode = mode;
      element.title =
        mode === 'parts' ? 'Separate every part' : 'Separate at subassembly boundaries: parts with children stay together';
      element.addEventListener('click', () => this.target?.setExplodeMode(mode));
      return element;
    });
    this.explodeRange = html('input', 'stage-range explode-offset');
    this.explodeRange.type = 'range';
    this.explodeRange.min = '0';
    this.explodeRange.max = '1';
    this.explodeRange.step = '0.01';
    this.explodeRange.value = '0';
    this.explodeRange.title = 'How far the parts separate';
    this.explodeRange.setAttribute('aria-label', 'Explosion amount');
    this.explodeRange.addEventListener('input', () => {
      this.target?.setExplode(Number(this.explodeRange.value));
    });
    this.moduleHint = html('span', 'stage-bar-note', 'Parent parts to form modules');
    this.moduleHint.hidden = true;
    this.explodeValue = html('span', 'stage-bar-value', '0%');
    this.explodeValue.title = 'Separation amount';
    this.explodeState = html('span', 'stage-bar-state', 'Off');
    this.explodeState.title = 'Whether the explosion is applied';
    this.explodeReset = html('button', 'stage-reset', 'Collapse');
    this.explodeReset.type = 'button';
    this.explodeReset.title = 'Put every part back';
    this.explodeReset.addEventListener('click', () => this.target?.setExplode(0));
    // Parts / Modules: two words, one choice.
    const explodeModes = html('div', 'stage-modes');
    explodeModes.append(...this.explodeModes);
    const explodeBar = html('div', 'stage-bar explode-bar');
    explodeBar.append(
      html('span', 'stage-bar-label', 'Separate'),
      this.explodeState,
      explodeModes,
      this.explodeRange,
      this.explodeValue,
      this.explodeReset,
      this.moduleHint,
    );

    const bars = { section: sectionBar, explode: explodeBar };
    this.element = html('div', 'stage-rail');
    this.element.setAttribute('role', 'group');
    this.element.setAttribute('aria-label', 'Section and explode tools');

    for (const tool of ['section', 'explode'] as const) {
      ids[tool] = `${suffix}-${tool}`;
      bars[tool].id = ids[tool]!;

      const icon = ICONS[tool];
      const button = html('button', 'stage-tool');
      button.type = 'button';
      button.title = icon.title;
      button.setAttribute('aria-label', icon.label);
      // The panel is not a menu, but it does open: say which one it reveals.
      button.setAttribute('aria-controls', ids[tool]!);
      button.setAttribute('aria-expanded', 'false');
      button.setAttribute('aria-pressed', 'false');
      button.innerHTML = `<svg viewBox="0 0 20 20" aria-hidden="true">${icon.paths}</svg>`;
      button.append(html('span', 'stage-tool-label', tool === 'section' ? 'Cut' : 'Separate'));
      button.addEventListener('click', () => {
        if (tool === 'section') this.toggleSection();
        else this.toggleExplode();
      });

      // The fly-out wraps the panel and adds the transparent bridge to the
      // icon; hiding it keeps the closed panel out of the pointer's way.
      const flyout = html('div', 'stage-flyout');
      flyout.hidden = true;
      flyout.append(bars[tool]);

      const item = html('div', 'stage-rail-item');
      item.append(button, flyout);
      this.element.append(item);

      this.buttons[tool] = button;
      this.flyouts[tool] = flyout;
      this.wireFlyout(tool, item, button);
    }
  }

  /**
   * Drive `target` from now on, and take its current state as the truth.
   *
   * The rail does not hear about a change on its own: call `render()` after
   * one, or use `follow`, which does that wiring for a `Stage`.
   */
  bind(target: RailTarget): void {
    this.target = target;
    this.render();
  }

  /**
   * Bind to a stage and keep in step with it: every section, explosion and
   * mode change it reports redraws the rail. The three callbacks become the
   * rail's; an app that needs them too wraps them after this call.
   */
  follow(stage: Stage): void {
    this.bind(stage);
    stage.onSectionChange = () => this.render();
    stage.onExplodeChange = () => this.render();
    stage.onExplodeModeChange = () => this.render();
  }

  /** Turn the section plane on or off. Also what the Section icon and the S key do. */
  toggleSection(): void {
    this.target?.setSection({ enabled: !this.target.sectionState.enabled });
  }

  /**
   * Separate the parts, or put them back. Also what the Explode icon and the E
   * key do.
   */
  toggleExplode(): void {
    const target = this.target;
    if (!target) return;
    const amount = target.explode > 0 ? 0 : 1;
    target.setExplode(amount);
    // Parts move outward; frame them again so none leaves the viewport.
    if (amount > 0) target.frameAll(true);
  }

  /** Mirror the target: its tools, and which panels are open. */
  render(): void {
    const target = this.target;
    if (!target) return;

    const section = target.sectionState;
    this.buttons.section.classList.toggle('is-active', section.enabled);
    this.buttons.section.setAttribute('aria-pressed', String(section.enabled));
    this.sectionState.textContent = section.enabled ? 'On' : 'Off';
    this.sectionState.dataset.on = String(section.enabled);
    for (const element of this.sectionAxes) {
      element.classList.toggle('is-active', section.enabled && element.dataset.axis === section.axis);
    }
    if (Number(this.sectionOffset.value) !== section.offset) this.sectionOffset.value = String(section.offset);
    this.sectionOffset.classList.toggle('is-off', !section.enabled);
    this.sectionReset.disabled = !section.enabled;
    const position = target.sectionPosition;
    this.sectionValue.textContent =
      section.enabled && position !== undefined ? `${section.axis.toUpperCase()} ${formatMetres(position)}` : `${section.axis.toUpperCase()} —`;

    this.buttons.explode.classList.toggle('is-active', target.explode > 0);
    this.buttons.explode.setAttribute('aria-pressed', String(target.explode > 0));
    this.explodeState.textContent = target.explode > 0 ? 'On' : 'Off';
    this.explodeState.dataset.on = String(target.explode > 0);
    this.explodeValue.textContent = `${Math.round(target.explode * 100)}%`;
    this.explodeReset.disabled = target.explode === 0;
    for (const element of this.explodeModes) {
      element.classList.toggle('is-active', element.dataset.mode === target.explodeMode);
    }
    if (Number(this.explodeRange.value) !== target.explode) this.explodeRange.value = String(target.explode);
    // Without a parent there is no boundary to separate at; say why, instead
    // of letting Modules look identical to Parts.
    const hint = target.explodeHint ?? (target.explodeMode === 'modules' && !target.hasModules
      ? 'Parent parts to form modules' : undefined);
    this.moduleHint.textContent = hint ?? '';
    this.moduleHint.hidden = !hint;

    this.syncFlyouts(section.enabled, target.explode > 0);
  }

  /**
   * A panel is open while its tool is on, or while the pointer or the focus
   * is on its icon or inside it. An open panel is where the operator turns the
   * tool *off* as well as adjusts it, so it stays until they leave.
   */
  private syncFlyouts(sectionOn: boolean, explodeOn: boolean): void {
    const open = { section: this.held.section || sectionOn, explode: this.held.explode || explodeOn };
    for (const tool of ['section', 'explode'] as const) {
      this.flyouts[tool].hidden = !open[tool];
      this.buttons[tool].setAttribute('aria-expanded', String(open[tool]));
    }
  }

  /**
   * Reveal a fly-out on hover or focus, without a click.
   *
   * The panel is a child of the item, so walking from the icon onto the slider
   * never leaves the element; the close delay is for the pointer passing
   * through on its way somewhere else, not for pointing at the tool.
   */
  private wireFlyout(tool: Tool, item: HTMLDivElement, button: HTMLButtonElement): void {
    let openTimer = 0;
    let closeTimer = 0;

    const open = (): void => {
      window.clearTimeout(closeTimer);
      closeTimer = 0;
      if (this.held[tool] || openTimer !== 0) return;
      openTimer = window.setTimeout(() => {
        openTimer = 0;
        this.setHeld(tool, true);
      }, FLYOUT_OPEN_DELAY);
    };

    const close = (): void => {
      window.clearTimeout(openTimer);
      openTimer = 0;
      if (!this.held[tool]) return;
      closeTimer = window.setTimeout(() => {
        closeTimer = 0;
        this.setHeld(tool, false);
      }, FLYOUT_CLOSE_DELAY);
    };

    item.addEventListener('pointerenter', (event) => {
      // A tap is not a hover: touch keeps the click-to-toggle path.
      if (event.pointerType === 'touch') return;
      open();
    });
    item.addEventListener('pointerleave', close);

    item.addEventListener('focusin', () => {
      window.clearTimeout(closeTimer);
      closeTimer = 0;
      this.setHeld(tool, true);
    });
    item.addEventListener('focusout', (event) => {
      const next = event.relatedTarget;
      if (next instanceof Node && item.contains(next)) return;
      this.setHeld(tool, false);
    });

    item.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      this.setHeld(tool, false);
      button.focus();
    });
  }

  private setHeld(tool: Tool, held: boolean): void {
    this.held[tool] = held;
    this.render();
  }
}
