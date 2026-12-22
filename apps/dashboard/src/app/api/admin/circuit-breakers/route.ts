import { NextRequest, NextResponse } from "next/server";
import { Redis } from "ioredis";
import { z } from "zod";
import { requireAdmin } from "../../../../lib/auth/require-admin";
import { recordAuditEvent } from "../../../../lib/auth/audit";

let redisClient: Redis | undefined;
function getRedis(): Redis {
  if (!redisClient) {
    redisClient = new Redis(process.env.REDIS_URL ?? "redis://127.0.0.1:6379", { maxRetriesPerRequest: 2 });
  }
  return redisClient;
}

// Mirrors the key scheme in apps/gateway/src/resilience/circuit-breaker.ts —
// kept in sync manually since this is a read/override surface, not a shared package.
function cooldownKey(provider: string, model: string): string {
  return `cb:cooldown:{${provider}:${model}}`;
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const auth = await requireAdmin(request);
  if ("response" in auth) return auth.response;

  const redis = getRedis();
  const cooldownKeys = await redis.keys("cb:cooldown:*");

  const states = await Promise.all(
    cooldownKeys.map(async (key) => {
      const ttl = await redis.ttl(key);
      const match = /^cb:cooldown:\{(.+):(.+)\}$/.exec(key);
      return {
        provider: match?.[1] ?? "unknown",
        model: match?.[2] ?? "unknown",
        state: "OPEN" as const,
        cooldownSecondsRemaining: ttl,
      };
    }),
  );

  return NextResponse.json({ circuits: states });
}

const resetSchema = z.object({ provider: z.string().min(1), model: z.string().min(1) });

export async function DELETE(request: NextRequest): Promise<NextResponse> {
  const auth = await requireAdmin(request);
  if ("response" in auth) return auth.response;

  const parsed = resetSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }

  const redis = getRedis();
  await redis.del(
    cooldownKey(parsed.data.provider, parsed.data.model),
    `cb:failures:{${parsed.data.provider}:${parsed.data.model}}`,
  );

  await recordAuditEvent({
    actorId: auth.session.adminId,
    action: "admin.circuit_breaker_reset",
    targetType: "circuit_breaker",
    targetId: `${parsed.data.provider}:${parsed.data.model}`,
  });

  return NextResponse.json({ ok: true });
}
