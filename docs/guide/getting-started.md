# Getting started

## Status

Phase 1 alpha ships the workspace layout, both data contracts, the STEP → GLB + manifest pipeline, asset resolution, joint math, live telemetry and Studio — an assembly editor that publishes `Assembly_Definition.json`. WebGPU production rendering and GIS handoff are not implemented. Do not connect this code to live equipment.

## Prerequisites

- Node.js >= 22 (required by step2glb and the type-stripping test runner)
- pnpm >= 9
- Docker (optional, for local PostgreSQL and Redis)

## Workspace commands

```bash
pnpm install
pnpm build
pnpm test
```

`pnpm build` compiles the packages, the docs site and the browser example. `pnpm test` builds the packages first, then validates the protocol guards, asset resolution, joint math, GLB bounds, the converter sidecar and the runtime.

Convert a CAD source and run the animation smoke test:

```bash
pnpm convert -- -i assets/gate-valve.stp -o assets/gate-valve --asset-id lib_gate_valve_v1
pnpm --filter @twinkit/example-joint-animation dev
```

The converter writes `model.glb` and `asset.manifest.json`; see the [asset pipeline](./asset-pipeline) for flags, guarantees and measured results.

Start local infrastructure:

```bash
cp .env.example .env
docker compose up -d
```

The defaults in `.env.example` are development-only. Never reuse them in a deployed environment.

## Next step

Read the [architecture guide](./architecture) to understand the contract before implementing a renderer or authoring tool.
