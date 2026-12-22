import { test } from "node:test";
import assert from "node:assert";
import { modelAliasSchema } from "./alias.js";

test("modelAliasSchema accepts a single-target priority chain", () => {
  const result = modelAliasSchema.safeParse({
    alias: "chat-fast",
    version: 1,
    strategy: "priority",
    targets: [
      { provider: "groq", model: "llama-3-8b", priority: 0, timeoutMs: 5000, maxTokensCap: 4096 },
    ],
  });
  assert.equal(result.success, true);
});

test("modelAliasSchema accepts a multi-provider failover chain", () => {
  const result = modelAliasSchema.safeParse({
    alias: "chat-fast",
    version: 2,
    strategy: "priority",
    targets: [
      { provider: "groq", model: "llama-3-8b", priority: 0, timeoutMs: 5000, maxTokensCap: 4096 },
      { provider: "gemini", model: "gemini-1.5-flash", priority: 1, timeoutMs: 8000, maxTokensCap: 8192 },
    ],
  });
  assert.equal(result.success, true);
});

test("modelAliasSchema rejects an unknown provider", () => {
  const result = modelAliasSchema.safeParse({
    alias: "chat-fast",
    version: 1,
    strategy: "priority",
    targets: [
      { provider: "openai", model: "gpt-4", priority: 0, timeoutMs: 5000, maxTokensCap: 4096 },
    ],
  });
  assert.equal(result.success, false);
});

test("modelAliasSchema rejects an empty targets array", () => {
  const result = modelAliasSchema.safeParse({
    alias: "chat-fast",
    version: 1,
    strategy: "priority",
    targets: [],
  });
  assert.equal(result.success, false);
});
