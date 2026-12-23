import { test } from "node:test";
import assert from "node:assert";
import type { ChatCompletionRequest } from "@llm-gateway/contracts";
import {
  costMicros,
  createPriceBook,
  DEFAULT_MODEL_PRICES,
  estimateInputTokens,
  FALLBACK_MODEL_PRICE,
  parseModelPricing,
} from "./estimate.js";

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

test("estimateInputTokens counts tool definitions and tool-call arguments", () => {
  const plain: ChatCompletionRequest = {
    model: "chat-fast",
    messages: [{ role: "user", content: "weather?" }],
  };
  const withTools: ChatCompletionRequest = {
    ...plain,
    messages: [
      { role: "user", content: "weather?" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Kolkata"}' } }],
      },
    ],
    tools: [{ type: "function", function: { name: "get_weather", parameters: { type: "object" } } }],
  };
  assert.ok(estimateInputTokens(withTools) > estimateInputTokens(plain));
});

test("costMicros prices input and output tokens separately", () => {
  const price = { inputMicrosPerMTok: 1_000_000, outputMicrosPerMTok: 4_000_000 };
  // 1M input at $1 + 1M output at $4 = $5
  assert.equal(costMicros(price, { promptTokens: 1_000_000, completionTokens: 1_000_000 }), 5_000_000);
  assert.equal(costMicros(price, { promptTokens: 1_000_000, completionTokens: 0 }), 1_000_000);
  assert.equal(costMicros(price, { promptTokens: 0, completionTokens: 1_000_000 }), 4_000_000);
});

test("costMicros rounds a fractional cost up, never down to zero", () => {
  const price = { inputMicrosPerMTok: 1, outputMicrosPerMTok: 1 };
  assert.equal(costMicros(price, { promptTokens: 1, completionTokens: 0 }), 1);
});

test("price book uses the per-model price for a known model", () => {
  const book = createPriceBook();
  const known = DEFAULT_MODEL_PRICES["groq/openai/gpt-oss-20b"];
  assert.deepEqual(book.priceFor("groq", "openai/gpt-oss-20b"), known);
  assert.equal(book.isFallback("groq", "openai/gpt-oss-20b"), false);
});

test("price book gives different models of the same provider different prices", () => {
  const book = createPriceBook();
  assert.notDeepEqual(book.priceFor("gemini", "gemini-3.1-pro-preview"), book.priceFor("gemini", "gemini-3.5-flash-lite"));
});

test("price book treats OpenRouter :free models as free", () => {
  const book = createPriceBook();
  const price = book.priceFor("openrouter", "meta-llama/llama-3.3-70b-instruct:free");
  assert.equal(costMicros(price, { promptTokens: 10_000, completionTokens: 10_000 }), 0);
});

test("price book never treats a paid OpenRouter model as free", () => {
  const book = createPriceBook();
  const price = book.priceFor("openrouter", "anthropic/some-paid-model");
  assert.ok(costMicros(price, { promptTokens: 1000, completionTokens: 1000 }) > 0);
  assert.equal(book.isFallback("openrouter", "anthropic/some-paid-model"), true);
});

test("price book falls back to the conservative rate for an unknown model", () => {
  const book = createPriceBook();
  assert.deepEqual(book.priceFor("groq", "some-new-model"), FALLBACK_MODEL_PRICE);
});

test("price book overrides win over built-in prices and can add models", () => {
  const book = createPriceBook({
    "groq/openai/gpt-oss-20b": { inputMicrosPerMTok: 1, outputMicrosPerMTok: 2 },
    "openrouter/vendor/model": { inputMicrosPerMTok: 3, outputMicrosPerMTok: 4 },
  });
  assert.deepEqual(book.priceFor("groq", "openai/gpt-oss-20b"), { inputMicrosPerMTok: 1, outputMicrosPerMTok: 2 });
  assert.deepEqual(book.priceFor("openrouter", "vendor/model"), { inputMicrosPerMTok: 3, outputMicrosPerMTok: 4 });
});

test("parseModelPricing returns an empty table when unset", () => {
  assert.deepEqual(parseModelPricing(undefined), {});
  assert.deepEqual(parseModelPricing("  "), {});
});

test("parseModelPricing accepts a valid provider/model table", () => {
  const parsed = parseModelPricing('{"openrouter/vendor/model":{"inputMicrosPerMTok":100,"outputMicrosPerMTok":200}}');
  assert.deepEqual(parsed, { "openrouter/vendor/model": { inputMicrosPerMTok: 100, outputMicrosPerMTok: 200 } });
});

test("parseModelPricing rejects malformed JSON, unknown providers and negative prices", () => {
  assert.throws(() => parseModelPricing("{not json"), /not valid JSON/);
  assert.throws(() => parseModelPricing('{"acme/model":{"inputMicrosPerMTok":1,"outputMicrosPerMTok":1}}'), /invalid/);
  assert.throws(() => parseModelPricing('{"groq/m":{"inputMicrosPerMTok":-1,"outputMicrosPerMTok":1}}'), /invalid/);
});
