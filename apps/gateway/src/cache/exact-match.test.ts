import { test } from "node:test";
import assert from "node:assert";
import type { ChatCompletionRequest } from "@llm-gateway/contracts";
import { computeCacheKey, shouldBypassCache } from "./exact-match.js";

function baseRequest(overrides: Partial<ChatCompletionRequest> = {}): ChatCompletionRequest {
  return {
    model: "chat-fast",
    messages: [{ role: "user", content: "hello" }],
    ...overrides,
  };
}

test("shouldBypassCache bypasses on explicit header", () => {
  assert.equal(shouldBypassCache(baseRequest(), "bypass"), true);
});

test("shouldBypassCache does not bypass by default", () => {
  assert.equal(shouldBypassCache(baseRequest(), undefined), false);
});

test("shouldBypassCache bypasses above the temperature threshold", () => {
  assert.equal(shouldBypassCache(baseRequest({ temperature: 0.3 }), undefined), true);
});

test("shouldBypassCache does not bypass at or below the temperature threshold", () => {
  assert.equal(shouldBypassCache(baseRequest({ temperature: 0.2 }), undefined), false);
  assert.equal(shouldBypassCache(baseRequest({ temperature: 0 }), undefined), false);
});

test("shouldBypassCache bypasses when tools are present", () => {
  const req = baseRequest({
    tools: [{ type: "function", function: { name: "get_weather" } }],
  });
  assert.equal(shouldBypassCache(req, undefined), true);
});

test("shouldBypassCache bypasses when tool_choice is set to something other than none", () => {
  assert.equal(shouldBypassCache(baseRequest({ tool_choice: "auto" }), undefined), true);
});

test("shouldBypassCache does not bypass when tool_choice is explicitly none", () => {
  assert.equal(shouldBypassCache(baseRequest({ tool_choice: "none" }), undefined), false);
});

test("computeCacheKey is deterministic for identical inputs", () => {
  const req = baseRequest();
  const k1 = computeCacheKey("team-1", "chat-fast", req);
  const k2 = computeCacheKey("team-1", "chat-fast", req);
  assert.equal(k1, k2);
});

test("computeCacheKey isolates by team (no cross-tenant cache sharing)", () => {
  const req = baseRequest();
  const k1 = computeCacheKey("team-1", "chat-fast", req);
  const k2 = computeCacheKey("team-2", "chat-fast", req);
  assert.notEqual(k1, k2);
});

test("computeCacheKey differs when the message content differs", () => {
  const k1 = computeCacheKey("team-1", "chat-fast", baseRequest());
  const k2 = computeCacheKey(
    "team-1",
    "chat-fast",
    baseRequest({ messages: [{ role: "user", content: "different message" }] }),
  );
  assert.notEqual(k1, k2);
});

test("computeCacheKey differs when the alias differs", () => {
  const req = baseRequest();
  const k1 = computeCacheKey("team-1", "chat-fast", req);
  const k2 = computeCacheKey("team-1", "chat-slow", req);
  assert.notEqual(k1, k2);
});
