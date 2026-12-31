# TwinKit Studio

Design-time assembly authoring. Browse converted assets, place their parts, declare joints and
telemetry bindings, and publish an `Assembly_Definition.json` that the runtime will accept.

Studio writes definitions. It never connects to a PLC, a telemetry stream or any live equipment,
and it has no code path that could.

```bash
pnpm install
pnpm --filter @twinkit/studio dev      # http://127.0.0.1:5180
```

## What it does

**Asset library** — every manifest under `public/library/` is validated and listed with its version,
triangle count, GLB size, compression ratio and bounds. Opening an asset shows its parts, their
authored offsets and their mesh indices; a part can be added individually or the whole tree at once.

**Assembly workspace** — three panels over one draft:

- *Scene tree* — the parent/child structure, with a joint badge (`rev` / `pris`) and a `bind` badge
  where a telemetry signal is attached.
- *Viewport* — luma.gl render of the drafted parts, orbit and zoom, framed from the asset bounds.
  Seven standard views on `1`–`7` (isometric, front, back, left, right, top, bottom) and `Home` to
  frame everything; the moves are animated and cancel the moment you take the mouse.
  Draco-compressed GLBs decode with a decoder served from `public/draco/` (see
  `render/draco.ts`), not from a CDN: this app is expected to run on a plant network.
  **Click a part to select it** (hover turns the cursor into a pointer); click empty space to clear.
  Picking is a ray against each part's world box, computed from the part's own geometry
  (`ModelNode.getBounds()`) rather than the manifest's box — one manifest box covers the whole GLB and
  would select the same part wherever you clicked. It selects parts, not surfaces: enough to pick a
  valve body, not to measure one. The scene graph is rebuilt from the draft rather
  than from the GLB hierarchy, so the picture always matches the document being edited. Reparenting a
  part moves it in the tree, not across the scene.
- *Inspector* — parent, numeric position, authored rotation (axis + degrees, with a world position
  readout), joint type, joint axis, travel limits and telemetry signal. **Move** turns the selected
  part into a drag handle: a left-drag translates it on a horizontal plane, a drag on empty space
  still orbits, and the drop is one undo step. A revolute or prismatic joint also gets a **preview
  slider**: it poses the part in the viewport — rotating in degrees, sliding in
  metres — and is never written into the published document. Below it, **Snap** places the selected
  part so one of its anchors meets an anchor on another part. Bare anchors keep the authored
  rotation; socket anchors (port/plug) also align the plug to the opposite port axis. Anchors
  computed from geometry are marked `≈`.

**Publish** — runs `validateAssemblyDefinition` and `resolveAssets` before offering a file, which are
the same checks the runtime runs on load. Editor-only findings stay warnings: a joint with no signal,
a part referenced twice (one GLB node cannot render twice), or an asset referenced without
`assetNodeId`. The same panel **imports** an existing definition: it is validated, opened as a draft
and names any asset the library does not carry, so an exported document can be edited again instead
of being a one-way trip.

**Documents** — the switcher in the header lists every open assembly and adds new ones with `+`. A
document *is* an assembly definition, so its name is its `assemblyId` and renaming happens in the
inspector like any other field (a name already in use gets a numeric suffix instead of colliding).
Each document carries its own undo history and its own unsaved marker, so undo on screen can never
restore a draft from another document. Importing a file opens it as a new document; deleting one is
confirmed and takes its history with it. The last document cannot be deleted — it is replaced by an
empty one, so no view has to render "no document".

**Undo/redo** — every draft edit records the state before it, so `Ctrl+Z` / `Ctrl+Shift+Z` (or
`Cmd` on macOS) and the two header buttons walk back and forward. Editing inside a form field keeps
the browser's own text undo. History is per session on purpose: restoring a stack from `localStorage`
would let a reload resurrect a draft nobody can see, and the draft itself already survives.

The dot in the header means *this document changed since it last left Studio* — it is derived by
comparing the current definition with the one last loaded or exported, so undoing back to that point
turns it off. The switcher marks the same thing per document with a bullet.

## Layout

```text
apps/studio/
├── src/
│   ├── main.ts                  # shell, hash router, status bar
│   ├── store.ts                 # documents, catalog and the localStorage mirror
│   ├── library.ts               # fetch + validate public/library/catalog.json
│   ├── render/viewport.ts       # luma.gl device, draft-driven scene graph, orbit camera
│   ├── views/asset-library.ts
│   ├── views/assembly-workspace.ts
│   └── ui/dom.ts                # element factory; no framework
└── public/library/              # generated by scripts/build-studio-library.js (git-ignored)
```

All document logic lives in [`@twinkit/authoring`](../../packages/authoring): world-preserving
reparenting, asset instantiation, preflight, version bumping, undo history and the document set are
pure models with their own tests. The views only render state and forward intent, which is why the
interesting rules can be tested without a browser.

## The asset library is data

`dev` and `build` both run `scripts/build-studio-library.js` first. The library is the bundled
`examples/joint-animation/valve.asset.json` plus every `assets/<name>/asset.manifest.json` produced by
`pnpm asset <file.stp>`; each GLB is copied into `public/library/glb/` and a `catalog.json` is
written. Adding a part is a command, not a code change, and nothing in `src/` names an asset.

## First run

On a fresh browser profile Studio opens the reference example
(`examples/dn50-valve-lever/Assembly_Definition.json`) as its first document, so there is something
to inspect and press Play on: the DN50 butterfly valve whose lever is a revolute joint about its
stem axis, with a telemetry binding and a 4 s ping-pong clip. Mario opens on the same workspace and
reports the preflight. `examples/valve-assembly/Assembly_Definition.json` stays the schema fixture
for the protocol, registry and runtime tests. Every document you edit is mirrored to `localStorage`
and wins over the seed on the next visit — including an empty one, which is what deleting everything
leaves behind.

## Deliberately not here yet

- **CAD-authored sockets.** Snapping exists and uses manifest anchors, but those anchors are derived
  from each part's bounds (six faces plus the centre) unless the export supplies its own with
  `pnpm asset --anchors`. Studio marks derived ones with `≈`; extracting real mating faces from a STEP
  file needs a CAD kernel the pipeline does not have.
- **Axis alignment on snap.** Snapping moves a part so two anchor points coincide and keeps its
  rotation. Lining axes up means choosing a direction and a flip, which is a UI of its own.
- **History across reloads.** Undo works within a session; the draft is what persists. A command log
  that survives a reload is worth doing once multi-document editing exists, not before.
- **Instancing one GLB node twice.** Two draft nodes pointing at the same asset part publish fine but
  render as one; Studio warns instead of pretending.
- **Multi-user editing.** A publish goes to the registry, but the version list is read back on demand:
  two operators editing the same assembly will overwrite each other's draft on publish rather than
  merging. Optimistic concurrency needs a version precondition the API does not take yet.

## Verified

Headless Edge against the production build: the seeded example (DN50 valve lever) renders 2 parts
with its revolute joint, binding and 4 s ping-pong clip, and the schema fixture `valve-assembly`
(4 parts, 2 joints, 2 bindings) still survives the round trip; exporting produces a 4-node document
that re-passes validation and
importing it back reproduces the same tree; reparenting the handwheel from the stem to the body keeps
its world position at `0.000, 0.900, 0.000`; the preview slider rotates the wrapper matrix to
`[0.707, 0, −0.707, …]` at 45° and back to identity at 0°; switching a joint to prismatic slides it
along its axis by the requested metres instead of rotating it; and switching views keeps the WebGL
context and canvas alive.

Undo was exercised the same way: deleting `pressure_sensor_01` from the tree enables Undo and lights
the marker, `Ctrl+Z` restores the part and clears the marker, `Ctrl+Shift+Z` re-deletes it, a new edit
discards the redo branch, `Ctrl+Z` inside a text field leaves the draft alone, and a reload keeps the
3-node draft while starting with an empty history.

Documents were checked end to end: `+` adds an empty clean document, its first edit marks the
switcher entry with a bullet and the header dot, switching back restores 4 nodes with an empty
history, switching forward restores the edited document *with* its history, an undo there leaves the
other document untouched, Delete removes only that document and activates its neighbour, and a reload
brings back both documents with the same active one.

Picking was checked against the production build: clicking a part selects it and the inspector
follows, hovering marks the canvas as clickable, an orbit drag leaves the selection alone, clicking a
point the ray reports as empty clears it, and picking still works after the scene was rebuilt by a
delete.

Snapping was checked the same way: selecting the handwheel offers its seven anchors, choosing
`Bottom (-Y)` and `valve_stem_01 · Top (+Y)` writes the same local position an independent calculation
produces (`0, 0.44, 0`), which puts the handwheel's bottom face on the stem top, and `Ctrl+Z` puts it
back.
