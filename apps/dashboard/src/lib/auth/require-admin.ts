import { NextRequest, NextResponse } from "next/server";
import { verifySessionToken, SESSION_COOKIE, type SessionPayload } from "./session";

export async function requireAdmin(
  request: NextRequest,
): Promise<{ session: SessionPayload } | { response: NextResponse }> {
  const token = request.cookies.get(SESSION_COOKIE.name)?.value;
  const session = token ? await verifySessionToken(token) : null;

  if (!session) {
    return { response: NextResponse.json({ error: "unauthenticated" }, { status: 401 }) };
  }

  return { session };
}
