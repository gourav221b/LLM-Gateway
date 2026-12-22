import { test } from "node:test";
import assert from "node:assert";
import type { VirtualKey } from "@llm-gateway/contracts";
import { authenticate, buildSnapshot, hashVirtualKey, SnapshotStore, type Team } from "./snapshot.js";

function makeKey(overrides: Partial<VirtualKey> = {}): VirtualKey {
  return {
    id: "key-1",
    teamId: "team-1",
    keyHash: hashVirtualKey("sk-gw-raw-test-key"),
    prefix: "sk-gw-raw",
    allowedAliases: ["chat-fast"],
    rpmLimit: 60,
    tpmLimit: 100000,
    revokedAt: null,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

function makeTeam(overrides: Partial<Team> = {}): Team {
  return {
    id: "team-1",
    name: "Test Team",
    monthlyBudgetUsdMicros: 10_000_000,
    failMode: "fail_closed",
    status: "active",
    ...overrides,
  };
}

test("hashVirtualKey is deterministic and produces a sha256 hex digest", () => {
  const h1 = hashVirtualKey("sk-gw-abc");
  const h2 = hashVirtualKey("sk-gw-abc");
  assert.equal(h1, h2);
  assert.match(h1, /^[0-9a-f]{64}$/);
});

test("hashVirtualKey produces different hashes for different inputs", () => {
  assert.notEqual(hashVirtualKey("sk-gw-a"), hashVirtualKey("sk-gw-b"));
});

test("authenticate rejects a missing Authorization header", () => {
  const snapshot = buildSnapshot([], [], [], 1);
  const result = authenticate(snapshot, undefined);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.status, 401);
    assert.equal(result.reason, "missing_bearer_token");
  }
});

test("authenticate rejects a non-Bearer Authorization header", () => {
  const snapshot = buildSnapshot([], [], [], 1);
  const result = authenticate(snapshot, "Basic dXNlcjpwYXNz");
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "missing_bearer_token");
});

test("authenticate rejects an unknown key", () => {
  const snapshot = buildSnapshot([], [], [], 1);
  const result = authenticate(snapshot, "Bearer sk-gw-does-not-exist");
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.status, 401);
    assert.equal(result.reason, "unknown_key");
  }
});

test("authenticate rejects a revoked key", () => {
  const key = makeKey({ revokedAt: new Date().toISOString() });
  const team = makeTeam();
  const snapshot = buildSnapshot([key], [team], [], 1);
  const result = authenticate(snapshot, "Bearer sk-gw-raw-test-key");
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.status, 403);
    assert.equal(result.reason, "revoked_key");
  }
});

test("authenticate rejects a key whose team is suspended", () => {
  const key = makeKey();
  const team = makeTeam({ status: "suspended" });
  const snapshot = buildSnapshot([key], [team], [], 1);
  const result = authenticate(snapshot, "Bearer sk-gw-raw-test-key");
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.status, 403);
    assert.equal(result.reason, "team_suspended");
  }
});

test("authenticate accepts a valid key with an active team", () => {
  const key = makeKey();
  const team = makeTeam();
  const snapshot = buildSnapshot([key], [team], [], 1);
  const result = authenticate(snapshot, "Bearer sk-gw-raw-test-key");
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.virtualKey.id, "key-1");
    assert.equal(result.team.id, "team-1");
  }
});

test("SnapshotStore starts unloaded and reflects replace()", () => {
  const store = new SnapshotStore();
  assert.equal(store.loaded, false);
  store.replace(buildSnapshot([], [], [], 1));
  assert.equal(store.loaded, true);
  assert.equal(store.get().version, 1);
});
