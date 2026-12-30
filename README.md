# TwinKit

**Assemble, bind, and control your industrial assets in the browser. Powered by WebGPU.**

> **Status: Phase 1 alpha.** The P0 loop is closed and Studio now authors it: STEP converts to a Draco GLB plus a validated asset manifest, Studio assembles those parts into a versioned `Assembly_Definition.json`, the example renders it with luma.gl, and joints follow either the `JointController` or a live WebSocket telemetry stream with reconnect and staleness detection. Assemblies are versioned in a registry, run by a twin service and inspected in a read-only viewer (tree, click-to-select, isolate, focus, section, explode); parts are picked by clicking, snapped onto manifest anchors (derived from bounds unless the export supplies real ones) and measured anchor to anchor. Both frontends render on WebGPU when the browser exposes it and fall back to WebGL2 elsewhere; the read-only viewer can place a georeferenced twin on an offline, schematic CesiumJS site locator (optional Tianditu basemap) and hand the camera back to the assembly. Do not use it for production control.

TwinKit is an Apache-2.0 open-source toolkit for building industrial digital twins. It turns CAD-derived assets into semantically assembled, data-driven 3D scenes, and connects macro GIS views with micro equipment views through one versioned definition file.

[Live site](https://jinliangliu.github.io/twinkit/) · [Online docs](https://jinliangliu.github.io/twinkit/docs/) · [Architecture](./ARCHITECTURE.md) · [中文说明](./README.zh-CN.md) · [Studio](./apps/studio/README.md) · [MCP server](./packages/mcp/README.md) · [Live telemetry](./docs/guide/telemetry.md) · [Assembly example](./examples/valve-assembly/Assembly_Definition.json) · [Joint animation smoke test](./examples/joint-animation/README.md) · [Lessons](./LESSONS.md)

## The problem it solves

- CAD models are heavy, opaque and hard to reuse across projects.
- Most twin dashboards are read-only screens; models cannot be assembled or rebound to live signals without code changes.
- GIS views and equipment-level views are separate systems with no shared identity or camera continuity.

TwinKit separates **design time** from **runtime**. Studio produces a small `Assembly_Definition.json`; Runtime consumes it together with lightweight assets and live telemetry. No new binary model is generated at publish time.

## Closed loop

```mermaid
flowchart LR
    A[Asset Pipeline<br/>STEP -> glTF] --> B[Studio<br/>assemble + bind]
    B -->|Assembly_Definition.json| C[Publish<br/>version + store]
    C --> D[Runtime<br/>render + telemetry]
    D -->|control.request| E[Business Backend<br/>auth + validation]
    E --> F[Industrial Gateway<br/>OPC UA]
    F --> D
```

1. **Asset pipeline** — parse STEP, extract the assembly tree, triangulate, then compress with Draco. Connection sockets can be authored in the manifest; automatic extraction needs a CAD kernel.
2. **Studio** — place parts in the browser, configure joint constraints and signal bindings. Placement is numeric or by dragging the selected part on a horizontal plane; snapping to a socket pair also aligns the plug to the port axis.
3. **Publishing** — emit and version only the assembly definition. Binary assets are referenced, never regenerated.
4. **Runtime** — load the definition and assets, drive joints from telemetry, and send user actions through a guarded backend.

## Repository layout

```text
twinkit/
├── packages/
│   ├── core/          # rendering engine: scene graph, constraints, animation (luma.gl / WebGPU)
│   ├── runtime/       # definition loading, data binding, telemetry link
│   ├── registry/      # published versions: memory + PostgreSQL stores, HTTP API
│   ├── authoring/     # design-time model: draft nodes, catalog, history, publish preflight
│   ├── mcp/           # Model Context Protocol server for agents
│   └── protocol/      # shared types, JSON Schema, WebSocket payload contracts
├── apps/
│   ├── studio/        # visual assembly workspace (Vite + luma.gl)
│   ├── registry/      # registry service (publish / activate / rollback)
│   ├── twin/          # twin service: serves a version, ingests telemetry, pushes state
│   └── viewer/        # read-only inspector for a twin: tree, isolate/focus, SSE poses
├── examples/
│   ├── valve-assembly/   # reference definition
│   └── joint-animation/  # luma.gl + GLTFLoader smoke test
├── scripts/           # STEP -> Draco GLB pipeline, mock telemetry gateway
├── docs/              # VitePress documentation site
├── deploy/            # reference deployment: systemd units, nginx block, install.sh
├── docker-compose.yml # local development PostgreSQL for the registry
└── README.md
```

## Quick start

Node >= 22.18 is required. The repository pins pnpm 9.15 via `packageManager`;
enable its shim once so the versioned `pnpm` is on `PATH` (`corepack pnpm`
works too, but the root scripts call `pnpm` internally):

```bash
corepack enable
```

```bash
pnpm install
pnpm build
pnpm test          # contract, asset resolution, joint math, GLB and runtime tests
pnpm test:browser  # pressure + flow compute in a real browser (Chromium; WebGPU or Worker fallback)
pnpm test:studio:browser  # Studio reparent, undo/redo, preflight, snap, export/import round trip
pnpm test:renderer:browser  # forced WebGL2, actual backend, missing-GLB error state

# 1. Convert a STEP file into a web asset (Draco GLB + manifest)
pnpm convert -- -i path/to/valve.stp -o assets/valve --asset-id lib_valve_v1 --display-name "Gate valve"

# 2. Author an assembly
pnpm studio                       # http://127.0.0.1:5180

# 3. Run the browser smoke test
pnpm --filter @twinkit/example-joint-animation dev

# 4. Expose the workspace to an agent over MCP (stdio)
pnpm mcp

# 5. Publish simulated telemetry and drive the example with it
pnpm gateway                       # ws://127.0.0.1:8787, 10 Hz
pnpm --filter @twinkit/example-joint-animation dev
# http://127.0.0.1:5173/?ws=ws://127.0.0.1:8787

# 6. Version it, run it, watch it (see Deploy below)
pnpm registry -- --port 8790 --store memory
pnpm twin -- --port 8791 --registry http://127.0.0.1:8790 --library apps/studio/public/library/catalog.json
pnpm viewer                       # http://127.0.0.1:5182
```

A working deployment — two systemd units, an nginx block that shares port 80 with an unrelated site,
and an idempotent installer — is in [`deploy/`](./deploy/README.md). It documents the choices that are
easy to get wrong (relative base, relative `glb.uri`, SSE without buffering) rather than just the
commands.

Verified on a real CAx-IF AP214 part: `sg1-c5-214.stp` 23,354 B → `model.glb` 4,128 B (1,952 triangles, −82.3%), with the STEP tree preserved in the manifest. See [asset pipeline](./docs/guide/asset-pipeline.md).

Verified in headless Chromium against the production build: a real WebSocket feed moved the handwheel from 16.1° to 85.7° inside 1.6 s (29/29 frames applied, 0 rejected), and killing the gateway flipped the link to `retrying` before it reconnected and resumed at 41.1°. See [live telemetry](./docs/guide/telemetry.md).

## Packages

| Package | Responsibility | Status |
| --- | --- | --- |
| `@twinkit/protocol` | Assembly definition and asset manifest contracts, guards, telemetry/command payloads | Schema + `parseAssemblyDefinition` / `parseAssetManifest` available |
| `@twinkit/core` | Scene graph, constraint math, asset binding, presentation maths (explode, section, clip space) | Graph helpers, `resolveAssets`, bounds, `JointController` and the shared presentation helpers available |
| `@twinkit/runtime` | Definition + asset loading, data binding, GIS/micro camera handoff | Validated loading, asset resolution, `poseNode`, `TelemetryLink` over WebSocket, a guarded control transport and the GIS / micro camera handoff available |
| `@twinkit/registry` | Published versions, one active per assembly | Memory and PostgreSQL stores, HTTP API, rollback as a pointer move |
| `@twinkit/authoring` | Design-time draft model: catalog, world-preserving reparenting, publish preflight | Draft, catalog, history, documents, preflight and versioning available |
| `@twinkit/mcp` | Model Context Protocol server: workspace inspection, validation, joint and telemetry simulation | 12 tools, 6 resources, 2 prompts over stdio or Streamable HTTP |
| `apps/studio` | Asset library, 3D assembly viewport, constraint and binding inspector, publish | Working: pick, snap, undo, multi-document, validate, export, publish |
| `apps/registry` | The registry process: store selection, schema migration, token, CORS | Working: `--store memory\|postgres`, `--migrate`, `--seed` |
| `apps/twin` | Twin service: serve one version, ingest telemetry, expose state | Working: `/definition`, `/catalog.json`, `/telemetry`, `/state`, `/events`, atomic reload |
| `apps/viewer` | Read-only inspector: definition, GLBs and SSE poses from one twin | Working: assembly tree, click-to-select, hide / isolate / focus, live pose |

## Studio

`apps/studio` is the editor that produces the contract above: asset library, draft-driven 3D
viewport with click-to-select, constraint and binding inspector, and a publish panel that runs the runtime's own checks.

```bash
pnpm studio        # http://127.0.0.1:5180
```

Three rules make it trustworthy rather than merely interactive:

- **The draft is the source of truth.** Every draft node gets a wrapper group and the asset's own
  transform is lifted onto it, so reparenting a part moves it in the tree, not across the scene.
- **Tree edits preserve world placement.** Reparent and delete rewrite local transforms from the
  authored rotations (`local = parent⁻¹ ∘ world`), so a child of a rotated parent lands where it was.
- **Publishing is a gate.** Preflight runs `validateAssemblyDefinition` and `resolveAssets`; failures
  block, editor-only findings (a joint with no signal, a part referenced twice) only warn. Preview
  angles never enter the document, and an exported document can be imported back for editing.

Every edit is undoable (`Ctrl+Z` / `Ctrl+Shift+Z`), and one tab holds several assemblies: each
document keeps its own undo stack and its own unsaved marker, so undo always applies to what is on
screen. Parts can be placed by clicking them in the viewport and snapped onto named anchors: the
pipeline derives seven per part from its own bounds and marks them `≈`, and an export that knows the
real mating faces supplies its own with `--anchors`. History is a snapshot stack in
`@twinkit/authoring` rather than a command log, so it cannot disagree with the model, and it does not
outlive the session — the documents do.

The library is data: `pnpm asset part.stp` converts a STEP file into `assets/<name>/`, and
`scripts/build-studio-library.js` stages every converted manifest into `apps/studio/public/library/`
with a generated `catalog.json`, so a new asset is a command rather than a code change. Studio
fetches those files and writes a JSON download — and, when an operator configures one, POSTs the
document to a registry. No telemetry socket, no control path. See
[apps/studio](./apps/studio/README.md) and the [guide](./docs/guide/studio.md).

Verified in headless Edge against the production build: the seeded reference assembly renders, its
2 joints and 2 bindings survive the round trip, export produces a 4-node document that re-passes
validation and imports back to the same tree, reparenting the handwheel keeps its world position at
`0.000, 0.900, 0.000`, the preview slider rotates the part to 45° and back to identity, and a
prismatic joint slides by metres instead of turning.

## Deploy

Two services turn a published document into something that runs.

```bash
pnpm build
pnpm registry -- --port 8790 --store memory        # or: DATABASE_URL=… pnpm registry -- --migrate
pnpm twin -- --port 8791 --registry http://127.0.0.1:8790 \
  --library apps/studio/public/library/catalog.json
pnpm viewer        # http://127.0.0.1:5182
```

Studio's **Registry** panel publishes the open document to it, lists its versions and can activate an
older one. The rules that make that safe are small:

- **Versions are immutable.** Republishing `assemblyId@version` is `409`; a change means a new version.
- **Publishing is not activation.** The first version of an assembly goes live; later ones are dormant
  until activated, so a work in progress cannot become what a plant runs.
- **Rollback is a pointer.** `assemblies.active_version` moves; nothing is rebuilt.

The twin loads the live version, applies telemetry frames (`POST /telemetry`), answers derived poses
(`GET /state`) and pushes them over SSE (`GET /events`). Every writing route is off or credentialed by
default: `/telemetry`, `/reload` and `/present` require their own distinct bearer token to exist at all,
and `/motion` — which only moves this twin's own playhead, so the read-only viewer can drive it — takes
an optional `TWIN_MOTION_TOKEN` for deployments that do not want anonymous seeks. `POST /reload` follows
a new activation atomically — a document that fails validation leaves the running twin untouched. Twin
renders nothing and cannot send commands to equipment: telemetry in, pose out. It also serves the
manifests and GLBs (`--library`), so `pnpm viewer` can open it as one origin and show what the plant is
running. `GET /health` and `GET /metrics` are deliberately unauthenticated so a stock probe and a stock
Prometheus scrape work. See the [deployment guide](./docs/guide/deployment.md).

## Agent access (MCP)

`@twinkit/mcp` exposes a workspace to any MCP-capable agent. The server computes; the model decides;
the human approves.

```json
{
  "mcpServers": {
    "twinkit": {
      "command": "node",
      "args": ["packages/mcp/dist/cli.js", "--workspace", "."]
    }
  }
}
```

```text
twinkit_workspace_summary   twinkit_open_assembly        twinkit_set_joint
twinkit_list_assets         twinkit_read_joints          twinkit_simulate_telemetry
twinkit_inspect_asset       twinkit_validate_definition  twinkit_draft_control_request
twinkit_compute_joint_rotation                           twinkit_convert_step (opt-out)
```

Every tool is deterministic: validation returns issues with JSON paths, `twinkit_set_joint` derives
the pose from the authored transform so it is idempotent, and `twinkit_open_assembly` reports
unresolved bindings instead of rendering an empty scene.

**It cannot move equipment.** There is no PLC/OPC-UA/gateway client in the package.
`twinkit_draft_control_request` returns a payload with `transmitted: false` for a backend or human to
approve; the `twinkit://safety` resource exposes that posture as JSON. File access is confined to the
workspace root, including through symlinks. See [packages/mcp](./packages/mcp/README.md) and the
[guide](./docs/guide/mcp.md).

## Asset contract

Every GLB ships with an `asset.manifest.json` sidecar (schema: [`asset-manifest.schema.json`](./packages/protocol/schemas/asset-manifest.schema.json)). It records the source file hash, metres, triangle count, the STEP/glTF node tree and the world-space bounds, so the runtime can bind a definition node to a concrete mesh node and frame the camera without decoding geometry.

An assembly node references one asset document and, when that document holds several parts, the node inside it:

```json
{
  "id": "valve_handwheel_01",
  "assetId": "lib_valve_demo_v1",
  "assetNodeId": "valve_handwheel_01",
  "parentId": "valve_stem_01",
  "transform": { "position": [0, 0.4, 0], "rotation": [0, 0, 0, 1] },
  "constraints": [{ "type": "revolute", "axis": [0, 1, 0], "limits": [0, 90], "dataBinding": "PLC.valve_01_status" }]
}
```

`TwinRuntime` validates both documents, resolves every binding before a GLB is loaded, and fails with `Unresolved asset bindings: …` instead of rendering nothing when a STEP part was renamed.

## Assembly contract

`Assembly_Definition.json` is the only contract between Studio and Runtime. It is deliberately small: node ids, asset references, transforms, constraints and signal bindings. Binary assets are referenced, never embedded. The authoritative schema is [`assembly-definition.schema.json`](./packages/protocol/schemas/assembly-definition.schema.json); the reference document is [`examples/valve-assembly/Assembly_Definition.json`](./examples/valve-assembly/Assembly_Definition.json).

Both contracts are guarded at runtime: duplicate node ids, dangling `parentId`, cycles, non-metre units and malformed transforms are rejected before they reach the renderer.

## Non-negotiable safety rules

1. **No direct PLC path from the browser.** Every control action goes through the business backend for token, permission and state validation, then through an industrial gateway such as OPC UA.
2. **Throttle and deduplicate.** Continuous drag input is throttled in the client; commands are made idempotent server-side to prevent out-of-order actuation.
3. **Keep customer assets private.** Publish generic models for evaluation. Store real CAD assets in private object storage with signed access.

## Roadmap

- **P0 — Core loop (PoC):** done. STEP-to-glTF pipeline, luma.gl scene tree, joint animation and a WebSocket-driven valve demo with reconnect and staleness handling.
- **P1 — Studio (alpha):** done. Asset library, draft-driven viewport, constraint/binding inspector, publish preflight, definition import/export, undo/redo, multiple documents, and previews for both revolute and prismatic joints.
- **P1 — Versioning and runtime:** done. `@twinkit/registry` (memory and PostgreSQL stores), `apps/twin` (serve a version, ingest telemetry, push state), publish and activate from Studio, and `apps/viewer` as the read-only client.
- **P1 — Selection and placement:** done. Click-to-select in the viewport and anchor snapping over manifest anchors (derived from bounds, or supplied with `--anchors`). Extracting real mating faces from STEP still needs a CAD kernel.
- **P2 — pressure field (done):** WebGPU compute IDW interpolation with a Web Worker CPU fallback, plus Studio's Field tool that projects the result as a colour grid. It is an interpolation preview, not CFD, and is never written to the document. At 4096 samples × 65536 queries the Worker path measured 1182 ms with a 6.3 ms longest main-thread gap.
- **P2 — flow field (done):** Vector IDW interpolation with the same WebGPU compute / Worker CPU fallback, rendered as projected arrows in Studio. The Field tool switches between Scalar (pressure, Pa) and Vector (velocity, m/s); both share the core IDW primitives and the rail panel.
- **P2 — georeference contract (done):** `@twinkit/runtime` resolves a WGS84 origin into the scene→ECEF matrix and back, so an ECEF host can draw the same definition on the planet. It also owns the hand-off itself: camera distance over the scene radius with hysteresis, and a smoothstep blend instead of an engine cut. A full camera pose converts both ways too, so both engines look at the same point. The origin is deployment configuration, not a document field: definitions stay location-free. The viewer now renders that site on an offline, schematic CesiumJS site locator (optional Tianditu basemap), and crosses between macro and micro at the contract thresholds; 3D Tiles and photogrammetry are still out of scope.

## License

[Apache License 2.0](./LICENSE).
