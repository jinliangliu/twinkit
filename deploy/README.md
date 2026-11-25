# Reference deployment

This is how TwinKit runs on a single Linux host behind nginx. It is the
configuration described in [the deployment guide](../docs/guide/deployment.md),
checked in so the running system and the repository cannot drift.

The live instance built from this folder:

| URL | What |
| --- | --- |
| `http://101.91.202.217/twinkit/` | Studio — author, snap, publish |
| `http://101.91.202.217/twinkit/viewer/` | Viewer — follows the twin over SSE |
| `http://101.91.202.217/twinkit/api/registry/` | Registry API (writes need a bearer token) |
| `http://101.91.202.217/twinkit/api/twin/` | Twin API: `/definition`, `/state`, `/events`, `/telemetry` |

## Isolation first

The host already runs a catch-all site on port 80 with its own Basic Auth, a
MySQL, two Postgres instances, RabbitMQ, Redis and several Python services.
Nothing here edits or restarts any of them:

- **A `server_name` of its own.** The nginx block matches the bare IP only, so
  `/twinkit/` is served by this block while every other host keeps its
  `default_server` behaviour. Verified: `Host: 101.91.202.217` → 200,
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
pnpm dlx esbuild apps/registry/dist/main.js --bundle --platform=node \
  --format=esm --target=node22 --external:pg --outfile=dist/registry.mjs
pnpm dlx esbuild apps/twin/dist/main.js --bundle --platform=node \
  --format=esm --target=node22 --outfile=dist/twin.mjs
pnpm dlx esbuild packages/registry/scripts/smoke.mjs --bundle --platform=node \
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

## Secrets

`/opt/twinkit/twinkit.env`, mode `0600`, generated on the host:

```text
DATABASE_URL=postgres://twinkit:<32 hex>@127.0.0.1:5434/twinkit
REGISTRY_TOKEN=<32 hex>
```

`REGISTRY_TOKEN` is the only write credential. Publishing from Studio means
pasting it into the Registry panel once; it is stored in that browser's
`localStorage`, never in a document. Reading versions does not need it, but the
registry's list endpoint does — the panel holds the token for both.

Rotate it by editing the file and restarting both units (`twin` reads the same
variable to fetch definitions).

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

Rolling back a twin means activating an older version in the registry and
`POST /reload` — the process re-reads the pointer, so nothing needs restarting.

## What this deployment does not do

- **No TLS and no domain.** It is plain HTTP on a bare IP. Edge's HTTPS-First
  refuses such navigations with `ERR_BLOCKED_BY_CLIENT` until the user chooses
  to continue; a domain plus a certificate is the fix, not a flag.
- **No telemetry source.** The twin ingests `POST /telemetry`; a gateway or a
  PLC connector is a separate process.
- **No multi-tenancy.** One registry, one twin, one assembly — the token
  authenticates a writer, it does not partition data.
- **No pruning.** Versions are immutable by design; the table grows until
  someone archives it.
