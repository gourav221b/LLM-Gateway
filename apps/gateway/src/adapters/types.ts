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

/** An OpenAI-style tool call returned by the model. */
export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

/** A complete, non-streaming reply, normalized to OpenAI's shape. */
export interface DispatchJsonResult {
  /** Null when the model replied only with tool calls. */
  content: string | null;
  toolCalls?: ToolCall[];
  finishReason: string;
  usage: { promptTokens: number; completionTokens: number; totalTokens: number };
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
  dispatchJson(ctx: DispatchContext): Promise<DispatchJsonResult>;
}
