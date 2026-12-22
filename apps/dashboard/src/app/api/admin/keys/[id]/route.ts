import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { createDbClient, apiKeys } from "@llm-gateway/db";
import { requireAdmin } from "../../../../../lib/auth/require-admin";
import { recordAuditEvent } from "../../../../../lib/auth/audit";
import { publishSnapshotInvalidation } from "../../../../../lib/auth/snapshot-invalidate";

function getDb() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is required");
  return createDbClient(connectionString);
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const auth = await requireAdmin(request);
  if ("response" in auth) return auth.response;

  const { id } = await params;
  const db = getDb();

  await db.update(apiKeys).set({ revokedAt: new Date() }).where(eq(apiKeys.id, id));
  await publishSnapshotInvalidation();
  await recordAuditEvent({
    actorId: auth.session.adminId,
    action: "admin.key_revoked",
    targetType: "api_key",
    targetId: id,
  });

  return NextResponse.json({ ok: true });
}
