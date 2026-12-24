/**
 * In-process single-flight for identical concurrent requests.
 *
 * The exact-match cache only helps once a response exists; a burst of N
 * identical prompts arriving together all miss and all pay for their own
 * upstream call. This collapses them into one call whose result every
 * waiter shares.
 *
 * Scope is deliberately per-process, not cross-replica via Redis: a
 * distributed lock would add a round trip plus a lock-expiry failure mode
 * to the hot path to save at most (replicas - 1) duplicate calls, and the
 * cache already catches repeats a moment later.
 *
 * Only ever keyed by the exact-match cache key, which already includes the
 * team id -- so one team can never be served another team's response.
 */

export interface SingleFlight<T> {
  /** Runs fn, or joins an identical in-flight call. Returns whether it joined. */
  run(key: string, fn: () => Promise<T>): Promise<{ value: T; joined: boolean }>;
  inFlight(): number;
}

export function createSingleFlight<T>(): SingleFlight<T> {
  const inFlight = new Map<string, Promise<T>>();

  return {
    async run(key, fn) {
      const existing = inFlight.get(key);
      if (existing) {
        // A rejection propagates to every joiner; each then takes its own
        // failure path (failover, refund) independently, exactly as it
        // would have without coalescing.
        return { value: await existing, joined: true };
      }

      const promise = fn();
      inFlight.set(key, promise);
      try {
        return { value: await promise, joined: false };
      } finally {
        // Cleared in finally, not after a success: leaving a rejected
        // promise in the map would make every later identical request
        // replay the same cached failure forever.
        inFlight.delete(key);
      }
    },

    inFlight() {
      return inFlight.size;
    },
  };
}
