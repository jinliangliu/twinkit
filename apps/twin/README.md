# TwinKit twin service

One assembly version, telemetry in, derived pose out. It renders nothing.

```bash
pnpm build

pnpm twin -- --registry http://127.0.0.1:8790 --library apps/studio/public/library/catalog.json
pnpm twin -- --definition examples/valve-assembly/Assembly_Definition.json   # offline
```

| Route | Purpose |
| --- | --- |
| `GET /health` | assembly, version, nodes, assets, unresolved assets, frames, last frame |
| `GET /scene` | one snapshot: `{ sceneId, definition, catalog, state }` |
| `GET /definition` | the running document and `sceneId`, with `ETag` / `304` |
| `GET /catalog.json` | referenced manifests, with `glb.uri` rewritten to relative `assets/<sha256>.glb` |
| `GET /assets/{sha256}.glb` | verified, pinned GLB bytes for the active scene; `404` if no longer active |
| `GET /state` | `sceneId` and joint value, position, rotation and matrix per node |
| `GET /events` | SSE: `ready` on connect, `state` after every change |
| `POST /telemetry` | `{ type: "telemetry", signal, value, ts }` → `202 { moved }`; `409` if `ts` is not newer for that point |
| `POST /reload` | re-read the active version; `422` keeps the running twin |
| `POST /present` | forward a presentation-only `view.focus` intent to `/events` subscribers; requires `TWIN_PRESENT_TOKEN` |
| `POST /motion` | drive the published action clip: `{ action: "play" \| "pause" \| "rewind" \| "seek", time? }`; `404` when the document has no clip. Only moves this twin's own playhead, so the read-only viewer can call it. `TWIN_MOTION_TOKEN` makes it credentialed. |
| `POST /control` | forward `{ type: "control.request", nodeId, command, value, nonce }` to the configured business backend; returns its receipt |
| `GET /health`, `GET /metrics` | unauthenticated by design, so a stock liveness probe and a stock Prometheus scrape work; counters and status only |

Environment: `PORT`, `HOST`, `REGISTRY_URL`, `REGISTRY_TOKEN`, `TWIN_ASSEMBLY`, `TWIN_LIBRARY`, `TWIN_CONTROL_BACKEND_URL`, `TWIN_CONTROL_TOKEN`, `TWIN_CONTROL_NODES`, `TWIN_ALLOW_ORIGIN`.

Write routes are disabled by default. To enable telemetry, set `TWIN_TELEMETRY_TOKEN`
and `TWIN_TELEMETRY_SIGNALS` (comma-separated exact point names) together. To enable
reload, set `TWIN_RELOAD_TOKEN`; presentation intents need `TWIN_PRESENT_TOKEN`. Generate
distinct secrets (e.g. `openssl rand -hex 32`); none may reuse `REGISTRY_TOKEN`. Send the
matching `Authorization: Bearer …` header from the gateway or operator client. `401` means
the credential is missing or invalid; `403` means the route is disabled or the point is not
allowed. `POST /motion` is the exception: it is open unless `TWIN_MOTION_TOKEN` is set,
because the read-only viewer has to drive the clip on a credential-less demo twin.
`TWIN_ALLOW_ORIGIN` narrows CORS from its `*` default; set it to the viewer's origin when
`POST /control` is enabled on a host reachable from a browser. Read routes are unchanged.
Do not send secrets over plain HTTP on the network; the reference nginx Twin ingress is read-only.

`telemetryStatus` is included in `/health` and in all pose snapshots. It is `idle` until a sample
is applied to a bound point, `fresh` after that, and `stale` after `TWIN_TELEMETRY_STALE_AFTER_MS`
(default `5000`, positive integer milliseconds). Twin measures elapsed time on its own monotonic
clock and publishes the stale transition via SSE without changing the pose. Neither SSE heartbeats
nor accepted but unbound frames refresh this status. `frames` and `lastFrameAt` still describe all
accepted frames. An identical reload retains freshness; a new scene starts idle. The status is
scene-level, not per-point.

For HTTP ingest, send the original observation `ts` as a non-negative safe integer in epoch
milliseconds. Twin accepts only strictly increasing timestamps for each authorized point, including
points that are currently unbound. A late, duplicate or conflicting same-timestamp sample returns
`409 telemetry_not_newer`, without changing pose, counters or freshness or sending an SSE update.
An invalid numeric timestamp returns `400 invalid_timestamp`. Keep one authoritative producer per
point, and discard a `409 telemetry_not_newer` rather than retrying with a rewritten timestamp.
Twin does not compare `ts` to wall time; a producer clock that jumps forward or back can block
later samples until its timestamps exceed the last accepted one. The per-point record lasts across
scene reloads and rollbacks, but is not persisted across Twin process restarts.

Scene behaviours worth knowing:

- **Reload is atomic.** With `--library`, Twin rereads the catalog and checks the referenced GLBs
  (resolved within the library, byte length, GLB 2 header and declared SHA-256) before activating
  the new scene. The active bytes are held in memory, with a 128 MiB GLB budget per snapshot;
  allow room for both the active and candidate snapshots during reload. Unreferenced GLBs are not loaded.
  Failure leaves the old scene and pose untouched. An identical scene preserves the current pose, and
  a concurrent reload returns `409`. Without a library, Twin can still compute poses but serves no GLBs.
- **Scene identity is not a stored release.** `sceneId` binds the definition and referenced manifests,
  including the GLB digests. Registry versions do not yet persist those asset digests; retain the old
  catalog and GLBs for a byte-identical rollback after replacing assets.
- **Frames do not accumulate.** Each accepted sample derives its pose from the authored transforms,
  not by adding motion to the previous pose.

`POST /telemetry` is a sink. The twin computes poses and never talks to a PLC. `POST /control` is a
forwarding route, not an actuator: it validates the intent and the node allow-list, then passes the
intent to a business backend through a server-side credential. The browser never sees that token.
Set `TWIN_CONTROL_BACKEND_URL` and `TWIN_CONTROL_TOKEN` together to enable it; `TWIN_CONTROL_NODES`
optionally narrows the allow-list. `scripts/mock-control-backend.js` is a demo backend that returns an
explicit receipt and publishes an accepted value back as telemetry.
