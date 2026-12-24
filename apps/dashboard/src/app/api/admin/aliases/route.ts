import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createDbClient, modelAliases, aliasTargets } from "@llm-gateway/db";
import { requireAdmin } from "../../../../lib/auth/require-admin";
import { recordAuditEvent } from "../../../../lib/auth/audit";
import { publishSnapshotInvalidation } from "../../../../lib/auth/snapshot-invalidate";

function getDb() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is required");
  return createDbClient(connectionString);
}

const targetSchema = z.object({
  provider: z.enum(["groq", "openrouter", "gemini"]),
  model: z.string().min(1),
  priority: z.number().int().nonnegative(),
  timeoutMs: z.number().int().positive(),
  maxTokensCap: z.number().int().positive(),
  // Optional: omit it and the target is routed purely by priority.
  tier: z.enum(["cheap", "standard", "deep"]).optional(),
});

const createAliasSchema = z.object({
  alias: z.string().min(1),
  strategy: z.enum(["priority", "round_robin"]),
  targets: z.array(targetSchema).min(1),
});

export async function GET(request: NextRequest): Promise<NextResponse> {
  const auth = await requireAdmin(request);
  if ("response" in auth) return auth.response;

  const db = getDb();
  const [aliasRows, targetRows] = await Promise.all([
    db.select().from(modelAliases),
    db.select().from(aliasTargets),
  ]);

  return NextResponse.json({ aliases: aliasRows, targets: targetRows });
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const auth = await requireAdmin(request);
  if ("response" in auth) return auth.response;

  const parsed = createAliasSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid_request", details: parsed.error.issues }, { status: 400 });
  }

  const db = getDb();

  // Aliases are versioned and immutable once written (append-only) so an
  // in-flight gateway snapshot never observes a half-updated chain; a new
  // edit is always a new version, never a mutation of an existing one.
  const existing = await db.select().from(modelAliases);
  const currentMax = Math.max(
    0,
    ...existing.filter((row) => row.alias === parsed.data.alias).map((row) => row.version),
  );
  const nextVersion = currentMax + 1;

  await db.insert(modelAliases).values({
    alias: parsed.data.alias,
    version: nextVersion,
    strategy: parsed.data.strategy,
  });

  await db.insert(aliasTargets).values(
    parsed.data.targets.map((target) => ({
      id: randomUUID(),
      alias: parsed.data.alias,
      aliasVersion: nextVersion,
      ...target,
    })),
  );

  await publishSnapshotInvalidation();
  await recordAuditEvent({
    actorId: auth.session.adminId,
    action: "admin.alias_created",
    targetType: "model_alias",
    targetId: parsed.data.alias,
    metadata: { version: nextVersion },
  });

  return NextResponse.json({ alias: parsed.data.alias, version: nextVersion }, { status: 201 });
}
