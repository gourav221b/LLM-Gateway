import type { ChatCompletionRequest } from "@llm-gateway/contracts";
import { z } from "zod";

/** Rough chars-per-token heuristic; good enough for a worst-case admission estimate. */
const CHARS_PER_TOKEN = 4;

export function estimateInputTokens(request: ChatCompletionRequest): number {
  let totalChars = 0;
  for (const m of request.messages) {
    totalChars += m.content?.length ?? 0;
    // An assistant turn that called tools carries its arguments instead of
    // (or alongside) text content; the provider bills for those tokens too.
    for (const call of m.tool_calls ?? []) {
      totalChars += call.function.name.length + call.function.arguments.length;
    }
  }
  // Tool definitions are sent with every request and count as prompt tokens.
  if (request.tools && request.tools.length > 0) {
    totalChars += JSON.stringify(request.tools).length;
  }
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
const BUILT_IN_RATES: Record<string, { input: number; output: number }> = {
  // December 2026 list prices from the providers' pricing pages.
  "groq/openai/gpt-oss-120b": { input: 330_000, output: 710_000 },
  "groq/openai/gpt-oss-20b": { input: 170_000, output: 360_000 },
  "gemini/gemini-3.8-flash": { input: 1_500_000, output: 7_500_000 },
  "gemini/gemini-3.5-flash-lite": { input: 300_000, output: 2_500_000 },
  "gemini/gemini-3.1-pro-preview": { input: 2_000_000, output: 12_000_000 },
  "groq/llama-3.1-8b": { input: 50_000, output: 80_000 },
  "groq/llama-3.3-70b": { input: 590_000, output: 790_000 },
  "groq/llama-3": { input: 590_000, output: 790_000 },
  "groq/mixtral": { input: 240_000, output: 240_000 },
  groq: { input: 590_000, output: 790_000 },
  "gemini/gemini-1.5-flash": { input: 75_000, output: 300_000 },
  "gemini/gemini-2.0-flash": { input: 100_000, output: 400_000 },
  "gemini/gemini-1.5-pro": { input: 1_250_000, output: 5_000_000 },
  // Raised to cover gemini-3.1-pro-preview, the priciest listed Gemini
  // model, so the fallback stays a ceiling (see the invariant below).
  gemini: { input: 2_000_000, output: 12_000_000 },
  // OpenRouter proxies hundreds of models at wildly different prices, so
  // its bare-provider fallback has to assume the expensive end, not the
  // middle. Pricing it at 0 (the original value) let a team spend without
  // ever touching its budget.
  "openrouter/openai/gpt-4o-mini": { input: 150_000, output: 600_000 },
  "openrouter/anthropic/claude-3.5-haiku": { input: 800_000, output: 4_000_000 },
  openrouter: { input: 5_000_000, output: 15_000_000 },
};

/**
 * Backstop for a provider that isn't in the table at all. Must be at least
 * as expensive as anything listed -- see the fail-closed invariant below.
 */
const UNKNOWN_RATE = { input: 5_000_000, output: 15_000_000 };

/**
 * Fail-closed invariant: a prefix match must never price a request BELOW a
 * more specific entry it could stand in for. A bare `provider` entry is
 * what an unlisted model of that provider falls back to, and providers add
 * models faster than this table gets updated -- so the fallback has to be a
 * ceiling over that provider's known models, never their average.
 *
 * Asserted at module load rather than left to review: getting this backwards
 * under-reserves at admission, which is exactly how a budget overruns. The
 * cost of being wrong in the other direction is only a too-large hold, which
 * reconcile gives straight back.
 */
function assertFallbacksAreCeilings(rates: Record<string, { input: number; output: number }>): void {
  for (const [prefix, rate] of Object.entries(rates)) {
    if (prefix.includes("/")) continue; // only bare provider entries are fallbacks
    for (const [other, otherRate] of Object.entries(rates)) {
      if (!other.startsWith(`${prefix}/`)) continue;
      if (rate.input < otherRate.input || rate.output < otherRate.output) {
        throw new Error(
          `cost table: "${prefix}" fallback (in ${rate.input}/out ${rate.output}) underprices ` +
            `"${other}" (in ${otherRate.input}/out ${otherRate.output}); an unlisted ${prefix} ` +
            `model would be admitted below a price we already know is higher`,
        );
      }
    }
    if (UNKNOWN_RATE.input < rate.input || UNKNOWN_RATE.output < rate.output) {
      throw new Error(`cost table: UNKNOWN_RATE underprices the "${prefix}" fallback`);
    }
  }
}

assertFallbacksAreCeilings(BUILT_IN_RATES);

let RATES_PER_MTOK_MICROS: Record<string, { input: number; output: number }> = { ...BUILT_IN_RATES };

const rateOverrideSchema = z.record(
  z.string().regex(/^(groq|openrouter|gemini)(\/.+)?$/, "keys must be a provider or provider/model prefix"),
  z.object({ input: z.number().int().nonnegative(), output: z.number().int().nonnegative() }),
);

/**
 * Parses MODEL_PRICING: a JSON object of rate entries in the same shape as
 * the built-in table (USD micros per million tokens, matched by
 * longest prefix), e.g.
 *   {"openrouter/meta-llama/llama-3.3-70b-instruct":{"input":120000,"output":300000}}
 * Throws on malformed input so a typo fails loudly at startup.
 */
export function parseModelPricing(raw: string | undefined): Record<string, { input: number; output: number }> {
  if (!raw || raw.trim() === "") return {};
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error("MODEL_PRICING is not valid JSON");
  }
  const parsed = rateOverrideSchema.safeParse(json);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`MODEL_PRICING is invalid: ${details}`);
  }
  return parsed.data;
}

/**
 * Merges per-deployment overrides over the built-in table. The fail-closed
 * invariant is re-checked on the result, so an override priced above its
 * provider's fallback refuses to start until the fallback (which can be
 * overridden too, by its bare provider key) is raised to match.
 */
export function configureRates(overrides: Record<string, { input: number; output: number }>): void {
  const merged = { ...BUILT_IN_RATES, ...overrides };
  assertFallbacksAreCeilings(merged);
  RATES_PER_MTOK_MICROS = merged;
}

const FREE_RATE = { input: 0, output: 0 };

export function rateFor(provider: string, model?: string): { input: number; output: number } {
  // OpenRouter's ":free" variants really are free to call (the setup docs
  // point at them); charging them at the OpenRouter ceiling would drain a
  // team's budget for nothing.
  if (provider === "openrouter" && model?.endsWith(":free")) return FREE_RATE;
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
