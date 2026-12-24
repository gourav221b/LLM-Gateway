import { Redis } from "ioredis";
import { createDbClient } from "@llm-gateway/db";
import { buildServer } from "./server.js";
import { SnapshotStore } from "./auth/snapshot.js";
import { SnapshotLoader } from "./auth/loader.js";
import { initTelemetry } from "./telemetry/otel.js";
import { createMetrics } from "./telemetry/metrics.js";
import { createUsageRecorder } from "./usage/recorder.js";
import { createSemanticCache, semanticConfigFromEnv } from "./cache/semantic.js";
import { createEmbedder } from "./cache/embedder.js";
import { createExactMatchCache } from "./cache/exact-match.js";
import { configureRates, parseModelPricing } from "./quota/estimate.js";

initTelemetry();

// Fails fast on a malformed MODEL_PRICING, or one that breaks the
// fail-closed pricing invariant, rather than mispricing traffic.
configureRates(parseModelPricing(process.env.MODEL_PRICING));

const redisUrl = process.env.REDIS_URL ?? "redis://127.0.0.1:6379";
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error("DATABASE_URL is required");
}

const redis = new Redis(redisUrl, { maxRetriesPerRequest: 3 });
const db = createDbClient(databaseUrl);
const snapshotStore = new SnapshotStore();

// Built before the server so the recorder and semantic cache can share the
// same registry the /metrics route renders.
const metrics = createMetrics();

const usage = createUsageRecorder({ db, logger: console, metrics });

// Semantic caching stays off unless both the flag and an embedding
// endpoint are configured -- a half-configured one must not silently
// degrade into "every lookup throws and is swallowed".
// Assigned once the server exists. A direct `app.log` reference inside the
// callback below would hit the temporal dead zone -- `app` is declared
// later, and optional chaining does not rescue a const in its TDZ.
let logSemanticError: (err: unknown) => void = (err) => console.warn("semantic cache error", err);

const semanticConfig = semanticConfigFromEnv();
const embed = createEmbedder();
const exactCache = createExactMatchCache(redis);
const semanticCache =
  semanticConfig.enabled && embed
    ? createSemanticCache({
        redis,
        config: semanticConfig,
        embed,
        getResponse: (key) => exactCache.get(key),
        onError: (err) => logSemanticError(err),
      })
    : undefined;
if (semanticConfig.enabled && !embed) {
  console.warn("SEMANTIC_CACHE_ENABLED is set but EMBEDDING_BASE_URL is not; semantic cache disabled");
}

const { app, readiness } = buildServer({
  redis,
  snapshotStore,
  metrics,
  usage,
  // Spread rather than passed as undefined: exactOptionalPropertyTypes
  // distinguishes "absent" from "explicitly undefined".
  ...(semanticCache ? { semanticCache } : {}),
});

logSemanticError = (err) => app.log.warn({ err }, "semantic cache error, treated as a miss");

const snapshotLoader = new SnapshotLoader({
  db,
  redis,
  store: snapshotStore,
  logger: app.log,
});

const port = Number(process.env.PORT ?? 8080);
const host = process.env.HOST ?? "0.0.0.0";

await app.listen({ port, host });
await snapshotLoader.start();
usage.start();
readiness.ready = true;

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info({ signal }, "shutting down, draining connections");
  readiness.ready = false;

  try {
    await snapshotLoader.stop();
    await app.close();
    // After app.close() so in-flight requests have recorded their usage,
    // and before the Redis/process teardown that would lose the buffer.
    await usage.stop();
    redis.disconnect();
    app.log.info("shutdown complete");
    process.exit(0);
  } catch (err) {
    app.log.error({ err }, "error during shutdown");
    process.exit(1);
  }
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
