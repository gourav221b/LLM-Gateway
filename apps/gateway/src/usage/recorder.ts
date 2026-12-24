import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { DbClient } from "@llm-gateway/db";
import { usageRollups } from "@llm-gateway/db";
import type { Metrics } from "../telemetry/metrics.js";
import type { MinimalLogger } from "../auth/loader.js";

/**
 * Persists per-request usage into usage_rollups so spend history outlives
 * the monthly Redis budget key -- which expires and takes the only record
 * of what was spent with it. Nothing here may block or fail a request:
 * record() is synchronous, in-memory and non-throwing; the flush runs on a
 * timer and swallows its own errors.
 */

export interface UsageEvent {
  teamId: string;
  keyId: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsdMicros: number;
  cacheHit: boolean;
  failovers: number;
}

const BUCKET_MS = 60_000;

/** Bounded so a Postgres outage can't grow the buffer until the process OOMs. */
const MAX_BUFFERED_ROWS = 10_000;

/**
 * Rows per INSERT. A single 10k-row statement risks the parameter limit and
 * makes one failure discard everything; chunking means a bad chunk loses only
 * itself. 12 columns x 500 rows is comfortably under Postgres's 65535
 * bind-parameter ceiling.
 */
const FLUSH_CHUNK_ROWS = 500;

interface Row {
  bucketStart: Date;
  teamId: string;
  keyId: string;
  provider: string;
  model: string;
  requestCount: number;
  inputTokens: number;
  outputTokens: number;
  costUsdMicros: number;
  cacheHits: number;
  failovers: number;
}

export interface UsageRecorder {
  record(event: UsageEvent): void;
  flush(): Promise<void>;
  start(): void;
  stop(): Promise<void>;
  /** Buffered row count; for tests and the /metrics gauge. */
  pendingRows(): number;
}

export interface UsageRecorderOptions {
  db: DbClient;
  logger: MinimalLogger;
  metrics: Metrics;
  flushIntervalMs?: number;
}

export function createUsageRecorder(options: UsageRecorderOptions): UsageRecorder {
  const { db, logger, metrics } = options;
  const flushIntervalMs = options.flushIntervalMs ?? 10_000;

  // Pre-aggregated in memory by (bucket, team, key, provider, model) so a
  // minute of steady traffic is one row per series, not one row per request.
  let pending = new Map<string, Row>();
  let timer: NodeJS.Timeout | undefined;
  // One flush at a time. The timer fires on a fixed interval regardless of
  // whether the previous flush finished, so a slow Postgres would otherwise
  // stack overlapping inserts on top of each other.
  let inFlight: Promise<void> | undefined;

  const recorder: UsageRecorder = {
    record(event) {
      const bucketStart = new Date(Math.floor(Date.now() / BUCKET_MS) * BUCKET_MS);
      const key = `${bucketStart.getTime()}|${event.teamId}|${event.keyId}|${event.provider}|${event.model}`;
      let row = pending.get(key);
      if (!row) {
        if (pending.size >= MAX_BUFFERED_ROWS) {
          // Shed rather than grow unboundedly. Usage data is lossy under a
          // sustained Postgres outage by design; serving traffic is not.
          metrics.incr("gateway_usage_buffer_dropped_total");
          return;
        }
        row = {
          bucketStart,
          teamId: event.teamId,
          keyId: event.keyId,
          provider: event.provider,
          model: event.model,
          requestCount: 0,
          inputTokens: 0,
          outputTokens: 0,
          costUsdMicros: 0,
          cacheHits: 0,
          failovers: 0,
        };
        pending.set(key, row);
      }
      row.requestCount += 1;
      row.inputTokens += event.inputTokens;
      row.outputTokens += event.outputTokens;
      row.costUsdMicros += event.costUsdMicros;
      if (event.cacheHit) row.cacheHits += 1;
      row.failovers += event.failovers;
    },

    async flush() {
      // Join the in-flight flush rather than racing it.
      if (inFlight) return inFlight;
      if (pending.size === 0) return;
      // Swap first: a record() arriving during the await must land in the
      // next batch, not be dropped by a post-await clear.
      const batch = [...pending.values()];
      pending = new Map();

      inFlight = (async () => {
        for (let i = 0; i < batch.length; i += FLUSH_CHUNK_ROWS) {
          await writeChunk(batch.slice(i, i + FLUSH_CHUNK_ROWS));
        }
      })();
      try {
        await inFlight;
      } finally {
        inFlight = undefined;
      }
    },

    start() {
      timer = setInterval(() => void recorder.flush(), flushIntervalMs);
      timer.unref();
    },

    async stop() {
      if (timer) clearInterval(timer);
      // Await any in-flight flush, then drain whatever arrived during it.
      if (inFlight) await inFlight;
      await recorder.flush();
    },

    pendingRows() {
      return pending.size;
    },
  };

  /** One chunk; never throws, so a bad chunk cannot discard the others. */
  async function writeChunk(chunk: Row[]): Promise<void> {
    if (chunk.length === 0) return;
    try {
      await db
          .insert(usageRollups)
          .values(
            chunk.map((row) => ({
              id: randomUUID(),
              bucketStart: row.bucketStart,
              teamId: row.teamId,
              keyId: row.keyId,
              provider: row.provider,
              model: row.model,
              requestCount: row.requestCount,
              inputTokens: row.inputTokens,
              outputTokens: row.outputTokens,
              costUsdMicros: row.costUsdMicros,
              cacheHits: row.cacheHits,
              failovers: row.failovers,
            })),
          )
          // Two replicas flushing the same minute must sum, not collide on
          // the unique key and lose the whole batch.
          .onConflictDoUpdate({
            target: [
              usageRollups.bucketStart,
              usageRollups.teamId,
              usageRollups.keyId,
              usageRollups.provider,
              usageRollups.model,
            ],
            set: {
              requestCount: sql`${usageRollups.requestCount} + excluded.request_count`,
              inputTokens: sql`${usageRollups.inputTokens} + excluded.input_tokens`,
              outputTokens: sql`${usageRollups.outputTokens} + excluded.output_tokens`,
              costUsdMicros: sql`${usageRollups.costUsdMicros} + excluded.cost_usd_micros`,
              cacheHits: sql`${usageRollups.cacheHits} + excluded.cache_hits`,
              failovers: sql`${usageRollups.failovers} + excluded.failovers`,
            },
          });
    } catch (err) {
      // Dropped, not retried: a retry queue in front of an unhealthy
      // Postgres is the same unbounded buffer with extra steps. The
      // counter is the signal to alert on.
      metrics.incr("gateway_usage_flush_failures_total");
      logger.error({ err, rows: chunk.length }, "usage rollup chunk failed, dropping it");
    }
  }

  return recorder;
}
