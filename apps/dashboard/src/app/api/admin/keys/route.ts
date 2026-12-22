import { NextRequest, NextResponse } from "next/server";
import { randomBytes, createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { createDbClient, apiKeys } from "@llm-gateway/db";
import { requireAdmin } from "../../../../lib/auth/require-admin";
import { recordAuditEvent } from "../../../../lib/auth/audit";
import { publishSnapshotInvalidation } from "../../../../lib/auth/snapshot-invalidate";

function getDb() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is required");
  return createDbClient(connectionString);
}

const createKeySchema = z.object({
  teamId: z.string().min(1),
  allowedAliases: z.array(z.string()).min(1),
  rpmLimit: z.number().int().positive(),
  tpmLimit: z.number().int().positive(),
});

export async function GET(request: NextRequest): Promise<NextResponse> {
  const auth = await requireAdmin(request);
  if ("response" in auth) return auth.response;

  const db = getDb();
  const rows = await db.select().from(apiKeys);

  // Never return keyHash — it's sensitive enough to withhold even from an
  // authenticated admin view; revocation/lookup doesn't need it rendered.
  const sanitized = rows.map(({ keyHash: _keyHash, ...rest }) => rest);
  return NextResponse.json({ keys: sanitized });
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const auth = await requireAdmin(request);
  if ("response" in auth) return auth.response;

  const parsed = createKeySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid_request", details: parsed.error.issues }, { status: 400 });
  }

  const rawKey = `sk-gw-${randomBytes(24).toString("base64url")}`;
  const keyHash = createHash("sha256").update(rawKey, "utf8").digest("hex");
  const id = randomUUID();

  const db = getDb();
  await db.insert(apiKeys).values({
    id,
    teamId: parsed.data.teamId,
    keyHash,
    prefix: rawKey.slice(0, 11),
    allowedAliases: parsed.data.allowedAliases,
    rpmLimit: parsed.data.rpmLimit,
    tpmLimit: parsed.data.tpmLimit,
    revokedAt: null,
  });

  await publishSnapshotInvalidation();
  await recordAuditEvent({
    actorId: auth.session.adminId,
    action: "admin.key_created",
    targetType: "api_key",
    targetId: id,
    metadata: { teamId: parsed.data.teamId },
  });

  // The raw key is returned exactly once, here, and never again — the
  // database only ever holds its hash from this point forward.
  return NextResponse.json({ id, rawKey }, { status: 201 });
}
