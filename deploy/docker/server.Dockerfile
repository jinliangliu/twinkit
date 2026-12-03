# syntax=docker/dockerfile:1

# Registry and Twin share one image: same Node runtime, same single runtime
# dependency (`pg`), different flags. One image means one lockfile resolution
# and one place for the runtime hardening to be right; the two roles are chosen
# by the compose `command`, exactly as systemd chose them by ExecStart.
#
#   docker build -f deploy/docker/server.Dockerfile -t twinkit/server .
#
# Build context is the repository root.

FROM node:22-bookworm-slim AS build

# CI=1 stops pnpm from prompting. pnpm is installed explicitly rather than
# through `corepack enable`: corepack verifies package signatures against a key
# set bundled with Node, and a mismatch fails the build with an error that
# looks like a network problem. The version is the one in `packageManager`.
ENV CI=1
RUN npm install -g pnpm@9.15.0

WORKDIR /repo
# The whole tree, filtered by .dockerignore at the repository root. A curated
# subset looks faster and is a trap: the lockfile resolves every workspace
# member (including `examples/*` and `docs`), and every package's tsconfig
# extends the root `tsconfig.base.json`. One missing file turns into a build
# that fails three steps later for no visible reason.
COPY . .
RUN pnpm install --frozen-lockfile

# TypeScript output first: esbuild bundles the compiled entry points.
RUN pnpm --filter "./packages/*" build \
    && pnpm --filter @twinkit/registry-app build \
    && pnpm --filter @twinkit/twin-app build

# One file per service, `pg` left external. Bundling pg is not worth it: it has
# optional native paths and its own dynamic requires, and the runtime stage
# installs it as the only dependency anyway. esbuild is pinned rather than
# `latest` so an image built today and one built next month differ only by the
# lockfile.
RUN mkdir -p /out \
    && pnpm dlx esbuild@0.21.5 apps/registry/dist/main.js \
        --bundle --platform=node --format=esm --target=node22 \
        --external:pg --outfile=/out/registry.mjs \
    && pnpm dlx esbuild@0.21.5 apps/twin/dist/main.js \
        --bundle --platform=node --format=esm --target=node22 \
        --outfile=/out/twin.mjs \
    && pnpm dlx esbuild@0.21.5 packages/registry/scripts/smoke.mjs \
        --bundle --platform=node --format=esm --target=node22 \
        --external:pg --outfile=/out/smoke.mjs

# Resolved here, not in the runtime stage, so the image never needs a package
# manager at start-up and the dependency tree is identical to the one tested.
# The version is read from the workspace instead of pinned a second time here.
# A container that installs a different pg than the test suite resolved is
# running a version nobody tested — that is exactly how this image shipped pg
# 8.13.1 (which exposes no named ESM exports) while the repository ran 8.23.
RUN mkdir -p /runtime \
    && cd /runtime \
    && npm init -y >/dev/null \
    && PG_VERSION=$(node -p "require('/repo/packages/registry/node_modules/pg/package.json').version") \
    && echo "runtime pg $PG_VERSION" \
    && npm install "pg@$PG_VERSION" --omit=dev --no-audit --no-fund

FROM node:22-bookworm-slim AS runtime

ENV NODE_ENV=production
WORKDIR /app

COPY --from=build /runtime/package.json ./package.json
COPY --from=build /runtime/node_modules ./node_modules
COPY --from=build /out/registry.mjs /out/twin.mjs /out/smoke.mjs ./
# `--schema` is passed explicitly by compose: the bundle's default path is
# relative to `apps/registry/dist`, which does not exist in this image.
COPY --from=build /repo/packages/registry/sql/schema.sql ./sql/schema.sql
# Seeds only ever act on an empty database, so shipping the example is safe.
# Operators point `--seed` at their own definition instead.
COPY --from=build /repo/examples/valve-assembly/Assembly_Definition.json ./seed/Assembly_Definition.json

# Neither service writes to disk: they log to stdout and keep state in memory or
# Postgres. Running as the unprivileged `node` user with a read-only filesystem
# (set in compose) is therefore not a restriction the services can trip over.
USER node

EXPOSE 8790 8791
ENTRYPOINT ["node"]
CMD ["--version"]
