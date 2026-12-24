import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { createDbClient, modelAliases, aliasTargets } from "@llm-gateway/db";
import { requireAdmin } from "../../../../lib/auth/require-admin";
import { recordAuditEvent } from "../../../../lib/auth/audit";
import { publishSnapshotInvalidation } from "../../../../lib/auth/snapshot-invalidate";
import { aliasInputSchema } from "../../../../lib/aliases/aliases";

function getDb() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is required");
  return createDbClient(connectionString);
}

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

  const parsed = aliasInputSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid_request", details: parsed.error.issues }, { status: 400 });
  }

  const db = getDb();

  // Aliases are versioned and immutable once written (append-only) so an
  // in-flight gateway snapshot never observes a half-updated chain; a new
  // edit is always a new version, never a mutation of an existing one.
  const existing = await db.select().from(modelAliases).where(eq(modelAliases.alias, parsed.data.alias));
  const currentMax = Math.max(0, ...existing.map((row) => row.version));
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
    action: nextVersion === 1 ? "admin.alias_created" : "admin.alias_updated",
    targetType: "model_alias",
    targetId: parsed.data.alias,
    metadata: { version: nextVersion, targetCount: parsed.data.targets.length },
  });

  return NextResponse.json({ alias: parsed.data.alias, version: nextVersion }, { status: 201 });
}
