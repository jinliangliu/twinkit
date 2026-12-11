import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createDraft,
  setPosition,
  uniqueAssemblyId,
  Workspace,
} from '../dist/index.js';

function draft(assemblyId = 'station_a', nodeIds = ['node_0']) {
  const result = createDraft({ assemblyId });
  for (const id of nodeIds) {
    result.nodes.push({
      id,
      assetId: 'lib_demo_v1',
      position: [0, 0, 0],
      rotation: [0, 0, 0, 1],
      constraint: 'fixed',
      axis: [0, 1, 0],
    });
  }
  return result;
}

function workspaceWith(...names) {
  return new Workspace({ documents: names.map((name) => ({ draft: draft(name) })) });
}

test('uniqueAssemblyId suffixes instead of colliding', () => {
  assert.equal(uniqueAssemblyId([], 'pump'), 'pump');
  assert.equal(uniqueAssemblyId(['pump'], 'pump'), 'pump_2');
  assert.equal(uniqueAssemblyId(['pump', 'pump_2'], 'pump'), 'pump_3');
  assert.equal(uniqueAssemblyId(['x'], '   '), 'untitled_assembly');
});

test('a workspace starts on its first document and always has one', () => {
  const workspace = workspaceWith('a', 'b');
  assert.equal(workspace.documents.length, 2);
  assert.equal(workspace.active.draft.assemblyId, 'a');

  workspace.remove(workspace.activeId);
  assert.equal(workspace.documents.length, 1);
  assert.equal(workspace.active.draft.assemblyId, 'b');

  workspace.remove(workspace.activeId);
  assert.equal(workspace.documents.length, 1, 'deleting the last document leaves an empty one');
  assert.equal(workspace.active.draft.nodes.length, 0);
  assert.equal(workspace.dirty, false, 'the replacement starts clean');
});

test('history belongs to the document, not the workspace', () => {
  const workspace = workspaceWith('a', 'b');
  const first = workspace.activeId;

  workspace.edit('Place node', (draft_) => setPosition(draft_, 'node_0', [3, 0, 0]));
  assert.equal(workspace.canUndo, true);

  workspace.activate(workspace.documents[1].id);
  assert.equal(workspace.canUndo, false, 'the second document has its own empty stack');
  workspace.edit('Place node', (draft_) => setPosition(draft_, 'node_0', [9, 0, 0]));

  workspace.activate(first);
  assert.equal(workspace.undoLabel, 'Place node');
  workspace.undo();
  assert.deepEqual(workspace.active.draft.nodes[0].position, [0, 0, 0]);
  assert.deepEqual(
    workspace.documents[1].draft.nodes[0].position,
    [9, 0, 0],
    'undo in one document must not touch the other',
  );
});

test('the marker is per document and derived from the baseline', () => {
  const workspace = workspaceWith('a', 'b');
  assert.equal(workspace.dirty, false);

  workspace.edit('Place node', (draft_) => setPosition(draft_, 'node_0', [1, 0, 0]));
  assert.equal(workspace.dirty, true);

  workspace.undo();
  assert.equal(workspace.dirty, false, 'undoing back to the baseline clears the marker');

  workspace.edit('Place node', (draft_) => setPosition(draft_, 'node_0', [1, 0, 0]));
  workspace.markExported();
  assert.equal(workspace.dirty, false);
  assert.equal(workspace.canUndo, true, 'exporting does not drop history');

  workspace.activate(workspace.documents[1].id);
  assert.equal(workspace.dirty, false, 'the untouched document stays clean');
});

test('an unchanged edit records nothing', () => {
  const workspace = workspaceWith('a');
  workspace.edit('Place node', (draft_) => setPosition(draft_, 'node_0', [0, 0, 0]));
  assert.equal(workspace.canUndo, false);
});

test('undo brings the deleted node back selected', () => {
  const workspace = workspaceWith('a');
  workspace.select('node_0');
  workspace.edit('Remove node_0', (draft_) => {
    draft_.nodes.pop();
  });
  assert.equal(workspace.active.selectedId, undefined, 'the selection cannot outlive the node');

  workspace.undo();
  assert.equal(workspace.active.selectedId, 'node_0');
});

test('creating a document makes its name unique and activates it', () => {
  const workspace = workspaceWith('a');
  const second = workspace.create({ assemblyId: 'a' });
  assert.equal(second.draft.assemblyId, 'a_2');
  assert.equal(workspace.activeId, second.id);
  assert.equal(workspace.canUndo, false, 'a new document carries no history');
  assert.equal(workspace.dirty, false);
});

test('renaming keeps assembly ids unique but allows editing the active one', () => {
  const workspace = workspaceWith('a', 'b');
  workspace.setMeta({ assemblyId: 'b' });
  assert.equal(workspace.active.draft.assemblyId, 'b_2', 'a taken name gets suffixed instead of colliding');

  workspace.setMeta({ assemblyId: 'renamed' });
  assert.equal(workspace.active.draft.assemblyId, 'renamed');
  assert.equal(workspace.undoLabel, 'Rename document');

  workspace.undo();
  assert.equal(workspace.active.draft.assemblyId, 'b_2', 'rename is undoable');
});

test('the workspace round-trips through JSON without its history', () => {
  const workspace = workspaceWith('a', 'b');
  workspace.create({ draft: draft('c') });
  workspace.edit('Place node', (draft_) => setPosition(draft_, 'node_0', [2, 0, 0]));
  workspace.markExported();

  const restored = Workspace.fromJSON(JSON.parse(JSON.stringify(workspace.toJSON())));
  assert.ok(restored);
  assert.equal(restored.documents.length, 3);
  assert.deepEqual(
    restored.documents.map((document) => document.draft.assemblyId),
    ['a', 'b', 'c'],
  );
  assert.equal(restored.active.draft.assemblyId, 'c');
  assert.deepEqual(restored.active.draft.nodes[0].position, [2, 0, 0]);
  assert.equal(restored.dirty, false, 'the exported baseline survives the round trip');
  assert.equal(restored.canUndo, false, 'history is per session');
});

test('a destructive edit keeps its undo step across a reload', () => {
  const workspace = workspaceWith('station', 'other');
  workspace.select('node_0');
  workspace.edit('Clear assembly', (draft_) => { draft_.nodes.length = 0; }, { recoverable: true });
  assert.equal(workspace.canUndo, true);
  assert.equal(workspace.active.draft.nodes.length, 0);

  const json = JSON.parse(JSON.stringify(workspace.toJSON()));
  assert.equal(json.documents[0].recovery.label, 'Clear assembly');
  assert.equal(json.documents[0].recovery.draft.nodes.length, 1, 'the way back is in the mirror');
  assert.equal(json.documents[0].recovery.selectedId, 'node_0');
  assert.equal(json.documents[1].recovery, undefined, 'untouched documents have no way back');

  const restored = Workspace.fromJSON(json);
  assert.ok(restored);
  assert.equal(restored.active.draft.nodes.length, 0);
  assert.equal(restored.canUndo, true, 'Ctrl+Z still works after the tab closed');
  assert.equal(restored.undoLabel, 'Clear assembly');
  restored.undo();
  assert.equal(restored.active.draft.nodes.length, 1, 'the removed node came back');
  assert.equal(restored.active.selectedId, 'node_0', 'and came back selected');

  // The step is consumed: a second reload after the undo cannot offer it again.
  const again = JSON.parse(JSON.stringify(restored.toJSON()));
  assert.equal(again.documents[0].recovery, undefined);
  assert.equal(Workspace.fromJSON(again).canUndo, false);
});

test('a later edit supersedes the pending recovery instead of stacking it', () => {
  const workspace = workspaceWith('station');
  workspace.edit('Clear assembly', (draft_) => { draft_.nodes.length = 0; }, { recoverable: true });
  workspace.edit('Set version', (draft_) => { draft_.version = '2.0.0'; });
  const json = JSON.parse(JSON.stringify(workspace.toJSON()));
  assert.equal(json.documents[0].recovery, undefined, 'a newer edit owns the next undo step');
  assert.equal(Workspace.fromJSON(json).canUndo, false);
});

test('a damaged recovery is ignored without losing the document', () => {
  const workspace = workspaceWith('station');
  workspace.edit('Clear assembly', (draft_) => { draft_.nodes.length = 0; }, { recoverable: true });
  const json = JSON.parse(JSON.stringify(workspace.toJSON()));
  json.documents[0].recovery.draft = { assemblyId: 'broken' };
  const restored = Workspace.fromJSON(json);
  assert.ok(restored, 'the document survives a broken way back');
  assert.equal(restored.active.draft.nodes.length, 0);
  assert.equal(restored.canUndo, false);
});

test('unusable payloads are rejected instead of half-loaded', () => {
  assert.equal(Workspace.fromJSON(null), undefined);
  assert.equal(Workspace.fromJSON({}), undefined);
  assert.equal(Workspace.fromJSON({ documents: [] }), undefined);
  assert.equal(
    Workspace.fromJSON({ documents: [{ id: 'x', baseline: '', draft: { assemblyId: 'a' } }] }),
    undefined,
    'a document without nodes is not a definition',
  );
});

test('activate rejects an unknown id', () => {
  const workspace = workspaceWith('a');
  assert.throws(() => workspace.activate('nope'), /Unknown document/);
});
