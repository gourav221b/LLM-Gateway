import { test } from "node:test";
import assert from "node:assert";
import { createUsageRecorder, type UsageEvent } from "./recorder.js";
import { createMetrics } from "../telemetry/metrics.js";

const silentLogger = { info() {}, error() {} };

function fakeDb(behavior: { fail?: boolean } = {}) {
  const batches: unknown[][] = [];
  const db = {
    insert() {
      return {
        values(rows: unknown[]) {
          return {
            onConflictDoUpdate() {
              if (behavior.fail) return Promise.reject(new Error("postgres down"));
              batches.push(rows);
              return Promise.resolve();
            },
          };
        },
      };
    },
  };
  return { db: db as never, batches };
}

function event(over: Partial<UsageEvent> = {}): UsageEvent {
  return {
    teamId: "team-1",
    keyId: "key-1",
    provider: "groq",
    model: "llama-3.3-70b",
    inputTokens: 100,
    outputTokens: 50,
    costUsdMicros: 1234,
    cacheHit: false,
    failovers: 0,
    ...over,
  };
}

test("identical events in the same minute aggregate into one row", async () => {
  const { db, batches } = fakeDb();
  const r = createUsageRecorder({ db, logger: silentLogger, metrics: createMetrics() });
  r.record(event());
  r.record(event());
  r.record(event());
  assert.equal(r.pendingRows(), 1);
  await r.flush();
  assert.equal(batches.length, 1);
  const row = (batches[0] as Record<string, number>[])[0]!;
  assert.equal(row.requestCount, 3);
  assert.equal(row.inputTokens, 300);
  assert.equal(row.costUsdMicros, 3702);
});

test("different models are kept as separate rows", async () => {
  const { db, batches } = fakeDb();
  const r = createUsageRecorder({ db, logger: silentLogger, metrics: createMetrics() });
  r.record(event({ model: "a" }));
  r.record(event({ model: "b" }));
  await r.flush();
  assert.equal((batches[0] as unknown[]).length, 2);
});

test("cacheHit and failovers roll up as counts", async () => {
  const { db, batches } = fakeDb();
  const r = createUsageRecorder({ db, logger: silentLogger, metrics: createMetrics() });
  r.record(event({ cacheHit: true }));
  r.record(event({ cacheHit: false, failovers: 2 }));
  await r.flush();
  const row = (batches[0] as Record<string, number>[])[0]!;
  assert.equal(row.cacheHits, 1);
  assert.equal(row.failovers, 2);
});

test("flush clears the buffer so a second flush does not double-write", async () => {
  const { db, batches } = fakeDb();
  const r = createUsageRecorder({ db, logger: silentLogger, metrics: createMetrics() });
  r.record(event());
  await r.flush();
  await r.flush();
  assert.equal(batches.length, 1, "empty buffer must not issue a second insert");
});

test("an event recorded during an in-flight flush is not lost", async () => {
  const { db, batches } = fakeDb();
  const r = createUsageRecorder({ db, logger: silentLogger, metrics: createMetrics() });
  r.record(event());
  const inFlight = r.flush();
  r.record(event({ model: "arrived-during-flush" }));
  await inFlight;
  await r.flush();
  assert.equal(batches.length, 2);
  const second = (batches[1] as Record<string, string>[])[0]!;
  assert.equal(second.model, "arrived-during-flush");
});

test("a failed flush is counted and never throws into the caller", async () => {
  const metrics = createMetrics();
  const { db } = fakeDb({ fail: true });
  const r = createUsageRecorder({ db, logger: silentLogger, metrics });
  r.record(event());
  await assert.doesNotReject(() => r.flush());
  assert.match(metrics.render(), /gateway_usage_flush_failures_total 1/);
});

test("record never throws, whatever the buffer state", () => {
  const { db } = fakeDb();
  const r = createUsageRecorder({ db, logger: silentLogger, metrics: createMetrics() });
  assert.doesNotThrow(() => {
    for (let i = 0; i < 20_000; i += 1) r.record(event({ model: `m${i}` }));
  });
});

test("buffer is bounded and drops are counted", () => {
  const metrics = createMetrics();
  const { db } = fakeDb();
  const r = createUsageRecorder({ db, logger: silentLogger, metrics });
  for (let i = 0; i < 10_050; i += 1) r.record(event({ model: `m${i}` }));
  assert.equal(r.pendingRows(), 10_000);
  assert.match(metrics.render(), /gateway_usage_buffer_dropped_total 50/);
});

test("a dropped-series event still aggregates into an existing row", () => {
  const metrics = createMetrics();
  const { db } = fakeDb();
  const r = createUsageRecorder({ db, logger: silentLogger, metrics });
  for (let i = 0; i < 10_000; i += 1) r.record(event({ model: `m${i}` }));
  // Buffer full, but this series already exists -- must still count.
  r.record(event({ model: "m0" }));
  assert.ok(!metrics.render().includes("gateway_usage_buffer_dropped_total"));
});

test("a large batch is chunked so one bad chunk does not lose the rest", async () => {
  // Regression: a single 10k-row INSERT risked the bind-parameter ceiling and
  // made one failure discard everything buffered.
  let chunkSizes: number[] = [];
  const db = {
    insert() {
      return {
        values(rows: unknown[]) {
          chunkSizes.push(rows.length);
          return { onConflictDoUpdate: () => Promise.resolve() };
        },
      };
    },
  } as never;
  const r = createUsageRecorder({ db, logger: silentLogger, metrics: createMetrics() });
  for (let i = 0; i < 1_200; i += 1) r.record(event({ model: `m${i}` }));
  await r.flush();
  assert.ok(chunkSizes.length >= 3, `expected several chunks, got ${chunkSizes.length}`);
  assert.ok(Math.max(...chunkSizes) <= 500, "no chunk may exceed the configured size");
  assert.equal(chunkSizes.reduce((a, b) => a + b, 0), 1_200, "every row must still be written");
});

test("one failing chunk does not discard the others", async () => {
  let call = 0;
  const written: number[] = [];
  const db = {
    insert() {
      return {
        values(rows: unknown[]) {
          call += 1;
          return {
            onConflictDoUpdate: () => {
              if (call === 1) return Promise.reject(new Error("chunk 1 failed"));
              written.push(rows.length);
              return Promise.resolve();
            },
          };
        },
      };
    },
  } as never;
  const metrics = createMetrics();
  const r = createUsageRecorder({ db, logger: silentLogger, metrics });
  for (let i = 0; i < 1_200; i += 1) r.record(event({ model: `m${i}` }));
  await r.flush();
  assert.ok(written.length >= 2, "the surviving chunks must still be written");
  assert.match(metrics.render(), /gateway_usage_flush_failures_total 1/);
});

test("concurrent flushes do not stack overlapping inserts", async () => {
  let concurrent = 0;
  let maxConcurrent = 0;
  const db = {
    insert() {
      return {
        values() {
          return {
            onConflictDoUpdate: async () => {
              concurrent += 1;
              maxConcurrent = Math.max(maxConcurrent, concurrent);
              await new Promise((r) => setTimeout(r, 20));
              concurrent -= 1;
            },
          };
        },
      };
    },
  } as never;
  const r = createUsageRecorder({ db, logger: silentLogger, metrics: createMetrics() });
  r.record(event());
  await Promise.all([r.flush(), r.flush(), r.flush()]);
  assert.equal(maxConcurrent, 1, "a slow Postgres must not accumulate overlapping flushes");
});

test("stop() waits for an in-flight flush and then drains the rest", async () => {
  const batches: number[] = [];
  const db = {
    insert() {
      return {
        values(rows: unknown[]) {
          return {
            onConflictDoUpdate: async () => {
              await new Promise((r) => setTimeout(r, 15));
              batches.push(rows.length);
            },
          };
        },
      };
    },
  } as never;
  const r = createUsageRecorder({ db, logger: silentLogger, metrics: createMetrics() });
  r.record(event());
  const flushing = r.flush();
  r.record(event({ model: "arrived-during-flush" }));
  await Promise.all([flushing, r.stop()]);
  assert.equal(batches.length, 2, "shutdown must not lose rows buffered during the last flush");
});
