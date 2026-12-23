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
 * Price of one model, in USD micros (1 USD = 1_000_000 micros) per one
 * million tokens. Input and output are priced separately because every
 * provider we route to charges more for output than for input.
 */
export interface ModelPrice {
  inputMicrosPerMTok: number;
  outputMicrosPerMTok: number;
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
}

/**
 * Built-in list prices, keyed by `provider/model`, taken from the providers'
 * public pricing pages in December 2026. Prices change, so treat this table
 * as a starting point: override or extend it per deployment with the
 * MODEL_PRICING environment variable (see parseModelPricing) rather than
 * editing code. Where a provider had announced a price increase, the higher
 * price is used so budgets err on the side of overestimating spend.
 */
export const DEFAULT_MODEL_PRICES: Readonly<Record<string, ModelPrice>> = {
  "groq/openai/gpt-oss-120b": { inputMicrosPerMTok: 330_000, outputMicrosPerMTok: 710_000 },
  "groq/openai/gpt-oss-20b": { inputMicrosPerMTok: 170_000, outputMicrosPerMTok: 360_000 },
  "gemini/gemini-3.8-flash": { inputMicrosPerMTok: 1_500_000, outputMicrosPerMTok: 7_500_000 },
  "gemini/gemini-3.5-flash-lite": { inputMicrosPerMTok: 300_000, outputMicrosPerMTok: 2_500_000 },
  "gemini/gemini-3.1-pro-preview": { inputMicrosPerMTok: 2_000_000, outputMicrosPerMTok: 12_000_000 },
};

/**
 * Used for any model missing from the price table. Deliberately on the high
 * side: an unknown model must never be treated as cheap (or free), or a team
 * could spend well past its budget without the gateway noticing.
 */
export const FALLBACK_MODEL_PRICE: ModelPrice = {
  inputMicrosPerMTok: 3_000_000,
  outputMicrosPerMTok: 15_000_000,
};

const FREE: ModelPrice = { inputMicrosPerMTok: 0, outputMicrosPerMTok: 0 };

const modelPriceSchema = z.object({
  inputMicrosPerMTok: z.number().int().nonnegative(),
  outputMicrosPerMTok: z.number().int().nonnegative(),
});

const pricingOverrideSchema = z.record(
  z.string().regex(/^(groq|openrouter|gemini)\/.+$/, "keys must look like provider/model"),
  modelPriceSchema,
);

/**
 * Parses the MODEL_PRICING environment variable: a JSON object keyed by
 * `provider/model`, for example
 *   {"openrouter/meta-llama/llama-3.3-70b-instruct":{"inputMicrosPerMTok":120000,"outputMicrosPerMTok":300000}}
 * Throws on malformed input so a typo fails loudly at startup instead of
 * silently billing every request at the fallback rate.
 */
export function parseModelPricing(raw: string | undefined): Record<string, ModelPrice> {
  if (!raw || raw.trim() === "") return {};
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error("MODEL_PRICING is not valid JSON");
  }
  const parsed = pricingOverrideSchema.safeParse(json);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`MODEL_PRICING is invalid: ${details}`);
  }
  return parsed.data;
}

export interface PriceBook {
  priceFor(provider: string, model: string): ModelPrice;
  /** True when a model has no known price and the fallback rate applies. */
  isFallback(provider: string, model: string): boolean;
}

export function createPriceBook(overrides: Record<string, ModelPrice> = {}): PriceBook {
  const table: Record<string, ModelPrice> = { ...DEFAULT_MODEL_PRICES, ...overrides };

  function lookup(provider: string, model: string): ModelPrice | undefined {
    const known = table[`${provider}/${model}`];
    if (known) return known;
    // OpenRouter's `:free` model variants really are free to call.
    if (provider === "openrouter" && model.endsWith(":free")) return FREE;
    return undefined;
  }

  return {
    priceFor(provider, model) {
      return lookup(provider, model) ?? FALLBACK_MODEL_PRICE;
    },
    isFallback(provider, model) {
      return lookup(provider, model) === undefined;
    },
  };
}

/** Cost of a request in USD micros, rounded up so a fraction never rounds to free. */
export function costMicros(price: ModelPrice, usage: TokenUsage): number {
  return Math.ceil(
    (usage.promptTokens * price.inputMicrosPerMTok + usage.completionTokens * price.outputMicrosPerMTok) / 1_000_000,
  );
}
