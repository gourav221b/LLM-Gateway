"use client";

import { CSRF_COOKIE_NAME, CSRF_HEADER_NAME } from "./csrf";

function readCookie(name: string): string | undefined {
  const match = document.cookie.match(new RegExp(`(?:^|; )${name}=([^;]*)`));
  return match ? decodeURIComponent(match[1]!) : undefined;
}

/** fetch() wrapper that attaches the CSRF header from the readable
 * double-submit cookie on every mutating admin request. */
export async function adminFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const method = (init.method ?? "GET").toUpperCase();
  const headers = new Headers(init.headers);

  if (method !== "GET" && method !== "HEAD") {
    const csrfToken = readCookie(CSRF_COOKIE_NAME);
    if (csrfToken) headers.set(CSRF_HEADER_NAME, csrfToken);
  }

  return fetch(input, { ...init, headers, credentials: "same-origin" });
}
