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

## Reference deployments

`deploy/` holds two, with the same URLs and the same loopback ports:

- **Bare metal** — a host-local Node, two systemd units, static files from disk,
  installed by `deploy/install.sh`.
- **Containers** — four services (Postgres, registry, twin, web) from
  [`deploy/docker/`](https://github.com/jinliangliu/twinkit/blob/main/deploy/docker/README.md),
  started with `docker compose up -d --build`.

They share `deploy/nginx/twinkit-api.conf`, which owns the registry, conversion
queue and read-only-Twin rules, so the security posture of the API cannot
diverge between them. Pick one per host: both publish 8790 and 8791.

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
| `GET /scene` | a single `{ sceneId, definition, catalog, state }` snapshot for version-aware clients |
| `GET /definition` | the document it is running and `sceneId` (`ETag`, `304` supported) |
| `GET /state` | `sceneId`, joint values and matrices after the last frame |
| `GET /events` | SSE: `ready` on connect, `state` after every change |
| `POST /telemetry` | `{ type: "telemetry", signal, value, ts }` → `202` with moved node ids; `409` for non-increasing `ts` |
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
| `GET /catalog.json` | the referenced asset manifests, with each `glb.uri` set to relative `assets/{sha256}.glb` |
| `GET /assets/{sha256}.glb` | verified GLB bytes pinned in the active scene |

With a library configured, Twin validates the candidate's asset references, GLB header, byte length
and manifest SHA-256 before switching. The GLB budget is 128 MiB per scene. A failed reload continues
serving the prior scene and its pose. The Registry still versions only the definition: keep old
catalogs and GLBs if assets change and a byte-identical rollback is required.

`apps/viewer` loads `/scene` and listens to `/events`. It applies matrices only to the matching
`sceneId`. When Twin reloads, Viewer prepares the new assets before switching geometry, tree,
version and pose together. A failed candidate leaves the displayed scene in place and offers Retry.
Deploy Twin with `/scene` before or alongside the updated Viewer.

Twin reports `telemetryStatus` in `/health`, `/state`, the `/scene` pose and SSE. The Viewer shows
`idle` before a sample applies to any bound point, `live` for fresh telemetry, and `telemetry stale`
when samples stop, even while SSE stays connected. `reconnecting` refers to SSE transport, not the
device. The last pose stays visible. Set `TWIN_TELEMETRY_STALE_AFTER_MS` on Twin (default `5000`) above
the expected reporting interval and jitter. The timeout uses Twin receipt time, not the producer's
`ts`. This is scene-level liveness: an updating point does not prove every point is healthy.

The state stream is a whole assembly at 30 Hz, so its cost is bandwidth rather than CPU. Twin counts
what it actually writes on `/metrics` (`twinkit_twin_sse_frames_total`, `twinkit_twin_sse_bytes_total`
— bytes as written to each stream, so this is egress and not payload size). A frame is a snapshot, so
a viewer whose socket is full is skipped rather than queued: it receives the newest frame when it
drains. `twinkit_twin_sse_frames_skipped_total` counts those replaced frames, which is how a viewer
that is merely slow becomes visible — offered frames per stream minus skipped frames is what it
actually received. If that number matters on your network, set `TWIN_STATE_PRECISION` to the decimal
places to keep; unset means full precision. Six is micrometre precision, buys about a quarter of the
traffic on a large joint list, and is invisible in both the picture and the inspector. It rounds only
what leaves the process: `/state` keeps full precision, so a viewer and a direct reader never
disagree about anything an operator can see.

For HTTP ingestion, use one authoritative producer per point and send the original `ts` as a
non-negative safe integer in epoch milliseconds. An older or equal timestamp for that point returns
`409 telemetry_not_newer` and does not change the pose, frame count, or freshness. Do not retry it
with a rewritten timestamp. The check is per point and survives scene reloads, but not Twin process
restarts. It enforces ordering, not sample age; Twin does not compare `ts` to wall time, so keep
producer clocks stable.

```text
viewer ───────── GET /scene, /assets/* ──────────► twin ──GET /assemblies/:id──► registry
   ▲                                                     │
   └────────────── SSE /events (pose per frame) ─────────┘
```

Rollout looks like this: publish, activate, then send an authenticated `POST /reload` to each twin
through the internal channel, or restart the twin if reload is disabled. Updated Viewer tabs switch
automatically when the stream announces the new scene (including on reconnect). If preparing the
new scene fails, choose Retry to load the current scene without reopening the tab.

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

- Set `REGISTRY_TOKEN` to require `Authorization: Bearer …` on every route except `/health` and
  `/metrics`, and to allow listening on anything but loopback — without it, `apps/registry` refuses to
  bind a non-loopback address rather than publish every definition unauthenticated. A definition is the
  plant's IP.
- `REGISTRY_ALLOW_ORIGIN` narrows CORS; it defaults to `*` for local development.
- The conversion service is reachable from the browser through the reference nginx ingress, so its own
  gate matters: run `scripts/convert-http.mjs` with `CONVERT_TOKEN` (32–256 chars) and build Studio with
  the matching `VITE_CONVERT_TOKEN`, or anyone who can reach `/twinkit/api/convert/` can queue CPU-bound
  conversions. `CONVERT_MAX_QUEUE` (default 32) bounds how many uploads may wait.
- Twin reads remain unauthenticated; protect this read surface at the ingress if it contains plant data.
- Twin write routes are disabled unless configured. Set `TWIN_TELEMETRY_TOKEN` together with
  `TWIN_TELEMETRY_SIGNALS` (comma-separated exact point names) to allow telemetry. Set
  `TWIN_RELOAD_TOKEN` separately to allow reload, and `TWIN_PRESENT_TOKEN` for presentation intents. Use
  different generated secrets for each, and do not reuse `REGISTRY_TOKEN`. `POST /motion` only moves the
  twin's own playhead, so it stays open for the read-only viewer until you set `TWIN_MOTION_TOKEN`.
  `TWIN_ALLOW_ORIGIN` narrows the twin's CORS from `*`; set it to the viewer's origin whenever
  `POST /control` is enabled and the service is reachable from a browser. Send the relevant bearer token
  over a trusted loopback link or a secure transport, never over the network via plain HTTP. The
  reference nginx Twin path denies writes; a gateway or operator uses a separate internal channel. The
  Twin never sends commands to equipment.
- Bodies are capped (2 MiB for definitions, 256 KiB for frames) and parsed as JSON only.
- Studio keeps the registry **URL** in `localStorage` and its optional write **token** in
  `sessionStorage`. The token dies with the tab, is not copied to new tabs, and is removed from the
  old localStorage entry when an earlier build's configuration is opened.
- That is containment, not protection from XSS: any script running on the Studio origin can read
  `sessionStorage` and use the token. Treat the Studio origin as trusted code only: serve it over
  HTTPS, keep the registry on the same origin or a tightly scoped CORS origin, avoid third-party
  scripts and `unsafe-inline`, and use a least-privilege token that can be rotated. A compromised
  browser, extension, or machine is outside this model. For higher assurance, move publishing behind
  a backend-for-frontend and issue short-lived, per-user credentials; do not put a long-lived registry
  token in any browser storage.
- Placement is deployment configuration, never a document field. Set `TWINKIT_SITE` to a JSON WGS84
  origin (`latitude`, `longitude`, `height`, optional `heading` as a bearing) to place this twin on the
  Earth; `GET /geo` then serves the column-major `sceneToEcef` / `ecefToScene` matrices. Left unset,
  `/geo` answers `{"configured":false}` and the definition is simply not georeferenced. The twin
  refuses to start on an impossible latitude instead of clamping it.
- The Viewer's macro globe draws a self-contained 5° graticule and site marker by default, with no
  third-party map tiles. Optional imagery comes only from Tianditu (National Geomatics Center of
  China): set `VITE_TIANDITU_TOKEN` at Viewer build time after applying for a token at the Tianditu
  open platform, and never commit the token. Do not substitute Google Maps, Bing, Mapbox,
  OpenStreetMap tiles, or other non-qualified map sources.

## Observability

- Both HTTP services accept an inbound `x-request-id` when it matches
  `[A-Za-z0-9._:-]{8,128}` and otherwise generate one; the value is returned on the response. Use it
  to correlate an ingress trace with a service log.
- Twin rejections and failed reloads are emitted as one JSON object per stdout line with `service`,
  `event`, `requestId`, method, path and status. The Registry emits one `request` line per request
  (including reads) with `requestId`, method, path, status and `durationMs`, under
  `service: "twinkit-registry"`. Ship stdout to journald, Loki, or the platform log sink; do not parse
  prose. A working Vector pipeline for the two systemd units, with Loki and a
  local JSONL sink, is in
  [`deploy/logging/vector.toml`](https://github.com/jinliangliu/twinkit/blob/main/deploy/logging/vector.toml);
  its README covers installation, verification, and first queries.
  (The link is absolute because VitePress cannot resolve a path that leaves the
  `docs/` root; a relative one fails the build as a dead link.)
- `GET /health` on the twin includes `assetResolution` (`resolved` / `unresolved` / `served`),
  `metrics` (`requests`, `telemetryAccepted`, `telemetryRejected`, `telemetryStale`, `reloads`,
  `reloadFailures`, `controlRequests`, `controlFailures`), freshness and `geoConfigured`. Registry
  `/health` includes `metrics` (`requests`, `reads`, `writes`, `unauthorized`, `notFound`, `errors`).
- Both services expose `GET /metrics` in Prometheus text format. Like `/health`, it is unauthenticated
  by default because the services bind loopback; protect both paths at the ingress if the process is
  exposed. The values are process-lifetime counters/gauges, not a time series; scrape them on an
  interval and derive rates in Prometheus.
- A reload that cannot read its pinned GLB returns 422 and leaves the active scene by `sceneId`
  unchanged; the structured `reload_failed` line carries the serving label and id.

## Archiving and asset garbage collection

Publishing is append-only, so the registry keeps every version and the library
keeps every GLB any of them mentions. `scripts/gc-assets.mjs` reports what
nothing references; deleting is a separate, explicit step.

```bash
node scripts/gc-assets.mjs --library ./library --registry http://127.0.0.1:8790
# read the report, then:
node scripts/gc-assets.mjs --library ./library --registry http://127.0.0.1:8790 --apply
```

The rules it enforces, and why:

- **Every version counts, not just the active one.** A dormant version is what a
  rollback activates tomorrow; deleting its assets turns a working rollback into
  a 404 discovered at the worst moment.
- **No definitions means no plan.** An unreachable registry, a wrong id or a
  token that silently returns nothing would make every asset look unreferenced.
  The tool refuses to plan instead of offering to empty the library.
- **Only `--apply` deletes**, only inside `--library`, and a file that a kept
  entry still uses is never removed even if another catalog entry pointing at it
  is dropped.
- **A referenced asset that is missing from the catalog is reported as a broken
  library**, not as garbage: exit code 1, with the asset ids named.

It deliberately does **not** prune registry versions. The table is append-only
by design, and a runtime that loaded a version yesterday has to load the same
bytes today; how long to retain dormant versions is an operator decision, not
something a cleanup script should infer.

## A worked example: one box, four pieces

[`deploy/`](https://github.com/jinliangliu/twinkit/tree/main/deploy) holds the configuration this project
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
