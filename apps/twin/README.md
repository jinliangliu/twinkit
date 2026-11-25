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
| `GET /definition` | the running document, with `ETag` / `304` |
| `GET /catalog.json` | asset manifests for the running document, with `glb.uri` rewritten to `assets/*` (relative, so a path-prefixed twin still works) |
| `GET /assets/<file>` | the GLB bytes, resolved from `--library` when it is set |
| `GET /state` | joint value, position, rotation and matrix per node |
| `GET /events` | SSE: `ready` on connect, `state` after every change |
| `POST /telemetry` | `{ type: "telemetry", signal, value, ts }` → `202 { moved }` |
| `POST /reload` | re-read the active version; `422` keeps the running twin |

Environment: `PORT`, `HOST`, `REGISTRY_URL`, `REGISTRY_TOKEN`, `TWIN_ASSEMBLY`, `TWIN_LIBRARY`.

Two behaviours worth knowing:

- **Reload is atomic.** The new definition is built into a fresh `TwinRuntime` and swapped in only
  after it validates, so a bad publish leaves the twin serving what already worked.
- **Frames do not accumulate.** Poses are derived from the authored transforms on every frame, so
  replaying a frame — or receiving them out of order — cannot drift the model.

`POST /telemetry` is a sink. The twin computes poses; it has no path to a PLC and no control route.
