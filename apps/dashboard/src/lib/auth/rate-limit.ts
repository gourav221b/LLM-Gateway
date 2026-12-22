import { Redis } from "ioredis";

let redisClient: Redis | undefined;

function getRedis(): Redis {
  if (!redisClient) {
    redisClient = new Redis(process.env.REDIS_URL ?? "redis://127.0.0.1:6379", {
      maxRetriesPerRequest: 2,
    });
  }
  return redisClient;
}

const MAX_ATTEMPTS = 5;
const WINDOW_SECONDS = 15 * 60;

/** Keyed by a coarse client identifier (IP); never by the attempted username,
 * which would let an attacker lock out a known admin account (DoS). */
export async function recordLoginAttempt(clientKey: string): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  const redis = getRedis();
  const key = `login-attempts:{${clientKey}}`;

  const count = await redis.incr(key);
  if (count === 1) {
    await redis.expire(key, WINDOW_SECONDS);
  }

  if (count > MAX_ATTEMPTS) {
    const ttl = await redis.ttl(key);
    return { allowed: false, retryAfterSeconds: ttl > 0 ? ttl : WINDOW_SECONDS };
  }

  return { allowed: true, retryAfterSeconds: 0 };
}

export async function clearLoginAttempts(clientKey: string): Promise<void> {
  const redis = getRedis();
  await redis.del(`login-attempts:{${clientKey}}`);
}
