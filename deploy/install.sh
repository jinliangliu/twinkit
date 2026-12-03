#!/usr/bin/env bash
# Install TwinKit on a shared host without touching anything already running.
#
#   bash /opt/twinkit/install.sh
#
# Idempotent: every step checks before it acts, so re-running after an upload
# restarts the services instead of re-creating the database.
set -euo pipefail

cd /opt/twinkit

# Paths are resolved from this script, not from a hardcoded flat layout: the
# repository keeps units under systemd/ and the site under nginx/, and a copy
# that guessed wrong would silently install an older file.
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

say() { printf '\n== %s\n' "$1"; }

# --- 1. secrets -------------------------------------------------------------
# Generated on the host, never in the repo. The Twin write routes stay disabled
# until the operator explicitly supplies separate credentials.
if [ ! -f twinkit.env ]; then
  say "generating secrets"
  DB_PASS=$(openssl rand -hex 16)
  REG_TOKEN=$(openssl rand -hex 16)
  cat > twinkit.env <<EOF
DATABASE_URL=postgres://twinkit:${DB_PASS}@127.0.0.1:5434/twinkit
REGISTRY_TOKEN=${REG_TOKEN}
EOF
  chmod 600 twinkit.env
else
  say "keeping existing twinkit.env"
fi

DB_PASS=$(sed -n 's|.*//twinkit:\([^@]*\)@.*|\1|p' twinkit.env | head -1)

# --- 2. dedicated database --------------------------------------------------
# A container of its own on 5434: the host already runs two Postgres instances
# for other projects, and a shared database is how one deployment corrupts
# another.
if docker ps -a --format '{{.Names}}' | grep -qx twinkit-postgres; then
  say "twinkit-postgres already exists"
  docker start twinkit-postgres >/dev/null
else
  say "creating twinkit-postgres"
  docker run -d --name twinkit-postgres \
    --restart unless-stopped \
    -e POSTGRES_USER=twinkit \
    -e POSTGRES_PASSWORD="$DB_PASS" \
    -e POSTGRES_DB=twinkit \
    -p 127.0.0.1:5434:5432 \
    -v twinkit-pgdata:/var/lib/postgresql/data \
    postgres:16-alpine >/dev/null
fi

say "waiting for postgres"
for i in $(seq 1 40); do
  if docker exec twinkit-postgres pg_isready -U twinkit -d twinkit >/dev/null 2>&1; then
    echo "ready after ${i}s"
    break
  fi
  sleep 1
  if [ "$i" = 40 ]; then echo "postgres did not become ready" >&2; exit 1; fi
done

# --- 3. the one runtime dependency -----------------------------------------
if [ -d node_modules/pg ]; then
  say "pg already installed"
else
  say "installing pg"
  cat > package.json <<'EOF'
{
  "name": "twinkit-deploy",
  "private": true,
  "type": "module",
  "dependencies": {
    "pg": "^8.13.1"
  }
}
EOF
  npm install --omit=dev --no-audit --no-fund \
    --registry=https://registry.npmmirror.com 2>&1 | tail -3
fi

# --- 4. services ------------------------------------------------------------
say "installing systemd units"
install -m 644 "$HERE/systemd/twinkit-registry.service" /etc/systemd/system/
install -m 644 "$HERE/systemd/twinkit-twin.service" /etc/systemd/system/
systemctl daemon-reload
systemctl enable twinkit-registry.service >/dev/null 2>&1 || true
systemctl enable twinkit-twin.service >/dev/null 2>&1 || true
systemctl restart twinkit-registry.service

say "waiting for the registry"
for i in $(seq 1 30); do
  if curl -fsS http://127.0.0.1:8790/health >/dev/null 2>&1; then echo "registry up"; break; fi
  sleep 1
  if [ "$i" = 30 ]; then
    echo "registry did not start:" >&2
    journalctl -u twinkit-registry -n 20 --no-pager >&2
    exit 1
  fi
done

systemctl restart twinkit-twin.service
sleep 2

# --- 5. gateway -------------------------------------------------------------
say "installing nginx site"
# The API rules are one file included by both site variants. Installing it first
# means `nginx -t` cannot pass on a site whose include is missing.
install -d -m 755 /etc/nginx/snippets
install -m 644 "$HERE/nginx/twinkit-api.conf" /etc/nginx/snippets/twinkit-api.conf
# Static files come from disk here. On a host that runs the compose stack
# instead, point TWINKIT_SITE_FILE at the variant that proxies to the web
# container — the API half is identical either way.
SITE_FILE="${TWINKIT_SITE_FILE:-$HERE/nginx/twinkit.conf}"
install -m 644 "$SITE_FILE" /etc/nginx/sites-available/twinkit
ln -sfn /etc/nginx/sites-available/twinkit /etc/nginx/sites-enabled/twinkit
nginx -t
systemctl reload nginx

# A reload that does not land leaves the old config serving happily: every
# health endpoint still answers, so the only way to notice is to probe
# something the new config changes. A missing asset must be a 404, not the SPA
# shell — before this rule existed it was a 200 with HTML.
LOOPBACK_PORT=8088
probe=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${LOOPBACK_PORT}/twinkit/library/glb/__missing__.glb" || true)
if [ "$probe" != "404" ]; then
  echo "nginx is not serving the config in this file (missing asset answered $probe, expected 404)" >&2
  exit 1
fi
echo "nginx picked up the config (missing asset -> 404)"

# Probe a method that the Twin application does not handle on /health. This
# distinguishes a proxy-level denial from the Twin's own write protection.
probe=$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:${LOOPBACK_PORT}/twinkit/api/twin/health" || true)
if [ "$probe" != "403" ]; then
  echo "nginx Twin ingress is not read-only (POST /health answered $probe, expected 403)" >&2
  exit 1
fi

say "status"
systemctl is-active twinkit-registry twinkit-twin
curl -fsS http://127.0.0.1:8790/health; echo
curl -fsS http://127.0.0.1:8791/health; echo
