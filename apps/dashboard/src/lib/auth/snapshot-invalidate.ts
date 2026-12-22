import { Redis } from "ioredis";

const SNAPSHOT_INVALIDATE_CHANNEL = "llm-gateway:snapshot:invalidate";

let redisClient: Redis | undefined;

function getRedis(): Redis {
  if (!redisClient) {
    redisClient = new Redis(process.env.REDIS_URL ?? "redis://127.0.0.1:6379", {
      maxRetriesPerRequest: 2,
    });
  }
  return redisClient;
}

export async function publishSnapshotInvalidation(): Promise<void> {
  await getRedis().publish(SNAPSHOT_INVALIDATE_CHANNEL, "invalidate");
}
