# Getting started

## Status

Phase 0 ships the workspace layout, protocol contracts, a STEP conversion script, a luma.gl joint-rotation smoke test and infrastructure definitions. Studio UI, WebGPU production rendering and GIS handoff are not implemented. Do not connect this code to live equipment.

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

`pnpm build` compiles the packages, the docs site and the browser example. `pnpm test` validates the assembly examples, protocol guards, joint math and converter document shape.

Convert a CAD source and run the animation smoke test:

```bash
pnpm convert -- -i assets/gate-valve.stp -o assets/gate-valve
pnpm --filter @twinkit/example-joint-animation dev
```

Start local infrastructure:

```bash
cp .env.example .env
docker compose up -d
```

The defaults in `.env.example` are development-only. Never reuse them in a deployed environment.

## Next step

Read the [architecture guide](./architecture) to understand the contract before implementing a renderer or authoring tool.
