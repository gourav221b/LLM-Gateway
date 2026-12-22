import { Pool } from "undici";
import type { ProviderAdapter, DispatchContext, AdapterStreamChunk, DispatchError } from "./types.js";

const GROQ_BASE_URL = process.env.GROQ_BASE_URL ?? "https://api.groq.com";
const GROQ_API_KEY = process.env.GROQ_API_KEY ?? "";

// Fixed, never derived from request/model input — prevents SSRF via
// attacker-controlled host strings reaching an outbound request.
const pool = new Pool(GROQ_BASE_URL, { connections: 32, pipelining: 1 });

function toDispatchError(statusCode: number, headers: Record<string, string | string[] | undefined>): DispatchError {
  const retryAfterHeader = headers["retry-after"];
  const retryAfterSeconds = retryAfterHeader ? Number(Array.isArray(retryAfterHeader) ? retryAfterHeader[0] : retryAfterHeader) : undefined;
  return {
    kind: "pre_byte_error",
    status: statusCode,
    ...(retryAfterSeconds !== undefined && !Number.isNaN(retryAfterSeconds) ? { retryAfterSeconds } : {}),
  };
}

function buildBody(ctx: DispatchContext, stream: boolean): string {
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

interface StreamChunkPayload {
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | null;
}

export const groqAdapter: ProviderAdapter = {
  provider: "groq",

  async *dispatchStream(ctx: DispatchContext): AsyncGenerator<AdapterStreamChunk, void, void> {
    const response = await pool.request({
      path: "/openai/v1/chat/completions",
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${GROQ_API_KEY}`,
      },
      body: buildBody(ctx, true),
      signal: ctx.signal,
    });

    if (response.statusCode >= 400) {
      throw toDispatchError(response.statusCode, response.headers);
    }

    let buffer = "";
    for await (const chunk of response.body) {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const payload = line.slice("data:".length).trim();
        if (payload === "[DONE]") {
          yield { raw: `${line}\n\n`, isFinal: true };
          continue;
        }

        let usage: AdapterStreamChunk["usage"];
        try {
          const parsed = JSON.parse(payload) as StreamChunkPayload;
          if (parsed.usage) {
            usage = {
              promptTokens: parsed.usage.prompt_tokens,
              completionTokens: parsed.usage.completion_tokens,
              totalTokens: parsed.usage.total_tokens,
            };
          }
        } catch {
          // non-JSON or malformed chunk; pass through raw without usage
        }

        yield { raw: `${line}\n\n`, isFinal: false, ...(usage ? { usage } : {}) };
      }
    }
  },

  async dispatchJson(ctx: DispatchContext) {
    const response = await pool.request({
      path: "/openai/v1/chat/completions",
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${GROQ_API_KEY}`,
      },
      body: buildBody(ctx, false),
      signal: ctx.signal,
    });

    if (response.statusCode >= 400) {
      throw toDispatchError(response.statusCode, response.headers);
    }

    const json = (await response.body.json()) as {
      choices: { message: { content: string }; finish_reason: string }[];
      usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
    };

    const choice = json.choices[0];
    if (!choice) {
      throw { kind: "mid_stream_error", message: "empty choices from provider" } satisfies DispatchError;
    }

    return {
      content: choice.message.content,
      finishReason: choice.finish_reason,
      usage: {
        promptTokens: json.usage.prompt_tokens,
        completionTokens: json.usage.completion_tokens,
        totalTokens: json.usage.total_tokens,
      },
    };
  },
};
