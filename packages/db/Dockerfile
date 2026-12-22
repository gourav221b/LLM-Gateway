FROM node:24-slim AS base
RUN corepack enable
WORKDIR /repo

FROM base AS build
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json ./
COPY packages/db/package.json packages/db/package.json
RUN pnpm install --frozen-lockfile --filter @llm-gateway/db...

COPY tsconfig.base.json ./
COPY packages/db packages/db
RUN pnpm --filter @llm-gateway/db build
RUN pnpm deploy --filter @llm-gateway/db --prod /repo/out

FROM node:24-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /repo/out/dist ./dist
COPY --from=build /repo/out/drizzle ./drizzle
COPY --from=build /repo/out/node_modules ./node_modules
COPY --from=build /repo/out/package.json ./package.json
USER node
CMD ["node", "dist/migrate.js"]
