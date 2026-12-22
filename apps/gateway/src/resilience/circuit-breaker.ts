import type { Redis } from "ioredis";

export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

function cooldownKey(provider: string, model: string): string {
  return `cb:cooldown:{${provider}:${model}}`;
}

function failureCountKey(provider: string, model: string): string {
  return `cb:failures:{${provider}:${model}}`;
}

const FAILURE_THRESHOLD = 5;
const FAILURE_WINDOW_SECONDS = 60;
const DEFAULT_COOLDOWN_SECONDS = 30;

export interface CircuitBreaker {
  getState(provider: string, model: string): Promise<CircuitState>;
  /** Filters out targets whose circuit is OPEN or under an active cooldown. */
  filterEligible<T extends { provider: string; model: string }>(targets: T[]): Promise<T[]>;
  recordFailure(provider: string, model: string, retryAfterSeconds?: number): Promise<void>;
  recordSuccess(provider: string, model: string): Promise<void>;
  reset(provider: string, model: string): Promise<void>;
}

export function createCircuitBreaker(redis: Redis): CircuitBreaker {
  return {
    async getState(provider, model) {
      const cooldownActive = await redis.exists(cooldownKey(provider, model));
      return cooldownActive ? "OPEN" : "CLOSED";
    },

    async filterEligible(targets) {
      const eligible: typeof targets = [];
      for (const target of targets) {
        const state = await this.getState(target.provider, target.model);
        if (state !== "OPEN") eligible.push(target);
      }
      return eligible;
    },

    async recordFailure(provider, model, retryAfterSeconds) {
      const key = failureCountKey(provider, model);
      const count = await redis.incr(key);
      if (count === 1) {
        await redis.expire(key, FAILURE_WINDOW_SECONDS);
      }

      if (retryAfterSeconds !== undefined) {
        await redis.set(cooldownKey(provider, model), "1", "EX", Math.max(1, retryAfterSeconds));
        return;
      }

      if (count >= FAILURE_THRESHOLD) {
        await redis.set(cooldownKey(provider, model), "1", "EX", DEFAULT_COOLDOWN_SECONDS);
      }
    },

    async recordSuccess(provider, model) {
      await redis.del(failureCountKey(provider, model));
    },

    async reset(provider, model) {
      await redis.del(cooldownKey(provider, model), failureCountKey(provider, model));
    },
  };
}
