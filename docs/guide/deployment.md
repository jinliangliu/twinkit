# Deployment: registry and twin

Two services sit behind the editor. The **registry** stores published assembly versions and owns the
"which version is live" pointer. The **twin** loads that version, ingests telemetry and answers what
the assembly looks like right now.

```bash
pnpm build

# registry: in-memory, listens on 8790
pnpm registry -- --port 8790 --store memory

# twin: follows the registry, serves on 8791
pnpm twin -- --port 8791 --registry http://127.0.0.1:8790 \
  --library apps/studio/public/library/catalog.json
```

Then point Studio's **Registry** panel at `http://127.0.0.1:8790` and press **Publish**.

## What a version is

A publish is one immutable document:

- The definition is validated with the same `validateAssemblyDefinition` the runtime uses, and refused
  if it has no nodes.
- `assemblyId@version` is unique. Publishing the same pair again is `409 Conflict`; bump the version
  instead.
- The **first** version of an assembly becomes live. Later versions are published dormant, so a
  half-finished document cannot become what the plant is running.
- Activation moves a pointer. Rolling back is the same call with an older version; nothing is rebuilt
  or re-published.

```bash
curl -s localhost:8790/assemblies                       # every assembly + live version
curl -s localhost:8790/assemblies/tyz_station_001       # the live definition
curl -s localhost:8790/assemblies/tyz_station_001/versions
curl -sX POST localhost:8790/assemblies \
  -H 'content-type: application/json' --data @Assembly_Definition.json
curl -sX POST localhost:8790/assemblies/tyz_station_001/activate \
  -H 'content-type: application/json' -d '{"version":"1.0.0"}'
```

The POST accepts either a bare definition or `{ "definition": …, "note": "…" }`.

## PostgreSQL

The registry has two stores with the same rules: `memory` (a real store that forgets on restart) and
`postgres` (production). Point it at a database and let it apply the schema:

```bash
export DATABASE_URL=postgres://user:pass@localhost:5432/twinkit
pnpm registry -- --migrate --port 8790
```

`--migrate` runs `packages/registry/sql/schema.sql`, which is idempotent. Two tables: `assemblies`
(the pointer) and `assembly_versions` (append-only documents). Deleting an assembly cascades.

Postgres is executed by the default test suite through **pg-mem**, a Postgres-grammar engine: the
schema, inserts, ordering and the unique violation run for real. That is not the same as a server —
locking, time zones and sequence behaviour under concurrency are not covered. For that:

```bash
docker compose up -d postgres
DATABASE_URL=postgres://twinkit:twinkit_dev@localhost:5432/twinkit pnpm registry:smoke
```

The smoke script applies the schema, publishes two versions, activates, reads back and deletes what it
wrote. Without `DATABASE_URL` it prints a skip and exits 0.

## The twin

```bash
pnpm twin -- --definition examples/valve-assembly/Assembly_Definition.json   # offline
```

| Route | Purpose |
| --- | --- |
| `GET /health` | assembly, version, node count, frames applied, unresolved assets |
| `GET /definition` | the document it is running (`ETag`, `304` supported) |
| `GET /state` | joint values and matrices after the last frame |
| `GET /events` | SSE: `ready` on connect, `state` after every change |
| `POST /telemetry` | `{ type: "telemetry", signal, value, ts }` → `202` with the moved node ids |
| `POST /reload` | re-read the active version; `422` leaves the running twin untouched |

A twin is headless. It renders nothing and never writes to equipment: telemetry goes in, derived poses
come out. A viewer is a separate client that fetches `/definition` and the GLBs from wherever the
deployment serves them.

## Watching it

```bash
pnpm viewer        # http://127.0.0.1:5182, ?twin= to point elsewhere
```

The twin can serve the whole set itself when it is started with `--library`:

| Route | Purpose |
| --- | --- |
| `GET /catalog.json` | the asset manifests, with each `glb.uri` rewritten to `assets/<file>` (relative to the catalog) |
| `GET /assets/<file>` | the GLB bytes, resolved against the library folder |

That gives a viewer one origin to talk to. `apps/viewer` uses it: it fetches the definition, the
catalog and the GLBs, then subscribes to `/events` and applies the `localMatrix` the twin sends for
each node. It does no joint maths of its own, so the picture is exactly what the twin decided.

```text
viewer ──GET /definition, /catalog.json, /assets/*──► twin ──GET /assemblies/:id──► registry
   ▲                                                     │
   └────────────── SSE /events (pose per frame) ─────────┘
```

Rollout therefore looks like this: publish, activate, then `POST /reload` on each twin — or restart
them. Nothing else changes, because the document is the only thing that versioned.

## WebGPU needs a secure context

The viewports render on WebGPU when the browser exposes `navigator.gpu`, and fall back to WebGL2
otherwise. Browsers only expose WebGPU on a **secure context**: HTTPS, or `localhost` / `127.0.0.1`.
A plain-HTTP deployment on a bare IP therefore works, but on the WebGL2 fallback; the backend badge in
the Studio status bar and the viewer header says which one is live.

Two consequences for testing and rollout:

- Open the app through an SSH tunnel (`ssh -N -L 8088:127.0.0.1:8088 root@host`, then
  `http://127.0.0.1:8088/twinkit/`) to exercise the WebGPU path. The tunnel host is `127.0.0.1`,
  which browsers treat as secure.
- To get WebGPU for real users, terminate TLS at the ingress and give the site a hostname. A
  certificate is the fix, not a browser flag.

`?backend=webgl` forces the fallback on any origin, which is how the two paths are compared without
rebuilding.

## Security posture

- Set `REGISTRY_TOKEN` to require `Authorization: Bearer …` on every route except `/health`. A
  definition is the plant's IP.
- `REGISTRY_ALLOW_ORIGIN` narrows CORS; it defaults to `*` for local development.
- The twin has no authentication and no write path. Put it behind the same ingress as the rest of your
  read-only telemetry surface, and keep `/telemetry` on the internal network.
- Bodies are capped (2 MiB for definitions, 256 KiB for frames) and parsed as JSON only.

## A worked example: one box, four pieces

[`deploy/`](https://github.com/twinkit/twinkit/tree/main/deploy) holds the configuration this project
actually runs on: two systemd units, an nginx block and an idempotent `install.sh`. It is worth
reading even if you deploy differently, because it records the decisions that were not obvious:

- The frontends are built with a **relative base**, so the same `dist` works at `/`, at
  `/twinkit/`, or behind a proxy. The twin's catalog hands out `assets/<file>` rather than
  `/assets/<file>` for the same reason — an absolute path escapes the prefix.
- The nginx block claims the bare IP with its own `server_name` instead of editing the host's
  `default_server`. On a shared box that is the difference between adding a site and breaking one.
- The database is a **container of its own** on a loopback port. Reusing an existing Postgres is how
  two projects end up sharing a schema and a migration history.
- `/twinkit/api/twin/` turns `proxy_buffering` off. Without it, an SSE stream is delivered in one
  lump when the client disconnects, which looks exactly like a broken viewer.

Deploying an update is then: rebuild, upload `bin/` and `www/`, run `install.sh`, and activate the
version you want the twins to serve.

## Not implemented

- **No users or roles.** One token guards the whole registry; per-assembly ACLs are a later concern.
- **No asset store.** Definitions reference asset ids; the GLBs are served by whatever hosts the
  library today.
- **No automatic rollout.** A twin reloads when told to. Polling the registry for a new activation is
  a deployment decision (and a good default is "on your maintenance window", not "instantly").
