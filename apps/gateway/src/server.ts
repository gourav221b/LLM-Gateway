import Fastify, { type FastifyInstance } from "fastify";
import type { Redis } from "ioredis";
import type { SnapshotStore } from "./auth/snapshot.js";
import { registerHealthRoutes, type ReadinessState } from "./routes/health.js";
import { registerChatCompletionsRoute } from "./routes/chat-completions.js";

export interface BuildServerResult {
  app: FastifyInstance;
  readiness: ReadinessState;
}

export interface BuildServerDeps {
  redis: Redis;
  snapshotStore: SnapshotStore;
}

export function buildServer(deps: BuildServerDeps): BuildServerResult {
  const app = Fastify<import("node:http").Server>({
    logger:
      process.env.NODE_ENV === "development"
        ? {
            level: process.env.LOG_LEVEL ?? "info",
            redact: ["req.headers.authorization", "req.body.messages"],
            transport: { target: "pino-pretty" },
          }
        : {
            level: process.env.LOG_LEVEL ?? "info",
            redact: ["req.headers.authorization", "req.body.messages"],
          },
  });

  // Readiness flips true once the snapshot loader confirms an initial
  // snapshot is loaded; healthz is pure liveness and is always ok.
  const readiness: ReadinessState = { ready: false };

  registerHealthRoutes(app, readiness);
  registerChatCompletionsRoute(app, deps);

  return { app, readiness };
}
