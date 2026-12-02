# TwinKit Architecture

> This document describes the target architecture. Implementation status is tracked per package in [`README.md`](./README.md).

## 1. Architectural principles

| Principle | Consequence |
| --- | --- |
| Design time / runtime isolation | Studio never executes against live equipment. It only emits a versioned definition. |
| One contract, many renderers | `Assembly_Definition.json` is the sole hand-off artifact between authoring and playback. |
| Dual engines | CesiumJS owns the macro GIS view; luma.gl/WebGPU owns the micro equipment view. |
| Assets are referenced, never regenerated | Publishing writes JSON, not a new binary model. |
| Control is never client-authoritative | The browser renders and requests; the backend authorizes and the gateway actuates. |

```mermaid
flowchart TB
    subgraph Design[Design time]
        STEP[STEP / CAD] --> PIPE[Asset Pipeline]
        PIPE -->|glTF + Draco/KTX2 + sockets| LIB[Asset Library]
        LIB --> STUDIO[Studio]
        STUDIO --> DEF[Assembly_Definition.json]
    end
    subgraph Run[Runtime]
        DEF --> LOAD[Definition Loader]
        LOAD --> CORE[TwinKit Core<br/>scene graph + constraints]
        TELEMETRY[Telemetry stream] --> BIND[Data Binding]
        BIND --> CORE
        GIS[CesiumJS 3D Tiles] --> SWITCH[Macro / micro handoff]
        SWITCH --> CORE
        CORE --> VIEW[WebGPU viewport]
    end
    DEF -->|versioned publish| LOAD
    VIEW -->|user action| API[Business Backend]
    API --> GW[OPC UA / Industrial Gateway]
```

## 2. Repository structure

```text
twinkit/
├── packages/
│   ├── core/          # luma.gl/WebGPU engine: scene graph, constraints, animation
│   ├── runtime/       # production runtime: definition loading, binding, GIS handoff
│   ├── authoring/     # design-time draft model: catalog, reparenting, publish preflight
│   ├── mcp/           # Model Context Protocol server for agents
│   └── protocol/      # types, JSON Schema, WebSocket payload contracts
├── apps/
│   └── studio/        # asset library + 3D assembly workspace
├── examples/          # reference assemblies, e.g. single valve
├── scripts/           # STEP -> GLB pipeline, mock telemetry gateway
├── docs/              # VitePress documentation site
├── docker-compose.yml # local PostgreSQL + Redis
└── README.md
```

The workspace uses pnpm workspaces. Dependency direction is strictly `apps → runtime → core → protocol`, `apps → authoring → core → protocol`, and `mcp → runtime → core → protocol`. `protocol` must not import any rendering, storage or transport package. `authoring` is DOM-free on purpose: the editor's rules must be testable without a browser, and an agent must be able to author a draft without one too.

## 3. Rendering foundation

TwinKit uses **luma.gl** with **WebGPU** instead of a traditional WebGL-only stack.

- Compute shaders process high-volume sensor streams before they reach the scene graph.
- `InstancedMesh` renders repeated parts such as bolts, valves and sensors without a draw call per instance.
- The target for large repeated assemblies is 120 FPS on supported desktop GPUs; WebGL fallback is a compatibility target, not the performance baseline.

### Camera uniforms in luma.gl 9

glTF materials created by `createScenegraphsFromGLTF` read the `pbrProjection` uniform block (`modelViewProjectionMatrix`, `modelMatrix`, `normalMatrix`, `camera`), not the generic `projection` module. The host must set it per model each frame, using the world matrix that `scene.traverse(visitor, { worldMatrix })` accumulates — otherwise nested nodes such as a handwheel on a stem are misplaced, and setting `projection` silently renders a blank canvas.

Because `ScenegraphNode.rotation` holds Euler angles, the joint solver writes a column-major `localMatrix` and the renderer applies it with `setMatrix()`; quaternions never round-trip through Euler angles.

### Macro / micro dual-engine handoff

1. **Macro:** CesiumJS renders tilted photogrammetry, 3D Tiles and the plant network.
2. **Locate:** Each twin publishes an ENU (East-North-Up) anchor relative to its parent geodetic position.
3. **Transition:** On camera approach, the runtime builds an ENU-to-local transform matrix and aligns the TwinKit scene origin with the Cesium camera frame.
4. **Micro:** The WebGPU viewport takes over rendering of the equipment; the Cesium layer stays as a background or is suspended when fully zoomed in.

The handoff is a coordinate-frame problem, not a model conversion problem. Both engines render the same asset definitions; only the camera and coordinate frames change.

#### The frames, and where the maths lives

Step 2 needs a contract before it needs an engine, so the georeference is a document field rather than a Cesium object: an optional `site` on the assembly definition — `latitude`, `longitude`, `height` above the WGS84 ellipsoid, and `heading`. A document without one is a model on a workbench; the field is optional so that every definition authored before the plant was surveyed stays valid.

`heading` is a **bearing**, not a mathematical angle: the direction the scene's -Z axis faces, measured clockwise from true north. It is the number a compass reads, which is what makes it checkable on site with a phone.

Four frames meet, and `packages/core/src/geo.ts` is the only place any of them is converted:

| Frame | Units | Why it exists |
| --- | --- | --- |
| WGS84 geodetic | degrees, metres above the ellipsoid | what a surveyor and a GIS hand over |
| ECEF | metres, Earth-centred | what a global engine keeps its camera in; ~6.4e6, so never single precision |
| ENU at the site | metres, east/north/up | the hinge: "which way is up" and "which way is north" are stated, not assumed |
| Scene local | metres, Y up, -Z forward | every node transform and joint axis in the document |

`siteWorldMatrix(site)` composes ENU→ECEF with scene→ENU, so multiplying the scene root by it puts every part, joint axis and anchor in Earth coordinates — which is what lets CesiumJS draw a proxy for the same equipment without a second model. `northInScene(heading)` is the transpose route back to a single vector, and it exists so no renderer has to compute `-sin(heading)` inline: that sign is right by luck for half the circle.

ENU is geodetic rather than geocentric on purpose. North is the ellipsoid's meridian tangent and up is its surface normal, so the frame is tilted against a geocentric one by up to 0.19° — about 3 m of drift over a kilometre, which is the difference between a valve and the pipe beside it.

The scene's own axes are drawn from the same vector: the viewport shows one needle on the floor pointing at true north, with `N` at its tip, and it is the only thing whose world direction a site changes. Nothing else moves, because a site says where the assembly stands, not how its parts are arranged.

## 4. Lightweight semantic constraints

TwinKit deliberately avoids embedding a full physics engine. A matrix/quaternion-based solver covers the three constraint classes that dominate industrial assembly:

| Constraint | Degrees of freedom | Limits |
| --- | --- | --- |
| `fixed` | none | n/a |
| `revolute` | rotation around a local axis | angular range in degrees |
| `prismatic` | translation along a local axis | linear travel range |

Each constraint may declare a `dataBinding`, a signal path resolved by the runtime at load time. Telemetry updates the joint value; the solver clamps it to the declared limits before applying it to the scene node. A revolute value is an angle in degrees; a prismatic value is a travel in metres. Both are solved from the *authored* transform (`poseJointWithConstraint`), so replaying a frame — or receiving frames out of order — cannot accumulate drift. The solver never infers or writes physical state on its own.

## 5. Asynchronous asset pipeline

The pipeline is Node.js based and runs outside the browser (`step2glb` on Node 22, no local CAD install):

1. Parse STEP with OpenCASCADE (compiled to WebAssembly) and recover the assembly tree with stable occurrence IDs.
2. Request metres from the reader and triangulate B-reps into meshes.
3. Compress geometry with Draco (`web` / `high` presets).
4. Measure world-space bounds from the produced GLB's `POSITION` accessors and node transforms.
5. Emit `model.glb` plus an `asset.manifest.json` sidecar; publish immutable asset versions to object storage. Definitions reference asset IDs and the node inside each asset.

The manifest is a contract, not a log: it carries the source and GLB hashes, units, triangle count, the occurrence tree and the measured bounds. The runtime rejects a manifest that is not in metres or whose transforms are malformed, then resolves every `assetId` / `assetNodeId` before loading a GLB — a renamed CAD part fails at load instead of rendering an empty scene.

Structure-only STEP assemblies (occurrences referencing external part files) convert to a valid empty GLB. That is a property of the source file, not a pipeline bug; such assemblies must be exported with geometry or converted part by part.

## 6. Core data model: Assembly Definition

The definition is the only contract between design time and runtime. Positions use metres; rotations are quaternions `[x, y, z, w]`; constraint axes are local-space unit vectors.

```json
{
  "assemblyId": "tyz_station_001",
  "version": "1.0.0",
  "nodes": [
    {
      "id": "valve_handwheel_01",
      "assetId": "lib_valve_demo_v1",
      "assetNodeId": "valve_handwheel_01",
      "parentId": "valve_stem_01",
      "transform": {
        "position": [0, 0.4, 0],
        "rotation": [0, 0, 0, 1]
      },
      "constraints": [
        {
          "type": "revolute",
          "axis": [0, 1, 0],
          "limits": [0, 90],
          "dataBinding": "PLC.valve_01_status"
        }
      ]
    }
  ]
}
```

`assetNodeId` is optional and only needed when one asset document carries several parts — which is the normal case for a STEP assembly. It is resolved against the manifest's stable occurrence id first, then against the authored name, so a rename in CAD keeps working through the hash-based id.

Authoritative schemas: [`assembly-definition.schema.json`](./packages/protocol/schemas/assembly-definition.schema.json), [`asset-manifest.schema.json`](./packages/protocol/schemas/asset-manifest.schema.json). TypeScript contracts: [`packages/protocol/src/index.ts`](./packages/protocol/src/index.ts).

### Runtime payloads

The protocol package also defines the WebSocket boundary:

```json
{ "type": "telemetry", "signal": "PLC.valve_01_status", "value": 37.5, "ts": 1730000000000 }
```

```json
{ "type": "control.request", "nodeId": "valve_handwheel_01", "command": "setAngle", "value": 45, "nonce": "5b8c..." }
```

`nonce` is required for server-side idempotency. The runtime treats telemetry as read-only state and control as a request, never as a direct write to equipment.

## 7. Publishing, versioning and the runtime

- Definitions are immutable once published; a change creates a new semantic version. Republishing an
  existing `assemblyId@version` is a conflict, never an overwrite — "roll back" only means something
  if the bytes behind a version cannot change.
- `packages/registry` implements the rule twice: `MemoryRegistryStore` (tests, single-tenant demos)
  and `PostgresRegistryStore` (production, see `sql/schema.sql`). The memory store is the reference;
  when the two disagree, it is right.
- `assemblies.active_version` is a pointer, nullable by design. Until something is activated, the
  **first** published version is live, resolved on read. That keeps "publish" a single INSERT with no
  transaction around a two-table invariant — the failure mode where a crash leaves a version nothing
  points at does not exist.
- Activating an older version is a rollback; no model conversion is involved.
- Assets are not copied into the registry. A definition references asset ids and versions; the
  deployment serves the GLBs separately (the Studio library, a CDN, an object store). The registry
  stores documents, not binaries.

The runtime side is `apps/twin`: it loads the active version, accepts telemetry over `POST
/telemetry`, exposes derived poses on `GET /state`, pushes them over SSE on `GET /events`, and takes
`POST /reload` to follow a new activation. Reload is atomic — the new definition is built into a fresh
`TwinRuntime` and swapped only after validation, so a bad publish cannot blind a running twin.
Telemetry is a sink: the twin computes joint poses and never writes to equipment.

## 8. Design time (Studio)

Studio is a document editor that happens to render. The distinction shows up in how it stores, edits
and ships a document.

**The draft is the source of truth, not the GLB.** A converted asset carries its own node tree, and
that tree is exactly what the operator may want to change. Studio therefore gives every draft node a
wrapper group, lifts the asset's local transform onto the wrapper, and attaches the wrappers in draft
order. Nothing is rendered that the draft does not reference, and a tree edit cannot disagree with
the picture.

**Tree edits preserve world placement.** Reparenting and deleting nodes are the two operations that
silently break assemblies, so both rewrite local transforms from the authored rotations:
`world = parent ∘ local` gives `local = parent⁻¹ ∘ world`, with the parent's rotation conjugate doing
the work. No matrix decomposition, no drift. Deleting a node hands its children to the grandparent at
their existing world pose.

**Publishing is a gate, not a save button.** `preflight()` runs `validateAssemblyDefinition` and
`resolveAssets` — the runtime's checks — and adds editor-only warnings (a joint with no signal, one
part referenced twice, an asset referenced without `assetNodeId`). Warnings do not block; failures
do, because a document that fails preflight is one the runtime will refuse. Preview joint angles live
in the editor and never enter the draft, so a design-time pose cannot be mistaken for an executed
command.

**History is a snapshot stack, and it belongs to a document.** Each edit records the draft as it was,
and undo replaces the draft with that copy. An inverse per action would be less memory and more code
— and it would be wrong the first time a new field is added to `DraftNode`, silently. A draft is a
few hundred nodes of numbers; the memory a copy costs is negligible next to a single GLB.
`Workspace` owns the set of documents, one active, each with its own stack and its own baseline: a
global stack would let undo in assembly B restore a draft from assembly A. `dirty` is derived from the
same idea — the current definition is compared with the one last loaded or exported, so undoing back
to that point clears the marker instead of leaving a claim the operator cannot act on.

**Picking is a ray, not a readback.** Clicking in the viewport casts a ray from the camera against
each draft part's world bounding box — composed from the draft's parent chain, never from last frame's
matrices — and selects the nearest hit. GPU picking would give per-triangle precision at the cost of a
second render target and a pipeline stall to answer "which part did the operator mean". Bounding boxes
answer that question, and only that question.

**Snapping needs a named point, so the contract has one.** The pipeline cannot see CAD mating faces,
so it derives seven anchors per part (six face centres plus the centre) from that part's own local
bounds and marks them `derived`. An export that does know the real mating face passes `--anchors`, and
those replace the guesses by id. Studio shows the difference with a `≈`: a derived face is a good
answer for a box and a wrong one for a casting. Snapping moves a part so two anchors coincide and
leaves rotation alone — picking an axis alignment is a separate decision, and guessing it would flip
handwheels.

**The library is data.** `pnpm asset part.stp` converts a source into `assets/<name>/`;
`scripts/build-studio-library.js` stages every `assets/*/asset.manifest.json` plus the shipped
reference asset into `apps/studio/public/library/` and writes a catalog. Adding an asset is a command,
not a code change; a manifest that fails validation is reported in the panel rather than breaking the
page, and two folders claiming one `assetId` stop the build instead of silently shadowing each other.

**No control path.** Studio reads manifests, GLBs and the reference definition, writes a JSON file or
POSTs it to a registry an operator configured, and mirrors the draft into `localStorage`. There is no
telemetry socket and no route that could command equipment — publishing a document is not actuating
anything. That bounding is why the safety posture is a one-liner rather than a policy.

## 9. Agent surface (MCP)

The same contracts serve a fourth consumer: an autonomous or semi-autonomous agent. `@twinkit/mcp`
wraps `protocol`, `core` and `runtime` in a Model Context Protocol server rather than inventing a
second API.

**Division of labour.** Validation, binding resolution, quaternion/matrix math and bounds are
computed by the server; the model chooses what to build and which joint to move; a human or backend
approves anything that would reach equipment. The server never calls a renderer, so a tool result is
reproducible without a GPU.

**State model.** The workspace indexes definitions and manifests once at start-up. `open_assembly`
builds a `TwinRuntime` and stores it as a session; joint and telemetry tools mutate that in-memory
scene graph. Sessions are derived state and are rebuilt from the contracts, so process restart is
always safe. Joint poses are computed from the *authored* rotation rather than the previous frame,
which makes `set_joint` idempotent — the opposite trade-off from `JointController`, which accumulates
for animation.

**Failure design.** Two failure modes matter more than any feature:

1. A stale index. Conversion output appears after start-up, so `twinkit_convert_step` registers the
   new manifest at runtime instead of asking the operator to restart.
2. A silently empty scene. `open_assembly` returns `ready: false` plus the exact unresolved entries
   (`missing-asset` versus `missing-asset-node`) instead of throwing on the first one.

Validation reports carry a JSON path and a stable code (`nodes[1].transform.rotation`,
`invalid-quaternion`), because a model cannot fix what it cannot locate.

**Safety posture.** The package contains no PLC, OPC-UA, MQTT or gateway client and no outbound
network code. `draft_control_request` produces a protocol-valid payload with `transmitted: false`;
the `twinkit://safety` resource publishes this posture as data so a client can verify it. File access
is confined to the workspace root, including through symlinks, and the STEP converter is registered
only when explicitly enabled.

**Transports.** stdio for local agents; Streamable HTTP behind a mandatory bearer token for remote
ones. HTTP is stateless at the transport layer (one server per request) but shares one workspace, so
concurrent clients share the active assembly — acceptable for a single-operator tool, documented as a
limitation rather than hidden.

## 10. Telemetry transport

A twin that is not fed is a screenshot. `TelemetryLink` in `@twinkit/runtime` binds one runtime to one
frame source and owns the four decisions that make a stream safe to render:

1. **Contract.** Every frame passes the same guard the rest of the system uses. A malformed frame is
   counted and dropped; it cannot half-apply.
2. **Ordering.** Frames are ordered per signal by the producer's `ts`. A late packet is dropped rather
   than rewinding a joint, because a visual jump reads as a mechanical fault to an operator.
3. **Derivation.** Revolute joints are re-posed from the authored rotation, never from the previous
   frame. Dropped frames therefore leave no accumulated error, which is why the same function serves
   both live data and an agent's `set_joint`.
4. **Freshness.** `isStale()` is measured on the consumer's clock, so a gateway with a skewed clock
   cannot make a dead stream look alive. "No data yet" and "data stopped" are distinct from `0°`.

**Source abstraction.** `TelemetrySource` is `start(handlers)` / `stop()`. `WebSocketTelemetrySource`
implements it with capped exponential backoff and resets the attempt counter on a successful open; an
SSE client or MQTT bridge is the same two methods. The link itself owns no timer.

**Read-only by construction.** The transport has no `send` method. A socket that can both read and
write is a path from a page to equipment; control intents keep travelling through
`TwinRuntime.requestControl` to the business backend, with a nonce and an approval step.

**Simulation is a first-class citizen.** `scripts/mock-gateway.js` publishes a deterministic signal
over a zero-dependency RFC 6455 server, so the demo, the docs and the tests all exercise a real socket
without a PLC, a broker or a cloud account. It accepts no commands.

## 11. Industrial safety boundary

1. **Zero-trust control chain.** A browser click never reaches a PLC directly. Backend validates token, permissions and business state; an industrial gateway (e.g. OPC UA) performs the actuation.
2. **Throttling and idempotency.** Client throttles continuous input; backend deduplicates by `nonce` and rejects stale or out-of-order commands.
3. **Model confidentiality.** Open-source distribution ships generic test models. Real CAD assets stay in private storage with signed, time-limited URLs.

## 12. Local infrastructure

`docker-compose.yml` starts development-only PostgreSQL 16 and Redis 7. Default credentials are for local development and must not be reused in any deployed environment.
