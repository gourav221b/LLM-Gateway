import { test } from "node:test";
import assert from "node:assert";
import type { ModelAlias, VirtualKey } from "@llm-gateway/contracts";
import { buildSnapshot } from "../auth/snapshot.js";
import { resolveTargets } from "./resolve.js";

function makeVirtualKey(allowedAliases: [string, ...string[]]): VirtualKey {
  return {
    id: "key-1",
    teamId: "team-1",
    keyHash: "hash",
    prefix: "sk-gw-",
    allowedAliases,
    rpmLimit: 60,
    tpmLimit: 100000,
    revokedAt: null,
    createdAt: new Date().toISOString(),
  };
}

const sampleAlias: ModelAlias = {
  alias: "chat-fast",
  version: 1,
  strategy: "priority",
  targets: [
    { provider: "groq", model: "llama-3-8b", priority: 0, timeoutMs: 5000, maxTokensCap: 4096 },
    { provider: "gemini", model: "gemini-1.5-flash", priority: 1, timeoutMs: 8000, maxTokensCap: 8192 },
  ],
};

test("resolveTargets returns the alias's ordered targets when the key is allowed", () => {
  const snapshot = buildSnapshot([], [], [sampleAlias], 1);
  const key = makeVirtualKey(["chat-fast"]);
  const result = resolveTargets(snapshot, key, "chat-fast");
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.targets.length, 2);
    assert.equal(result.targets[0]!.provider, "groq");
    assert.equal(result.targets[1]!.provider, "gemini");
  }
});

test("resolveTargets rejects an alias the key's allowedAliases does not include", () => {
  const snapshot = buildSnapshot([], [], [sampleAlias], 1);
  const key = makeVirtualKey(["some-other-alias"]);
  const result = resolveTargets(snapshot, key, "chat-fast");
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.status, 403);
    assert.equal(result.reason, "alias_not_allowed_for_key");
  }
});

test("resolveTargets rejects a model string that is neither a known alias nor allowed", () => {
  const snapshot = buildSnapshot([], [], [], 1);
  const key = makeVirtualKey(["chat-fast"]);
  const result = resolveTargets(snapshot, key, "chat-fast");
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "unknown_alias");
});

test("resolveTargets allows direct provider/model pass-through only when explicitly in allowedAliases", () => {
  const snapshot = buildSnapshot([], [], [], 1);
  const key = makeVirtualKey(["groq/llama-3-70b"]);
  const result = resolveTargets(snapshot, key, "groq/llama-3-70b");
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.targets.length, 1);
    assert.equal(result.targets[0]!.provider, "groq");
    assert.equal(result.targets[0]!.model, "llama-3-70b");
  }
});

test("resolveTargets rejects direct pass-through for a provider/model not in allowedAliases", () => {
  const snapshot = buildSnapshot([], [], [], 1);
  const key = makeVirtualKey(["chat-fast"]);
  const result = resolveTargets(snapshot, key, "groq/llama-3-70b");
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.status, 403);
});

test("resolveTargets rejects an unregistered provider prefix as a pass-through attempt", () => {
  const snapshot = buildSnapshot([], [], [], 1);
  const key = makeVirtualKey(["openai/gpt-4"]);
  const result = resolveTargets(snapshot, key, "openai/gpt-4");
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "unknown_alias");
});
