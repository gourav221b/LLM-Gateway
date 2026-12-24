import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { createDbClient, teams } from "@llm-gateway/db";
import { requireAdmin } from "../../../../lib/auth/require-admin";
import { recordAuditEvent } from "../../../../lib/auth/audit";
import { publishSnapshotInvalidation } from "../../../../lib/auth/snapshot-invalidate";

function getDb() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is required");
  return createDbClient(connectionString);
}

const createTeamSchema = z.object({
  id: z
    .string()
    .min(1)
    .max(64)
    // Used verbatim in Redis budget keys (budget:{teamId}:yyyymm), so keep it
    // to characters that can't break key parsing or hashtag-based slotting.
    .regex(/^[a-z0-9][a-z0-9-]*$/, "lowercase letters, digits and hyphens only"),
  name: z.string().min(1).max(200),
  // Must be > 0: reserve.lua compares cost against this unconditionally, so a
  // budget of 0 rejects every request rather than meaning "unlimited".
  monthlyBudgetUsd: z.number().positive(),
  failMode: z.enum(["fail_open", "fail_closed"]),
});

export async function GET(request: NextRequest): Promise<NextResponse> {
  const auth = await requireAdmin(request);
  if ("response" in auth) return auth.response;

  const db = getDb();
  return NextResponse.json({ teams: await db.select().from(teams) });
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const auth = await requireAdmin(request);
  if ("response" in auth) return auth.response;

  const parsed = createTeamSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid_request", details: parsed.error.issues }, { status: 400 });
  }

  const db = getDb();

  try {
    await db.insert(teams).values({
      id: parsed.data.id,
      name: parsed.data.name,
      // Dollars in, micros stored: the gateway does all budget arithmetic in
      // integer micros, never floats. Rounded up so a sub-micro budget can
      // never land on 0, which reserve.lua would read as "reject everything".
      monthlyBudgetUsdMicros: Math.max(1, Math.round(parsed.data.monthlyBudgetUsd * 1_000_000)),
      failMode: parsed.data.failMode,
    });
  } catch (err) {
    // A duplicate id is a user error, not a server fault.
    if (String(err).includes("duplicate key")) {
      return NextResponse.json({ error: "team_already_exists" }, { status: 409 });
    }
    throw err;
  }

  await publishSnapshotInvalidation();
  await recordAuditEvent({
    actorId: auth.session.adminId,
    action: "admin.team_created",
    targetType: "team",
    targetId: parsed.data.id,
    metadata: { monthlyBudgetUsd: parsed.data.monthlyBudgetUsd, failMode: parsed.data.failMode },
  });

  return NextResponse.json({ id: parsed.data.id }, { status: 201 });
}
