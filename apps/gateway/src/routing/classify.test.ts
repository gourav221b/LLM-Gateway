import { test } from "node:test";
import assert from "node:assert";
import type { ChatCompletionRequest } from "@llm-gateway/contracts";
import { classifyRequest } from "./classify.js";
import { orderByTier } from "./resolve.js";
import type { AliasTarget } from "@llm-gateway/contracts";

function req(over: Partial<ChatCompletionRequest> = {}): ChatCompletionRequest {
  return { model: "chat", messages: [{ role: "user", content: "hello" }], ...over };
}

test("a short single-turn question is cheap", () => {
  assert.equal(classifyRequest(req({ messages: [{ role: "user", content: "what is 2+2?" }] })).tier, "cheap");
});

test("tool use forces deep", () => {
  const r = req({ tools: [{ type: "function", function: { name: "f", parameters: {} } }] } as Partial<ChatCompletionRequest>);
  assert.equal(classifyRequest(r).tier, "deep");
});

test("long context forces deep", () => {
  const r = req({ messages: [{ role: "user", content: "a".repeat(20_000) }] });
  assert.equal(classifyRequest(r).tier, "deep");
});

test("a code fence forces deep", () => {
  const r = req({ messages: [{ role: "user", content: "fix this:\n```js\nlet x=1\n```" }] });
  const c = classifyRequest(r);
  assert.equal(c.tier, "deep");
  assert.equal(c.reason, "code_content");
});

test("reasoning language forces deep", () => {
  const r = req({ messages: [{ role: "user", content: "Explain why the sky is blue, step by step." }] });
  assert.equal(classifyRequest(r).tier, "deep");
});

test("reasoning markers match case-insensitively", () => {
  const r = req({ messages: [{ role: "user", content: "PROVE that this holds." }] });
  assert.equal(classifyRequest(r).tier, "deep");
});

test("a large max_tokens forces deep even for a short prompt", () => {
  assert.equal(classifyRequest(req({ max_tokens: 4096 })).tier, "deep");
});

test("assistant-authored code does not drag a follow-up upward", () => {
  // Regression: inspecting assistant turns made the tier ratchet up for the
  // rest of a conversation purely because the model once emitted a fence.
  const r = req({
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "```js\nconsole.log(1)\n```" },
      { role: "user", content: "thanks" },
    ],
  });
  assert.notEqual(classifyRequest(r).tier, "deep");
});

test("a multi-turn chat with no other signal is standard", () => {
  const r = req({
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
      { role: "user", content: "and how are you today, broadly speaking?" },
    ],
  });
  assert.equal(classifyRequest(r).tier, "standard");
});

test("null message content never throws", () => {
  assert.doesNotThrow(() => classifyRequest(req({ messages: [{ role: "assistant", content: null }] })));
});

const tiered: AliasTarget[] = [
  { provider: "gemini", model: "pro", priority: 0, timeoutMs: 9000, maxTokensCap: 8192, tier: "deep" },
  { provider: "groq", model: "8b", priority: 1, timeoutMs: 5000, maxTokensCap: 4096, tier: "cheap" },
  { provider: "groq", model: "70b", priority: 2, timeoutMs: 7000, maxTokensCap: 8192, tier: "standard" },
];

test("orderByTier puts the matching tier first", () => {
  assert.equal(orderByTier(tiered, "cheap")[0]!.model, "8b");
  assert.equal(orderByTier(tiered, "deep")[0]!.model, "pro");
  assert.equal(orderByTier(tiered, "standard")[0]!.model, "70b");
});

test("orderByTier keeps every target so failover still has a chain", () => {
  assert.equal(orderByTier(tiered, "cheap").length, tiered.length);
});

test("a deep request never falls back to cheap before standard", () => {
  const order = orderByTier(tiered, "deep").map((t) => t.tier);
  assert.deepEqual(order, ["deep", "standard", "cheap"]);
});

test("an untagged alias is returned untouched", () => {
  const untagged: AliasTarget[] = [
    { provider: "groq", model: "a", priority: 0, timeoutMs: 5000, maxTokensCap: 4096 },
    { provider: "gemini", model: "b", priority: 1, timeoutMs: 5000, maxTokensCap: 4096 },
  ];
  assert.deepEqual(orderByTier(untagged, "cheap"), untagged);
});

test("untagged targets in a partially tagged alias sort last but are kept", () => {
  const mixed: AliasTarget[] = [
    { provider: "groq", model: "untagged", priority: 0, timeoutMs: 5000, maxTokensCap: 4096 },
    { provider: "groq", model: "cheapone", priority: 1, timeoutMs: 5000, maxTokensCap: 4096, tier: "cheap" },
  ];
  const ordered = orderByTier(mixed, "cheap");
  assert.equal(ordered[0]!.model, "cheapone");
  assert.equal(ordered.length, 2);
});

test("priority breaks ties within the same tier", () => {
  const sameTier: AliasTarget[] = [
    { provider: "groq", model: "second", priority: 5, timeoutMs: 5000, maxTokensCap: 4096, tier: "cheap" },
    { provider: "groq", model: "first", priority: 1, timeoutMs: 5000, maxTokensCap: 4096, tier: "cheap" },
  ];
  assert.equal(orderByTier(sameTier, "cheap")[0]!.model, "first");
});
