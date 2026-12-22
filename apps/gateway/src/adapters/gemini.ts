import { Pool } from "undici";
import type { ChatMessage } from "@llm-gateway/contracts";
import type { ProviderAdapter, DispatchContext, AdapterStreamChunk, DispatchError } from "./types.js";

const GEMINI_BASE_URL = process.env.GEMINI_BASE_URL ?? "https://generativelanguage.googleapis.com";
const GEMINI_API_KEY = process.env.GEMINI_API_KEY ?? "";

const pool = new Pool(GEMINI_BASE_URL, { connections: 32, pipelining: 1 });

function toDispatchError(statusCode: number): DispatchError {
  return { kind: "pre_byte_error", status: statusCode };
}

function toGeminiContents(messages: ChatMessage[]): { role: string; parts: { text: string }[] }[] {
  return messages
    .filter((m) => m.role !== "system")
    .map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.content ?? "" }],
    }));
}

function systemInstruction(messages: ChatMessage[]): { parts: { text: string }[] } | undefined {
  const systemMessages = messages.filter((m) => m.role === "system");
  if (systemMessages.length === 0) return undefined;
  return { parts: systemMessages.map((m) => ({ text: m.content ?? "" })) };
}

function buildBody(ctx: DispatchContext) {
  const body: Record<string, unknown> = {
    contents: toGeminiContents(ctx.request.messages),
    generationConfig: {
      maxOutputTokens: Math.min(ctx.request.max_tokens ?? ctx.maxTokensCap, ctx.maxTokensCap),
      temperature: ctx.request.temperature,
      topP: ctx.request.top_p,
      stopSequences: ctx.request.stop
        ? Array.isArray(ctx.request.stop)
          ? ctx.request.stop
          : [ctx.request.stop]
        : undefined,
    },
  };
  const instruction = systemInstruction(ctx.request.messages);
  if (instruction) body.systemInstruction = instruction;
  return JSON.stringify(body);
}

function toOpenAiChunk(model: string, text: string, finishReason: string | null): string {
  const chunk = {
    id: `gemini-${Date.now()}`,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta: text ? { content: text } : {}, finish_reason: finishReason }],
  };
  return `data: ${JSON.stringify(chunk)}\n\n`;
}

interface GeminiStreamPart {
  candidates?: { content?: { parts?: { text?: string }[] }; finishReason?: string }[];
  usageMetadata?: { promptTokenCount: number; candidatesTokenCount: number; totalTokenCount: number };
}

export const geminiAdapter: ProviderAdapter = {
  provider: "gemini",

  async *dispatchStream(ctx: DispatchContext): AsyncGenerator<AdapterStreamChunk, void, void> {
    const response = await pool.request({
      path: `/v1beta/models/${encodeURIComponent(ctx.model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(GEMINI_API_KEY)}`,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: buildBody(ctx),
      signal: ctx.signal,
    });

    if (response.statusCode >= 400) {
      throw toDispatchError(response.statusCode);
    }

    let buffer = "";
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
        const text = candidate?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
        const finishReason = candidate?.finishReason ? "stop" : null;

        // Gemini reports usageMetadata on every chunk (cumulative so far),
        // but only the chunk carrying finishReason has the true final
        // total -- attach usage here only, so callers never settle
        // against a partial in-progress count.
        const usage =
          finishReason && parsed.usageMetadata
            ? {
                promptTokens: parsed.usageMetadata.promptTokenCount,
                completionTokens: parsed.usageMetadata.candidatesTokenCount,
                totalTokens: parsed.usageMetadata.totalTokenCount,
              }
            : undefined;

        yield { raw: toOpenAiChunk(ctx.model, text, finishReason), isFinal: false, ...(usage ? { usage } : {}) };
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
      body: buildBody(ctx),
      signal: ctx.signal,
    });

    if (response.statusCode >= 400) {
      throw toDispatchError(response.statusCode);
    }

    const json = (await response.body.json()) as {
      candidates: { content: { parts: { text: string }[] }; finishReason: string }[];
      usageMetadata: { promptTokenCount: number; candidatesTokenCount: number; totalTokenCount: number };
    };

    const candidate = json.candidates[0];
    if (!candidate) {
      throw { kind: "mid_stream_error", message: "empty candidates from provider" } satisfies DispatchError;
    }

    return {
      content: candidate.content.parts.map((p) => p.text).join(""),
      finishReason: candidate.finishReason === "STOP" ? "stop" : candidate.finishReason.toLowerCase(),
      usage: {
        promptTokens: json.usageMetadata.promptTokenCount,
        completionTokens: json.usageMetadata.candidatesTokenCount,
        totalTokens: json.usageMetadata.totalTokenCount,
      },
    };
  },
};
