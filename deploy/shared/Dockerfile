# syntax=docker/dockerfile:1
# App image `mpdash-app` of the shared-host variant: worker, api, mcp, bot (TypeScript run by Node
# directly, no build step) and the web app (Next.js standalone). One image, five services
# (deploy/shared/compose.yml picks the command). Built OFF the production host by
# deploy/shared/build-images.sh (context = repository root).
#
# Base: the same pinned node:26-alpine as deploy/scripts/gen-secrets.sh (multi-arch index
# digest read 2026-11-27; engines need Node >= 22.18 for type stripping).
ARG NODE_IMAGE=node:26-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5

FROM ${NODE_IMAGE} AS build
WORKDIR /src
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
COPY packages/queries/package.json packages/queries/
COPY apps/api/package.json apps/api/
COPY apps/mcp/package.json apps/mcp/
COPY apps/bot/package.json apps/bot/
COPY apps/web/package.json apps/web/
RUN npm ci --no-audit --no-fund
COPY apps/worker/package.json apps/worker/package-lock.json apps/worker/
RUN npm ci --prefix apps/worker --omit=dev --no-audit --no-fund
COPY brand.json ./
COPY packages packages
COPY apps apps
COPY db db
RUN npm run build --workspace @mpdash/web \
 && npm prune --omit=dev --no-audit --no-fund \
 && find apps -type d \( -name test -o -name e2e -o -name eval \) -prune -exec rm -rf {} +

FROM ${NODE_IMAGE}
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
COPY --from=build /src/package.json /src/package-lock.json /src/brand.json ./
COPY --from=build /src/node_modules node_modules
COPY --from=build /src/packages packages
COPY --from=build /src/db db
COPY --from=build /src/apps/worker/package.json apps/worker/
COPY --from=build /src/apps/worker/node_modules apps/worker/node_modules
COPY --from=build /src/apps/worker/src apps/worker/src
COPY --from=build /src/apps/worker/config apps/worker/config
COPY --from=build /src/apps/api/package.json apps/api/
COPY --from=build /src/apps/api/src apps/api/src
COPY --from=build /src/apps/mcp/package.json apps/mcp/
COPY --from=build /src/apps/mcp/src apps/mcp/src
COPY --from=build /src/apps/bot/package.json apps/bot/
COPY --from=build /src/apps/bot/src apps/bot/src
# Web: standalone server with its traced node_modules, static assets and public files.
COPY --from=build /src/apps/web/.next/standalone web
COPY --from=build /src/apps/web/.next/static web/apps/web/.next/static
COPY --from=build /src/apps/web/public web/apps/web/public
# Files belong to root and are read-only for the service uids (10001-10005, compose.yml).
RUN chmod -R a+rX,go-w /app
USER 65534:65534
CMD ["node", "--version"]
