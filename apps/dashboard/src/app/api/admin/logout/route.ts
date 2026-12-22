import { NextResponse } from "next/server";
import { SESSION_COOKIE } from "../../../../lib/auth/session";
import { CSRF_COOKIE_NAME } from "../../../../lib/auth/csrf";

export async function POST(): Promise<NextResponse> {
  const response = NextResponse.json({ ok: true });
  response.cookies.delete(SESSION_COOKIE.name);
  response.cookies.delete(CSRF_COOKIE_NAME);
  return response;
}
