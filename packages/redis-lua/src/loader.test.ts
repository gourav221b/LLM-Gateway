import { test, before, after } from "node:test";
import assert from "node:assert";
import { Redis } from "ioredis";
import { createRateLimitScripts, windowBucket } from "./loader.js";

const REDIS_URL = process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:6379";

let redis: Redis;
const scripts = createRateLimitScripts();

before(async () => {
  redis = new Redis(REDIS_URL);
  await scripts.loadAll(redis);
});

after(() => {
  redis.disconnect();
});

function baseArgs() {
  const windowSeconds = 60;
  return {
    virtualKeyId: `test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    teamId: `team-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    budgetPeriodKey: "202601",
    windowSeconds,
    // Computed once per test "transaction", mirroring how a real caller
    // must compute it once per request attempt and reuse it across the
    // matching reserve/reconcile/refund calls.
    windowBucket: windowBucket(windowSeconds),
    budgetWindowSeconds: 2_592_000,
  };
}

test("reserve allows within limits and decrements remaining", async () => {
  const ids = baseArgs();

  const result = await scripts.reserve(redis, {
    ...ids,
    maxRequests: 10,
    maxTokens: 1000,
    estimatedTokens: 100,
    windowSeconds: 60,
    maxBudgetMicros: 1_000_000,
    estimatedCostMicros: 50_000,
    budgetWindowSeconds: 2_592_000,
  });

  assert.equal(result.allowed, true);
  assert.equal(result.remainingTokens, 900);
  assert.equal(result.remainingBudgetMicros, 950_000);
  assert.equal(result.reason, null);
});

test("reserve denies over tpm and reports reason", async () => {
  const ids = baseArgs();

  const result = await scripts.reserve(redis, {
    ...ids,
    maxRequests: 10,
    maxTokens: 100,
    estimatedTokens: 1000,
    windowSeconds: 60,
    maxBudgetMicros: 1_000_000,
    estimatedCostMicros: 50_000,
    budgetWindowSeconds: 2_592_000,
  });

  assert.equal(result.allowed, false);
  assert.equal(result.reason, "tpm_exceeded");
});

test("reserve denies over budget and reports reason", async () => {
  const ids = baseArgs();

  const result = await scripts.reserve(redis, {
    ...ids,
    maxRequests: 10,
    maxTokens: 10000,
    estimatedTokens: 100,
    windowSeconds: 60,
    maxBudgetMicros: 1000,
    estimatedCostMicros: 50_000,
    budgetWindowSeconds: 2_592_000,
  });

  assert.equal(result.allowed, false);
  assert.equal(result.reason, "budget_exceeded");
});

test("reconcile adjusts tokens and cost down to actual usage", async () => {
  const ids = baseArgs();

  await scripts.reserve(redis, {
    ...ids,
    maxRequests: 10,
    maxTokens: 1000,
    estimatedTokens: 100,
    windowSeconds: 60,
    maxBudgetMicros: 1_000_000,
    estimatedCostMicros: 50_000,
    budgetWindowSeconds: 2_592_000,
  });

  const ok = await scripts.reconcile(redis, {
    ...ids,
    estimatedTokens: 100,
    actualTokens: 60,
    estimatedCostMicros: 50_000,
    actualCostMicros: 30_000,
  });
  assert.equal(ok, true);

  const after = await scripts.reserve(redis, {
    ...ids,
    maxRequests: 10,
    maxTokens: 1000,
    estimatedTokens: 0,
    windowSeconds: 60,
    maxBudgetMicros: 1_000_000,
    estimatedCostMicros: 0,
    budgetWindowSeconds: 2_592_000,
  });
  assert.equal(after.remainingTokens, 1000 - 60);
  assert.equal(after.remainingBudgetMicros, 1_000_000 - 30_000);
});

test("refund fully returns a reservation on pre-stream failure", async () => {
  const ids = baseArgs();

  await scripts.reserve(redis, {
    ...ids,
    maxRequests: 10,
    maxTokens: 1000,
    estimatedTokens: 200,
    windowSeconds: 60,
    maxBudgetMicros: 1_000_000,
    estimatedCostMicros: 100_000,
    budgetWindowSeconds: 2_592_000,
  });

  const ok = await scripts.refund(redis, {
    ...ids,
    estimatedTokens: 200,
    estimatedCostMicros: 100_000,
  });
  assert.equal(ok, true);

  const after = await scripts.reserve(redis, {
    ...ids,
    maxRequests: 10,
    maxTokens: 1000,
    estimatedTokens: 0,
    windowSeconds: 60,
    maxBudgetMicros: 1_000_000,
    estimatedCostMicros: 0,
    budgetWindowSeconds: 2_592_000,
  });
  assert.equal(after.remainingTokens, 1000);
  assert.equal(after.remainingBudgetMicros, 1_000_000);
});

test("rl key is bound to its window bucket, so a new window never shares a key with an old one", async () => {
  const ids = baseArgs();

  // The loader resolves rlKey from Date.now() at call time; this test
  // proves the key naming itself is bucket-scoped (the actual fix for
  // cross-window contamination) by checking two different window buckets
  // for the same virtual key never collide on a key name, and that a
  // reservation made in one bucket is invisible to a key check against
  // a different bucket number -- the real mechanism reconcile.lua relies
  // on to treat a rolled-over window as "already expired" rather than
  // adjusting an unrelated newer reservation.
  const windowSeconds = 60;
  const bucketNow = Math.floor(Date.now() / 1000 / windowSeconds);
  const keyForBucket = (bucket: number) => `rl:{${ids.virtualKeyId}}:${bucket}`;

  await redis.del(keyForBucket(bucketNow), keyForBucket(bucketNow - 1));

  await scripts.reserve(redis, {
    ...ids,
    maxRequests: 10,
    maxTokens: 1000,
    estimatedTokens: 50,
    windowSeconds,
    maxBudgetMicros: 1_000_000,
    estimatedCostMicros: 0,
    budgetWindowSeconds: 2_592_000,
  });

  // The reservation landed under the *current* bucket's key name...
  const currentBucketTok = await redis.hget(keyForBucket(bucketNow), "tok");
  assert.equal(Number(currentBucketTok), 50);

  // ...and is completely absent under the previous bucket's key name --
  // a reconcile computed against that older bucket (which is what
  // happens automatically once the clock ticks past the window) would
  // find EXISTS == 0 there and correctly no-op, never touching this
  // reservation.
  const priorBucketExists = await redis.exists(keyForBucket(bucketNow - 1));
  assert.equal(priorBucketExists, 0);
});

test("reconciling bucket N leaves an independent bucket N+1 reservation untouched", async () => {
  // This is the scenario an explicit windowBucket argument exists to
  // prevent: a slow request reserves in bucket N, then (because it ran
  // long enough to straddle the window boundary) a DIFFERENT, unrelated
  // request reserves in bucket N+1 for the same virtual key before the
  // first request's reconcile runs. The first request's reconcile must
  // still target bucket N explicitly -- not whatever Date.now() resolves
  // to at reconcile time -- or it would either miss its own reservation
  // or, worse, land on and corrupt the unrelated N+1 reservation.
  const ids = baseArgs();
  const bucketN = ids.windowBucket;
  const bucketNPlus1 = bucketN + 1;

  await scripts.reserve(redis, {
    ...ids,
    windowBucket: bucketN,
    maxRequests: 10,
    maxTokens: 1000,
    estimatedTokens: 100,
    maxBudgetMicros: 1_000_000,
    estimatedCostMicros: 0,
  });

  await scripts.reserve(redis, {
    ...ids,
    windowBucket: bucketNPlus1,
    maxRequests: 10,
    maxTokens: 1000,
    estimatedTokens: 30,
    maxBudgetMicros: 1_000_000,
    estimatedCostMicros: 0,
  });

  // Reconcile the FIRST request, explicitly against bucket N -- this is
  // the fix: the caller passes back the exact bucket it reserved in,
  // rather than letting reconcile recompute "now".
  await scripts.reconcile(redis, {
    ...ids,
    windowBucket: bucketN,
    estimatedTokens: 100,
    actualTokens: 60,
    estimatedCostMicros: 0,
    actualCostMicros: 0,
  });

  const bucketNTok = await redis.hget(`rl:{${ids.virtualKeyId}}:${bucketN}`, "tok");
  const bucketNPlus1Tok = await redis.hget(`rl:{${ids.virtualKeyId}}:${bucketNPlus1}`, "tok");

  assert.equal(Number(bucketNTok), 60, "bucket N must reflect the reconciled actual usage");
  assert.equal(Number(bucketNPlus1Tok), 30, "bucket N+1's independent reservation must be untouched");
});

test("50 concurrent reservations against a tight budget never double-spend", async () => {
  const ids = baseArgs();

  const maxBudgetMicros = 2_000_000;
  const costPerRequest = 100_000;

  const results = await Promise.all(
    Array.from({ length: 50 }, () =>
      scripts.reserve(redis, {
        ...ids,
        maxRequests: 1000,
        maxTokens: 1_000_000,
        estimatedTokens: 10,
        windowSeconds: 60,
        maxBudgetMicros,
        estimatedCostMicros: costPerRequest,
        budgetWindowSeconds: 2_592_000,
      }),
    ),
  );

  const allowedCount = results.filter((r) => r.allowed).length;
  assert.equal(allowedCount, maxBudgetMicros / costPerRequest);

  const finalBudgetState = await redis.hget(`budget:{${ids.teamId}}:${ids.budgetPeriodKey}`, "cost");
  assert.equal(Number(finalBudgetState), allowedCount * costPerRequest);
  assert.ok(Number(finalBudgetState) <= maxBudgetMicros, "must never exceed budget");
});

test("reconcile on an expired/missing key is a no-op when a hold was taken", async () => {
  const ids = baseArgs();

  const ok = await scripts.reconcile(redis, {
    ...ids,
    estimatedTokens: 50,
    actualTokens: 10,
    estimatedCostMicros: 1000,
    actualCostMicros: 500,
  });
  assert.equal(ok, false);
});

test("reconcile with a zero estimate creates and records usage that was never reserved (fail-open path)", async () => {
  const ids = baseArgs();

  // No reserve() call at all -- simulates a fail-open admission where no
  // hold was ever taken, but real usage still needs to be recorded.
  const ok = await scripts.reconcile(redis, {
    ...ids,
    estimatedTokens: 0,
    actualTokens: 42,
    estimatedCostMicros: 0,
    actualCostMicros: 7_500,
  });
  assert.equal(ok, true);

  const tok = await redis.hget(`rl:{${ids.virtualKeyId}}:${Math.floor(Date.now() / 1000 / 60)}`, "tok");
  const cost = await redis.hget(`budget:{${ids.teamId}}:${ids.budgetPeriodKey}`, "cost");
  assert.equal(Number(tok), 42);
  assert.equal(Number(cost), 7_500);
});

test("reconcile with a zero estimate is a true no-op when actual is also zero", async () => {
  const ids = baseArgs();

  const ok = await scripts.reconcile(redis, {
    ...ids,
    estimatedTokens: 0,
    actualTokens: 0,
    estimatedCostMicros: 0,
    actualCostMicros: 0,
  });
  assert.equal(ok, false);

  const exists = await redis.exists(`rl:{${ids.virtualKeyId}}:${Math.floor(Date.now() / 1000 / 60)}`);
  assert.equal(exists, 0);
});
