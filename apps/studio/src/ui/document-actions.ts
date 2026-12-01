/**
 * Document-level actions, shared by the header and the assembly workspace.
 *
 * Three places offer "delete this document" — the switcher, the empty tree and
 * the inspector — and a fourth copy of the question would be a fourth chance to
 * word it differently. The rule that matters lives here: the workspace always
 * keeps one document, so the confirmation says which of the two outcomes is
 * about to happen, and the toast says which one did.
 */
import type { StudioApp } from '../app';

import { confirmPopover } from './confirm';

export function deleteDocument(app: StudioApp, anchor: HTMLElement): void {
  const { store } = app;
  const active = store.state.documents.find((item) => item.id === store.state.activeId);
  const name = active?.name ?? 'this document';
  const last = store.state.documents.length === 1;

  confirmPopover({
    anchor,
    title: 'Delete document',
    // Says which document, what goes with it, and that there is no way back:
    // the undo stack is part of what is being deleted, so Ctrl+Z cannot help.
    // "Removed from the list" is the wording the question was asked in: the
    // operator counted the entries in the switcher and found one too many.
    message: last
      ? `"${name}" and its undo history will be removed from the document list, and a new empty document takes its place. This cannot be undone.`
      : `"${name}" and its undo history will be removed from the document list. This cannot be undone.`,
    confirmLabel: 'Delete',
    onConfirm: () => {
      store.removeDocument(store.state.activeId);
      // After deleting the last document the screen shows another empty
      // document, which looks like the state before the click: the message is
      // what tells the operator the click landed.
      app.toast(last ? `Deleted ${name} — a new empty document replaced it` : `Deleted ${name}`, 'info');
    },
  });
}
