import type { ChatCompletionRequest } from "@llm-gateway/contracts";

export interface StreamUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface AdapterStreamChunk {
  /** Raw SSE `data: ...\n\n` line(s), passed through to the client untouched. */
  raw: string;
  isFinal: boolean;
  /** Present only on the final chunk, when the provider reports real usage. */
  usage?: StreamUsage;
}

export interface DispatchContext {
  request: ChatCompletionRequest;
  model: string;
  maxTokensCap: number;
  timeoutMs: number;
  signal: AbortSignal;
}

export type DispatchError =
  | { kind: "pre_byte_error"; status: number; retryAfterSeconds?: number }
  | { kind: "mid_stream_error"; message: string };

export interface ProviderAdapter {
  readonly provider: "groq" | "openrouter" | "gemini";
  /**
   * Streams normalized OpenAI-style SSE chunks. Throws DispatchError before
   * the first byte is yielded; once the first chunk is yielded, callers must
   * not fail over (point-of-no-return streaming, FR-RESILIENCE-3 / invariant 4).
   */
  dispatchStream(ctx: DispatchContext): AsyncGenerator<AdapterStreamChunk, void, void>;
  dispatchJson(ctx: DispatchContext): Promise<{
    content: string;
    finishReason: string;
    usage: { promptTokens: number; completionTokens: number; totalTokens: number };
  }>;
}
