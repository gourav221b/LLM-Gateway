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

test("max_tokens is part of the cache key", () => {
  // Regression: max_tokens was absent, so a 64-token request could be
  // answered from a 4096-token one -- and with single-flight layered on top,
  // the two would share a single live upstream response.
  const base: ChatCompletionRequest = { model: "a", messages: [{ role: "user", content: "hi" }] };
  const short = computeCacheKey("t", "a", { ...base, max_tokens: 64 });
  const long = computeCacheKey("t", "a", { ...base, max_tokens: 4096 });
  assert.notEqual(short, long);
});

test("top_p and stop are part of the cache key", () => {
  const base: ChatCompletionRequest = { model: "a", messages: [{ role: "user", content: "hi" }] };
  assert.notEqual(
    computeCacheKey("t", "a", { ...base, top_p: 0.1 }),
    computeCacheKey("t", "a", { ...base, top_p: 0.9 }),
  );
  assert.notEqual(
    computeCacheKey("t", "a", { ...base, stop: ["END"] }),
    computeCacheKey("t", "a", { ...base, stop: ["STOP"] }),
  );
});

test("a set parameter never collides with an unset one", () => {
  const base: ChatCompletionRequest = { model: "a", messages: [{ role: "user", content: "hi" }] };
  assert.notEqual(
    computeCacheKey("t", "a", { ...base, temperature: 1 }),
    computeCacheKey("t", "a", { ...base, top_p: 1 }),
  );
});

test("identical requests still produce identical keys", () => {
  const req: ChatCompletionRequest = {
    model: "a",
    messages: [{ role: "user", content: "hi" }],
    temperature: 0.1,
    max_tokens: 100,
  };
  assert.equal(computeCacheKey("t", "a", req), computeCacheKey("t", "a", { ...req }));
});
