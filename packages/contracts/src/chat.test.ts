import { test } from "node:test";
import assert from "node:assert";
import {
  chatMessageSchema,
  chatCompletionRequestSchema,
  chatCompletionResponseSchema,
  chatCompletionChunkSchema,
} from "./chat.js";

test("chatMessageSchema accepts a minimal user message", () => {
  const result = chatMessageSchema.safeParse({ role: "user", content: "hi" });
  assert.equal(result.success, true);
});

test("chatMessageSchema rejects an invalid role", () => {
  const result = chatMessageSchema.safeParse({ role: "admin", content: "hi" });
  assert.equal(result.success, false);
});

test("chatMessageSchema allows null content (e.g. a tool-call-only assistant turn)", () => {
  const result = chatMessageSchema.safeParse({ role: "assistant", content: null });
  assert.equal(result.success, true);
});

test("chatCompletionRequestSchema requires at least one message", () => {
  const result = chatCompletionRequestSchema.safeParse({ model: "chat-fast", messages: [] });
  assert.equal(result.success, false);
});

test("chatCompletionRequestSchema accepts a full request with tools", () => {
  const result = chatCompletionRequestSchema.safeParse({
    model: "chat-fast",
    messages: [{ role: "user", content: "what's the weather" }],
    stream: true,
    temperature: 0.7,
    tools: [
      {
        type: "function",
        function: { name: "get_weather", parameters: { type: "object" } },
      },
    ],
    tool_choice: "auto",
  });
  assert.equal(result.success, true);
});

test("chatCompletionRequestSchema rejects temperature out of range", () => {
  const result = chatCompletionRequestSchema.safeParse({
    model: "chat-fast",
    messages: [{ role: "user", content: "hi" }],
    temperature: 5,
  });
  assert.equal(result.success, false);
});

test("chatCompletionResponseSchema round-trips a full non-streaming response", () => {
  const response = {
    id: "chatcmpl-1",
    object: "chat.completion" as const,
    created: 1700000000,
    model: "llama-3-8b",
    choices: [
      {
        index: 0,
        message: { role: "assistant" as const, content: "hello" },
        finish_reason: "stop" as const,
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  };
  const result = chatCompletionResponseSchema.safeParse(response);
  assert.equal(result.success, true);
});

test("chatCompletionChunkSchema accepts an in-progress delta chunk", () => {
  const result = chatCompletionChunkSchema.safeParse({
    id: "chatcmpl-1",
    object: "chat.completion.chunk",
    created: 1700000000,
    model: "llama-3-8b",
    choices: [{ index: 0, delta: { content: "he" }, finish_reason: null }],
  });
  assert.equal(result.success, true);
});

test("chatCompletionChunkSchema rejects a mismatched object field", () => {
  const result = chatCompletionChunkSchema.safeParse({
    id: "chatcmpl-1",
    object: "chat.completion", // wrong literal for a chunk
    created: 1700000000,
    model: "llama-3-8b",
    choices: [],
  });
  assert.equal(result.success, false);
});
