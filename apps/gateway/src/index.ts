import { Redis } from "ioredis";
import { createDbClient, upsertUsageRollups } from "@llm-gateway/db";
import { buildServer } from "./server.js";
import { SnapshotStore } from "./auth/snapshot.js";
import { SnapshotLoader } from "./auth/loader.js";
import { initTelemetry } from "./telemetry/otel.js";
import { createPriceBook, parseModelPricing } from "./quota/estimate.js";
import { UsageRecorder } from "./usage/recorder.js";

initTelemetry();

const redisUrl = process.env.REDIS_URL ?? "redis://127.0.0.1:6379";
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error("DATABASE_URL is required");
}

const redis = new Redis(redisUrl, { maxRetriesPerRequest: 3 });
const db = createDbClient(databaseUrl);
const snapshotStore = new SnapshotStore();

// Fails fast on a malformed MODEL_PRICING rather than mispricing traffic.
const priceBook = createPriceBook(parseModelPricing(process.env.MODEL_PRICING));

const usageRecorder = new UsageRecorder({
  sink: (rows) => upsertUsageRollups(db, rows),
  // Uses the Fastify logger created just below; the recorder only logs while
  // flushing, which can't happen before usageRecorder.start().
  logger: {
    warn: (obj, msg) => app.log.warn(obj, msg),
    error: (obj, msg) => app.log.error(obj, msg),
  },
  flushIntervalMs: Number(process.env.USAGE_FLUSH_INTERVAL_MS ?? 10_000),
});

const { app, readiness } = buildServer({ redis, snapshotStore, priceBook, usageRecorder });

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
usageRecorder.start();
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
    // After app.close() so usage from requests that drained during shutdown
    // is included in the final write.
    await usageRecorder.stop();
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
