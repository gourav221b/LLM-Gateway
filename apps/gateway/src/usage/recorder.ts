import type { UsageRollupRow } from "@llm-gateway/db";

/**
 * Collects per-request usage in memory and writes it to Postgres in the
 * background, so the request path never waits on (or fails because of) the
 * database. Usage is grouped into one-minute buckets per team, key,
 * provider and model, which is the shape of the usage_rollups table.
 *
 * Redis stays the source of truth for admission (RPM/TPM/budget); this is
 * the durable history of what was actually spent.
 */

export interface UsageEvent {
  teamId: string;
  keyId: string;
  provider: string;
  model: string;
  /** Requests that finished on this target (0 for a failed attempt that failed over). */
  requests?: number;
  inputTokens?: number;
  outputTokens?: number;
  costUsdMicros?: number;
  cacheHits?: number;
  failovers?: number;
  /** Defaults to now; injectable for tests. */
  at?: Date;
}

export type UsageSink = (rows: UsageRollupRow[]) => Promise<void>;

export interface UsageRecorderLogger {
  warn(obj: Record<string, unknown>, msg?: string): void;
  error(obj: Record<string, unknown>, msg?: string): void;
}

export interface UsageRecorderOptions {
  sink: UsageSink;
  logger: UsageRecorderLogger;
  flushIntervalMs?: number;
  /**
   * Upper bound on buckets held in memory while Postgres is unreachable.
   * Past it, the oldest buckets are dropped (and logged) rather than letting
   * a long database outage grow the gateway's memory without limit.
   */
  maxPendingBuckets?: number;
}

const BUCKET_MS = 60_000;

function bucketStartOf(at: Date): Date {
  return new Date(Math.floor(at.getTime() / BUCKET_MS) * BUCKET_MS);
}

function bucketKey(row: Pick<UsageRollupRow, "bucketStart" | "teamId" | "keyId" | "provider" | "model">): string {
  return JSON.stringify([row.bucketStart.getTime(), row.teamId, row.keyId, row.provider, row.model]);
}

function addInto(target: UsageRollupRow, source: UsageRollupRow): void {
  target.requestCount += source.requestCount;
  target.inputTokens += source.inputTokens;
  target.outputTokens += source.outputTokens;
  target.costUsdMicros += source.costUsdMicros;
  target.cacheHits += source.cacheHits;
  target.failovers += source.failovers;
}

export class UsageRecorder {
  private pending = new Map<string, UsageRollupRow>();
  private readonly sink: UsageSink;
  private readonly logger: UsageRecorderLogger;
  private readonly flushIntervalMs: number;
  private readonly maxPendingBuckets: number;
  private timer: NodeJS.Timeout | undefined;
  private flushing: Promise<void> | undefined;

  constructor(options: UsageRecorderOptions) {
    this.sink = options.sink;
    this.logger = options.logger;
    this.flushIntervalMs = options.flushIntervalMs ?? 10_000;
    this.maxPendingBuckets = options.maxPendingBuckets ?? 50_000;
  }

  /** Synchronous and in-memory only: safe to call on the hot path. */
  record(event: UsageEvent): void {
    const row: UsageRollupRow = {
      bucketStart: bucketStartOf(event.at ?? new Date()),
      teamId: event.teamId,
      keyId: event.keyId,
      provider: event.provider,
      model: event.model,
      requestCount: event.requests ?? 0,
      inputTokens: event.inputTokens ?? 0,
      outputTokens: event.outputTokens ?? 0,
      costUsdMicros: event.costUsdMicros ?? 0,
      cacheHits: event.cacheHits ?? 0,
      failovers: event.failovers ?? 0,
    };
    this.merge(row);
  }

  private merge(row: UsageRollupRow): void {
    const key = bucketKey(row);
    const existing = this.pending.get(key);
    if (existing) {
      addInto(existing, row);
      return;
    }
    this.pending.set(key, { ...row });
    if (this.pending.size > this.maxPendingBuckets) {
      // Map iteration order is insertion order, so the first key is the oldest.
      const oldestKey = this.pending.keys().next().value as string;
      const dropped = this.pending.get(oldestKey);
      this.pending.delete(oldestKey);
      this.logger.warn({ dropped }, "usage buffer full, dropped oldest usage bucket");
    }
  }

  /** Number of buckets waiting to be written. */
  pendingBucketCount(): number {
    return this.pending.size;
  }

  /**
   * Writes everything collected so far. On failure the rows go back into the
   * buffer, added onto anything recorded meanwhile, and are retried on the
   * next flush. Concurrent calls share one in-flight flush.
   */
  async flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    if (this.pending.size === 0) return;

    const batch = [...this.pending.values()];
    this.pending = new Map();

    this.flushing = (async () => {
      try {
        await this.sink(batch);
      } catch (err) {
        this.logger.error({ err, rows: batch.length }, "usage flush failed, will retry");
        for (const row of batch) this.merge(row);
      } finally {
        this.flushing = undefined;
      }
    })();
    return this.flushing;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.flush(), this.flushIntervalMs);
    this.timer.unref();
  }

  /** Stops the timer and makes one last attempt to write what's buffered. */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (this.flushing) await this.flushing;
    await this.flush();
  }
}
