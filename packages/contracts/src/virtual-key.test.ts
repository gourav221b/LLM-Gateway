import { test } from "node:test";
import assert from "node:assert";
import { virtualKeySchema } from "./virtual-key.js";

function validKey(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "key-1",
    teamId: "team-1",
    keyHash: "a".repeat(64),
    prefix: "sk-gw-abc",
    allowedAliases: ["chat-fast"],
    rpmLimit: 60,
    tpmLimit: 100000,
    revokedAt: null,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

test("virtualKeySchema accepts a well-formed active key", () => {
  const result = virtualKeySchema.safeParse(validKey());
  assert.equal(result.success, true);
});

test("virtualKeySchema accepts a revoked key with an ISO timestamp", () => {
  const result = virtualKeySchema.safeParse(validKey({ revokedAt: new Date().toISOString() }));
  assert.equal(result.success, true);
});

test("virtualKeySchema rejects an empty allowedAliases list", () => {
  const result = virtualKeySchema.safeParse(validKey({ allowedAliases: [] }));
  assert.equal(result.success, false);
});

test("virtualKeySchema rejects a non-positive rpmLimit", () => {
  const result = virtualKeySchema.safeParse(validKey({ rpmLimit: 0 }));
  assert.equal(result.success, false);
});

test("virtualKeySchema rejects a malformed createdAt", () => {
  const result = virtualKeySchema.safeParse(validKey({ createdAt: "not-a-date" }));
  assert.equal(result.success, false);
});
