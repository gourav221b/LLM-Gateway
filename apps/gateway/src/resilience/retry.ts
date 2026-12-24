import type { DispatchError } from "../adapters/types.js";

/**
 * Same-target retry with exponential backoff and full jitter.
 *
 * Sits between "try once, fail over" (the previous behaviour) and failover:
 * a provider's transient 429/503 is usually gone in a few hundred
 * milliseconds, and retrying the already-warm target beats falling over to
 * a different model that answers differently.
 *
 * Only ever applied BEFORE the first byte. Once content is streaming there
 * is no safe retry -- the caller has already seen a partial answer.
 */

const RETRYABLE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

export interface RetryPolicy {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  // 2 means one retry. More than that and a slow provider turns into a
  // latency amplifier for every caller behind it.
  maxAttempts: 2,
  baseDelayMs: 200,
  maxDelayMs: 2_000,
};

export function isRetryable(err: unknown): boolean {
  if (typeof err !== "object" || err === null || !("kind" in err)) return false;
  const e = err as DispatchError;
  if (e.kind !== "pre_byte_error") return false;
  return RETRYABLE_STATUSES.has(e.status);
}

/**
 * Full jitter (AWS's "Exponential Backoff and Jitter"): a random delay in
 * [0, backoff] rather than backoff itself. Equal-jitter still leaves every
 * client in a thundering herd waking within the same narrow band, which is
 * the whole failure this is meant to avoid.
 */
export function backoffDelayMs(
  attempt: number,
  policy: RetryPolicy = DEFAULT_RETRY_POLICY,
  random: () => number = Math.random,
): number {
  const exponential = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** attempt);
  return Math.floor(random() * exponential);
}

/**
 * Honours a provider's own Retry-After when it is short enough to be worth
 * waiting for; a long one means "come back much later", which is the
 * circuit breaker's job, not a retry's.
 */
export function retryDelayMs(
  err: unknown,
  attempt: number,
  policy: RetryPolicy = DEFAULT_RETRY_POLICY,
  random: () => number = Math.random,
): number | undefined {
  if (!isRetryable(err)) return undefined;
  const e = err as Extract<DispatchError, { kind: "pre_byte_error" }>;
  if (e.retryAfterSeconds !== undefined && Number.isFinite(e.retryAfterSeconds)) {
    const afterMs = e.retryAfterSeconds * 1_000;
    if (afterMs > policy.maxDelayMs) return undefined;
    return afterMs;
  }
  return backoffDelayMs(attempt, policy, random);
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    // A client that disconnected during the backoff must not keep the
    // handler (and its quota hold) alive for the rest of the delay.
    function onAbort(): void {
      clearTimeout(timer);
      reject(new DOMException("aborted", "AbortError"));
    }
    if (signal?.aborted) {
      clearTimeout(timer);
      reject(new DOMException("aborted", "AbortError"));
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
