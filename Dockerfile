FROM node:24.22.1-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205 AS build
ENV TMPDIR=/var/tmp
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN corepack pnpm install --frozen-lockfile
COPY . .
RUN corepack pnpm build
FROM pgvector/pgvector:pg17@sha256:ac08538c6f8b9904c33c8224c5e5706dbe760aca29db1d096972b4052c22a75d AS postgres_tools
FROM docker:29.8.0-cli@sha256:eccaacfeed644c7de222ff047483568cb988dde95476fbaaf10ea2d04921bb66 AS docker_tools
FROM node:24.22.1-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205 AS app_base
ENV TMPDIR=/var/tmp
WORKDIR /app
ENV NODE_ENV=production
COPY --chown=node:node --from=build /app/node_modules ./node_modules
COPY --chown=node:node --from=build /app/dist ./dist
COPY --chown=node:node --from=build /app/packages/db/migrations ./packages/db/migrations
COPY --chown=node:node --from=build /app/deploy/compose ./deploy/compose
RUN mkdir -p /app/.data/files /app/.data/cli /app/.data/operations /app/.data/portability-spool && chmod 700 /app/.data /app/.data/files /app/.data/cli /app/.data/operations /app/.data/portability-spool && chown -R node:node /app/.data
USER node
EXPOSE 4000
CMD ["node", "dist/api.mjs"]

# Trusted local operations only; the application containers never mount Docker's socket.
FROM app_base AS operations
USER root
RUN umask 077 && apt-get update && apt-get install -y --no-install-recommends bash util-linux libpq5 libzstd1 liblz4-1 ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=postgres_tools /usr/lib/postgresql/17/bin/pg_dump /usr/local/bin/pg_dump
COPY --from=postgres_tools /usr/lib/postgresql/17/bin/pg_restore /usr/local/bin/pg_restore
COPY --from=postgres_tools /usr/lib/*-linux-gnu/libpq.so.5* /usr/local/lib/
COPY --from=docker_tools /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker_tools /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
RUN ldconfig
CMD ["node", "dist/operations.mjs"]

FROM app_base AS runtime
