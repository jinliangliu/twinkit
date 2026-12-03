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
import { type ExplodeMode, type FlowSample, type PressureSample } from '@twinkit/core';

import { FLOW_GRID_MAX, PRESSURE_GRID_DEFAULT, PRESSURE_GRID_RESOLUTIONS } from './pressure-grid.js';

export type PressureFieldMode = 'pressure' | 'flow';
import type { SectionState, Stage } from './stage.js';

type Tool = 'section' | 'explode' | 'pressure';

/** Optional capability: a Stage has no samples, but Studio's viewport does. */
export interface RailPressureTarget {
  readonly mode: PressureFieldMode;
  readonly unit: string;
  readonly active: boolean;
  readonly hasField: boolean;
  readonly busy: boolean;
  readonly status: string;
  readonly resolution: number;
  readonly opacity: number;
  readonly range: readonly [number, number] | undefined;
  setMode(mode: PressureFieldMode): void;
  setActive(active: boolean): void;
  setResolution(resolution: number): void;
  setOpacity(opacity: number): void;
  compute(samples: readonly PressureSample[] | readonly FlowSample[]): Promise<void>;
  clear(): void;
  template(): string;
  /** Drop a transient notice ("Field cleared…") once the box is edited again. */
  dismissNotice?(): void;
}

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
  /** Present only in apps that own pressure samples. */
  readonly pressure?: RailPressureTarget;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

const ICONS: Record<Tool, { label: string; title: string; paths: string }> = {
  section: {
    label: 'Section (S)',
    title: 'Section the assembly with a plane',
    paths:
      '<path d="M3 3h14v14H3z" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M3 17 17 3v14z" fill="currentColor" opacity=".28"/>',
  },
  explode: {
    label: 'Explode (E)',
    title: 'Explode parts or whole modules',
    paths:
      '<rect x="3" y="3" width="7" height="7" fill="none" stroke="currentColor" stroke-width="1.4"/><rect x="10" y="7" width="7" height="7" fill="none" stroke="currentColor" stroke-width="1.4"/><rect x="5" y="11" width="7" height="7" fill="none" stroke="currentColor" stroke-width="1.4"/>',
  },
  pressure: {
    label: 'Pressure (P)',
    title: 'Preview an interpolated pressure field',
    paths:
      '<circle cx="10" cy="10" r="7" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M10 10 14 6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><circle cx="10" cy="10" r="1.3" fill="currentColor"/>',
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
  private readonly held: Record<Tool, boolean> = { section: false, explode: false, pressure: false };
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
  private readonly pressureModes: HTMLButtonElement[];
  private readonly pressureResolution: HTMLSelectElement;
  private readonly pressureSamples: HTMLTextAreaElement;
  private readonly pressureAdvanced: HTMLDetailsElement;
  private readonly pressureExample: HTMLButtonElement;
  private readonly pressureSampleCount: HTMLSpanElement;
  private readonly pressureStatus: HTMLSpanElement;
  private readonly pressureCollapse: HTMLButtonElement;
  private readonly pressureNote: HTMLSpanElement;
  private readonly pressureLegendMin: HTMLSpanElement;
  private readonly pressureLegendMax: HTMLSpanElement;
  private readonly pressureOpacityInput: HTMLInputElement;
  private readonly pressureBarElement: HTMLDivElement;
  private readonly pressureRun: HTMLButtonElement;
  private readonly pressureClear: HTMLButtonElement;
  private readonly pressureFormat: HTMLButtonElement;
  private pressureItem?: HTMLDivElement;
  private pressureTemplateMode?: PressureFieldMode;
  private pressureLocalStatus?: string;
  /** What was typed for each mode, kept for the session, not the document. */
  private readonly pressureDrafts = new Map<PressureFieldMode, string>();

  constructor() {
    // Two rails on one page (Studio keeps its viewport across views) must not
    // share the ids the icons point at.
    const ids = {} as Record<Tool, string>;
    const suffix = `twinkit-rail-${++instanceCount}`;

    this.sectionAxes = (['x', 'y', 'z'] as const).map((axis) => {
      const element = html('button', 'stage-axis', axis.toUpperCase());
      element.type = 'button';
      element.dataset.axis = axis;
      element.title = `Section along ${axis.toUpperCase()}`;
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
      html('span', 'stage-bar-label', 'Section'),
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
        mode === 'parts' ? 'Explode every part' : 'Explode at subassembly boundaries: parts with children stay together';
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
      html('span', 'stage-bar-label', 'Explode'),
      this.explodeState,
      explodeModes,
      this.explodeRange,
      this.explodeValue,
      this.explodeReset,
      this.moduleHint,
    );

    this.pressureModes = ([['pressure', 'Scalar'], ['flow', 'Vector']] as const).map(([mode, label]) => {
      const element = html('button', 'stage-mode pressure-mode', label);
      element.type = 'button';
      element.dataset.mode = mode;
      element.title = mode === 'pressure' ? 'Scalar pressure field, Pa' : 'Vector velocity field, m/s';
      element.addEventListener('click', () => this.target?.pressure?.setMode(mode));
      return element;
    });
    this.pressureResolution = html('select', 'stage-select pressure-resolution');
    this.pressureResolution.setAttribute('aria-label', 'Pressure grid resolution');
    this.pressureResolution.title = 'Queries per axis; higher is denser and slower';
    for (const value of PRESSURE_GRID_RESOLUTIONS) {
      const option = document.createElement('option');
      option.value = String(value);
      option.textContent = `${value}³`;
      this.pressureResolution.append(option);
    }
    this.pressureResolution.value = String(PRESSURE_GRID_DEFAULT);
    this.pressureResolution.addEventListener('change', () => {
      this.target?.pressure?.setResolution(Number(this.pressureResolution.value));
    });
    this.pressureSamples = html('textarea', 'pressure-samples');
    this.pressureSamples.rows = 4;
    this.pressureSamples.spellcheck = false;
    this.pressureSamples.id = `${suffix}-samples`;
    this.pressureSamples.setAttribute('aria-describedby', `${suffix}-sample-count ${suffix}-pressure-note`);
    this.pressureSamples.title = 'World-space sample positions in metres with pressure in Pa';
    this.pressureSamples.addEventListener('input', () => {
      this.pressureSamples.dataset.touched = 'true';
      this.pressureSamples.removeAttribute('aria-invalid');
      // Editing the samples answers "Field cleared — paste samples": keep the
      // status label describing the box, not the last thing that emptied it.
      this.target?.pressure?.dismissNotice?.();
      if (this.pressureLocalStatus) {
        this.pressureLocalStatus = undefined;
        // Repaint the two lines this handler owns, not the whole panel: a full
        // render re-runs the fly-out logic, and an input event must never be
        // what closes the box being typed into.
        this.pressureStatus.textContent = this.target?.pressure?.status ?? 'No field';
        this.pressureNote.classList.remove('is-error');
      }
      this.updateSampleCount();
    });
    this.pressureStatus = html('span', 'stage-bar-state pressure-status', 'No field');
    this.pressureStatus.title = 'Pressure preview status';
    // "How many samples did that paste contain?" is otherwise a question the
    // operator answers by scrolling a text box and counting by eye.
    this.pressureSampleCount = html('span', 'pressure-sample-count', '');
    this.pressureSampleCount.id = `${suffix}-sample-count`;
    this.pressureCollapse = html('button', 'pressure-collapse', '×');
    this.pressureCollapse.type = 'button';
    this.pressureCollapse.title = 'Close this panel without changing the field';
    this.pressureCollapse.setAttribute('aria-label', 'Close pressure panel');
    this.pressureCollapse.addEventListener('click', () => this.setHeld('pressure', false));
    this.pressureNote = html('span', 'stage-bar-note pressure-note', 'World metres · Pa · IDW preview only, not CFD');
    this.pressureNote.title = 'What the field means and how to fix input errors';
    this.pressureNote.id = `${suffix}-pressure-note`;
    this.pressureLegendMin = html('span', 'pressure-legend-value', '—');
    this.pressureLegendMax = html('span', 'pressure-legend-value', '—');
    this.pressureOpacityInput = html('input', 'stage-range pressure-opacity');
    this.pressureOpacityInput.type = 'range';
    this.pressureOpacityInput.min = '0.15';
    this.pressureOpacityInput.max = '0.9';
    this.pressureOpacityInput.step = '0.05';
    this.pressureOpacityInput.value = '0.65';
    this.pressureOpacityInput.title = 'Overlay opacity';
    this.pressureOpacityInput.setAttribute('aria-label', 'Pressure overlay opacity');
    this.pressureOpacityInput.addEventListener('input', () => {
      this.target?.pressure?.setOpacity(Number(this.pressureOpacityInput.value));
    });
    this.pressureRun = html('button', 'stage-run pressure-run', 'Compute');
    this.pressureRun.type = 'button';
    this.pressureRun.title = 'Interpolate the samples over the visible assembly';
    this.pressureRun.addEventListener('click', () => void this.runPressure());
    this.pressureClear = html('button', 'stage-reset pressure-clear', 'Clear');
    this.pressureClear.type = 'button';
    this.pressureClear.title = 'Remove the pressure overlay';
    this.pressureClear.addEventListener('click', () => this.target?.pressure?.clear());
    // One sample per line turns a wall of 256 records into something you can
    // check against the error message — the cheapest fix for "I can't read it".
    this.pressureFormat = html('button', 'stage-reset pressure-format', 'Format');
    this.pressureFormat.type = 'button';
    this.pressureFormat.title = 'Pretty-print the JSON, one field per line';
    this.pressureFormat.addEventListener('click', () => {
      try {
        const parsed: unknown = JSON.parse(this.pressureSamples.value);
        this.pressureSamples.value = JSON.stringify(parsed, null, 2);
        this.pressureSamples.dataset.touched = 'true';
        this.resetPressureInputError();
        this.updateSampleCount();
        this.pressureStatus.textContent = this.target?.pressure?.status ?? 'No field';
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.pressureInputError('Invalid input', `JSON syntax error — ${message.replace(/^JSON\.parse: /, '')}.`);
      }
    });
    this.pressureExample = html('button', 'stage-reset pressure-example', 'Use example');
    this.pressureExample.type = 'button';
    this.pressureExample.title = 'Replace the current JSON with example samples for this model';
    this.pressureExample.addEventListener('click', () => {
      const pressure = this.target?.pressure;
      if (!pressure) return;
      this.pressureSamples.value = pressure.template();
      delete this.pressureSamples.dataset.touched;
      // The example is what this mode's box now holds, so returning to the mode
      // must not resurrect a draft the operator just replaced.
      this.pressureDrafts.set(pressure.mode, this.pressureSamples.value);
      this.resetPressureInputError();
      pressure.dismissNotice?.();
      this.updateSampleCount();
      this.render();
    });
    this.pressureAdvanced = html('details', 'pressure-advanced');
    const pressureSummary = html('summary', 'pressure-advanced-summary', 'Advanced · Edit JSON');
    const pressureEditor = html('div', 'pressure-editor');
    const pressureSamplesLabel = html('label', 'stage-bar-label', 'Samples as JSON');
    pressureSamplesLabel.htmlFor = this.pressureSamples.id;
    pressureEditor.append(pressureSamplesLabel, this.pressureSamples, this.pressureFormat);
    this.pressureAdvanced.append(pressureSummary, pressureEditor);
    const pressureModes = html('div', 'stage-modes pressure-modes');
    pressureModes.append(...this.pressureModes);
    const pressureControls = html('div', 'pressure-controls');
    pressureControls.append(
      html('span', 'stage-bar-label', 'Grid'),
      this.pressureResolution,
      html('span', 'stage-bar-label', 'Alpha'),
      this.pressureOpacityInput,
    );
    const pressureActions = html('div', 'pressure-actions');
    pressureActions.append(
      this.pressureRun,
      this.pressureExample,
      this.pressureClear,
    );
    const pressureLegend = html('div', 'pressure-legend');
    pressureLegend.append(html('span', 'pressure-swatch'), this.pressureLegendMin, this.pressureLegendMax);
    const pressureBar = html('div', 'stage-bar pressure-bar');
    this.pressureBarElement = pressureBar;
    pressureBar.append(
      html('span', 'stage-bar-label', 'Field'),
      this.pressureStatus,
      this.pressureCollapse,
      pressureModes,
      pressureActions,
      pressureControls,
      pressureLegend,
      this.pressureSampleCount,
      this.pressureAdvanced,
      this.pressureNote,
    );

    const bars = { section: sectionBar, explode: explodeBar, pressure: pressureBar };
    this.element = html('div', 'stage-rail');
    this.element.setAttribute('role', 'group');
    this.element.setAttribute('aria-label', 'Section, explode and pressure tools');

    for (const tool of ['section', 'explode', 'pressure'] as const) {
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
      button.append(html('span', 'stage-tool-label', tool === 'section' ? 'Section' : tool === 'explode' ? 'Explode' : 'Field'));
      button.addEventListener('click', () => {
        if (tool === 'section') this.toggleSection();
        else if (tool === 'explode') this.toggleExplode();
        else this.togglePressure();
      });

      // The fly-out wraps the panel and adds the transparent bridge to the
      // icon; hiding it keeps the closed panel out of the pointer's way.
      const flyout = html('div', 'stage-flyout');
      flyout.hidden = true;
      // The field panel is tall (a JSON box, a legend and a note). Centring it
      // on the icon pushed its top edge under the app header, where the close
      // button could not be clicked at all.
      if (tool === 'pressure') flyout.classList.add('stage-flyout-pressure');
      flyout.append(bars[tool]);

      const item = html('div', 'stage-rail-item');
      item.append(button, flyout);
      this.element.append(item);
      if (tool === 'pressure') this.pressureItem = item;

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
    const pressure = target.pressure;
    if (this.pressureItem) this.pressureItem.hidden = !pressure;
    if (pressure) {
      this.pressureTemplateMode = pressure.mode;
      delete this.pressureSamples.dataset.touched;
      if (!this.pressureSamples.value.trim()) this.pressureSamples.value = pressure.template();
      this.updateSampleCount();
    }
    this.render();
  }

  /** Reveal the pressure panel from an external control, e.g. the viewport HUD. */
  openPressurePanel(): void {
    if (this.target?.pressure) this.setHeld('pressure', true);
  }

  /** Fill the sample box once the scene exists, unless the operator already edited it. */
  refreshPressureTemplate(): void {
    const pressure = this.target?.pressure;
    if (!pressure || this.pressureSamples.dataset.touched === 'true') return;
    this.pressureSamples.value = pressure.template();
    this.updateSampleCount();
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

  /** Hide a live field, or point the operator at the example action. */
  togglePressure(): void {
    const pressure = this.target?.pressure;
    if (!pressure) return;
    if (pressure.active) pressure.setActive(false);
    else if (pressure.hasField) pressure.setActive(true);
    else {
      this.setHeld('pressure', true);
      this.pressureExample.focus();
    }
  }

  private pressureInputError(short: string, detail: string): void {
    this.pressureLocalStatus = short;
    this.pressureStatus.textContent = short;
    this.pressureNote.textContent = `${detail} Fix the JSON above, then press Compute again.`;
    this.pressureNote.classList.add('is-error');
    this.pressureSamples.setAttribute('aria-invalid', 'true');
    this.pressureAdvanced.open = true;
    this.setHeld('pressure', true);
    this.pressureSamples.focus();
  }

  /** Withdraw a validation message that describes text no longer in the box. */
  private resetPressureInputError(): void {
    this.pressureLocalStatus = undefined;
    this.pressureSamples.removeAttribute('aria-invalid');
    this.pressureNote.classList.remove('is-error');
  }

  private async runPressure(): Promise<void> {
    const pressure = this.target?.pressure;
    if (!pressure) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(this.pressureSamples.value);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const lineColumn = message.match(/line (\d+) column (\d+)/);
      const at = message.match(/position (\d+)/);
      const detail = lineColumn
        ? `JSON syntax error at line ${lineColumn[1]}, column ${lineColumn[2]}.`
        : at ? `JSON syntax error near character ${at[1]}.` : 'JSON syntax error.';
      this.pressureInputError('Invalid input', detail);
      const caret = at ? Math.max(0, Number(at[1]) - 1) : 0;
      this.pressureSamples.focus();
      this.pressureSamples.setSelectionRange(caret, caret);
      return;
    }
    const flow = pressure.mode === 'flow';
    if (!Array.isArray(parsed) || !parsed.length) {
      // The mode decides what a sample is. "pressure sample" in Vector mode
      // sends the operator to add the one field the parser will then reject.
      this.pressureInputError('Invalid input', flow
        ? 'Need a JSON array with at least one velocity sample, e.g. { "position": [x, y, z], "velocity": [vx, vy, vz] }.'
        : 'Need a JSON array with at least one pressure sample, e.g. { "position": [x, y, z], "pressure": 120 }.');
      return;
    }
    const pressureSamples: PressureSample[] = [];
    const flowSamples: FlowSample[] = [];
    const positionOk = (item: Record<string, unknown>): item is Record<string, unknown> & { position: unknown[] } =>
      Array.isArray(item.position) && item.position.length === 3 && item.position.every(Number.isFinite);
    for (const item of parsed) {
      if (!isRecord(item) || !positionOk(item)) {
        this.pressureInputError('Invalid input', 'Each sample needs position[3] with finite coordinates.');
        return;
      }
      const position = [item.position[0]!, item.position[1]!, item.position[2]!] as [number, number, number];
      if (flow) {
        if (!Array.isArray(item.velocity) || item.velocity.length !== 3 || !item.velocity.every(Number.isFinite)) {
          this.pressureInputError('Invalid input', 'Each velocity sample needs velocity[3] with finite m/s values.');
          return;
        }
        flowSamples.push({ position, velocity: [item.velocity[0]!, item.velocity[1]!, item.velocity[2]!] });
      } else {
        if (typeof item.pressure !== 'number' || !Number.isFinite(item.pressure)) {
          this.pressureInputError('Invalid input', 'Each pressure sample needs a finite numeric pressure.');
          return;
        }
        pressureSamples.push({ position, pressure: item.pressure });
      }
    }
    this.pressureLocalStatus = undefined;
    this.pressureRun.disabled = true;
    this.pressureStatus.textContent = 'Computing…';
    this.pressureNote.textContent = 'Computing — the old field is hidden until the new result is ready.';
    try {
      await pressure.compute(flow ? flowSamples : pressureSamples);
    } finally {
      // The target owns "busy": a run started later may still be in flight, so
      // an older run finishing must not unlock Compute underneath it.
      this.render();
    }
  }

  /** What the box currently holds, in the unit the active mode expects. */
  private updateSampleCount(): void {
    const raw = this.pressureSamples.value.trim();
    if (!raw) {
      this.pressureSampleCount.textContent = 'No samples';
      this.pressureSampleCount.dataset.state = 'empty';
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.pressureSampleCount.textContent = 'JSON not valid yet';
      this.pressureSampleCount.dataset.state = 'error';
      return;
    }
    const count = Array.isArray(parsed) ? parsed.length : 0;
    const flow = this.target?.pressure?.mode === 'flow';
    // Naming the two keys is the schema hint: the example above shows values,
    // this line says which fields the parser will look for.
    this.pressureSampleCount.textContent = count
      ? `${count} ${count === 1 ? 'sample' : 'samples'} · position + ${flow ? 'velocity' : 'pressure'}`
      : 'Empty array — add at least one sample';
    this.pressureSampleCount.dataset.state = count ? 'ok' : 'error';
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

    const pressure = target.pressure;
    if (this.pressureItem) this.pressureItem.hidden = !pressure;
    if (pressure) {
      if (pressure.mode !== this.pressureTemplateMode) {
        // The two modes parse different sample shapes: a pressure array is not
        // a velocity array. Keep one draft per mode for this session, so
        // flipping over to look at the other field and back does not throw away
        // what was typed (the field itself is cleared by design, not the input).
        if (this.pressureTemplateMode && this.pressureSamples.dataset.touched === 'true') {
          this.pressureDrafts.set(this.pressureTemplateMode, this.pressureSamples.value);
        }
        this.pressureTemplateMode = pressure.mode;
        const draft = this.pressureDrafts.get(pressure.mode);
        this.pressureSamples.value = draft ?? pressure.template();
        if (draft === undefined) delete this.pressureSamples.dataset.touched;
        else this.pressureSamples.dataset.touched = 'true';
        // The complaint is about text that is no longer in the box.
        this.resetPressureInputError();
        this.pressureStatus.textContent = pressure.status;
        this.updateSampleCount();
      }
      const statusNow = this.pressureLocalStatus ?? pressure.status;
      const pressureError = statusNow.startsWith('Invalid') || statusNow.startsWith('Failed');
      if (pressureError && !this.pressureNote.classList.contains('is-error')) this.pressureAdvanced.open = true;
      this.pressureNote.classList.toggle('is-error', pressureError);
      for (const element of this.pressureModes) {
        element.classList.toggle('is-active', element.dataset.mode === pressure.mode);
      }
      // Arrows are far denser than points; cap the vector grid at 16³ so the
      // model stays visible even at the maximum operator-selected density.
      for (const option of this.pressureResolution.options) {
        option.disabled = pressure.mode === 'flow' && Number(option.value) > FLOW_GRID_MAX;
      }
      this.buttons.pressure.classList.toggle('is-active', pressure.active);
      this.buttons.pressure.classList.toggle('is-hidden', pressure.hasField && !pressure.active);
      this.buttons.pressure.setAttribute('aria-pressed', String(pressure.active));
      this.pressureStatus.textContent = statusNow;
      if (Number(this.pressureResolution.value) !== pressure.resolution) this.pressureResolution.value = String(pressure.resolution);
      if (Number(this.pressureOpacityInput.value) !== pressure.opacity) this.pressureOpacityInput.value = String(pressure.opacity);
      this.pressureBarElement.classList.toggle('is-busy', pressure.busy);
      this.pressureRun.disabled = pressure.busy;
      // The grid is baked into the queries the moment Compute is pressed;
      // changing it mid-run would finish at one density and display another.
      this.pressureResolution.disabled = pressure.busy;
      this.pressureExample.disabled = pressure.busy;
      this.pressureClear.disabled = pressure.busy || !pressure.hasField;
      const [min, max] = (pressure.active ? pressure.range : undefined) ?? [Number.NaN, Number.NaN];
      this.pressureLegendMin.textContent = Number.isFinite(min) ? `${min.toFixed(1)} ${pressure.unit}` : '—';
      this.pressureLegendMax.textContent = Number.isFinite(max) ? `${max.toFixed(1)} ${pressure.unit}` : '—';
      if (pressure.busy) {
        this.pressureNote.textContent = 'Computing — the old field is hidden until the new result is ready.';
      } else if (!statusNow.startsWith('Invalid')) {
        this.pressureNote.textContent = statusNow.startsWith('Failed')
          ? statusNow
          : !pressure.active && pressure.hasField
            ? 'Overlay is hidden — click the Field icon or press P to show it.'
            : pressure.mode === 'flow'
              ? 'World metres · m/s · colour = speed · IDW preview, not CFD · not saved with the document'
              : 'World metres · Pa · IDW preview only, not CFD · not saved with the document';
      }
    }

    this.syncFlyouts(section.enabled, target.explode > 0);
  }

  /**
   * A panel is open while its tool is on, or while the pointer or the focus
   * is on its icon or inside it. An open panel is where the operator turns the
   * tool *off* as well as adjusts it, so it stays until they leave.
   */
  private syncFlyouts(sectionOn: boolean, explodeOn: boolean): void {
    // A live field must not keep its panel open: the point of computing it is
    // to look at the assembly, not at a JSON box covering the model.
    // Disabling the focused Compute button blurs it; keep the panel open while
    // the calculation is running so its progress text is actually visible.
    const open = {
      section: this.held.section || sectionOn,
      explode: this.held.explode || explodeOn,
      pressure: this.held.pressure || (this.target?.pressure?.busy ?? false),
    };
    for (const tool of ['section', 'explode', 'pressure'] as const) {
      const visible = tool !== 'pressure' || !!this.target?.pressure;
      const isOpen = visible && open[tool];
      this.flyouts[tool].hidden = !isOpen;
      this.buttons[tool].setAttribute('aria-expanded', String(isOpen));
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
    // Opening the panel is the answer to "open Field to compute again"; the
    // notice has done its job and must not outlive the action it asked for.
    if (tool === 'pressure' && held) this.target?.pressure?.dismissNotice?.();
    this.render();
  }
}
