# @twinkit/authoring

The design-time half of TwinKit: what an assembly editor needs, without a DOM.

```ts
import { addAssetInstance, buildCatalog, createDraft, moveNode, preflight, serializeDefinition } from '@twinkit/authoring';

const { entries } = buildCatalog([manifest]);
const draft = createDraft({ assemblyId: 'tyz_station_001' });

const body = addAssetInstance(draft, entries[0], { partId: 'valve_body_01' });
const wheel = addAssetInstance(draft, entries[0], { partId: 'valve_handwheel_01', parentId: body.id });

moveNode(draft, wheel.id, body.id);        // world pose preserved
const result = preflight(draft, [manifest]);
if (result.ok) writeFile('Assembly_Definition.json', serializeDefinition(result.definition));
```

## Why it is separate

The editor and the runtime must agree on what a valid document is, but they must not share a UI.
`publish.ts` calls the protocol validator and `resolveAssets`, so a draft that passes preflight is a
document the runtime accepts — the same code path, not a second opinion.

## The three rules

1. **Reparenting preserves world placement.** Moving a node in the tree changes its local offset so
   its world pose is unchanged, even under a rotated parent. Derived from the authored rotations, no
   matrix decomposition.
2. **Deleting keeps the children.** They are adopted by the grandparent at their existing world pose,
   so a mis-click cannot silently rearrange an assembly.
3. **Publishing is the only way out.** Joint preview angles live in the editor, never in the draft;
   `toDefinition` emits only what will be executed.

## API

| Function | Purpose |
| --- | --- |
| `buildCatalog(manifests)` | Validate manifests and expose their parts and offsets. Broken files become issues. |
| `createDraft`, `fromDefinition`, `toDefinition` | Editable shape in, protocol document out. |
| `addAssetInstance`, `addAll…` via Studio | Instantiate a part at its authored offset, with a unique id. |
| `moveNode`, `removeNode` | Tree edits that keep the world pose. |
| `setPosition`, `setRotation`, `setConstraint` | Field writes with the invariants applied (fixed clears travel; switching between angular and linear travel resets the range to that type's default). |
| `worldPose`, `authoredAxisAngle` | Readouts for an inspector. |
| `preflight`, `bumpVersion`, `serializeDefinition` | Publish gate, versioning and stable JSON. |
| `DraftHistory` | Snapshot undo/redo: `record(label, before)`, `undo(current)`, `redo(current)`, `canUndo` / `canRedo` / `undoLabel`. |
| `snapAnchor`, `anchorsOf` | Move a part so two manifest anchors coincide; list the anchors a node offers. |
| `Workspace` | A set of documents with one active, each with its own history and export baseline; `toJSON` / `fromJSON` for storage. |

`DraftHistory` stores whole drafts rather than inverse commands. A draft is a few hundred nodes of
numbers and the expensive things (GLBs, GPU buffers) live outside it, so a copy is cheaper than a
hand-written inverse per action that drifts the moment a field is added.

`Workspace` exists because "undo" has no meaning without an answer to *undo what*. History belongs to
the document, so switching away and back keeps that document's stack, and `dirty` answers the same
question per document: has this one changed since it last left the workspace?

DOM-free and dependency-light: `@twinkit/core` for the math, `@twinkit/protocol` for the contract.
The tests run against the real `examples/valve-assembly/Assembly_Definition.json`.
