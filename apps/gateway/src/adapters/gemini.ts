import { Pool } from "undici";
import type { ProviderAdapter, DispatchContext, AdapterStreamChunk, DispatchError } from "./types.js";
import {
  buildGeminiBody,
  fromGeminiResponse,
  toOpenAiFinishReason,
  toOpenAiStreamChunk,
  usageFromMetadata,
  type GeminiCandidate,
  type GeminiUsageMetadata,
} from "./gemini-translate.js";

const GEMINI_BASE_URL = process.env.GEMINI_BASE_URL ?? "https://generativelanguage.googleapis.com";
const GEMINI_API_KEY = process.env.GEMINI_API_KEY ?? "";

const pool = new Pool(GEMINI_BASE_URL, { connections: 32, pipelining: 1 });

function toDispatchError(statusCode: number): DispatchError {
  return { kind: "pre_byte_error", status: statusCode };
}

interface GeminiStreamPart {
  candidates?: GeminiCandidate[];
  usageMetadata?: GeminiUsageMetadata;
}

export const geminiAdapter: ProviderAdapter = {
  provider: "gemini",

  async *dispatchStream(ctx: DispatchContext): AsyncGenerator<AdapterStreamChunk, void, void> {
    const response = await pool.request({
      path: `/v1beta/models/${encodeURIComponent(ctx.model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(GEMINI_API_KEY)}`,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: buildGeminiBody(ctx),
      signal: ctx.signal,
    });

    if (response.statusCode >= 400) {
      throw toDispatchError(response.statusCode);
    }

    let buffer = "";
    // Tool calls seen so far in this stream: keeps tool_call indexes
    // increasing across chunks and decides the final finish_reason.
    let toolCallCount = 0;
    for await (const chunk of response.body) {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const payload = line.slice("data:".length).trim();
        if (!payload) continue;

        const parsed = JSON.parse(payload) as GeminiStreamPart;
        const candidate = parsed.candidates?.[0];
        const parts = candidate?.content?.parts ?? [];
        const hasFunctionCall = parts.some((p) => p.functionCall);
        const finishReason = candidate?.finishReason
          ? toOpenAiFinishReason(candidate.finishReason, toolCallCount > 0 || hasFunctionCall)
          : null;

        // Gemini reports usageMetadata on every chunk (cumulative so far),
        // but only the chunk carrying finishReason has the true final
        // total -- attach usage here only, so callers never settle
        // against a partial in-progress count.
        const usage = finishReason && parsed.usageMetadata ? usageFromMetadata(parsed.usageMetadata) : undefined;

        const out = toOpenAiStreamChunk(ctx.model, parts, finishReason, toolCallCount);
        toolCallCount += out.toolCallCount;

        yield { raw: out.raw, isFinal: false, ...(usage ? { usage } : {}) };
        if (finishReason) {
          yield { raw: "data: [DONE]\n\n", isFinal: true };
        }
      }
    }
  },

  async dispatchJson(ctx: DispatchContext) {
    const response = await pool.request({
      path: `/v1beta/models/${encodeURIComponent(ctx.model)}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: buildGeminiBody(ctx),
      signal: ctx.signal,
    });

    if (response.statusCode >= 400) {
      throw toDispatchError(response.statusCode);
    }

    return fromGeminiResponse((await response.body.json()) as Parameters<typeof fromGeminiResponse>[0]);
  },
};
