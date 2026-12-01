/**
 * In-product confirmation.
 *
 * `window.confirm` is not usable for a destructive action here. Chrome lets the
 * operator tick "prevent this page from creating additional dialogs", and from
 * then on every confirm returns `false` without showing anything: the button
 * looks broken, and the only explanation is the one the operator gave the
 * browser themselves. It is also invisible to the screenshots the interface is
 * reviewed from, and cannot be styled, translated or anchored to the control
 * that asked.
 *
 * One popover at a time, anchored to that control. Escape, a click outside, and
 * any scroll or resize that would move the anchor away from it all dismiss it —
 * a confirmation left floating over a list that has scrolled is a confirmation
 * about the wrong row.
 */
import { el } from './dom';

export interface ConfirmOptions {
  /** The control that asked. The popover sits against it and returns focus to it. */
  anchor: HTMLElement;
  /** One line naming the action, so the question reads as a question. */
  title: string;
  /** The consequence, in one sentence. This is the line that has to be read. */
  message: string;
  /** Smaller print: the way back, or a caveat that only some readers need. */
  detail?: string;
  confirmLabel: string;
  onConfirm(): void;
}

/** The open popover's teardown, so a second ask cannot leave two on screen. */
let dismissOpen: (() => void) | undefined;

export function dismissConfirm(): void {
  dismissOpen?.();
}

export function confirmPopover(options: ConfirmOptions): void {
  dismissConfirm();

  const confirm = el('button', { class: 'btn btn-danger btn-compact', type: 'button', text: options.confirmLabel });
  const cancel = el('button', { class: 'btn btn-ghost btn-compact', type: 'button', text: 'Cancel' });
  const popover = el(
    'div',
    { class: 'confirm-popover', role: 'alertdialog', 'aria-modal': 'false', 'aria-label': options.title },
    el('strong', { class: 'confirm-title', text: options.title }),
    el('p', { class: 'confirm-message', text: options.message }),
    options.detail ? el('p', { class: 'confirm-detail', text: options.detail }) : null,
    el('div', { class: 'confirm-actions' }, cancel, confirm),
  );

  const close = (): void => {
    popover.remove();
    window.removeEventListener('pointerdown', onPointerDown, { capture: true });
    window.removeEventListener('keydown', onKey, { capture: true });
    window.removeEventListener('scroll', close, { capture: true });
    window.removeEventListener('resize', close);
    if (dismissOpen === close) dismissOpen = undefined;
    // Focus went into the popover; hand it back so the keyboard keeps its place.
    if (options.anchor.isConnected) options.anchor.focus();
  };

  function onPointerDown(event: PointerEvent): void {
    if (popover.contains(event.target as Node)) return;
    // The click that dismisses the question must not also answer a different
    // one. Without this, a stray click 40 px below "Remove 7" closes this
    // popover and lands on "Delete document" behind it — two destructive
    // questions in one gesture, the second one unasked for.
    event.preventDefault();
    event.stopPropagation();
    swallowNextClick();
    close();
  }

  /**
   * Eat the click that follows a dismissing pointerdown.
   *
   * `pointerdown` and `click` are separate events: stopping the first does not
   * stop the second, and the second is what runs the button underneath. Exactly
   * one click is swallowed, and it is forgotten after a moment in case the
   * gesture ended in a drag instead.
   */
  function swallowNextClick(): void {
    const handler = (event: MouseEvent): void => {
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener('click', handler, { capture: true, once: true });
    window.setTimeout(() => window.removeEventListener('click', handler, { capture: true }), 600);
  }

  function onKey(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.stopPropagation();
      close();
    } else if (event.key === 'Tab') {
      // Two buttons, one trap: Tab cycles inside instead of walking into the
      // document behind a modal question.
      event.preventDefault();
      (document.activeElement === confirm ? cancel : confirm).focus();
    }
  }

  cancel.addEventListener('click', close);

  confirm.addEventListener('click', () => {
    // `close` first: `onConfirm` may remove the anchor (deleting a document
    // re-renders the header), and a teardown that focuses a detached element
    // would strand the keyboard.
    const anchor = options.anchor;
    close();
    if (anchor.isConnected) anchor.focus();
    options.onConfirm();
  });

  document.body.append(popover);
  place(popover, options.anchor);

  window.addEventListener('pointerdown', onPointerDown, { capture: true });
  window.addEventListener('keydown', onKey, { capture: true });
  window.addEventListener('scroll', close, { capture: true, passive: true });
  window.addEventListener('resize', close);
  dismissOpen = close;
  // Cancel, not confirm: this popover opens under a pointer that has just
  // clicked a delete, and Enter on the default focus must not finish the job.
  cancel.focus();
}

/**
 * Below the anchor and right-aligned to it, flipping above when the bottom of
 * the window is closer than the popover is tall.
 */
function place(popover: HTMLElement, anchor: HTMLElement): void {
  const EDGE = 8;
  const GAP = 6;
  const box = popover.getBoundingClientRect();
  const target = anchor.getBoundingClientRect();

  let top = target.bottom + GAP;
  if (top + box.height > window.innerHeight - EDGE) top = target.top - GAP - box.height;
  let left = target.right - box.width;
  if (left < EDGE) left = EDGE;
  if (left + box.width > window.innerWidth - EDGE) left = window.innerWidth - EDGE - box.width;

  popover.dataset.side = top === target.bottom + GAP ? 'below' : 'above';
  popover.style.top = `${Math.max(EDGE, top)}px`;
  popover.style.left = `${left}px`;
}
