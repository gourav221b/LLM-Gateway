import { Pool } from "undici";
import type { ProviderAdapter, DispatchContext, AdapterStreamChunk, DispatchError } from "./types.js";
import { buildOpenAiCompatibleBody, fromOpenAiCompletion } from "./openai-compat.js";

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
      body: buildOpenAiCompatibleBody(ctx, true),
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
      body: buildOpenAiCompatibleBody(ctx, false),
      signal: ctx.signal,
    });

    if (response.statusCode >= 400) {
      throw toDispatchError(response.statusCode, response.headers);
    }

    return fromOpenAiCompletion((await response.body.json()) as Parameters<typeof fromOpenAiCompletion>[0]);
  },
};
