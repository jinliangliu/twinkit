# Reference deployment

This is how TwinKit runs on a single Linux host behind nginx. It is the
configuration described in [the deployment guide](../docs/guide/deployment.md),
checked in so the running system and the repository cannot drift.

There are two ways to run it, with the same URLs and the same loopback ports:

- **Bare metal** — this folder: `/opt/twinkit/node`, systemd units, static files
  from disk under `/opt/twinkit/www`. Described below.
- **Containers** — [`docker/compose.yml`](docker/compose.yml) with the
  Dockerfiles beside it. Same components, same ports, declared runtime.

Both share `nginx/twinkit-api.conf`: the registry, conversion-queue and
read-only-Twin rules live in one included file, so the two modes cannot diverge
in how the API is exposed. Pick one per host; they would collide on 8790/8791.

The live instance built from this folder (replace `<host>` with the address or
domain of your deployment):

| URL | What |
| --- | --- |
| `http://<host>/twinkit/` | Studio — author, snap, publish |
| `http://<host>/twinkit/viewer/` | Viewer — follows the twin over SSE |
| `http://<host>/twinkit/api/registry/` | Registry API; when configured, its token protects reads and writes. Do not send credentials over public HTTP. |
| `http://<host>/twinkit/api/twin/` | Reference nginx ingress for Twin reads: `/definition`, `/state`, `/events` and assets |
| `/twinkit/api/convert/` | Optional CAD conversion queue; requires a separate Node service on `127.0.0.1:8793` with the repo and `step2glb` installed |

## Isolation first

The host already runs a catch-all site on port 80 with its own Basic Auth, a
MySQL, two Postgres instances, RabbitMQ, Redis and several Python services.
Nothing here edits or restarts any of them:

- **A `server_name` of its own.** The nginx block matches the deployment address
  only, so `/twinkit/` is served by this block while every other host keeps its
  `default_server` behaviour. Verified on the live host: its own address → 200,
  `Host: example.com` → the platform's 401.
- **Its own database container.** `twinkit-postgres` on `127.0.0.1:5434` with its
  own volume; the existing Postgres on 5432/5433 belongs to other projects.
- **Its own ports.** Registry `8790`, twin `8791`, both bound to loopback and
  reachable only through nginx.
- **Its own Node.** `/opt/twinkit/node` (official tarball) rather than a global
  package, so a host-wide upgrade cannot break these units.

## Layout on the host

```text
/opt/twinkit/
├── node/                  # Node 22, unpacked (node, npm, npx)
├── bin/
│   ├── registry.mjs       # esbuild bundle, pg left external
│   ├── twin.mjs           # esbuild bundle, no external deps
│   └── smoke.mjs          # registry:smoke, bundled for this host
├── sql/schema.sql         # applied by --migrate on every start (idempotent)
├── seed/Assembly_Definition.json
├── library/               # catalog.json + glb/*.glb served by the twin
├── www/twinkit/           # studio dist (built with base './')
│   └── viewer/            # viewer dist
├── package.json           # the only runtime dependency: pg
├── twinkit.env            # 0600: DATABASE_URL + REGISTRY_TOKEN
└── deploy/                # this folder, copied up
```

## Build and upload

```bash
# 1. build the packages and both frontends (relative base, so a path prefix works)
pnpm --filter "./packages/*" build
pnpm --filter @twinkit/studio build
pnpm --filter @twinkit/viewer build

# 2. bundle the server apps: one file each, no node_modules to ship
pnpm dlx esbuild@0.21.5 apps/registry/dist/main.js --bundle --platform=node \
  --format=esm --target=node22 --external:pg --outfile=dist/registry.mjs
pnpm dlx esbuild@0.21.5 apps/twin/dist/main.js --bundle --platform=node \
  --format=esm --target=node22 --outfile=dist/twin.mjs
pnpm dlx esbuild@0.21.5 packages/registry/scripts/smoke.mjs --bundle --platform=node \
  --format=esm --target=node22 --external:pg --outfile=dist/smoke.mjs

# 3. copy the same tree the units expect, then run the installer
scp -r dist/registry.mjs dist/twin.mjs dist/smoke.mjs root@host:/opt/twinkit/bin/
scp -r apps/studio/dist root@host:/opt/twinkit/www/twinkit/
scp -r apps/viewer/dist root@host:/opt/twinkit/www/twinkit/viewer/
scp -r deploy root@host:/opt/twinkit/
ssh root@host 'bash /opt/twinkit/deploy/install.sh'
```

`install.sh` is idempotent. It generates the two secrets only once, creates the
database container only once, applies the schema, installs both units, reloads
nginx and prints the health of each service. Re-running it after an upload is
how you deploy a new build.

## Logs

Both units write one JSON object per line to stdout, which systemd captures in
the journal. They also expose `GET /metrics` in Prometheus text format on their
loopback ports; nginx should not publish `/metrics` or `/health` on a shared
ingress unless that surface is explicitly protected. `logging/vector.toml` is a working Vector example that reads both
units, parses the JSON into fields, and writes Loki plus a local
`/var/log/twinkit/combined.jsonl` sink. See [`logging/README.md`](logging/README.md)
for installation, verification, and LogQL queries. The services do not need to
know where the sink is; changing collectors does not require restarting them.

## Secrets

`/opt/twinkit/twinkit.env`, mode `0600`, generated on the host:

```text
DATABASE_URL=postgres://twinkit:<32 hex>@127.0.0.1:5434/twinkit
REGISTRY_TOKEN=<32 hex>
```

`REGISTRY_TOKEN` protects registry reads and writes. Studio stores the registry
URL in `localStorage` and the token in `sessionStorage`: the token dies with the
tab and is not copied to new tabs. That is containment, not protection from XSS
on the Studio origin; use the SSH tunnel or a TLS ingress for Studio operations
that send this token, and treat the Studio origin as trusted code only. To
rotate the token, edit the file and restart both units (Twin also reads it to
fetch definitions).

Twin starts with its write routes disabled. To enable internal writes, add
`TWIN_TELEMETRY_TOKEN` and `TWIN_TELEMETRY_SIGNALS` (comma-separated exact point
names), and/or `TWIN_RELOAD_TOKEN`, then restart Twin.

`POST /control` is a third, separately disabled route: a forwarding path that
validates intent and a node allow-list, then hands the intent to a business
backend with a server-side credential (`TWIN_CONTROL_BACKEND_URL` +
`TWIN_CONTROL_TOKEN`, optionally narrowed by `TWIN_CONTROL_NODES`). The browser
never receives that token, and the public nginx ingress above is GET-only, so
`/control` is unreachable from the reference site even when enabled. Enable it
only when a gateway is the sole caller. Generate each token
independently (e.g. `openssl rand -hex 32`); do not reuse the registry token.
The installer leaves these variables unset. The reference nginx path, including
its SSH-tunneled site, is read-only for Twin. Authorized gateways and operators
send the matching bearer token directly to Twin's loopback port `8791`, via a
separate SSH forward, or via an explicitly configured internal TLS ingress.
Never put any of these Twin tokens in Studio or Viewer. Set `TWIN_TELEMETRY_STALE_AFTER_MS`
(default `5000`) in the same environment file if the point's reporting interval
and jitter need a different window. The Viewer keeps the last pose when data
becomes stale; a connected stream is not proof of recent data. Send strictly increasing producer
`ts` values (integer epoch milliseconds) per point. Discard `409 telemetry_not_newer` rather than
retrying it with a rewritten timestamp. Twin remembers the last accepted timestamp in memory across
scene reloads, not across process restarts.

The state stream carries the whole assembly at 30 Hz, so on a long joint list the constraint is
bandwidth: `twinkit_twin_sse_bytes_total` on `/metrics` is the egress actually written to each stream.
A frame is a snapshot, so a viewer whose socket is full is skipped instead of queued and gets the
newest frame on `drain`; `twinkit_twin_sse_frames_skipped_total` counts the replaced frames and makes
a merely slow viewer visible. If the byte number is a problem on your network, set
`TWIN_STATE_PRECISION` to the decimal places to keep (unset = full precision); six is micrometre
precision and cuts about a quarter of the traffic. It rounds only what leaves the process — `/state`
stays full precision — so enable it per deployment after reading the counter, not by default.

### Placing the twin on the Earth (optional)

Set `TWINKIT_SITE` to a JSON WGS84 origin when the plant has been surveyed:

```text
TWINKIT_SITE={"latitude":31.2304,"longitude":121.4737,"height":4,"heading":0}
```

`heading` is a bearing — the direction the scene's `-Z` axis faces, clockwise
from true north — and defaults to `0` (north). The twin validates the origin at
startup and refuses to start on a latitude of 91 rather than clamping it. The
placement is deployment configuration, not a document field: the same published
version can serve several surveyed sites, and definitions stay location-free.
`GET /geo` returns the origin plus the column-major `sceneToEcef` and
`ecefToScene` matrices; without `TWINKIT_SITE` it answers `{"configured":false}`
and `/health` reports `geoConfigured: false`. No CesiumJS layer ships yet: the
contract is ready, the macro view is not.

## Testing from a workstation without a GPU

The server renders nothing, so the browser has to run somewhere else. The nginx
block listens on `127.0.0.1:8088` as well as `:80`; that second listener is the
only server on its port, so any `Host` header matches it, which is exactly what
an SSH tunnel needs — the app keeps deriving same-origin API paths and they
resolve through the same connection.

```bash
ssh -N -L 8088:127.0.0.1:8088 root@<host>
# then open http://127.0.0.1:8088/twinkit/
```

No CORS, no config, no rebuilt bundle: the tunnel forwards page, JS, REST and
SSE together. `127.0.0.1:8088` is not reachable from the network — port 8088 is
bound to loopback on the server, so the tunnel is the only way in.

The tunnel is also the only way to exercise **WebGPU** against this deployment.
Browsers gate `navigator.gpu` on a secure context: `http://127.0.0.1:8088` is
one, the bare public IP over plain HTTP is not, so the public URL runs the
WebGL2 fallback. Both frontends show which backend they got — Studio in the
status bar, the viewer in the header. Give the site a hostname and TLS to get
WebGPU on the public URL.

This is also why the frontends derive their API URL from the page's own location
rather than from a hostname check: on `127.0.0.1` a "is this localhost?" test
would wrongly assume the Vite dev server and point at a port that does not
exist. Only `import.meta.env.DEV` means dev; everything else is same-origin.

## Two things nginx must get right

**Data files must 404.** A hash-routed SPA answers unknown paths with
`index.html`, which is right for `/twinkit/#/assembly` and wrong for
`/twinkit/library/glb/missing.glb`: the browser gets a 200 and a body of HTML, and
the console says `Unexpected token '<'` instead of naming the file. The site
therefore has a regex location for `library|draco|assets` that ends in `=404`.

**A reload that does not land looks healthy.** Every health endpoint keeps
answering from the old config, so `install.sh` probes a path whose behaviour only
the new config produces (a missing asset must answer 404) and fails loudly
otherwise. It caught a genuinely stale reload during this deployment.

## The Draco decoder is ours

`@loaders.gl/gltf` pulls the Draco decoder from `gstatic` and its worker from
`unpkg` by default. That works on the open internet and fails silently on a plant
network — the exact environment a twin is for. `scripts/copy-draco-decoder.js`
copies both files into each app's `public/draco/` at build time, and the apps hand
them to the loader through `modules.draco3d`. `/twinkit/draco/*` is served by the
same nginx block, so a browser needs nothing but this host.

## Operating it

```bash
systemctl status twinkit-registry twinkit-twin
journalctl -u twinkit-twin -f
curl -s http://127.0.0.1:8790/health     # store + ok
curl -s http://127.0.0.1:8791/health     # version, nodes, frames

# backup: definitions are the only thing that cannot be regenerated
docker exec twinkit-postgres pg_dump -U twinkit twinkit > twinkit-$(date +%F).sql

# prove the Postgres adapter against the real server
set -a; . /opt/twinkit/twinkit.env; set +a
/opt/twinkit/node/bin/node /opt/twinkit/bin/smoke.mjs
```

To roll back, activate an older version in the registry, then use authenticated
`POST /reload` on the internal Twin listener. If reload is disabled, restart Twin.
Viewer follows the resulting `sceneId` and switches automatically after the assets load.

## What this deployment does not do

- **No TLS and no domain.** It is plain HTTP on a bare IP. Edge's HTTPS-First
  refuses such navigations with `ERR_BLOCKED_BY_CLIENT` until the user chooses
  to continue; a domain plus a certificate is the fix, not a flag.
- **No telemetry source.** The twin ingests `POST /telemetry`; a gateway or a
  PLC connector is a separate process.
- **No multi-tenancy.** One registry, one twin, one assembly — the token
  authenticates a writer, it does not partition data.
- **No automatic pruning.** Versions are immutable by design; the table grows
  until someone archives it. Assets are a separate question and do have a tool:
  `pnpm gc:assets --library … --registry …` reports GLBs that no version
  references (dry run; `--apply` deletes). It does not touch registry rows.
