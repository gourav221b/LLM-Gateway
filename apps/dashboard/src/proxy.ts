import { NextRequest, NextResponse } from "next/server";
import { verifySessionToken, SESSION_COOKIE } from "./lib/auth/session";
import { CSRF_COOKIE_NAME, CSRF_HEADER_NAME, csrfTokensMatch } from "./lib/auth/csrf";

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const PUBLIC_PATHS = new Set(["/login", "/api/admin/login"]);

export async function proxy(request: NextRequest): Promise<NextResponse> {
  const { pathname } = request.nextUrl;

  const isProtected = pathname.startsWith("/admin") || pathname.startsWith("/api/admin");
  if (!isProtected || PUBLIC_PATHS.has(pathname)) {
    return addSecurityHeaders(NextResponse.next());
  }

  const sessionCookie = request.cookies.get(SESSION_COOKIE.name)?.value;
  const session = sessionCookie ? await verifySessionToken(sessionCookie) : null;

  if (!session) {
    if (pathname.startsWith("/api/")) {
      return addSecurityHeaders(NextResponse.json({ error: "unauthenticated" }, { status: 401 }));
    }
    const loginUrl = new URL("/login", request.url);
    return addSecurityHeaders(NextResponse.redirect(loginUrl));
  }

  if (MUTATING_METHODS.has(request.method)) {
    const headerToken = request.headers.get(CSRF_HEADER_NAME) ?? undefined;
    if (!csrfTokensMatch(headerToken, session.csrfToken)) {
      return addSecurityHeaders(NextResponse.json({ error: "csrf_mismatch" }, { status: 403 }));
    }
  }

  return addSecurityHeaders(NextResponse.next());
}

function addSecurityHeaders(response: NextResponse): NextResponse {
  response.headers.set("X-Frame-Options", "DENY");
  response.headers.set("X-Content-Type-Options", "nosniff");
  response.headers.set("Referrer-Policy", "same-origin");
  return response;
}

export const config = {
  matcher: ["/admin/:path*", "/api/admin/:path*"],
};
