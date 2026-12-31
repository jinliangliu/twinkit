# Studio

> 中文读者：动作编排、数字孪生互动与设备联动边界见 [Motion & control](./studio-twin-motion.md)。

Studio is the design-time half of TwinKit: it produces `Assembly_Definition.json` and nothing else.
It has no telemetry client, no gateway client and no way to command equipment.

```bash
pnpm --filter @twinkit/studio dev      # http://127.0.0.1:5180
pnpm studio:build                      # static build in apps/studio/dist
```

## Two views, one draft

**Asset library** lists every validated manifest in `apps/studio/public/library/` — version,
triangles, GLB size, compression ratio, bounds and the parts each asset exposes. A part can be added
on its own or the whole asset tree can be imported; imported children are grafted onto their asset
parents, so an import arrives in the same shape as the source CAD.

Hovering a part row shows a thumbnail of that part beside the row: the geometry, drawn with the
viewport's own lights and palette, the name, the occurrence id and the bounding size. It exists
because a CAD export repeats names — thirty rows can read `unnamed` and differ only by a hash — and
the size is what separates six identically shaped flanges. The picture is rendered on demand into a
card, never per row: the renderer, its device and the GLB are all loaded on the first dwell. It is
decoration, not a control — it takes no pointer and no focus, so the row underneath it stays usable,
and a browser that cannot give a WebGL2 context says so in the card instead of showing an empty box.

**Assembly workspace** is a scene tree, a viewport and an inspector over the same draft object. The
tree shows parent/child structure and badges for modules (a part with children), joints and bindings.
A strip under the tree is the key to the two dots at the end of a row — amber for a part that drives
the action sequence, green for one bound to a telemetry signal — and carries their counts, so it says
what they mean and whether the document has any. It hides itself when it has neither.

**A selection is more than one row when you say so.** A plain click replaces it; `Ctrl`/`⌘`+click adds
or drops one row; `Shift`+click takes the run between the anchor and the row, in the order the rows are
on screen. The batch is drawn with a teal bar on the left edge, and the row the inspector edits keeps
the solid wash and stays the active one — a shift-range of forty bolts still has one of them "current".
While more than one row is picked, the inspector puts the per-part sections away (a joint, a pivot and
a pair of anchors are single-part edits) and answers for the set instead: how many, which six, `Hide N`,
`Show these`, and `Remove…` behind a confirmation. Forty removals are **one** undo step. The buttons
count what they would actually move and refuse when that is nothing, so `Hide` cannot be clicked on a
batch that is already out of the scene. The confirmation says how many children will move up a level
(removing a node never removes its contents) and whether the viewport will even change — and the click
that dismisses it is swallowed, so a stray click cannot close one destructive question and land on
another one behind it.

**Naming a batch** is the answer to a CAD export where forty parts are all called `unnamed`: one field,
one `Rename`, and the ids become `<name>_01 … <name>_n` in the order the rows are on screen. The
occurrence code stays on the row, so a renamed part is still traceable to the STEP file. The line under
the field is the exact list of ids it will produce, which is what makes the button safe to press; a
name the node rule would refuse (non-ASCII, or a number already taken by a node outside the batch) is
refused there, before the document is touched at all. Numbers never shift afterwards — deleting row 3
leaves 1, 2, 4 — which is the point of doing this by hand rather than deriving a counter at import.
In the viewport, clicking a part
selects it and hovering marks it as clickable; the test is a ray against each part's world bounding
box, which is enough to pick a part but not to measure one. The selected part is redrawn as an
enlarged back-face shell after the scene, so the outline respects depth: a part in front hides it, and
the shell is clipped by the same section plane as the geometry. Clicking empty space clears the
selection. The inspector edits the parent, position, authored rotation, joint type, axis, travel
limits and telemetry signal. Selecting a joint also reveals a preview slider that poses the part
without touching the document: a revolute joint turns by degrees, a prismatic joint slides by metres.

The name, its occurrence code and the joint type live in **one** bar, pinned to the top so they stay
visible while the panel scrolls; the `Node` section below starts with where the part came from rather
than repeating the same three things forty pixels lower.

**View** is a single orientation cube in the bottom-right, not a row of view buttons. Click the face
you want to look at; the cube is projected with the camera's own view matrix, so it always shows the
current orientation. The two small icons underneath return to isometric and fit the visible parts.
`1`–`7` and `Home` still work for operators who prefer keys, but the cube is the primary control and
the only view chrome on screen.

**Hide and isolate** are presentation, like the cut: nothing here is written to the document, and a
reload starts with everything visible. The eye at the end of a tree row takes that part out of the
scene — and takes everything under it too, because hiding a module hides what it contains. The row
stays in the tree, dimmed, because the parts are still in the document; a strip pinned to the bottom
of the tree names how many are out and offers `Show all`. `H` hides the selected part, `Shift+H`
brings everything back, and `I` isolates it: the part and the modules it lives in stay, everything
else goes, and the camera reframes on what is left. The same keys work in the viewer.

That strip counts **parts, not clicks**. One eye on a sub-assembly is forty parts missing from the
viewport, and "1 part hidden" beside a hole in the model sends the operator looking for the other
thirty-nine; the second line therefore says *"1 module hidden, with everything under it"* whenever a
module was involved. A folded row carries the same count itself — an amber eye and a number at the end
of the row — because the rows that would have shown their own closed eyes are exactly the ones the
fold took away. During an isolation the eyes of the five hundred rows that went are **muted and
disabled**: nobody closed them one by one, the footer already says what happened, and a screen of
amber switches reads as five hundred decisions to review. `I` and `Show all` are the way out of an
isolation, not the individual eyes. The status bar keeps counting the **document** — `ready: 542
nodes` is what a publish would write and hiding never changes it — so the viewport's own count lives
in the tree footer, next to the eyes that produced it.

The three columns are not fixed: the divider between the tree and the viewport drags (double-click
returns it, `←`/`→` move it when it has focus, and the width is remembered). It ships at 360 px rather
than the 270 it had: at 270 a three-deep branch spent 54 px on its rails and 51 px on the occurrence
code, which left four characters of a name that needs twenty-eight — a 500-part export is full of
`asme_b16_5_flange_welding_neck_class_150_…`, and the tree is where those names are read. Dragging it
never squeezes the viewport past 380 px.

The camera orbits, zooms and pans, the three gestures a CAD viewer is expected to answer. Left-drag
orbits around the look-at point, the wheel zooms, and **middle-drag, right-drag or `Shift`+left-drag**
pan: the assembly follows the pointer, so a run of pipe can be followed across the screen without
losing the angle you set up. A pan keeps the centre of the assembly on screen — push it to the edge
and it stops there, which is the difference between "I can move the view" and "the parts vanished" —
and `Home` (or the cube's fit icon) frames everything again.

**Move** sits under the node editor. Press it, then drag the selected part: it translates on a
horizontal plane through its current centre, keeps its rotation, and the drop is one undo step.
A drag that starts on empty space still orbits, so the camera remains available. Press **Move**
again to leave the mode.

**Snap** sits under the node editor and appears when the selected part has anchors. Choose one of its
anchors, choose an anchor on another part, press **Snap**: the part moves so the two points coincide.
Bare anchors keep the authored rotation; socket anchors (port/plug) also align the plug axis to the
opposite port axis. Anchors come from the asset manifest — derived from the part's own bounds unless
the conversion supplied real ones — and derived anchors are marked `≈` so a guess is never mistaken
for a CAD mating face. Snapping is one undo step like any other edit.

**Measure** uses the same anchors: pick two of them and the viewport draws a dashed line with the
straight-line distance, in millimetres below a metre and metres above, plus the Δx/Δy/Δz breakdown.
It is an anchor-to-anchor measurement, **not a fixed scale bar**: change either dropdown and the
number changes with the model. Both anchors may sit on one part. Measuring between anchors rather
than picked points is deliberate: a point on a mesh is a point on a tessellation, and reporting it as
an engineering distance would imply a tolerance nobody specified. Nothing is written to the
document — a measurement describes the model, it is not part of it. **Show line** is off by default;
the inspector readout is always visible, and the dashed line and its value appear when it is checked.
The line is hidden while the model is exploded, because its endpoints are authored positions and the
parts are no longer there. All lengths are shown in metres, the protocol unit.

**Section** (`S`), **Explode** (`E`) and **Pressure** (`P`) live as icons in the left rail. Hovering an icon brings its
fly-out beside it — no click to see the controls — and clicking the icon turns the tool on or off; the
fly-out stays while the tool is on. The panel says `On` or `Off`, and the readout and slider dim while
the tool is off. Section cuts with an axis-aligned plane: the slider moves it through the model, the
axis buttons choose X, Y or Z, `Reset` returns it to the middle, and the readout gives the plane's
position on that axis in metres. The plane itself is drawn as an orange frame with a faint wash, over
the model, so its position and orientation are visible; it is an indicator, not a cap — the cut
geometry is hollow, because a mesh has no surface where it was sliced. Explode has two modes:

- **Parts** separates every node along the line from the assembly centre to that part, scaled to the
  model's radius.
- **Modules** separates at subassembly boundaries. A part with children is a module, and its leaf
  parts stay bolted to it: the handwheel travels with the stem, the sensor with the body. To build a
  module, reparent its parts under one node in the tree; the `mod` badge marks it.

Both are presentation state: the draft, the published document and the twin never see them. They use
the same maths as the viewer (`@twinkit/core` presentation helpers), so a cut designed here looks the
same to an operator.

**Field** (`P`) is a third rail tool with two modes. **Scalar** interpolates pressure in Pa and draws colour dots;
**Vector** interpolates velocity in m/s and draws arrows whose direction is the projected velocity and whose colour
is its speed. Switching mode clears the previous field because the two cannot be mixed. The vector grid defaults to
8³ and is capped at 16³ — arrows are much denser than dots, and a 32³ arrow field hides the assembly. The viewport
HUD keeps a persistent colour scale, range, point count and backend, plus **Reduce density** to halve the grid in
place, **Adjust** to reopen the panel, and **Hide field**. Both modes are IDW visualisation previews, not CFD, and
never enter the document.

**Pressure** (`P`) is a third rail tool, but unlike Section and Explode it does not change the document or
the twin. Its fly-out starts with four sample positions derived from the assembled bounding box; replace
them with a JSON array of `{ "position": [x, y, z], "pressure": Pa }` in world metres, choose a grid
(8³–32³), set overlay alpha, then press **Compute**. The panel computes IDW-interpolated values on a
cubic grid inside the visible bounds with WebGPU when available and a Web Worker CPU fallback otherwise
(environments without `Worker` keep the chunked main-thread path);
it is a **visualisation preview, not CFD**, and it is never published. The result appears as projected
dots over the assembly. A persistent strip at the bottom of the viewport keeps the colour scale,
pressure range, point count and backend visible after the panel closes, with a **Hide field** button;
click the Field icon or press `P` to show it again. The overlay hides while computing, while the model
is exploded, and when cleared. Dense grids are subsampled for display only — the computed result keeps
every query. `×` closes the fly-out without changing the field; **Clear** removes the overlay and briefly
confirms it at the bottom of the viewport.

**Undo/redo** covers every draft edit — adding and removing parts, reparenting, numeric fields, joint
settings, and opening a document. `Ctrl+Z` steps back, `Ctrl+Shift+Z` (or `Ctrl+Y`) steps forward, and
the two buttons in the header do the same; hovering one names the edit it would reverse ("Undo Remove
valve_body_01"). While the caret is in a text field the shortcut belongs to the browser, so typing
keeps its own undo. History is per session: the draft itself survives a reload, the stack does not.

**Node names.** The name at the top of the inspector is the node's id in `Assembly_Definition.json`,
and it is editable in place: click it, type, `Enter` saves, `Esc` cancels. The id stays ASCII —
letters, digits, spaces and underscores — because it is a contract field that also appears in exports,
the tree and any script driving the document; spaces and hyphens become underscores, and a name that
had to lose characters is refused with the reason rather than quietly converted. Renaming is a
document edit, not a label change: children follow their parent, the action sequence's tracks follow
their node, and the selection stays on the part you were looking at. Imported parts also carry an
**occurrence tag** (`62503693`) split off the name — that is the part's identity in the CAD asset, so
it survives a rename and keeps two identical valves distinguishable. A name another node already owns
is refused with a free alternative; `Ctrl+Z` puts the old id back.

**Documents.** One Studio tab holds several assemblies. The header switcher lists them; `+` adds an
empty one, and the inspector's **New document** / **Delete document** do the same from the other
side. A document is an assembly definition, so its name is its `assembly id` — rename it in the
inspector, and a name already in use gets a numeric suffix rather than two indistinguishable entries.
Each document keeps its own undo stack and its own unsaved marker, so undo always applies to what is
on screen. Importing a file opens it as a new document instead of overwriting the current one.
Switching documents clears the cut and the explosion: they are view state, and carrying a cut into a
different assembly is never what the operator meant. An empty document shows a centred invitation and
hides the rail and the cube until it has a part.

**There is always one document.** Deleting the last one leaves a fresh empty document behind rather
than a blank screen, so `Delete document` is offered even when it is the only one — the confirmation
says which of the two things will happen. The bin beside the switcher deletes the open document from
the list itself, so "why is this still in the list" has an answer where the question is asked.
Confirmations are in the page, not `window.confirm`: a native dialog can be suppressed for the whole
page, and a suppressed confirm returns `false` with nothing on screen — a delete that looks broken. That is also why an emptied document is not the same as a
deleted one: the parts are gone, the id, version and undo history are not. The tree's clear button asks
first, then removes every node in one undo step; a tree with no parts offers the two ways out —
import an asset, or delete the document.

The dot in the header is derived, not set: it compares the current definition with the one last
loaded or exported. Undo back to that point and it goes out; export the file and it goes out too,
without disturbing the undo stack. The switcher shows the same state per document as a bullet.

## The library is data

`public/library/` is generated, not committed:

```bash
pnpm asset assets/gate-valve.stp --display-name "Gate valve"   # convert one part, rebuild
node scripts/build-studio-library.js                           # rebuild from what is on disk
node scripts/build-studio-library.js path/to/asset.manifest.json
```

`pnpm asset` runs the STEP pipeline, writes `assets/<name>/model.glb` + `asset.manifest.json`, and
rebuilds the library, so the part is in the asset view on the next refresh. It prints the occurrence
ids to bind as `assetNodeId`. Re-running it on the same source bumps the patch version instead of
silently replacing bytes under the same version, and it keeps the folder's existing `assetId` so
assemblies already pointing at it keep resolving.

The library script copies each GLB next to `catalog.json`, rewrites `glb.uri` to the copy, and stages
the reference document for **Load example** and the first run —
`examples/dn50-valve-lever/Assembly_Definition.json`, the DN50 butterfly valve whose lever turns
about its stem axis on a 4 s ping-pong clip (fixed body, one revolute joint with a telemetry
binding). Discovery is by convention — `assets/*/asset.manifest.json` — so there is no list to keep
in sync. A manifest that fails
validation is reported in the library panel instead of breaking the page, and two files claiming one
`assetId` stop the build rather than letting one shadow the other.

`assets/` is git-ignored: CAD sources are large and often licensed, and the conversion is
reproducible from the source. Commit a conversion deliberately if it should ship with the repo.

## Why the viewport renders from the draft

A GLB carries its own node hierarchy. Studio deliberately ignores it: every draft node gets a
wrapper group, the asset's own transform is lifted onto that wrapper, and the wrappers are attached
in draft order. The consequences matter:

- Reparenting a part in the tree moves it in the tree, not across the scene. The wrapper keeps its
  world pose by rewriting the local offset (`apps/studio/src/store.ts` → `moveNode` in
  `@twinkit/authoring`).
- A part that the draft does not reference is never attached, so an asset with four parts can be
  instantiated one at a time.
- A part referenced by two draft nodes is mounted once and reported as a warning, because one GLB
  node cannot be in two places.

The camera is framed from the manifest bounds, never from hardcoded coordinates.

## Publishing

Preflight runs the runtime's own checks before any file is offered:

| Check | Effect |
| --- | --- |
| `validateAssemblyDefinition` | Duplicate ids, cycles, dangling parents, bad transforms, non-metre units |
| `resolveAssets` | Every `assetId` / `assetNodeId` resolves against the library |
| Empty assembly | Warning: a document with no nodes is publishable but pointless |
| Duplicate part reference | Warning: renders once |
| Ambiguous asset reference | Warning: a multi-part asset without `assetNodeId` instances the whole document |
| Joint without `dataBinding` | Warning: never moves in the twin |
| Joint without limits | Warning: any incoming value is applied unchanged |

The export button stays available when a check fails — with a warning — because an operator may need
to hand a draft to someone else. The status bar and the publish panel both say whether the runtime
will accept it.

**Import** closes the loop. Picking an `Assembly_Definition.json` validates it with the same parser
the runtime uses, opens it as its own document and reports any asset the library does not carry — the
document still opens, but those parts cannot be mounted until the asset is published. Export alone
would have made Studio a one-way door.

**Registry** is the server half. With a URL configured, the same panel publishes the open document,
lists its versions and can activate an older one. Publishing is refused when preflight fails — the
registry validates the same contract — and a version that already exists comes back as a conflict, so
a publish never rewrites history. The URL and token live in `localStorage`: they are a deployment
detail, not part of the document.

## Safety boundary

Studio's network surface is two things: reads (library manifests, GLBs, the example definition) and,
only when an operator configures one, `POST`s to a registry. It has no telemetry socket and no
control endpoint; publishing a document is not commanding equipment. A draft is mirrored into
`localStorage` and never sent anywhere unless someone presses Publish. The `README` of the workspace
and the `twinkit://safety` MCP resource say the same thing in their own vocabulary, so an agent
reading either one gets the same answer.

## Not built yet

- CAD-authored sockets: anchors exist and snapping uses them, but the pipeline derives them from each
  part's bounds unless the export supplies real ones.
- Axis alignment while snapping (snapping is translation-only by design).
- Instancing one GLB node from two draft nodes.
- Undo history across reloads.
