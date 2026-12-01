/**
 * The draggable seam between two columns of a grid.
 *
 * A scene tree for a five-hundred-part assembly is the surface an operator
 * spends the day in, and it shipped at a fixed 270 px: an occurrence code, a
 * fold chevron, a type glyph and two action buttons left about four characters
 * of name. No arrangement of those pieces fits in 270 px, so the answer is not
 * a smaller font — it is letting the operator decide, and remembering it.
 *
 * The divider is a `separator`, so it can also be moved with the keyboard: a
 * drag-only control is unreachable for anyone who does not use a pointer.
 */

export interface ColumnResizerOptions {
  /** The grid whose first column this divider resizes. */
  container: HTMLElement;
  /** Custom property the grid's `grid-template-columns` reads. */
  cssVar: string;
  /** Where the chosen width is kept between sessions. */
  storageKey: string;
  /** The width a fresh profile starts with. */
  fallback: number;
  /** The narrowest the column may become. */
  min: number;
  /** Width of everything to the right of the divider, measured per frame. */
  reserve: () => number;
  /** The viewport never gets narrower than this, whatever the drag says. */
  minViewport: number;
  /** Name for assistive technology, e.g. "Resize the scene tree". */
  label: string;
}

const STEP = 24;

export function columnResizer(options: ColumnResizerOptions): HTMLElement {
  const { container, cssVar, storageKey, fallback, min, reserve, minViewport, label } = options;

  // What the operator asked for. The applied width is this, clamped to the
  // window: shrinking a window must not silently overwrite the choice, or
  // widening it again would not bring the tree back.
  let wanted = readWidth(storageKey) ?? fallback;
  let applied = wanted;

  const splitter = document.createElement('div');
  splitter.className = 'panel-splitter';
  splitter.setAttribute('role', 'separator');
  splitter.setAttribute('aria-orientation', 'vertical');
  splitter.setAttribute('aria-label', label);
  splitter.tabIndex = 0;

  const limit = (): number =>
    container.clientWidth > 0
      ? Math.max(min, container.clientWidth - reserve() - minViewport)
      : // Not laid out yet: the first apply happens before the view is in the
        // document. The resize observer runs again once it is.
        Math.max(min, wanted);

  function apply(width: number): void {
    applied = Math.round(Math.min(limit(), Math.max(min, width)));
    container.style.setProperty(cssVar, `${applied}px`);
    splitter.setAttribute('aria-valuenow', String(applied));
    splitter.setAttribute('aria-valuemin', String(min));
    splitter.setAttribute('aria-valuemax', String(Math.round(limit())));
  }

  function commit(width: number, persist: boolean): void {
    wanted = Math.round(Math.max(min, width));
    apply(wanted);
    if (persist) writeWidth(storageKey, applied);
  }

  apply(wanted);

  let startX = 0;
  let startWidth = 0;
  splitter.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    // The seam is nine pixels wide and the stage is next to it: without the
    // capture, a fast drag leaves the divider behind on the first frame that
    // lands outside it and the camera starts orbiting instead.
    splitter.setPointerCapture(event.pointerId);
    startX = event.clientX;
    startWidth = applied;
    splitter.classList.add('is-dragging');
    document.body.classList.add('is-resizing');
  });

  splitter.addEventListener('pointermove', (event) => {
    if (!splitter.hasPointerCapture(event.pointerId)) return;
    apply(startWidth + (event.clientX - startX));
  });

  const endDrag = (event: PointerEvent): void => {
    if (!splitter.hasPointerCapture(event.pointerId)) return;
    splitter.releasePointerCapture(event.pointerId);
    splitter.classList.remove('is-dragging');
    document.body.classList.remove('is-resizing');
    // Persisted once, on release: a save per pointermove is a hundred writes
    // per drag.
    wanted = applied;
    writeWidth(storageKey, applied);
  };
  splitter.addEventListener('pointerup', endDrag);
  splitter.addEventListener('pointercancel', endDrag);

  splitter.addEventListener('dblclick', () => commit(fallback, true));

  splitter.addEventListener('keydown', (event) => {
    const delta =
      event.key === 'ArrowLeft' ? -STEP : event.key === 'ArrowRight' ? STEP : 0;
    if (delta !== 0) {
      event.preventDefault();
      commit(applied + delta, true);
    } else if (event.key === 'Home') {
      // The keyboard's double-click: back to the width the tool ships with.
      event.preventDefault();
      commit(fallback, true);
    }
  });

  // A window that shrinks under a saved width has to pull the column in, and a
  // window that grows has to give the operator's width back.
  const observer = new ResizeObserver(() => apply(wanted));
  observer.observe(container);

  return splitter;
}

function readWidth(key: string): number | undefined {
  try {
    const raw = localStorage.getItem(key);
    const value = raw === null ? NaN : Number.parseFloat(raw);
    return Number.isFinite(value) ? value : undefined;
  } catch {
    // Storage disabled: the divider still works, it just forgets.
    return undefined;
  }
}

function writeWidth(key: string, width: number): void {
  try {
    localStorage.setItem(key, String(width));
  } catch {
    // Storage full or disabled: nothing to recover, and never a reason to throw.
  }
}
