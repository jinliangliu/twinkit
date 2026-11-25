# TwinKit

**Assemble, bind, and control your industrial assets in the browser. Powered by WebGPU.**

> **Status: Phase 0.** Architecture, contracts, workspace scaffolding, a STEP conversion script and a luma.gl joint-rotation smoke test are in place. Studio UI, CesiumJS integration and WebGPU production rendering are not implemented. Do not use it for production control.

TwinKit is an Apache-2.0 open-source toolkit for building industrial digital twins. It turns CAD-derived assets into semantically assembled, data-driven 3D scenes, and connects macro GIS views with micro equipment views through one versioned definition file.

[Architecture](./ARCHITECTURE.md) · [中文说明](./README.zh-CN.md) · [Assembly example](./examples/valve-assembly/Assembly_Definition.json) · [Joint animation smoke test](./examples/joint-animation/README.md)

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
    D -->|authorized command| E[Business Backend<br/>auth + validation]
    E --> F[Industrial Gateway<br/>OPC UA]
    F --> D
```

1. **Asset pipeline** — parse STEP, extract the assembly tree and connection sockets, triangulate, then compress with Draco/KTX2.
2. **Studio** — drag parts in the browser, snap them at sockets, configure joint constraints and signal bindings.
3. **Publishing** — emit and version only the assembly definition. Binary assets are referenced, never regenerated.
4. **Runtime** — load the definition and assets, drive joints from telemetry, and send user actions through a guarded backend.

## Repository layout

```text
twinkit/
├── packages/
│   ├── core/          # rendering engine: scene graph, constraints, animation (luma.gl / WebGPU)
│   ├── runtime/       # production runtime: CesiumJS + micro scene switching
│   └── protocol/      # shared types, JSON Schema, WebSocket payload contracts
├── apps/
│   └── studio/        # visual assembly workspace (planned)
├── examples/
│   ├── valve-assembly/   # reference definition
│   └── joint-animation/  # luma.gl + GLTFLoader smoke test
├── scripts/           # STEP -> Draco GLB + nodes.json pipeline
├── docs/              # VitePress documentation site
├── docker-compose.yml # local PostgreSQL + Redis
└── README.md
```

## Packages

| Package | Responsibility | Status |
| --- | --- | --- |
| `@twinkit/protocol` | Assembly definition types, JSON Schema, telemetry/command payloads | Guards and validator available |
| `@twinkit/core` | Scene graph, constraint math, WebGPU rendering primitives | Graph helpers + `JointController` available; renderer pending |
| `@twinkit/runtime` | Definition loading, data binding, GIS/micro camera handoff | Validation, telemetry binding and guarded control transport available; GIS pending |
| `apps/studio` | Asset library, 3D assembly viewport, binding inspector | Planned |

## Assembly contract

`Assembly_Definition.json` is the only contract between Studio and Runtime. A node references an existing asset, declares its transform, and may carry constraints bound to a signal path.

```json
{
  "assemblyId": "tyz_station_001",
  "version": "1.0.0",
  "nodes": [
    {
      "id": "valve_handwheel_01",
      "assetId": "lib_handwheel_standard",
      "transform": { "position": [0, 10, 0], "rotation": [0, 0, 0, 1] },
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

The authoritative schema is [`packages/protocol/schemas/assembly-definition.schema.json`](./packages/protocol/schemas/assembly-definition.schema.json).

## Non-negotiable safety rules

1. **No direct PLC path from the browser.** Every control action goes through the business backend for token, permission and state validation, then through an industrial gateway such as OPC UA.
2. **Throttle and deduplicate.** Continuous drag input is throttled in the client; commands are made idempotent server-side to prevent out-of-order actuation.
3. **Keep customer assets private.** Publish generic models for evaluation. Store real CAD assets in private object storage with signed access.

## Roadmap

- **P0 — Core loop (PoC):** STEP-to-glTF pipeline, luma.gl scene tree and joint animation, WebSocket-driven valve demo.
- **P1 — Platform:** Studio with socket snapping, PostgreSQL-backed definition versioning, production runtime.
- **P2 — GIS and compute:** CesiumJS macro/micro handoff, WebGPU compute shaders for pressure fields and flow rendering.

## License

[Apache License 2.0](./LICENSE).
