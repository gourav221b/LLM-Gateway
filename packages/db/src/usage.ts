import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { DbClient } from "./client.js";
import { usageRollups } from "./schema.js";

/** One aggregated usage bucket, as flushed by the gateway's usage recorder. */
export interface UsageRollupRow {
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

/**
 * Builds an INSERT that adds each row onto its existing bucket (matched by
 * the usage_rollups_bucket_dims_idx unique index) instead of replacing it,
 * so several gateway replicas flushing the same minute all add up.
 */
export function buildUsageRollupUpsert(db: DbClient, rows: UsageRollupRow[]) {
  return db
    .insert(usageRollups)
    .values(rows.map((row) => ({ id: randomUUID(), ...row })))
    .onConflictDoUpdate({
      target: [usageRollups.bucketStart, usageRollups.teamId, usageRollups.keyId, usageRollups.provider, usageRollups.model],
      set: {
        requestCount: sql`${usageRollups.requestCount} + excluded.request_count`,
        inputTokens: sql`${usageRollups.inputTokens} + excluded.input_tokens`,
        outputTokens: sql`${usageRollups.outputTokens} + excluded.output_tokens`,
        costUsdMicros: sql`${usageRollups.costUsdMicros} + excluded.cost_usd_micros`,
        cacheHits: sql`${usageRollups.cacheHits} + excluded.cache_hits`,
        failovers: sql`${usageRollups.failovers} + excluded.failovers`,
      },
    });
}

export async function upsertUsageRollups(db: DbClient, rows: UsageRollupRow[]): Promise<void> {
  if (rows.length === 0) return;
  await buildUsageRollupUpsert(db, rows);
}
