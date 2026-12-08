# TwinKit registry service

```bash
pnpm build
pnpm registry -- --port 8790 --store memory
```

Environment: `PORT`, `HOST`, `DATABASE_URL`, `REGISTRY_STORE` (`memory` | `postgres`),
`REGISTRY_TOKEN`, `REGISTRY_ALLOW_ORIGIN`.

| Flag | Purpose |
| --- | --- |
| `--port`, `--host` | Listen address (flags win over env) |
| `--store memory\|postgres` | Defaults to postgres when `DATABASE_URL` is set, memory otherwise |
| `--migrate` | Apply `packages/registry/sql/schema.sql` (idempotent) before listening |
| `--seed <file>` | Publish a definition when the registry is empty |

A token, when set, is required on every route except `/health` and `/metrics` (the two a stock probe and a stock Prometheus scrape read). The service logs its store and
listening address on start and shuts down cleanly on `SIGINT`/`SIGTERM`.

The rules live in [`@twinkit/registry`](../../packages/registry/README.md); this app is the process
around them: pick a store, apply the schema, listen, close.
