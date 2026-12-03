# Containerized deployment

The same four components as the bare-metal deployment in `deploy/`, with the
same loopback ports, so the host nginx ingress is the only thing that has to
know which mode is running.

| Service | Port (loopback) | Built from | Public path |
| --- | --- | --- | --- |
| `postgres` | 5432 (dev) / 5434 (host) | `postgres:16-alpine` | — |
| `registry` | 8790 | `server.Dockerfile` | `/twinkit/api/registry/` |
| `twin` | 8791 | `server.Dockerfile` (same image) | `/twinkit/api/twin/` |
| `web` | 8792 | `web.Dockerfile` | `/twinkit/` |

**One server image, two roles.** Registry and Twin differ by flags, not by
dependencies: both need Node and `pg`. Building them once means one lockfile
resolution and one place for the runtime hardening to be right.

**Two images, not one.** The frontends need a full Vite build and ship megabytes
of static output; the services need two bundles. Sharing an image would rebuild
Studio every time a server flag changed.

## Why containers here

Not for density. The value is that the runtime is *declared*: Node version,
`pg` version, bundle contents, filesystem write access, and privileges are all
in a file instead of in a hand-run `npm install` on a host at a moment nobody
recorded. The bare-metal path in `deploy/install.sh` still works; this one is
reproducible from a clone.

## Start it

```bash
cd deploy/docker
cp env.example .env && chmod 600 .env   # set REGISTRY_TOKEN and POSTGRES_PASSWORD

# The library is data, mounted — not baked into the image. Build it once from
# the repository root (the default mount is ../../library).
cd ../.. && node scripts/build-studio-library.js --out ./library && cd deploy/docker

docker compose up -d --build --wait
curl -fsS http://127.0.0.1:8790/health   # registry
curl -fsS http://127.0.0.1:8791/health   # twin
curl -fsS http://127.0.0.1:8792/healthz  # web
```

Requires Compose 2.24 or newer (the optional `env_file` entry). Everything is
published on `127.0.0.1`; nothing listens on a public interface.

This file is `compose.yml`, not `docker-compose.yml`: the latter name is taken
by the development database at the repository root, and two files that both
answer to `docker compose up` is how someone starts the wrong one.

## On the shared host

The host already runs a catch-all site, MySQL, two Postgres instances and
RabbitMQ. Two settings keep this stack out of their way:

```text
TWINKIT_PG_PORT=5434          # 5432/5433 belong to other projects
TWINKIT_PG_VOLUME=twinkit-pgdata   # the volume the bare-metal install used
```

Then point the installer at the container variant of the site file:

```bash
TWINKIT_SITE_FILE=/opt/twinkit/deploy/nginx/twinkit-docker.conf \
  bash /opt/twinkit/deploy/install.sh
```

That installs `/etc/nginx/snippets/twinkit-api.conf` and a site that proxies
`/twinkit/` to `127.0.0.1:8792`. The API locations are byte-identical to the
bare-metal ones because both site files `include` the same snippet — the two
modes cannot drift apart in how the registry, the conversion queue or the
read-only Twin are exposed.

## Migrating from bare metal

The database volume name and the Postgres port are the safety interlock: if
`twinkit-postgres` is still running, `up` fails on the port instead of two
processes sharing a data directory.

```bash
systemctl disable --now twinkit-registry twinkit-twin   # stop the units first
docker stop twinkit-postgres                            # free 5434 and the volume
docker compose up -d --wait                             # same volume, same data
```

The registry applies its schema on every start (`CREATE TABLE IF NOT EXISTS`),
so a container against the existing volume comes up serving the versions that
are already in it. `--seed` only acts on an empty database, so it is a no-op
here.

Rolling back is the same sequence in reverse: `docker compose down`, then
`systemctl enable --now twinkit-registry twinkit-twin` and reinstall
`deploy/nginx/twinkit.conf`.

Verify the ingress after either switch, using the probe the installer already
runs — a reload that does not land still answers on every health endpoint:

```bash
curl -s -o /dev/null -w '%{http_code}\n' \
  http://127.0.0.1:8088/twinkit/library/glb/__missing__.glb   # expect 404
curl -s -o /dev/null -w '%{http_code}\n' -X POST \
  http://127.0.0.1:8088/twinkit/api/twin/health               # expect 403
```

## Secrets

`REGISTRY_TOKEN` and `POSTGRES_PASSWORD` come from `deploy/docker/.env`, which is
in both `.gitignore` and `.dockerignore` — it cannot be committed or baked into
an image by accident. Twin's optional write tokens (`TWIN_TELEMETRY_TOKEN`,
`TWIN_TELEMETRY_SIGNALS`, `TWIN_RELOAD_TOKEN`) are read from the same file and
stay unset by default, which keeps every write route disabled. See the parent
[`deploy/README.md`](../README.md) for what those tokens do.

## Verification, and its limits

`deploy/docker` was written without a Docker daemon on the authoring machine, so
the images are not claimed to work from having been seen to work here. The CI
job `images` builds both and then **runs the stack**, asserting:

- registry, twin and web health endpoints answer;
- `/twinkit/` and `/twinkit/viewer/` serve the SPA shell;
- the mounted library is served (`catalog.json` parses and is not empty) —
  a wrong mount passes every health check and fails only here;
- a missing GLB is `404`, not the SPA shell with a `200`.

If you change a Dockerfile, a compose service or `web.conf`, that job is the
test. It does not push images: publishing is a deployment decision.

## What this does not do

- **No image registry.** `docker compose up --build` builds locally. Publishing
  to a registry with a signature and a digest pin is a separate step, and one
  worth doing before you run this on more than one host.
- **No TLS and no domain.** Same limitation as the bare-metal deployment: the
  host ingress is plain HTTP on a bare IP.
- **No conversion queue.** `/twinkit/api/convert/` still expects a separate
  process with the repo and `step2glb`; it is not containerized here.
- **No automatic pruning.** Registry versions are immutable and the table grows
  until someone archives it. Unreferenced GLBs in the mounted library do have a
  tool: `pnpm gc:assets --library … --registry http://127.0.0.1:8790` reports
  them, and `--apply` deletes. It reports by default and never touches registry
  rows.
