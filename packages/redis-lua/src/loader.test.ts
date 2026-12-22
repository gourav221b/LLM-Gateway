import { test, before, after } from "node:test";
import assert from "node:assert";
import { Redis } from "ioredis";
import { createRateLimitScripts } from "./loader.js";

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
  return {
    virtualKeyId: `test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    teamId: `team-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    budgetPeriodKey: "202601",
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

test("reconcile on an expired/missing key is a no-op", async () => {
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
