import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert";
import { Redis } from "ioredis";
import { createCircuitBreaker } from "./circuit-breaker.js";

const REDIS_URL = process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:6379";

let redis: Redis;

before(async () => {
  redis = new Redis(REDIS_URL);
});

after(() => {
  redis.disconnect();
});

function uniquePair() {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return { provider: `test-provider-${suffix}`, model: `test-model-${suffix}` };
}

beforeEach(async () => {
  await redis.flushdb();
});

test("a fresh provider/model pair starts CLOSED", async () => {
  const cb = createCircuitBreaker(redis);
  const { provider, model } = uniquePair();
  assert.equal(await cb.getState(provider, model), "CLOSED");
});

test("recordFailure with an explicit retryAfterSeconds opens the circuit immediately", async () => {
  const cb = createCircuitBreaker(redis);
  const { provider, model } = uniquePair();
  await cb.recordFailure(provider, model, 5);
  assert.equal(await cb.getState(provider, model), "OPEN");
});

test("recordFailure below the threshold without retryAfter keeps the circuit closed", async () => {
  const cb = createCircuitBreaker(redis);
  const { provider, model } = uniquePair();
  await cb.recordFailure(provider, model);
  await cb.recordFailure(provider, model);
  assert.equal(await cb.getState(provider, model), "CLOSED");
});

test("recordFailure reaching the threshold opens the circuit", async () => {
  const cb = createCircuitBreaker(redis);
  const { provider, model } = uniquePair();
  for (let i = 0; i < 5; i++) {
    await cb.recordFailure(provider, model);
  }
  assert.equal(await cb.getState(provider, model), "OPEN");
});

test("recordSuccess clears the failure counter", async () => {
  const cb = createCircuitBreaker(redis);
  const { provider, model } = uniquePair();
  await cb.recordFailure(provider, model);
  await cb.recordFailure(provider, model);
  await cb.recordSuccess(provider, model);
  for (let i = 0; i < 4; i++) {
    await cb.recordFailure(provider, model);
  }
  // Counter was reset by recordSuccess, so 4 more failures should not reach
  // the threshold of 5.
  assert.equal(await cb.getState(provider, model), "CLOSED");
});

test("reset clears both the cooldown and the failure counter", async () => {
  const cb = createCircuitBreaker(redis);
  const { provider, model } = uniquePair();
  await cb.recordFailure(provider, model, 60);
  assert.equal(await cb.getState(provider, model), "OPEN");
  await cb.reset(provider, model);
  assert.equal(await cb.getState(provider, model), "CLOSED");
});

test("filterEligible drops only OPEN targets, preserving order of the rest", async () => {
  const cb = createCircuitBreaker(redis);
  const healthy = uniquePair();
  const broken = uniquePair();
  await cb.recordFailure(broken.provider, broken.model, 60);

  const targets = [
    { provider: broken.provider, model: broken.model, label: "broken" },
    { provider: healthy.provider, model: healthy.model, label: "healthy" },
  ];

  const eligible = await cb.filterEligible(targets);
  assert.equal(eligible.length, 1);
  assert.equal(eligible[0]!.label, "healthy");
});
