import { test } from "node:test";
import assert from "node:assert";
import type { ChatCompletionRequest } from "@llm-gateway/contracts";
import { estimateCostMicros, estimateInputTokens } from "./estimate.js";

test("estimateInputTokens scales with total message character count", () => {
  const short: ChatCompletionRequest = {
    model: "chat-fast",
    messages: [{ role: "user", content: "hi" }],
  };
  const long: ChatCompletionRequest = {
    model: "chat-fast",
    messages: [{ role: "user", content: "a".repeat(400) }],
  };
  assert.ok(estimateInputTokens(long) > estimateInputTokens(short));
});

test("estimateInputTokens treats null content as zero length", () => {
  const req: ChatCompletionRequest = {
    model: "chat-fast",
    messages: [{ role: "assistant", content: null }],
  };
  assert.equal(estimateInputTokens(req), 0);
});

test("estimateInputTokens sums across multiple messages", () => {
  const req: ChatCompletionRequest = {
    model: "chat-fast",
    messages: [
      { role: "user", content: "a".repeat(100) },
      { role: "assistant", content: "b".repeat(100) },
    ],
  };
  assert.equal(estimateInputTokens(req), Math.ceil(200 / 4));
});

test("estimateCostMicros returns zero for a free-tier provider", () => {
  assert.equal(estimateCostMicros("openrouter", 1000), 0);
});

test("estimateCostMicros is proportional to token count for a priced provider", () => {
  const costFor1k = estimateCostMicros("groq", 1000);
  const costFor2k = estimateCostMicros("groq", 2000);
  assert.equal(costFor2k, costFor1k * 2);
});

test("estimateCostMicros falls back to a default rate for an unknown provider", () => {
  const cost = estimateCostMicros("unknown-provider", 1000);
  assert.ok(cost > 0);
});
