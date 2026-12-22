import { test, before } from "node:test";
import assert from "node:assert";

before(() => {
  process.env.SESSION_SECRET = "test-session-secret-at-least-32-characters-long";
});

test("createSessionToken + verifySessionToken round-trips the payload", async () => {
  const { createSessionToken, verifySessionToken } = await import("./session.js");
  const token = await createSessionToken({ adminId: "admin", csrfToken: "abc123" });
  const verified = await verifySessionToken(token);
  assert.deepEqual(verified, { adminId: "admin", csrfToken: "abc123" });
});

test("verifySessionToken rejects a tampered token", async () => {
  const { createSessionToken, verifySessionToken } = await import("./session.js");
  const token = await createSessionToken({ adminId: "admin", csrfToken: "abc123" });
  const tampered = `${token.slice(0, -4)}xxxx`;
  const verified = await verifySessionToken(tampered);
  assert.equal(verified, null);
});

test("verifySessionToken rejects garbage input", async () => {
  const { verifySessionToken } = await import("./session.js");
  assert.equal(await verifySessionToken("not-a-jwt-at-all"), null);
});

test("verifySessionToken rejects an empty string", async () => {
  const { verifySessionToken } = await import("./session.js");
  assert.equal(await verifySessionToken(""), null);
});
