import { test } from "node:test";
import assert from "node:assert";
import type { ChatCompletionRequest } from "@llm-gateway/contracts";
import { actualCostMicros, estimateCostMicros, estimateInputTokens, rateFor } from "./estimate.js";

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

test("estimateCostMicros is proportional to token count for a priced provider", () => {
  const costFor1k = estimateCostMicros("groq", 1000);
  const costFor2k = estimateCostMicros("groq", 2000);
  assert.equal(costFor2k, costFor1k * 2);
});

test("estimateCostMicros falls back to a default rate for an unknown provider", () => {
  const cost = estimateCostMicros("unknown-provider", 1000);
  assert.ok(cost > 0);
});

test("openrouter is never priced at zero", () => {
  // Regression: a 0 rate let a team spend without touching its budget.
  assert.ok(estimateCostMicros("openrouter", 1000) > 0);
  assert.ok(estimateCostMicros("openrouter", 1000, "openai/gpt-4o-mini") > 0);
});

test("rateFor prefers the longest matching model prefix over the provider entry", () => {
  const small = rateFor("groq", "llama-3.1-8b-instant");
  const provider = rateFor("groq");
  assert.ok(small.output < provider.output, "a specific cheap model must not inherit the provider default");
});

test("rateFor falls back to the provider entry for an unlisted model", () => {
  assert.deepEqual(rateFor("groq", "some-unreleased-model"), rateFor("groq"));
});

test("actualCostMicros prices output tokens above input tokens", () => {
  const heavyOutput = actualCostMicros("gemini", { promptTokens: 100, completionTokens: 10_000 }, "gemini-1.5-pro");
  const heavyInput = actualCostMicros("gemini", { promptTokens: 10_000, completionTokens: 100 }, "gemini-1.5-pro");
  assert.ok(heavyOutput > heavyInput);
});

test("admission estimate is not cheaper than the settled cost for the same token count", () => {
  // Under-reserving at admission is what lets a budget overrun.
  const tokens = 5_000;
  const reserved = estimateCostMicros("gemini", tokens, "gemini-1.5-pro");
  const settled = actualCostMicros("gemini", { promptTokens: tokens, completionTokens: 0 }, "gemini-1.5-pro");
  assert.ok(reserved >= settled);
});

test("an unlisted model of a known provider is never priced below a listed one", () => {
  // Fail-closed: providers add models faster than this table gets updated,
  // so the bare-provider fallback must be a ceiling over its known models.
  // Regression: openrouter's fallback (3.0) was cheaper than its own listed
  // claude-3.5-haiku (4.0), so an unlisted OpenRouter model was admitted
  // below a price we already knew was higher.
  const unlisted = rateFor("openrouter", "some/model-added-last-tuesday");
  const listedExpensive = rateFor("openrouter", "anthropic/claude-3.5-haiku");
  assert.ok(
    unlisted.output >= listedExpensive.output,
    `fallback output ${unlisted.output} underprices known ${listedExpensive.output}`,
  );
});

test("an entirely unknown provider is priced at or above every known rate", () => {
  const unknown = rateFor("some-provider-we-have-never-heard-of");
  for (const provider of ["groq", "gemini", "openrouter"]) {
    assert.ok(unknown.output >= rateFor(provider).output);
    assert.ok(unknown.input >= rateFor(provider).input);
  }
});
