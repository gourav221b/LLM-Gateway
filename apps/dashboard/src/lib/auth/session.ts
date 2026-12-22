import { SignJWT, jwtVerify } from "jose";

const SESSION_COOKIE_NAME = "llm_gateway_session";
const SESSION_TTL_SECONDS = 60 * 60 * 4; // 4 hours

function getSessionSecret(): Uint8Array {
  const secret = process.env.SESSION_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error("SESSION_SECRET must be set and at least 32 characters long");
  }
  return new TextEncoder().encode(secret);
}

export interface SessionPayload {
  adminId: string;
  csrfToken: string;
}

export async function createSessionToken(payload: SessionPayload): Promise<string> {
  return new SignJWT({ adminId: payload.adminId, csrfToken: payload.csrfToken })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(`${SESSION_TTL_SECONDS}s`)
    .sign(getSessionSecret());
}

export async function verifySessionToken(token: string): Promise<SessionPayload | null> {
  try {
    const { payload } = await jwtVerify(token, getSessionSecret());
    if (typeof payload.adminId !== "string" || typeof payload.csrfToken !== "string") return null;
    return { adminId: payload.adminId, csrfToken: payload.csrfToken };
  } catch {
    return null;
  }
}

export const SESSION_COOKIE = {
  name: SESSION_COOKIE_NAME,
  maxAgeSeconds: SESSION_TTL_SECONDS,
};
