import { test } from "node:test";
import assert from "node:assert";
import type { UsageRollupRow } from "@llm-gateway/db";
import { UsageRecorder, type UsageEvent } from "./recorder.js";

const silentLogger = { warn() {}, error() {} };

function captureSink() {
  const batches: UsageRollupRow[][] = [];
  return {
    batches,
    sink: async (rows: UsageRollupRow[]) => {
      batches.push(rows.map((r) => ({ ...r })));
    },
  };
}

const base: UsageEvent = {
  teamId: "team-1",
  keyId: "key-1",
  provider: "groq",
  model: "openai/gpt-oss-20b",
  at: new Date("2026-12-23T10:15:20Z"),
};

test("record aggregates events in the same minute bucket into one row", async () => {
  const { batches, sink } = captureSink();
  const recorder = new UsageRecorder({ sink, logger: silentLogger });

  recorder.record({ ...base, requests: 1, inputTokens: 10, outputTokens: 5, costUsdMicros: 7 });
  recorder.record({ ...base, at: new Date("2026-12-23T10:15:59Z"), requests: 1, inputTokens: 20, outputTokens: 1, costUsdMicros: 3 });
  recorder.record({ ...base, cacheHits: 1 });
  await recorder.flush();

  assert.equal(batches.length, 1);
  assert.equal(batches[0]!.length, 1);
  const row = batches[0]![0]!;
  assert.equal(row.bucketStart.toISOString(), "2026-12-23T10:15:00.000Z");
  assert.equal(row.requestCount, 2);
  assert.equal(row.inputTokens, 30);
  assert.equal(row.outputTokens, 6);
  assert.equal(row.costUsdMicros, 10);
  assert.equal(row.cacheHits, 1);
});

test("record keeps different minutes, keys and models in separate rows", async () => {
  const { batches, sink } = captureSink();
  const recorder = new UsageRecorder({ sink, logger: silentLogger });

  recorder.record({ ...base, requests: 1 });
  recorder.record({ ...base, at: new Date("2026-12-23T10:16:00Z"), requests: 1 });
  recorder.record({ ...base, keyId: "key-2", requests: 1 });
  recorder.record({ ...base, model: "openai/gpt-oss-120b", requests: 1 });
  await recorder.flush();

  assert.equal(batches[0]!.length, 4);
});

test("flush empties the buffer and does nothing when there is nothing to write", async () => {
  const { batches, sink } = captureSink();
  const recorder = new UsageRecorder({ sink, logger: silentLogger });

  await recorder.flush();
  assert.equal(batches.length, 0);

  recorder.record({ ...base, requests: 1 });
  await recorder.flush();
  await recorder.flush();
  assert.equal(batches.length, 1);
  assert.equal(recorder.pendingBucketCount(), 0);
});

test("a failed flush keeps the rows and adds them onto usage recorded meanwhile", async () => {
  let fail = true;
  const written: UsageRollupRow[][] = [];
  const recorder = new UsageRecorder({
    logger: silentLogger,
    sink: async (rows) => {
      if (fail) throw new Error("postgres down");
      written.push(rows.map((r) => ({ ...r })));
    },
  });

  recorder.record({ ...base, requests: 1, costUsdMicros: 5 });
  await recorder.flush();
  assert.equal(recorder.pendingBucketCount(), 1, "rows survive the failed flush");

  recorder.record({ ...base, requests: 1, costUsdMicros: 2 });
  fail = false;
  await recorder.flush();

  assert.equal(written.length, 1);
  assert.equal(written[0]![0]!.requestCount, 2);
  assert.equal(written[0]![0]!.costUsdMicros, 7);
});

test("the buffer drops the oldest bucket once it reaches its limit", async () => {
  const { batches, sink } = captureSink();
  const recorder = new UsageRecorder({ sink, logger: silentLogger, maxPendingBuckets: 2 });

  recorder.record({ ...base, keyId: "key-old", requests: 1 });
  recorder.record({ ...base, keyId: "key-mid", requests: 1 });
  recorder.record({ ...base, keyId: "key-new", requests: 1 });
  await recorder.flush();

  const keys = batches[0]!.map((r) => r.keyId).sort();
  assert.deepEqual(keys, ["key-mid", "key-new"]);
});

test("stop writes whatever is still buffered", async () => {
  const { batches, sink } = captureSink();
  const recorder = new UsageRecorder({ sink, logger: silentLogger, flushIntervalMs: 60_000 });
  recorder.start();
  recorder.record({ ...base, requests: 1 });
  await recorder.stop();
  assert.equal(batches.length, 1);
});
