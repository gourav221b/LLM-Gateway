FROM node:24-slim AS base
RUN corepack enable
WORKDIR /repo

FROM base AS build
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json ./
COPY apps/mock-llm/package.json apps/mock-llm/package.json
RUN pnpm install --frozen-lockfile --filter @llm-gateway/mock-llm...

COPY tsconfig.base.json ./
COPY apps/mock-llm apps/mock-llm
RUN pnpm --filter @llm-gateway/mock-llm build
RUN pnpm deploy --filter @llm-gateway/mock-llm --prod /repo/out

FROM node:24-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /repo/out/dist ./dist
COPY --from=build /repo/out/node_modules ./node_modules
COPY --from=build /repo/out/package.json ./package.json
USER node
EXPOSE 9090
CMD ["node", "dist/index.js"]
