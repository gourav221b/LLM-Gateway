import type { ChatCompletionRequest } from "@llm-gateway/contracts";

/** Rough chars-per-token heuristic; good enough for a worst-case admission estimate. */
const CHARS_PER_TOKEN = 4;

export function estimateInputTokens(request: ChatCompletionRequest): number {
  const totalChars = request.messages.reduce((sum, m) => sum + (m.content?.length ?? 0), 0);
  return Math.ceil(totalChars / CHARS_PER_TOKEN);
}

/** Cost per 1K tokens, in USD micros (1 USD = 1_000_000 micros). Placeholder pricing. */
const COST_PER_1K_TOKENS_MICROS: Record<string, number> = {
  groq: 50_000,
  openrouter: 0,
  gemini: 100_000,
};

export function estimateCostMicros(provider: string, totalTokens: number): number {
  const rate = COST_PER_1K_TOKENS_MICROS[provider] ?? 100_000;
  return Math.ceil((totalTokens / 1000) * rate);
}
