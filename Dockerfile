FROM node:24.21.0-bookworm-slim AS build
ENV TMPDIR=/var/tmp
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN corepack pnpm install --frozen-lockfile
COPY . .
RUN corepack pnpm build
FROM node:24.21.0-bookworm-slim
ENV TMPDIR=/var/tmp
WORKDIR /app
ENV NODE_ENV=production
COPY --chown=node:node --from=build /app/node_modules ./node_modules
COPY --chown=node:node --from=build /app/dist ./dist
COPY --chown=node:node --from=build /app/packages/db/migrations ./packages/db/migrations
RUN mkdir -p /app/.data/files /app/.data/cli && chmod 700 /app/.data /app/.data/files /app/.data/cli && chown -R node:node /app/.data
USER node
EXPOSE 4000
CMD ["node", "dist/api.mjs"]
