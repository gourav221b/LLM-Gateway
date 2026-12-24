import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import type { Redis } from "ioredis";
import type { SnapshotStore } from "./auth/snapshot.js";
import { registerHealthRoutes, type ReadinessState } from "./routes/health.js";
import { registerChatCompletionsRoute } from "./routes/chat-completions.js";
import { createMetrics, type Metrics } from "./telemetry/metrics.js";
import type { UsageRecorder } from "./usage/recorder.js";
import type { SemanticCache } from "./cache/semantic.js";

export interface BuildServerResult {
  app: FastifyInstance;
  readiness: ReadinessState;
  metrics: Metrics;
}

export interface BuildServerDeps {
  redis: Redis;
  snapshotStore: SnapshotStore;
  /** Shared with the recorder and semantic cache; one is created if omitted. */
  metrics?: Metrics;
  usage?: UsageRecorder;
  semanticCache?: SemanticCache;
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

  // The playground (apps/dashboard) streams prompts directly from the
  // browser against this gateway -- a cross-origin request by design, per
  // the "never proxy LLM streams through Next.js" architecture. Auth here
  // is a bearer token the browser already holds, not a cookie, so there's
  // no CSRF exposure in allowing it; CORS_ALLOWED_ORIGINS still lets a
  // real deployment lock this down to the dashboard's actual origin
  // instead of defaulting to "*".
  const allowedOrigins = process.env.CORS_ALLOWED_ORIGINS?.split(",").map((o) => o.trim()) ?? "*";
  void app.register(cors, {
    origin: allowedOrigins,
    methods: ["GET", "POST"],
    allowedHeaders: ["Content-Type", "Authorization", "x-gateway-cache", "x-gateway-chaos"],
    // Without this, a cross-origin fetch() can read none of these -- the
    // browser hides every response header that isn't CORS-safelisted, even
    // though the server sent them. The playground reads all of them to show
    // what the gateway actually did with a request.
    exposedHeaders: [
      "x-gateway-cache",
      "x-gateway-cache-similarity",
      "x-gateway-tier",
      "x-gateway-budget-remaining",
      "x-gateway-chaos",
      "retry-after",
    ],
  });

  const metrics = deps.metrics ?? createMetrics();

  registerHealthRoutes(app, readiness, metrics);
  registerChatCompletionsRoute(app, { ...deps, metrics });

  return { app, readiness, metrics };
}
