import { test } from "node:test";
import assert from "node:assert";
import { backoffDelayMs, isRetryable, retryDelayMs, sleep, DEFAULT_RETRY_POLICY } from "./retry.js";

test("transient upstream statuses are retryable", () => {
  for (const status of [408, 429, 500, 502, 503, 504]) {
    assert.ok(isRetryable({ kind: "pre_byte_error", status }), `${status} should retry`);
  }
});

test("client errors are not retryable", () => {
  for (const status of [400, 401, 403, 404, 422]) {
    assert.ok(!isRetryable({ kind: "pre_byte_error", status }), `${status} must not retry`);
  }
});

test("a mid-stream error is never retryable", () => {
  // The client has already seen bytes; there is no safe retry.
  assert.ok(!isRetryable({ kind: "mid_stream_error", message: "dropped" }));
});

test("non-dispatch errors are not retryable", () => {
  assert.ok(!isRetryable(new Error("boom")));
  assert.ok(!isRetryable(undefined));
  assert.ok(!isRetryable(null));
});

test("backoff grows exponentially and is capped", () => {
  const maxRandom = (): number => 1;
  const d0 = backoffDelayMs(0, DEFAULT_RETRY_POLICY, maxRandom);
  const d1 = backoffDelayMs(1, DEFAULT_RETRY_POLICY, maxRandom);
  assert.equal(d1, d0 * 2);
  assert.ok(backoffDelayMs(20, DEFAULT_RETRY_POLICY, maxRandom) <= DEFAULT_RETRY_POLICY.maxDelayMs);
});

test("jitter spreads retries instead of synchronising them", () => {
  const delays = new Set(Array.from({ length: 50 }, () => backoffDelayMs(3)));
  assert.ok(delays.size > 5, "full jitter must produce a spread, not one value");
});

test("a short Retry-After is honoured exactly", () => {
  assert.equal(retryDelayMs({ kind: "pre_byte_error", status: 429, retryAfterSeconds: 1 }, 0), 1_000);
});

test("a long Retry-After defers to the circuit breaker instead of retrying", () => {
  assert.equal(retryDelayMs({ kind: "pre_byte_error", status: 429, retryAfterSeconds: 600 }, 0), undefined);
});

test("sleep rejects immediately when the signal is already aborted", async () => {
  const c = new AbortController();
  c.abort();
  await assert.rejects(() => sleep(1000, c.signal), { name: "AbortError" });
});

test("sleep rejects when aborted mid-wait rather than holding the quota open", async () => {
  const c = new AbortController();
  const p = sleep(5_000, c.signal);
  setTimeout(() => c.abort(), 5);
  await assert.rejects(() => p, { name: "AbortError" });
});

test("sleep resolves normally with no signal", async () => {
  await assert.doesNotReject(() => sleep(1));
});
