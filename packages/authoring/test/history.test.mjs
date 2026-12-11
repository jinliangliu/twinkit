import assert from 'node:assert/strict';
import test from 'node:test';

import { createDraft, DraftHistory, setPosition } from '../dist/index.js';

function draftWith(nodeCount = 1) {
  const draft = createDraft({ assemblyId: 'history_demo' });
  for (let index = 0; index < nodeCount; index += 1) {
    draft.nodes.push({
      id: `node_${index}`,
      assetId: 'lib_demo_v1',
      position: [index, 0, 0],
      rotation: [0, 0, 0, 1],
      constraint: 'fixed',
      axis: [0, 1, 0],
    });
  }
  return draft;
}

test('undo returns the state recorded before the edit, newest first', () => {
  const history = new DraftHistory();
  const draft = draftWith(1);

  history.record('Move node', { draft, selectedId: 'node_0' });
  setPosition(draft, 'node_0', [5, 0, 0]);

  assert.equal(history.canUndo, true);
  assert.equal(history.undoLabel, 'Move node');

  const restored = history.undo({ draft, selectedId: 'node_0' });
  assert.equal(restored.label, 'Move node');
  assert.deepEqual(restored.draft.nodes[0].position, [0, 0, 0]);
  assert.equal(restored.selectedId, 'node_0');

  assert.equal(history.canUndo, false);
  assert.equal(history.canRedo, true);
  assert.equal(history.undo({ draft, selectedId: undefined }), undefined);
});

test('redo replays the state that undo left behind', () => {
  const history = new DraftHistory();
  const draft = draftWith(1);

  history.record('Move node', { draft, selectedId: 'node_0' });
  setPosition(draft, 'node_0', [5, 0, 0]);

  const before = history.undo({ draft, selectedId: 'node_0' });
  assert.deepEqual(before.draft.nodes[0].position, [0, 0, 0]);

  // Undo leaves the moved state in the redo branch, selection included.
  const forward = history.redo({ draft: before.draft, selectedId: 'node_0' });
  assert.equal(forward.label, 'Move node');
  assert.deepEqual(forward.draft.nodes[0].position, [5, 0, 0]);
  assert.equal(history.canRedo, false);
  assert.equal(history.canUndo, true);
});

test('a fresh edit forks history and drops the redo branch', () => {
  const history = new DraftHistory();
  const draft = draftWith(1);

  history.record('Move node', { draft, selectedId: 'node_0' });
  setPosition(draft, 'node_0', [5, 0, 0]);
  const undone = history.undo({ draft, selectedId: 'node_0' });
  assert.equal(history.canRedo, true);

  history.record('Move node again', { draft: undone.draft, selectedId: 'node_0' });
  assert.equal(history.canRedo, false);
  assert.equal(history.depth.past, 1);
});

test('the limit drops the oldest entries, not the newest', () => {
  const history = new DraftHistory({ limit: 2 });
  const draft = draftWith(1);

  for (const step of [1, 2, 3]) {
    history.record(`step ${step}`, { draft, selectedId: 'node_0' });
    setPosition(draft, 'node_0', [step, 0, 0]);
  }

  assert.equal(history.depth.past, 2);
  assert.equal(history.undoLabel, 'step 3');
  history.undo({ draft, selectedId: 'node_0' });
  assert.equal(history.undoLabel, 'step 2');
  history.undo({ draft, selectedId: 'node_0' });
  assert.equal(history.canUndo, false);
});

test('history keeps copies, so later edits cannot rewrite the past', () => {
  const history = new DraftHistory();
  const draft = draftWith(2);

  history.record('delete node_1', { draft, selectedId: 'node_1' });
  draft.nodes.pop();

  const restored = history.undo({ draft, selectedId: undefined });
  assert.equal(restored.draft.nodes.length, 2);
  // Both the stored snapshot and the returned one are detached from the draft
  // the caller keeps mutating.
  assert.notEqual(restored.draft, draft);
  assert.notEqual(restored.draft.nodes[0], draft.nodes[0]);
  assert.deepEqual(restored.draft.nodes[1].position, [1, 0, 0]);
});

test('recordOwned takes ownership without a second clone', () => {
  const history = new DraftHistory();
  const before = draftWith(3);
  history.recordOwned('Move node', { draft: before, selectedId: 'node_0' });
  // Ownership transfer: the caller promises never to touch this object again,
  // so the history keeps the very same reference (no defensive clone).
  assert.equal(history.undo({ draft: draftWith(2) }).draft, before);
  // Redo still snapshots the current state defensively, so later edits to the
  // live draft cannot rewrite the redo branch.
  const current = draftWith(4);
  history.redo({ draft: current });
  current.nodes.pop();
  assert.equal(history.undo({ draft: draftWith(1) }).draft.nodes.length, 4);
});

test('a zero limit is rejected instead of silently disabling undo', () => {
  assert.throws(() => new DraftHistory({ limit: 0 }), /positive integer/);
  assert.throws(() => new DraftHistory({ limit: 1.5 }), /positive integer/);
});

test('a recovered step seeds only an empty stack, below later edits', () => {
  const history = new DraftHistory();
  const before = draftWith(3);
  assert.equal(history.seed('Clear assembly', { draft: before, selectedId: 'node_0' }), true);
  assert.equal(history.canUndo, true);
  assert.equal(history.undoLabel, 'Clear assembly');
  assert.equal(history.seed('Clear assembly again', { draft: before }), false, 'no insertion above real steps');
  assert.equal(history.undoLabel, 'Clear assembly', 'the refused seed changed nothing');

  history.record('Move node', { draft: before });
  const moved = draftWith(2);
  assert.equal(history.undo({ draft: moved }).label, 'Move node');
  assert.equal(history.undo({ draft: before }).label, 'Clear assembly');
  assert.equal(history.canUndo, false);
});
