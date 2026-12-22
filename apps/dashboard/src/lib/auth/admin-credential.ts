import { verifyPassword } from "./password";

/**
 * v1 scope has no multi-user SSO/RBAC (SRS 1.3 non-goal) — one admin
 * credential, configured via env, is the whole control-plane identity.
 * ADMIN_PASSWORD_HASH is produced by hashPassword(); never store a raw
 * password in the environment.
 */
export async function verifyAdminCredential(username: string, password: string): Promise<boolean> {
  const expectedUsername = process.env.ADMIN_USERNAME;
  const expectedHash = process.env.ADMIN_PASSWORD_HASH;

  if (!expectedUsername || !expectedHash) {
    throw new Error("ADMIN_USERNAME and ADMIN_PASSWORD_HASH must be set");
  }

  if (username !== expectedUsername) {
    // Still run verifyPassword against a dummy hash-shaped value so the
    // response time doesn't leak whether the username was correct.
    await verifyPassword(password, `${"0".repeat(32)}:${"0".repeat(128)}`);
    return false;
  }

  return verifyPassword(password, expectedHash);
}

export const ADMIN_ID = "admin";
