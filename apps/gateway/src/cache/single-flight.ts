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
 * team id and every output-affecting parameter -- so one team can never be
 * served another team's response, and a request with different max_tokens
 * never shares another's live call.
 *
 * Waiters are reference-counted: the shared upstream call is driven by its
 * own AbortController, and is cancelled only when EVERY waiter has gone.
 * Tying it to the leader's signal would let one client disconnecting kill a
 * response the other waiters were still waiting for.
 */

export interface SingleFlight<T> {
  /**
   * Runs fn, or joins an identical in-flight call. `fn` receives a signal
   * that aborts only once every waiter has abandoned the call -- never when
   * one caller alone disconnects.
   */
  run(
    key: string,
    fn: (signal: AbortSignal) => Promise<T>,
    callerSignal?: AbortSignal,
  ): Promise<{ value: T; joined: boolean }>;
  inFlight(): number;
}

interface Entry<T> {
  promise: Promise<T>;
  controller: AbortController;
  waiters: number;
}

export function createSingleFlight<T>(): SingleFlight<T> {
  const inFlight = new Map<string, Entry<T>>();

  return {
    async run(key, fn, callerSignal) {
      // Checked before anything else: a caller that has already gone must
      // not become the leader and start upstream work nobody will receive.
      if (callerSignal?.aborted) throw new DOMException("aborted", "AbortError");

      let entry = inFlight.get(key);
      const joined = entry !== undefined;

      if (!entry) {
        // The shared call gets its OWN controller, not the leader's. The
        // leader is just the first waiter; it has no special claim on
        // cancelling work the others are also waiting for.
        const controller = new AbortController();
        entry = { promise: undefined as unknown as Promise<T>, controller, waiters: 0 };
        entry.promise = fn(controller.signal);
        inFlight.set(key, entry);
      }

      entry.waiters += 1;
      const current = entry;

      const onAbandon = (): void => {
        current.waiters -= 1;
        // Only the last waiter leaving cancels the upstream call.
        if (current.waiters <= 0) current.controller.abort();
      };

      try {
        if (!callerSignal) {
          // A rejection propagates to every waiter; each then takes its own
          // failure path (failover, refund) independently, exactly as it
          // would have without coalescing.
          return { value: await current.promise, joined };
        }

        // Race the shared call against this caller's own disconnect, so one
        // client going away returns control to ITS handler without
        // disturbing the shared call the others still want.
        const abandoned = new Promise<never>((_, reject) => {
          if (callerSignal.aborted) {
            reject(new DOMException("aborted", "AbortError"));
            return;
          }
          callerSignal.addEventListener(
            "abort",
            () => reject(new DOMException("aborted", "AbortError")),
            { once: true },
          );
        });
        return { value: await Promise.race([current.promise, abandoned]), joined };
      } catch (err) {
        onAbandon();
        throw err;
      } finally {
        // Cleared once the leader's work settles, not after a success:
        // leaving a rejected promise in the map would make every later
        // identical request replay the same cached failure forever.
        if (!joined && inFlight.get(key) === current) inFlight.delete(key);
      }
    },

    inFlight() {
      return inFlight.size;
    },
  };
}
