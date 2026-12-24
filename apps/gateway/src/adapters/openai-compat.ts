import type { DispatchContext, DispatchError, DispatchJsonResult, ToolCall } from "./types.js";

/**
 * Request body for providers that speak OpenAI's chat completions format
 * natively (Groq, OpenRouter). Tool definitions and tool_choice are passed
 * through as-is, since both providers accept OpenAI's tool schema.
 */
export function buildOpenAiCompatibleBody(ctx: DispatchContext, stream: boolean): string {
  return JSON.stringify({
    model: ctx.model,
    messages: ctx.request.messages,
    stream,
    // Only meaningful when stream is true; asks the provider to emit a
    // final SSE chunk carrying real token usage (OpenAI-compatible APIs
    // support this), so streaming reconcile settles against actual usage
    // instead of the pre-dispatch estimate.
    ...(stream ? { stream_options: { include_usage: true } } : {}),
    max_tokens: Math.min(ctx.request.max_tokens ?? ctx.maxTokensCap, ctx.maxTokensCap),
    temperature: ctx.request.temperature,
    top_p: ctx.request.top_p,
    stop: ctx.request.stop,
    tools: ctx.request.tools,
    tool_choice: ctx.request.tool_choice,
  });
}

interface OpenAiCompletion {
  choices: {
    message: { content: string | null; tool_calls?: ToolCall[] | null };
    finish_reason: string;
  }[];
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}

/** Normalizes a non-streaming OpenAI-format reply, keeping any tool calls. */
export function fromOpenAiCompletion(json: OpenAiCompletion): DispatchJsonResult {
  const choice = json.choices[0];
  if (!choice) {
    throw { kind: "mid_stream_error", message: "empty choices from provider" } satisfies DispatchError;
  }

  const toolCalls = (choice.message.tool_calls ?? []).map((call) => ({
    id: call.id,
    type: "function" as const,
    function: { name: call.function.name, arguments: call.function.arguments },
  }));

  return {
    content: choice.message.content ?? null,
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    finishReason: choice.finish_reason,
    usage: {
      promptTokens: json.usage.prompt_tokens,
      completionTokens: json.usage.completion_tokens,
      totalTokens: json.usage.total_tokens,
    },
  };
}
