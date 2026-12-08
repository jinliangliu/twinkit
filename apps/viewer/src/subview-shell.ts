/**
 * The DOM frame around the sub view.
 *
 * The pixels come from the stage's second pass; this only draws the border,
 * names the part, and offers the two controls a window needs — close, and
 * make it wider. It is deliberately dumb: it never talks to the camera, and it
 * positions itself from the rectangle the stage already uses for viewport and
 * scissor, so border and pixels cannot disagree.
 *
 * Empty and failed states carry an opaque background. Without one, the region
 * would show whatever the main pass drew underneath and read as a second
 * rendering bug rather than as "nothing selected yet".
 */
import { axisTriad, type AxisTriad, type Rect, type SubViewStatus } from '@twinkit/viewport';

export interface SubViewShellHandlers {
  onClose(): void;
  /** New width in CSS pixels, already clamped by the caller's stage. */
  onResize(widthPx: number): void;
  /** The drag or key repeat finished: re-frame for the new shape. */
  onResizeEnd(): void;
}

export class SubViewShell {
  readonly element: HTMLDivElement;

  private readonly header: HTMLDivElement;
  private readonly title: HTMLSpanElement;
  private readonly subject: HTMLSpanElement;
  private readonly meta: HTMLSpanElement;
  private readonly handle: HTMLDivElement;
  private readonly empty: HTMLDivElement;
  private readonly emptyTitle: HTMLParagraphElement;
  private readonly emptyHint: HTMLParagraphElement;
  private readonly triadSvg: SVGSVGElement;
  private readonly triadLines: Record<'x' | 'y' | 'z', SVGLineElement>;
  private readonly triadLabels: Record<'x' | 'y' | 'z', SVGTextElement>;
  private targetId: string | undefined;
  private widthPx = 320;
  private collapsed = false;

  constructor(host: HTMLElement, private readonly handlers: SubViewShellHandlers) {
    this.element = document.createElement('div');
    this.element.className = 'subview';
    this.element.hidden = true;
    this.element.setAttribute('role', 'region');
    this.element.setAttribute('aria-label', 'Sub-assembly view');

    this.header = document.createElement('div');
    this.header.className = 'subview-header';

    this.title = document.createElement('span');
    this.title.className = 'subview-title';
    // The window's own name never changes; the part is the second line. A
    // header that becomes a node id loses the answer to "what is this panel".
    this.title.textContent = 'Sub view';

    this.subject = document.createElement('span');
    this.subject.className = 'subview-subject';

    this.meta = document.createElement('span');
    this.meta.className = 'subview-meta';

    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'subview-close';
    close.textContent = '×';
    close.title = 'Close the sub view (V)';
    close.setAttribute('aria-label', 'Close the sub view');
    close.addEventListener('click', () => this.handlers.onClose());

    this.header.append(this.title, this.subject, this.meta, close);

    this.handle = document.createElement('div');
    this.handle.className = 'subview-handle';
    this.handle.tabIndex = 0;
    this.handle.setAttribute('role', 'separator');
    this.handle.setAttribute('aria-orientation', 'vertical');
    this.handle.setAttribute('aria-label', 'Resize the sub view');
    this.handle.title = 'Drag to resize · Arrow keys';
    this.handle.addEventListener('pointerdown', (event) => this.beginResize(event));
    this.handle.addEventListener('keydown', (event) => {
      const step = event.shiftKey ? 48 : 16;
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      // The handle is on the left edge: dragging it left makes the window wider.
      this.handlers.onResize(this.widthPx + (event.key === 'ArrowLeft' ? step : -step));
      this.handlers.onResizeEnd();
    });

    this.empty = document.createElement('div');
    this.empty.className = 'subview-empty';
    this.emptyTitle = document.createElement('p');
    this.emptyTitle.className = 'subview-empty-title';
    this.emptyHint = document.createElement('p');
    this.emptyHint.className = 'subview-empty-hint';
    this.empty.append(this.emptyTitle, this.emptyHint);

    // Orientation triad: the window has no floor grid, so without this a part
    // floats with no clue which way it faces.
    const ns = 'http://www.w3.org/2000/svg';
    this.triadSvg = document.createElementNS(ns, 'svg');
    this.triadSvg.setAttribute('class', 'subview-axes');
    this.triadSvg.setAttribute('viewBox', '-22 -22 44 44');
    this.triadSvg.setAttribute('aria-hidden', 'true');
    const line = (): SVGLineElement => {
      const element = document.createElementNS(ns, 'line');
      element.setAttribute('stroke-width', '2');
      element.setAttribute('stroke-linecap', 'round');
      this.triadSvg.append(element);
      return element;
    };
    const label = (text: string): SVGTextElement => {
      const element = document.createElementNS(ns, 'text');
      element.textContent = text;
      element.setAttribute('font-size', '8');
      element.setAttribute('font-family', 'var(--mono, monospace)');
      element.setAttribute('text-anchor', 'middle');
      element.setAttribute('dominant-baseline', 'middle');
      this.triadSvg.append(element);
      return element;
    };
    this.triadLines = { x: line(), y: line(), z: line() };
    this.triadLabels = { x: label('X'), y: label('Y'), z: label('Z') };
    this.triadLines.x.setAttribute('stroke', '#f07b7b');
    this.triadLines.y.setAttribute('stroke', '#8fd19e');
    this.triadLines.z.setAttribute('stroke', '#7aa2f7');
    for (const key of ['x', 'y', 'z'] as const) {
      this.triadLabels[key].setAttribute('fill', this.triadLines[key].getAttribute('stroke') ?? '#fff');
    }
    this.setAxes(axisTriad(45, 35.264));

    this.element.append(this.handle, this.header, this.empty, this.triadSvg);
    host.append(this.element);
  }

  /** Rotate the triad to the window's camera. */
  setAxes(triad: AxisTriad): void {
    const reach = 15;
    for (const key of ['x', 'y', 'z'] as const) {
      const axis = triad[key];
      const endX = axis.x * reach;
      const endY = axis.y * reach;
      const line = this.triadLines[key];
      line.setAttribute('x1', '0');
      line.setAttribute('y1', '0');
      line.setAttribute('x2', endX.toFixed(2));
      line.setAttribute('y2', endY.toFixed(2));
      // A near-vertical axis is almost invisible; fade it rather than hide it.
      const depth = Math.hypot(axis.x, axis.y);
      line.setAttribute('opacity', (0.35 + 0.65 * depth).toFixed(2));
      const label = this.triadLabels[key];
      label.setAttribute('x', (axis.x * (reach + 6)).toFixed(2));
      label.setAttribute('y', (axis.y * (reach + 6)).toFixed(2));
      label.setAttribute('opacity', (0.45 + 0.55 * depth).toFixed(2));
    }
  }

  /**
   * Shrink to a one-line strip.
   *
   * A window that silently vanishes when the canvas gets narrow looks like a
   * failed control; a strip keeps the state and the close button on screen.
   */
  setCollapsed(collapsed: boolean): void {
    if (this.collapsed === collapsed) return;
    this.collapsed = collapsed;
    this.element.classList.toggle('is-collapsed', collapsed);
  }

  /** Position the frame over the pixels the stage will draw, or hide it. */
  place(rect: Rect | undefined): void {
    if (!rect) {
      this.element.hidden = true;
      return;
    }
    this.element.hidden = false;
    // Below this the strip cannot hold its own message; drop it rather than
    // truncate it into nonsense.
    this.element.classList.toggle('is-tiny', rect.width < 170);
    // Below this the strip cannot hold its own message; drop it rather than
    // truncate it into nonsense.
    this.element.classList.toggle('is-tiny', rect.width < 170);
    this.element.style.left = `${rect.x}px`;
    this.element.style.top = `${rect.y}px`;
    this.element.style.width = `${rect.width}px`;
    this.element.style.height = `${rect.height}px`;
  }

  /** Point the frame at whatever the stage is showing now. */
  update(status: SubViewStatus): void {
    this.widthPx = status.widthPx;
    this.handle.setAttribute('aria-valuenow', String(status.widthPx));

    const hasTarget = status.reason === undefined;
    this.empty.hidden = hasTarget || status.reason === 'disabled' || status.reason === 'too-small';
    this.header.hidden = status.reason === 'disabled';

    if (this.collapsed) {
      this.subject.hidden = true;
      this.title.title = status.reason === 'too-small'
        ? 'A second camera needs a wider viewport'
        : '';
      this.meta.textContent = status.reason === 'too-small' ? 'too narrow — widen' : '';
      this.meta.title = status.reason === 'too-small'
        ? 'A second camera needs a wider viewport; widen the window or press × to hide it'
        : '';
      return;
    }

    if (status.targetId !== this.targetId) {
      this.targetId = status.targetId;
      this.subject.textContent = status.targetId ?? '';
      this.subject.title = status.targetId ?? '';
      this.subject.hidden = status.targetId === undefined;
    }
    this.meta.textContent = status.reason === undefined
      ? `${status.partCount} part${status.partCount === 1 ? '' : 's'}`
      : '';

    if (this.empty.hidden) return;
    if (status.reason === 'no-selection') {
      this.emptyTitle.textContent = 'No part selected';
      this.emptyHint.textContent = 'Click a part in the main view, or pick one in the tree.';
    } else if (status.reason === 'no-geometry') {
      this.emptyTitle.textContent = 'Nothing to frame';
      this.emptyHint.textContent = 'This part has no loaded geometry. Check the asset catalogue.';
    } else if (status.reason === 'too-small') {
      this.emptyTitle.textContent = 'Window too small';
      this.emptyHint.textContent = 'Widen the viewport to place the sub view beside the assembly.';
    } else {
      this.emptyTitle.textContent = 'Sub view closed';
      this.emptyHint.textContent = 'Press V to open it again.';
    }
  }

  destroy(): void {
    this.element.remove();
  }

  /**
   * Drag the left edge.
   *
   * Width is reported per move so the GL viewport follows in the same frame;
   * the stage clamps to its own limits, so a drag past the minimum simply stops
   * shrinking instead of fighting back.
   */
  private beginResize(event: PointerEvent): void {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const startX = event.clientX;
    const startWidth = this.element.getBoundingClientRect().width;
    this.handle.setPointerCapture(event.pointerId);
    this.element.classList.add('is-resizing');

    const move = (moveEvent: PointerEvent): void => {
      this.handlers.onResize(startWidth + (startX - moveEvent.clientX));
    };
    const end = (): void => {
      this.element.classList.remove('is-resizing');
      this.handle.removeEventListener('pointermove', move);
      this.handle.removeEventListener('pointerup', end);
      this.handle.removeEventListener('pointercancel', end);
      // One re-frame at the end: doing it per move fights the pointer.
      this.handlers.onResizeEnd();
    };
    this.handle.addEventListener('pointermove', move);
    this.handle.addEventListener('pointerup', end);
    this.handle.addEventListener('pointercancel', end);
  }
}
