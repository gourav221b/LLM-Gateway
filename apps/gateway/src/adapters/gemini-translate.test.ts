import { test } from "node:test";
import assert from "node:assert";
import type { ChatCompletionRequest } from "@llm-gateway/contracts";
import {
  buildGeminiBody,
  fromGeminiResponse,
  sanitizeSchemaForGemini,
  toGeminiContents,
  toGeminiTools,
  toOpenAiFinishReason,
  toOpenAiStreamChunk,
} from "./gemini-translate.js";
import type { DispatchContext } from "./types.js";

const weatherTool = {
  type: "function" as const,
  function: {
    name: "get_weather",
    description: "Current weather for a city",
    parameters: {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      additionalProperties: false,
      properties: { city: { type: "string" } },
      required: ["city"],
    },
  },
};

function ctxFor(request: ChatCompletionRequest): DispatchContext {
  return { request, model: "gemini-3.8-flash", maxTokensCap: 512, timeoutMs: 1000, signal: new AbortController().signal };
}

test("toGeminiTools maps OpenAI tools to functionDeclarations and strips unsupported schema keys", () => {
  const out = toGeminiTools({ model: "m", messages: [{ role: "user", content: "hi" }], tools: [weatherTool] }) as {
    tools: { functionDeclarations: { name: string; description?: string; parameters?: Record<string, unknown> }[] }[];
  };
  const decl = out.tools[0]!.functionDeclarations[0]!;
  assert.equal(decl.name, "get_weather");
  assert.equal(decl.description, "Current weather for a city");
  assert.deepEqual(decl.parameters, { type: "object", properties: { city: { type: "string" } }, required: ["city"] });
});

test("toGeminiTools returns nothing when the request has no tools", () => {
  assert.deepEqual(toGeminiTools({ model: "m", messages: [{ role: "user", content: "hi" }] }), {});
});

test("toGeminiTools maps every tool_choice form to functionCallingConfig", () => {
  const base = { model: "m", messages: [{ role: "user" as const, content: "hi" }], tools: [weatherTool] };
  const configOf = (tool_choice: ChatCompletionRequest["tool_choice"]) =>
    (toGeminiTools({ ...base, ...(tool_choice ? { tool_choice } : {}) }) as { toolConfig?: unknown }).toolConfig;
  assert.deepEqual(configOf("auto"), { functionCallingConfig: { mode: "AUTO" } });
  assert.deepEqual(configOf("none"), { functionCallingConfig: { mode: "NONE" } });
  assert.deepEqual(configOf({ type: "function", function: { name: "get_weather" } }), {
    functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["get_weather"] },
  });
  assert.equal(configOf(undefined), undefined);
});

test("sanitizeSchemaForGemini removes unsupported keys at every depth", () => {
  const out = sanitizeSchemaForGemini({
    type: "object",
    additionalProperties: false,
    properties: { inner: { type: "object", additionalProperties: true, $schema: "x", properties: {} } },
  });
  assert.deepEqual(out, { type: "object", properties: { inner: { type: "object", properties: {} } } });
});

test("toGeminiContents turns a tool-call round trip into functionCall and functionResponse parts", () => {
  const contents = toGeminiContents([
    { role: "system", content: "be brief" },
    { role: "user", content: "weather in Kolkata and Delhi?" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "call_a", type: "function", function: { name: "get_weather", arguments: '{"city":"Kolkata"}' } },
        { id: "call_b", type: "function", function: { name: "get_weather", arguments: '{"city":"Delhi"}' } },
      ],
    },
    { role: "tool", tool_call_id: "call_a", content: '{"tempC":31}' },
    { role: "tool", tool_call_id: "call_b", content: "sunny" },
  ]);

  assert.equal(contents.length, 3, "system dropped; the two tool results merge into one user turn");
  assert.deepEqual(contents[1], {
    role: "model",
    parts: [
      { functionCall: { name: "get_weather", args: { city: "Kolkata" } } },
      { functionCall: { name: "get_weather", args: { city: "Delhi" } } },
    ],
  });
  assert.deepEqual(contents[2], {
    role: "user",
    parts: [
      { functionResponse: { name: "get_weather", response: { tempC: 31 } } },
      { functionResponse: { name: "get_weather", response: { content: "sunny" } } },
    ],
  });
});

test("buildGeminiBody includes tools, toolConfig and the system instruction", () => {
  const body = JSON.parse(
    buildGeminiBody(
      ctxFor({
        model: "m",
        messages: [
          { role: "system", content: "be brief" },
          { role: "user", content: "hi" },
        ],
        tools: [weatherTool],
        tool_choice: "auto",
      }),
    ),
  );
  assert.ok(Array.isArray(body.tools));
  assert.deepEqual(body.toolConfig, { functionCallingConfig: { mode: "AUTO" } });
  assert.deepEqual(body.systemInstruction, { parts: [{ text: "be brief" }] });
  assert.equal(body.generationConfig.maxOutputTokens, 512);
});

test("fromGeminiResponse returns tool calls with OpenAI ids, null content and finish_reason tool_calls", () => {
  const result = fromGeminiResponse({
    candidates: [
      { content: { parts: [{ functionCall: { name: "get_weather", args: { city: "Kolkata" } } }] }, finishReason: "STOP" },
    ],
    usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5, totalTokenCount: 25 },
  });
  assert.equal(result.content, null);
  assert.equal(result.finishReason, "tool_calls");
  assert.equal(result.toolCalls?.length, 1);
  assert.match(result.toolCalls![0]!.id, /^call_/);
  assert.deepEqual(result.toolCalls![0]!.function, { name: "get_weather", arguments: '{"city":"Kolkata"}' });
  assert.deepEqual(result.usage, { promptTokens: 20, completionTokens: 5, totalTokens: 25 });
});

test("fromGeminiResponse returns plain text without a tool_calls field", () => {
  const result = fromGeminiResponse({
    candidates: [{ content: { parts: [{ text: "Hello" }, { text: " there" }] }, finishReason: "STOP" }],
    usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 2, totalTokenCount: 4 },
  });
  assert.equal(result.content, "Hello there");
  assert.equal(result.finishReason, "stop");
  assert.equal("toolCalls" in result, false);
});

test("fromGeminiResponse throws a dispatch error when there are no candidates", () => {
  assert.throws(() => fromGeminiResponse({ candidates: [] }), (err: { kind?: string }) => err.kind === "mid_stream_error");
});

test("toOpenAiFinishReason maps Gemini reasons", () => {
  assert.equal(toOpenAiFinishReason("STOP", false), "stop");
  assert.equal(toOpenAiFinishReason("MAX_TOKENS", false), "length");
  assert.equal(toOpenAiFinishReason("SAFETY", false), "content_filter");
  assert.equal(toOpenAiFinishReason("STOP", true), "tool_calls");
});

test("toOpenAiStreamChunk emits tool_calls deltas with indexes that continue across chunks", () => {
  const out = toOpenAiStreamChunk(
    "gemini-3.8-flash",
    [{ functionCall: { name: "get_weather", args: { city: "Delhi" } } }],
    null,
    2,
  );
  assert.equal(out.toolCallCount, 1);
  const chunk = JSON.parse(out.raw.slice("data: ".length));
  const call = chunk.choices[0].delta.tool_calls[0];
  assert.equal(call.index, 2);
  assert.equal(call.type, "function");
  assert.deepEqual(call.function, { name: "get_weather", arguments: '{"city":"Delhi"}' });
});
