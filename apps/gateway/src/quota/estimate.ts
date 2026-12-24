import type { ChatCompletionRequest } from "@llm-gateway/contracts";

/** Rough chars-per-token heuristic; good enough for a worst-case admission estimate. */
const CHARS_PER_TOKEN = 4;

export function estimateInputTokens(request: ChatCompletionRequest): number {
  const totalChars = request.messages.reduce((sum, m) => sum + (m.content?.length ?? 0), 0);
  return Math.ceil(totalChars / CHARS_PER_TOKEN);
}

/**
 * Per-million-token rates in USD micros, split by input/output because
 * output is 2-5x input on every provider -- a single blended per-provider
 * rate (the previous model) misprices any request whose shape differs from
 * whatever ratio that blend assumed, and budgets are enforced against it.
 *
 * Keys are matched longest-prefix-first against `provider/model`, so a
 * family prefix covers its variants and a bare provider entry is the
 * backstop. Rates are list prices as of 2025-06; they drift, so treat this
 * table as config, not truth.
 */
const RATES_PER_MTOK_MICROS: Record<string, { input: number; output: number }> = {
  "groq/llama-3.1-8b": { input: 50_000, output: 80_000 },
  "groq/llama-3.3-70b": { input: 590_000, output: 790_000 },
  "groq/llama-3": { input: 590_000, output: 790_000 },
  "groq/mixtral": { input: 240_000, output: 240_000 },
  groq: { input: 590_000, output: 790_000 },
  "gemini/gemini-1.5-flash": { input: 75_000, output: 300_000 },
  "gemini/gemini-2.0-flash": { input: 100_000, output: 400_000 },
  "gemini/gemini-1.5-pro": { input: 1_250_000, output: 5_000_000 },
  gemini: { input: 1_250_000, output: 5_000_000 },
  // OpenRouter proxies many models at many prices; without a per-model
  // entry the only safe default is a non-zero one. Pricing it at 0 (the
  // previous value) let a team spend without ever touching its budget.
  "openrouter/openai/gpt-4o-mini": { input: 150_000, output: 600_000 },
  "openrouter/anthropic/claude-3.5-haiku": { input: 800_000, output: 4_000_000 },
  openrouter: { input: 1_000_000, output: 3_000_000 },
};

/** Backstop for a provider that isn't in the table at all. */
const UNKNOWN_RATE = { input: 1_250_000, output: 5_000_000 };

export function rateFor(provider: string, model?: string): { input: number; output: number } {
  const full = model ? `${provider}/${model}` : provider;
  let best: { input: number; output: number } | undefined;
  let bestLength = -1;
  for (const [prefix, rate] of Object.entries(RATES_PER_MTOK_MICROS)) {
    if (full.startsWith(prefix) && prefix.length > bestLength) {
      best = rate;
      bestLength = prefix.length;
    }
  }
  return best ?? UNKNOWN_RATE;
}

/**
 * Splits total tokens into input/output when the real split isn't known
 * (admission time, where only an estimate exists). Prefer the explicit
 * overload below once a provider has reported real usage.
 */
export function estimateCostMicros(provider: string, totalTokens: number, model?: string): number {
  const rate = rateFor(provider, model);
  // Admission-time worst case: price the whole estimate at the output
  // rate. Under-reserving here is what lets a team overrun its budget.
  return Math.ceil((totalTokens / 1_000_000) * rate.output);
}

export function actualCostMicros(
  provider: string,
  usage: { promptTokens: number; completionTokens: number },
  model?: string,
): number {
  const rate = rateFor(provider, model);
  return Math.ceil(
    (usage.promptTokens / 1_000_000) * rate.input + (usage.completionTokens / 1_000_000) * rate.output,
  );
}
