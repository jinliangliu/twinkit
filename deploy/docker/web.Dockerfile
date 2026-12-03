# syntax=docker/dockerfile:1

# Studio, Viewer, the Draco decoder and the asset library, served by nginx.
#
#   docker build -f deploy/docker/web.Dockerfile -t twinkit/web .
#
# Split from the server image on purpose: the frontends need a whole Vite build
# and ship megabytes of static output, while the services need a lockfile and
# two bundles. One image for both would rebuild the frontends every time a
# server flag changed.
#
# Build context is the repository root.

FROM node:22-bookworm-slim AS build

# See server.Dockerfile: pnpm installed explicitly rather than via corepack,
# which fails on signature verification rather than on anything real.
ENV CI=1
RUN npm install -g pnpm@9.15.0

WORKDIR /repo
# See server.Dockerfile: the full tree is copied because the lockfile and the
# shared tsconfig span every workspace member. `.dockerignore` keeps
# node_modules, dist and locally converted assets out of the context.
COPY . .
RUN pnpm install --frozen-lockfile

# Each app builds with `base: './'`, so the same output works under any prefix.
# The studio build also assembles the demo library from `examples/` — the real
# plant library is mounted over it at run time, because assets are data.
RUN pnpm --filter "./packages/*" build \
    && pnpm --filter @twinkit/studio build \
    && pnpm --filter @twinkit/viewer build

FROM nginx:1.27-alpine AS runtime

COPY deploy/docker/web.conf /etc/nginx/conf.d/default.conf
COPY --from=build /repo/apps/studio/dist /usr/share/nginx/html/twinkit
COPY --from=build /repo/apps/viewer/dist /usr/share/nginx/html/twinkit/viewer

EXPOSE 80
