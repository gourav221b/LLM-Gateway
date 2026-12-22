FROM node:24-slim AS base
RUN corepack enable
WORKDIR /repo

FROM base AS build
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json ./
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/redis-lua/package.json packages/redis-lua/package.json
COPY packages/db/package.json packages/db/package.json
COPY apps/gateway/package.json apps/gateway/package.json
RUN pnpm install --frozen-lockfile --filter @llm-gateway/gateway...

COPY tsconfig.base.json ./
COPY packages/contracts packages/contracts
COPY packages/redis-lua packages/redis-lua
COPY packages/db packages/db
COPY apps/gateway apps/gateway
RUN pnpm --filter @llm-gateway/contracts build
RUN pnpm --filter @llm-gateway/redis-lua build
RUN pnpm --filter @llm-gateway/db build
RUN pnpm --filter @llm-gateway/gateway build
RUN pnpm deploy --filter @llm-gateway/gateway --prod /repo/out

FROM node:24-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /repo/out/dist ./dist
COPY --from=build /repo/out/node_modules ./node_modules
COPY --from=build /repo/out/package.json ./package.json
USER node
EXPOSE 8080
CMD ["node", "dist/index.js"]
