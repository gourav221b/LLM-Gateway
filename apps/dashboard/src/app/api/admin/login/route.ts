import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { verifyAdminCredential, ADMIN_ID } from "../../../../lib/auth/admin-credential";
import { createSessionToken, SESSION_COOKIE } from "../../../../lib/auth/session";
import { generateCsrfToken, CSRF_COOKIE_NAME } from "../../../../lib/auth/csrf";
import { recordLoginAttempt, clearLoginAttempts } from "../../../../lib/auth/rate-limit";
import { recordAuditEvent } from "../../../../lib/auth/audit";

const loginBodySchema = z.object({
  username: z.string().min(1).max(256),
  password: z.string().min(1).max(512),
});

function clientKeyFor(request: NextRequest): string {
  return request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const clientKey = clientKeyFor(request);

  const attempt = await recordLoginAttempt(clientKey);
  if (!attempt.allowed) {
    return NextResponse.json(
      { error: "too_many_attempts" },
      { status: 429, headers: { "Retry-After": String(attempt.retryAfterSeconds) } },
    );
  }

  const parsed = loginBodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }

  const { username, password } = parsed.data;
  const valid = await verifyAdminCredential(username, password);
  if (!valid) {
    await recordAuditEvent({
      actorId: username,
      action: "admin.login_failed",
      targetType: "admin_session",
      targetId: clientKey,
    });
    return NextResponse.json({ error: "invalid_credentials" }, { status: 401 });
  }

  await clearLoginAttempts(clientKey);

  const csrfToken = generateCsrfToken();
  const sessionToken = await createSessionToken({ adminId: ADMIN_ID, csrfToken });

  await recordAuditEvent({
    actorId: ADMIN_ID,
    action: "admin.login_succeeded",
    targetType: "admin_session",
    targetId: clientKey,
  });

  const response = NextResponse.json({ ok: true });

  response.cookies.set(SESSION_COOKIE.name, sessionToken, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_COOKIE.maxAgeSeconds,
  });

  // Readable by client JS so it can be echoed back in the CSRF header;
  // this is the "double-submit" half of the pattern, not a secret on its own.
  response.cookies.set(CSRF_COOKIE_NAME, csrfToken, {
    httpOnly: false,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_COOKIE.maxAgeSeconds,
  });

  return response;
}
