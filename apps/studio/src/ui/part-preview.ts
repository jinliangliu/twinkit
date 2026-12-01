/**
 * Hover card for a part in the asset library.
 *
 * The parts table names parts by label and occurrence id, and CAD labels
 * repeat: a skid carries dozens of rows that all read `unnamed`, told apart
 * only by a hash. A picture of the geometry answers "which one is this" before
 * the operator has to add it to a document to find out. The card also prints
 * the part's bounding size, because the repeated standard parts — six flanges
 * of the same shape — differ only in how big they are.
 *
 * The card is decoration, not a control. It restates the row it belongs to, so
 * it is `aria-hidden`, takes no focus and swallows no pointers — a card that
 * sat under the cursor would end the hover that opened it, and one that could
 * be clicked would compete with the Add button beside it.
 *
 * Everything expensive is deferred: the renderer module, the GPU device and
 * the GLB are loaded on the first dwell, so a page nobody hovers costs
 * nothing, and sweeping the table does not queue a render per row passed over.
 */
import type { PartPreview, PreviewResult, ViewportAsset } from '@twinkit/viewport';

import type { LibraryAsset } from '../library';
import { el, formatDimensions } from './dom';

/** Long enough to mean "I am looking at this row", short enough not to lag the eye. */
const DWELL_MS = 180;
/**
 * Grace on the way out. Flicking from a row to the next crosses the gap
 * between them, and a card that vanished on the first pixel of that gap would
 * flicker on every row the pointer passes.
 */
const LEAVE_MS = 140;
/** Distance from the pointer, so the card never covers the row it describes. */
const GAP = 14;
const EDGE = 8;

export interface PreviewTarget {
  asset: LibraryAsset;
  nodeId: string;
  /** The label as the row renders it, so the card cannot disagree with the row. */
  label: string;
  /** `occ_…`, or the raw id when the node has none. */
  occurrence: string;
}

export class PartPreviewCard {
  private readonly element: HTMLDivElement;
  private readonly media: HTMLDivElement;
  private readonly placeholder: HTMLSpanElement;
  private readonly placeholderText: HTMLSpanElement;
  private readonly labelNode: HTMLSpanElement;
  private readonly occurrenceNode: HTMLElement;
  private readonly sizeNode: HTMLSpanElement;
  private readonly note: HTMLParagraphElement;

  private preview?: PartPreview;
  private loading?: Promise<PartPreview | undefined>;
  /** Set once the browser has refused a device; no later hover can change it. */
  private unavailable = false;
  private disabled = false;

  private timer: number | undefined;
  private leaveTimer: number | undefined;
  private visible = false;
  private anchor = { x: 0, y: 0 };
  /** The row being described; the card sits beside it, never on it. */
  private row?: HTMLElement;
  private open?: { assetId: string; nodeId: string };
  /** Guards out-of-order replies: a slow render must not claim a newer card. */
  private token = 0;

  constructor() {
    this.placeholderText = el('span', { text: 'No preview' });
    this.placeholder = el(
      'span',
      { class: 'part-preview-placeholder' },
      cubeIcon(),
      this.placeholderText,
    );
    this.placeholder.hidden = true;
    // On the picture, not under it: the size is what separates six identically
    // shaped flanges, and it is the one number the table does not show.
    this.sizeNode = el('span', { class: 'part-preview-size' });
    this.sizeNode.hidden = true;
    this.media = el('div', { class: 'part-preview-media is-loading' }, this.placeholder, this.sizeNode);
    this.labelNode = el('span', { class: 'part-preview-name' });
    this.occurrenceNode = el('code', { class: 'part-preview-occ' });
    this.note = el('p', { class: 'part-preview-note' });
    this.note.hidden = true;

    this.element = el(
      'div',
      { class: 'part-preview', 'aria-hidden': 'true' },
      this.media,
      el('div', { class: 'part-preview-caption' }, this.labelNode, this.occurrenceNode),
      this.note,
    );
    // Hidden by visibility, not by `display`, and therefore still laid out: the
    // canvas must keep its size between hovers. A card that collapsed would
    // drop the drawing buffer to 1 x 1, and the next render would paint into
    // that before the resize observer could restore it.
    document.body.append(this.element);

    // The card is positioned in viewport coordinates, so anything that moves
    // the row under it would leave it describing a row that is no longer there.
    window.addEventListener('scroll', this.dismiss, { capture: true, passive: true });
    window.addEventListener('resize', this.dismiss);
    window.addEventListener('pointerdown', this.dismiss, { capture: true });
    window.addEventListener('keydown', this.onKey);
  }

  /**
   * The pointer is over `target`. Repeated calls for the same row only move the
   * card: hovering a row and then its own Add button is one gesture.
   */
  hover(target: PreviewTarget, event: PointerEvent, row?: HTMLElement | null): void {
    if (this.disabled) return;
    this.anchor = { x: event.clientX, y: event.clientY };
    this.row = row ?? undefined;
    window.clearTimeout(this.leaveTimer);
    const open = this.open;
    if (open && open.assetId === target.asset.assetId && open.nodeId === target.nodeId) {
      this.place();
      return;
    }
    window.clearTimeout(this.timer);
    // A dwell, not an immediate show: dragging the pointer down a hundred rows
    // must not start a hundred loads.
    this.timer = window.setTimeout(() => void this.openFor(target), DWELL_MS);
  }

  /** Follow the pointer while the card is up. */
  move(event: PointerEvent, row?: HTMLElement | null): void {
    this.anchor = { x: event.clientX, y: event.clientY };
    if (row) this.row = row;
    if (this.open) this.place();
  }

  /** The pointer left the table: drop the card shortly, and keep the decoded asset. */
  leave(): void {
    window.clearTimeout(this.timer);
    window.clearTimeout(this.leaveTimer);
    this.leaveTimer = window.setTimeout(() => this.hide(), LEAVE_MS);
  }

  /** Drop the card now. Used where waiting would leave it describing a gone row. */
  hide(): void {
    window.clearTimeout(this.timer);
    window.clearTimeout(this.leaveTimer);
    this.token += 1;
    this.open = undefined;
    this.setVisible(false);
  }

  destroy(): void {
    this.hide();
    this.disabled = true;
    window.removeEventListener('scroll', this.dismiss, { capture: true });
    window.removeEventListener('resize', this.dismiss);
    window.removeEventListener('pointerdown', this.dismiss, { capture: true });
    window.removeEventListener('keydown', this.onKey);
    this.preview?.destroy();
    this.preview = undefined;
    this.element.remove();
  }

  private readonly dismiss = (): void => this.hide();

  private readonly onKey = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') this.hide();
  };

  private async openFor(target: PreviewTarget): Promise<void> {
    this.open = { assetId: target.asset.assetId, nodeId: target.nodeId };
    this.labelNode.textContent = target.label;
    // The caption clips a long CAD name; the native tooltip still carries it.
    this.labelNode.title = target.label;
    this.occurrenceNode.textContent = target.occurrence;
    this.sizeNode.textContent = '';
    this.sizeNode.hidden = true;
    this.note.hidden = true;
    this.showMedia();
    this.setVisible(true);
    this.place();

    const token = ++this.token;
    const preview = await this.ensurePreview();
    if (token !== this.token) return;
    if (!preview) {
      this.unavailable = true;
      this.showUnavailable();
      return;
    }

    const result: PreviewResult = await preview.show(toViewportAsset(target.asset), target.nodeId);
    if (token !== this.token) return;
    this.media.classList.remove('is-loading');
    if (result === 'unavailable') {
      this.unavailable = true;
      this.showUnavailable();
      return;
    }
    if (result === 'empty') {
      // A group with no meshes of its own, or a node the GLB does not carry.
      this.placeholderText.textContent = 'No geometry';
      this.placeholder.hidden = false;
      return;
    }
    // Two standard parts can share a shape and differ only in size; the number
    // is what tells the 2-inch flange from the 3-inch one.
    const size = formatDimensions(preview.lastSize);
    this.sizeNode.textContent = size;
    this.sizeNode.hidden = size === '';
  }

  private showMedia(): void {
    this.placeholder.hidden = true;
    // The previous part's frame stays on screen until this one is drawn; the
    // veil is what keeps the old picture from being read as the new one.
    this.media.classList.add('is-loading');
  }

  /**
   * The browser gave no device.
   *
   * The frame stays, holding a placeholder instead of collapsing: a card that
   * shrank to a caption read as a broken image, and the operator is owed the
   * reason in words they can act on.
   */
  private showUnavailable(): void {
    this.media.classList.remove('is-loading');
    this.placeholderText.textContent = 'Preview unavailable';
    this.placeholder.hidden = false;
    this.note.textContent = 'Preview needs WebGL2 — enable hardware acceleration in this browser.';
    this.note.hidden = false;
  }

  /**
   * Bring up the renderer on first use, and never again once the browser has
   * said no: a refused context is not a transient failure.
   */
  private ensurePreview(): Promise<PartPreview | undefined> {
    if (this.unavailable) return Promise.resolve(undefined);
    if (this.preview) return Promise.resolve(this.preview);
    this.loading ??= import('@twinkit/viewport')
      .then(async ({ PartPreview }) => {
        const preview = new PartPreview({ dracoBase: import.meta.env.BASE_URL });
        if (!(await preview.start())) {
          preview.destroy();
          return undefined;
        }
        if (this.disabled) {
          preview.destroy();
          return undefined;
        }
        this.media.append(preview.element);
        this.preview = preview;
        return preview;
      })
      .catch(() => undefined);
    return this.loading;
  }

  private setVisible(visible: boolean): void {
    this.visible = visible;
    this.element.classList.toggle('is-open', visible);
  }

  private place(): void {
    if (!this.visible) return;
    const rect = this.element.getBoundingClientRect();
    const row = this.row?.getBoundingClientRect();
    const { x } = this.anchor;

    let left = x + GAP;
    // Flip rather than clamp: a card pinned to the edge would sit over the very
    // row the pointer is on, and cover the two the operator is comparing.
    if (left + rect.width > window.innerWidth - EDGE) left = x - GAP - rect.width;

    // Beside the row, not on it. The card is 250 px tall and a row is 55, so a
    // pointer-anchored card covers the row it describes — including the columns
    // the operator is reading to decide. Anchoring to the row's edge instead
    // keeps the row whole and makes the pair unmistakable.
    const below = (row?.bottom ?? this.anchor.y) + GAP;
    const above = (row?.top ?? this.anchor.y) - GAP - rect.height;
    const fitsBelow = below + rect.height <= window.innerHeight - EDGE;
    const top = fitsBelow ? below : above;

    // The caret sits on the corner nearest the pointer, so the card reads as
    // attached to the row the pointer is on rather than floating over the table.
    this.element.dataset.side = fitsBelow ? 'below' : 'above';
    this.element.style.left = `${Math.max(EDGE, left)}px`;
    this.element.style.top = `${Math.max(EDGE, top)}px`;
  }
}

/** A wireframe box: the area is a 3D view with nothing in it, not a failed image. */
function cubeIcon(): SVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '26');
  svg.setAttribute('height', '26');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.2');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of ['M12 3 20.5 7.5v9L12 21 3.5 16.5v-9L12 3Z', 'M3.5 7.5 12 12l8.5-4.5M12 12v9']) {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

function toViewportAsset(asset: LibraryAsset): ViewportAsset {
  return { assetId: asset.assetId, glbUrl: asset.glbUrl, manifest: asset.manifest };
}
