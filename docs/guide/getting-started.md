# Getting started

## Status

Phase 0 ships the workspace layout, protocol contracts, reference assembly and infrastructure definition. The renderer, Studio UI and GIS handoff are not implemented. Do not connect this code to live equipment.

## Prerequisites

- Node.js >= 20
- pnpm >= 9
- Docker (optional, for local PostgreSQL and Redis)

## Workspace commands

```bash
pnpm install
pnpm build
pnpm test
```

`pnpm build` compiles the three packages in dependency order. `pnpm test` validates the shipped assembly examples against the field contract declared by the protocol schema.

Start local infrastructure:

```bash
cp .env.example .env
docker compose up -d
```

The defaults in `.env.example` are development-only. Never reuse them in a deployed environment.

## Next step

Read the [architecture guide](./architecture) to understand the contract before implementing a renderer or authoring tool.
