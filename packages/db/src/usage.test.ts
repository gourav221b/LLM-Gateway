import { test } from "node:test";
import assert from "node:assert";
import { createDbClient } from "./client.js";
import { buildUsageRollupUpsert } from "./usage.js";

// postgres-js connects lazily, so building (not running) a query needs no
// live database.
const db = createDbClient("postgres://test:test@127.0.0.1:1/test");

const row = {
  bucketStart: new Date("2026-12-23T10:15:00Z"),
  teamId: "team-1",
  keyId: "key-1",
  provider: "groq",
  model: "openai/gpt-oss-20b",
  requestCount: 3,
  inputTokens: 120,
  outputTokens: 45,
  costUsdMicros: 90,
  cacheHits: 1,
  failovers: 0,
};

test("usage upsert conflicts on the bucket dimensions", () => {
  const { sql } = buildUsageRollupUpsert(db, [row]).toSQL();
  assert.match(
    sql,
    /on conflict \("bucket_start","team_id","key_id","provider","model"\) do update/i,
  );
});

test("usage upsert adds counters onto the existing row instead of replacing them", () => {
  const { sql } = buildUsageRollupUpsert(db, [row]).toSQL();
  for (const column of ["request_count", "input_tokens", "output_tokens", "cost_usd_micros", "cache_hits", "failovers"]) {
    assert.match(sql, new RegExp(`"${column}" = "usage_rollups"\\."${column}" \\+ excluded\\.${column}`));
  }
});

test("usage upsert writes every row it is given", () => {
  const { params } = buildUsageRollupUpsert(db, [row, { ...row, keyId: "key-2" }]).toSQL();
  assert.ok(params.includes("key-1"));
  assert.ok(params.includes("key-2"));
});
