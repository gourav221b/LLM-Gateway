import { Redis } from "ioredis";
import { createDbClient } from "@llm-gateway/db";
import { buildServer } from "./server.js";
import { SnapshotStore } from "./auth/snapshot.js";
import { SnapshotLoader } from "./auth/loader.js";
import { initTelemetry } from "./telemetry/otel.js";

initTelemetry();

const redisUrl = process.env.REDIS_URL ?? "redis://127.0.0.1:6379";
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error("DATABASE_URL is required");
}

const redis = new Redis(redisUrl, { maxRetriesPerRequest: 3 });
const db = createDbClient(databaseUrl);
const snapshotStore = new SnapshotStore();

const { app, readiness } = buildServer({ redis, snapshotStore });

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
