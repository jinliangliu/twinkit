# Getting started

## Status

Phase 1 alpha ships the workspace layout, both data contracts, the STEP → GLB + manifest pipeline,
asset resolution, joint math, live telemetry, Studio (an assembly editor that publishes
`Assembly_Definition.json`), a registry that versions those documents, a twin service that runs one
and a read-only viewer. Parts can be picked by clicking and snapped onto manifest anchors. WebGPU
production rendering and GIS handoff are not implemented. Do not connect this code to live equipment.

## Prerequisites

- Node.js >= 22 (required by step2glb and the type-stripping test runner)
- pnpm >= 9
- Docker (optional, for the registry's PostgreSQL)

## Workspace commands

```bash
pnpm install
pnpm build            # packages, Studio, viewer, registry, twin and the docs site
pnpm test             # builds the packages and apps, then runs the whole suite
pnpm typecheck
```

`pnpm test` builds `packages/*` and `apps/*` first, then runs the protocol guards, asset resolution,
joint math, GLB bounds, the converter sidecar, the registry rules (including SQL through pg-mem),
the twin service, anchor snapping and the publish → run integration.

Bring it up locally:

```bash
pnpm studio           # http://127.0.0.1:5180 — author, then Publish to the registry panel
pnpm registry -- --port 8790 --store memory
pnpm twin -- --port 8791 --registry http://127.0.0.1:8790 --library apps/studio/public/library/catalog.json
pnpm viewer           # http://127.0.0.1:5182 — what the twin is running
```

Convert a CAD source and run the animation smoke test:

```bash
pnpm convert -- -i assets/gate-valve.stp -o assets/gate-valve --asset-id lib_gate_valve_v1
pnpm --filter @twinkit/example-joint-animation dev
```

The converter writes `model.glb` and `asset.manifest.json`; see the [asset pipeline](./asset-pipeline) for flags, guarantees and measured results.

Start the development database:

```bash
docker compose up -d postgres
```

The defaults are development-only (loopback-bound, password `twinkit_dev`). Never reuse them in a
deployed environment. The registry applies its schema with `pnpm registry -- --migrate` once
`DATABASE_URL` is set.

## Next step

Read the [architecture guide](./architecture) to understand the contract before implementing a renderer or authoring tool.
