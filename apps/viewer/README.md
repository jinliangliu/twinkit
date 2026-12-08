# TwinKit viewer

Read-only view of whatever a twin service is running.

```bash
pnpm build
pnpm viewer        # http://127.0.0.1:5182
```

It opens `http://127.0.0.1:8791` by default; point it elsewhere with `?twin=`:

```text
http://127.0.0.1:5182/?twin=http://plant-twin:8791
```

Viewer requires a Twin that serves `/scene`. It gets the definition, asset catalog and initial pose
from that snapshot and listens to `ready` and `state` on `/events`. Each pose is applied only to its
matching `sceneId`. When the scene changes, Viewer loads changed GLBs before switching the model,
tree, version and pose together. It reuses unchanged assets and keeps the previous scene visible
while loading. If a candidate fails, the tree panel offers **Retry** without reloading the page.

## Fixed inspection cards

**Views** opens up to eight fixed-angle cards over the full-size main canvas. Add view
returns to the non-overlapping grid; Move (drag or arrow keys) switches to free layout
without moving the other cards. Dock is the single-click alternative to dragging.
Cards never orbit or zoom, and their geometry does not change the main camera's aspect.
Close a card to reclaim space; Reset layout returns the remaining cards to the grid.

Optional `AssemblyDefinition.views` supplies stable ids, target subtree ids and recommended
`camera.view`, `yaw`, `pitch`, and `framing` (1–4). Missing targets do not invalidate an
assembly: the card offers a replacement target. Layout is stored locally per assembly
under `twinkit.viewer.cards.v1:<assemblyId>`, never published into the definition.

The legacy **Sub view** / `V` follows selection; its camera is now fixed too. Views and
Sub view are alternative displays, not simultaneous sources of card geometry.

## Looking at it

The header carries a `No editing` badge: the viewer cannot change the *document* — that would make it
a second editor. It can, however, take local control of a joint. **Twin controls** in the viewport lists
every movable joint with its own unit and travel; dragging a slider previews that pose in this browser
only. If the published definition carries an action sequence, the same panel plays, pauses, rewinds
and scrubs it. **Return to live telemetry** hands the scene back to the twin's stream; until then live
frames update the HUD counters but not the model.

When the twin is configured with a business backend, each authorized joint also gets **Send**. It posts
a `control.request` through the twin; the browser never sees the backend credential and the viewer
never talks to a PLC. The backend's accept/refuse receipt (with reason) appears beside the slider, and
an accepted intent comes back as telemetry so the pose is confirmed by data rather than assumed by the
UI. `scripts/mock-control-backend.js` implements that loop for demos.

If the twin service does not answer, the stage shows what failed, the URL and a **Retry** /
**Open editor** pair instead of an empty viewport with a one-line status error. `idle` means no
sample has been applied to a bound point, `live` means Twin reports fresh telemetry, and `telemetry stale`
means samples have stopped while the stream is still open. The last pose remains visible. If SSE is
disconnected, the header reports `reconnecting`. A Twin without `telemetryStatus` can still show
its scene but Viewer reports `freshness unavailable`, not `live`.

Rendering is the floor, not the ceiling. An operator needs to *find* a part in a valve body, so the
viewer also owns presentation state:

| Action | How | What it does |
| --- | --- | --- |
| Select | click a part or a tree row | draws a teal silhouette shell around it, names it in the HUD |
| Hide | `H` | hides the selected part; the row is struck through |
| Show all | `Shift+H` | clears every hide and any isolation |
| Isolate | `I` | hides everything else — the fastest way to see a stem inside a body |
| Focus | `F` or double-click a row | frames the part from its own bounding box |
| Clear | `Esc` | leaves isolation, then clears the selection |
| Standard views | `1`–`7`, or the bar top-right | isometric, front, back, left, right, top, bottom |
| Fit | `Home` | frames every visible part |
| Section | `S`, or the bar top-right | cuts the near half away with a plane on X, Y or Z |
| Explode | `E`, or the bar top-right | separates the parts along their assembly axes |
| Sub view | `V`, or the `Sub view` switch in the status cluster | opens a second camera on the selected part's subtree, in the same canvas |

**Section** is a near-plane replacement, not a shader: there is no portable clip plane across WebGPU
and WebGL2, so the projection matrix is rewritten (Lengyel's oblique frustum) to clip at the plane.
That keeps it independent of material and decoder, and because only the z row changes, picking and
the outline still line up. The geometry is hollow where it is cut — a mesh has no cap — which is
stated rather than faked. The plane's normal must point *away* from the camera; passing the other
orientation still clips something, but for an oblique plane it collapses the depth range into a thin
sheet, which is how the first version looked. The slider's ends sit outside the model, so -1 is "off"
and +1 is "gone". On WebGPU the projection is then converted from OpenGL's [-1, 1] clip depth to
WebGPU's [0, 1]; skipping that conversion clips the whole kept half away with no error.

**Explode** moves each part along the line from the assembly centre to that part, scaled to a third of
the model's radius. Because the document is a tree, a child inherits its parent's motion, so the local
translation is `own - parent` rotated into the parent's frame — using just its own offset would push
the handwheel twice and fling it out of the frame. Directions come from the authored transforms, so a
part held mid-stroke by telemetry separates along the axis it was designed on. Toggling the button
reframes afterwards; dragging the slider does not, because that would fight the drag.

Camera moves animate over ~320 ms and respect `prefers-reduced-motion`. `Fit` frames what is *visible*,
so isolating a part and pressing `Home` zooms into it. Taking the mouse mid-flight cancels the
animation and drops the named view, so the bar never claims a direction the camera is not in.

None of it is document state: nothing is published, and a reload comes back to the twin's own view.
The tree is a mirror of `definition.nodes`, with `R`/`P` badges for joints and a bolt for a part that
telemetry drives.

Picking is a ray against each part's **own** bounds (`ModelNode.getBounds()` composed through the
definition's parent chain), not the asset manifest's box — one manifest box per asset would select
the whole valve wherever you clicked.

Selection is a GPU silhouette, not a box: the part is drawn a second time as an enlarged back-face
shell after the scene, sharing the interleaved vertex buffer and reading the depth the real parts just
wrote. Inside the part's footprint the shell is behind the surface and loses the depth test, so only
the rim survives; a part in front of the selection occludes the rim, which a screen-space rectangle
cannot do. The expansion is radial in screen space from the part's projected centre, not along vertex
normals, so it does not depend on normals existing and keeps a three-pixel width at any zoom. A part
with no usable geometry falls back to the projected box.

The two shader versions — WGSL on WebGPU, GLSL 300 es on WebGL2 — share one uniform block. The GLSL
block must be named `outlineUniforms` while the instance is `outline`; luma.gl reflects the block name
and otherwise leaves the matrix at zero, which draws nothing and reports no error.

| Piece | Purpose |
| --- | --- |
| `src/scene.ts` | luma.gl device, wrapper group per definition node, orbit camera, picking, visibility |
| `src/tree.ts` | the assembly tree: hierarchy from `parentId`, badges, row state |
| `src/main.ts` | fetch, HUD, keyboard, `EventSource` subscription |
| `src/controls.ts` | local joint sliders, action preview, live/local handoff |
| `src/subview-shell.ts` | the sub view's frame: title, part name, count, close, width handle, empty and collapsed states, axis triad |

Like Studio it builds the scene from the document rather than the GLB hierarchy, so parts that the
definition places appear where the document says. Unlike Studio it has no editing, no preflight and no
publish: a viewer that could change the assembly would be a second editor.

The Draco decoder is served from `public/draco/` (`src/draco.ts`) rather than a
CDN, so the viewer works on a network with no internet — which is where twins
usually live.

## Verified

Headless Edge against the production build, through the deployment: the tree lists all four nodes
with hierarchy (indent 8/22/36/22 px), clicking a row selects exactly one node and draws the outline
shell, a centre ray picks `valve_body_01` and clicking there selects it, an orbit drag leaves the selection
alone, `H` hides the body and the lit share drops to 6.2%, `Shift+H` restores it, `I` leaves three
hidden, `Esc` clears that, and `F` moves the camera from 2.85 m to 2.28 m with the target on the part.
