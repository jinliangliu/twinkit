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

The viewer fetches three things from that one origin — `/definition`, `/catalog.json` and the GLBs
behind `/assets/*` — then subscribes to `/events`. Each frame carries a local matrix per node, which
the viewer applies verbatim: it computes no joints, so what you see is what the twin decided.

## Looking at it

Rendering is the floor, not the ceiling. An operator needs to *find* a part in a valve body, so the
viewer also owns presentation state:

| Action | How | What it does |
| --- | --- | --- |
| Select | click a part or a tree row | brackets the part's world box, names it in the HUD |
| Hide | `H` | hides the selected part; the row is struck through |
| Show all | `Shift+H` | clears every hide and any isolation |
| Isolate | `I` | hides everything else — the fastest way to see a stem inside a body |
| Focus | `F` or double-click a row | frames the part from its own bounding box |
| Clear | `Esc` | leaves isolation, then clears the selection |
| Standard views | `1`–`7`, or the bar top-right | isometric, front, back, left, right, top, bottom |
| Fit | `Home` | frames every visible part |
| Section | `S`, or the bar top-right | cuts the near half away with a plane on X, Y or Z |
| Explode | `E`, or the bar top-right | separates the parts along their assembly axes |

**Section** is a near-plane replacement, not a shader: WebGL has no `glClipPlane`, so the projection
matrix is rewritten (Lengyel's oblique frustum) to clip at the plane. That keeps it independent of
material and decoder, and because only the z row changes, picking and the selection box still line up.
The geometry is hollow where it is cut — a mesh has no cap — which is stated rather than faked. The
plane's normal must point *away* from the camera; passing the other orientation still clips
something, but for an oblique plane it collapses the depth range into a thin sheet, which is how the
first version looked. The slider's ends sit outside the model, so -1 is "off" and +1 is "gone".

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
the whole valve wherever you clicked. The selection indicator is projected to screen space instead of
drawn in 3D: a world-space wireframe would need its own shader and a per-frame uniform, and the
screen-space box stays visible when the part is buried inside the assembly.

| Piece | Purpose |
| --- | --- |
| `src/scene.ts` | luma.gl device, wrapper group per definition node, orbit camera, picking, visibility |
| `src/tree.ts` | the assembly tree: hierarchy from `parentId`, badges, row state |
| `src/main.ts` | fetch, HUD, keyboard, `EventSource` subscription |

Like Studio it builds the scene from the document rather than the GLB hierarchy, so parts that the
definition places appear where the document says. Unlike Studio it has no editing, no preflight and no
publish: a viewer that could change the assembly would be a second editor.

The Draco decoder is served from `public/draco/` (`src/draco.ts`) rather than a
CDN, so the viewer works on a network with no internet — which is where twins
usually live.

## Verified

Headless Edge against the production build, through the deployment: the tree lists all four nodes
with hierarchy (indent 8/22/36/22 px), clicking a row selects exactly one node and draws the box,
a centre ray picks `valve_body_01` and clicking there selects it, an orbit drag leaves the selection
alone, `H` hides the body and the lit share drops to 6.2%, `Shift+H` restores it, `I` leaves three
hidden, `Esc` clears that, and `F` moves the camera from 2.85 m to 2.28 m with the target on the part.
