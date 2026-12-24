import { test } from "node:test";
import assert from "node:assert";
import { buildOpenAiCompatibleBody, fromOpenAiCompletion } from "./openai-compat.js";
import type { DispatchContext } from "./types.js";

const ctx: DispatchContext = {
  request: {
    model: "chat-tools",
    messages: [{ role: "user", content: "weather?" }],
    tools: [{ type: "function", function: { name: "get_weather", parameters: { type: "object" } } }],
    tool_choice: "auto",
  },
  model: "openai/gpt-oss-20b",
  maxTokensCap: 256,
  timeoutMs: 1000,
  signal: new AbortController().signal,
};

test("buildOpenAiCompatibleBody passes tools and tool_choice through", () => {
  const body = JSON.parse(buildOpenAiCompatibleBody(ctx, false));
  assert.deepEqual(body.tools, ctx.request.tools);
  assert.equal(body.tool_choice, "auto");
  assert.equal(body.model, "openai/gpt-oss-20b");
  assert.equal(body.stream_options, undefined);
});

test("buildOpenAiCompatibleBody asks for usage on streams", () => {
  const body = JSON.parse(buildOpenAiCompatibleBody(ctx, true));
  assert.deepEqual(body.stream_options, { include_usage: true });
});

test("fromOpenAiCompletion keeps tool calls and a null content", () => {
  const result = fromOpenAiCompletion({
    choices: [
      {
        message: {
          content: null,
          tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: "{}" } }],
        },
        finish_reason: "tool_calls",
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
  });
  assert.equal(result.content, null);
  assert.equal(result.finishReason, "tool_calls");
  assert.deepEqual(result.toolCalls, [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: "{}" } }]);
});

test("fromOpenAiCompletion omits toolCalls for a plain text reply", () => {
  const result = fromOpenAiCompletion({
    choices: [{ message: { content: "hi" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
  assert.equal(result.content, "hi");
  assert.equal("toolCalls" in result, false);
});

test("fromOpenAiCompletion throws a dispatch error on empty choices", () => {
  assert.throws(
    () => fromOpenAiCompletion({ choices: [], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } }),
    (err: { kind?: string }) => err.kind === "mid_stream_error",
  );
});
