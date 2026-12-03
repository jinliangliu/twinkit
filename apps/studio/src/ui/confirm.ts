/** Native, blocking confirmation with the safe action focused by default. */
import { el } from './dom';

export interface ConfirmOptions {
  /** The invoking control; retained for call-site compatibility. */
  anchor: HTMLElement;
  title: string;
  message: string;
  detail?: string;
  confirmLabel: string;
  onConfirm(): void;
}

let dismissOpen: (() => void) | undefined;
let confirmationId = 0;

export function dismissConfirm(): void {
  dismissOpen?.();
}

/** Kept as the public name so existing destructive-action callers stay unchanged. */
export function confirmPopover(options: ConfirmOptions): void {
  dismissConfirm();
  const id = `confirmation-${++confirmationId}`;
  const confirm = el('button', { class: 'btn btn-danger btn-compact', type: 'submit', value: 'confirm', text: options.confirmLabel });
  const cancel = el('button', { class: 'btn btn-ghost btn-compact', type: 'submit', value: 'cancel', text: 'Cancel', autofocus: '' });
  const dialog = el(
    'dialog',
    { class: 'confirm-popover', 'aria-labelledby': `${id}-title`, 'aria-describedby': `${id}-message` },
    el('h1', { id: `${id}-title`, class: 'confirm-title', text: options.title }),
    el('p', { id: `${id}-message`, class: 'confirm-message', text: options.message }),
    options.detail ? el('p', { class: 'confirm-detail', text: options.detail }) : null,
    el('form', { method: 'dialog', class: 'confirm-actions' }, cancel, confirm),
  );
  const close = (): void => {
    if (dialog.open) dialog.close();
  };
  dialog.addEventListener('close', () => {
    const accepted = dialog.returnValue === 'confirm';
    dialog.returnValue = '';
    dialog.remove();
    if (dismissOpen === close) dismissOpen = undefined;
    if (accepted) options.onConfirm();
  }, { once: true });
  // Deliberately no backdrop-dismiss: a destructive decision requires an
  // explicit answer or Escape. Native modality prevents pointer click-through
  // and keeps background controls out of the focus order without a custom trap.
  document.body.append(dialog);
  dismissOpen = close;
  dialog.showModal();
}
