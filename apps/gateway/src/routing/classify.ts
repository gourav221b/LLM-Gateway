import type { ChatCompletionRequest } from "@llm-gateway/contracts";

/**
 * Tiers a request from signals already in hand -- no classifier model call,
 * so this adds no latency and no second billable request to a pipeline
 * whose entire p95 overhead is single-digit milliseconds.
 *
 * Deliberately conservative: when a request looks demanding it gets "deep",
 * because routing hard work to a cheap model produces a bad answer the
 * caller pays for anyway, while routing easy work to an expensive model
 * only costs money. Errors are therefore biased toward "deep".
 */
export type Tier = "cheap" | "standard" | "deep";

export const TIERS: readonly Tier[] = ["cheap", "standard", "deep"];

export function isTier(value: unknown): value is Tier {
  return typeof value === "string" && (TIERS as readonly string[]).includes(value);
}

/** Approximate; mirrors quota/estimate.ts rather than re-tokenizing. */
const CHARS_PER_TOKEN = 4;
const DEEP_TOKEN_THRESHOLD = 3_000;
const CHEAP_CHAR_LIMIT = 240;

/** Markers that a request involves code or structured transformation. */
const CODE_MARKERS = [
  "```",
  "diff --git",
  "@@ ",
  "def ",
  "function ",
  "class ",
  "import ",
  "SELECT ",
  "<?xml",
  "#!/",
];

const REASONING_MARKERS = [
  "step by step",
  "step-by-step",
  "explain why",
  "prove",
  "derive",
  "analyze",
  "analyse",
  "compare and contrast",
  "trade-off",
  "tradeoff",
  "refactor",
  "debug",
  "root cause",
];

export interface Classification {
  tier: Tier;
  /** Why this tier was chosen; attached to the span and the response header. */
  reason: string;
}

export function classifyRequest(request: ChatCompletionRequest): Classification {
  // Tools mean the caller expects function-calling to actually work; small
  // models are the least reliable at it, and a malformed tool call costs a
  // retry rather than saving anything.
  if (request.tools && request.tools.length > 0) {
    return { tier: "deep", reason: "tools_requested" };
  }

  const totalChars = request.messages.reduce((sum, m) => sum + (m.content?.length ?? 0), 0);
  const estimatedTokens = Math.ceil(totalChars / CHARS_PER_TOKEN);
  if (estimatedTokens >= DEEP_TOKEN_THRESHOLD) {
    return { tier: "deep", reason: "long_context" };
  }

  // Only user/system text is inspected. Assistant turns are the model's own
  // prior output -- letting those vote would make the tier drift upward
  // across a conversation purely because the model wrote code earlier.
  const inspectable = request.messages
    .filter((m) => m.role === "user" || m.role === "system")
    .map((m) => m.content ?? "")
    .join("\n");
  const lowered = inspectable.toLowerCase();

  if (CODE_MARKERS.some((marker) => inspectable.includes(marker))) {
    return { tier: "deep", reason: "code_content" };
  }
  if (REASONING_MARKERS.some((marker) => lowered.includes(marker))) {
    return { tier: "deep", reason: "reasoning_request" };
  }

  // A large max_tokens is the caller telling us they expect a long answer.
  if ((request.max_tokens ?? 0) >= 2_000) {
    return { tier: "deep", reason: "large_max_tokens" };
  }

  const userMessages = request.messages.filter((m) => m.role === "user");
  if (userMessages.length === 1 && inspectable.length <= CHEAP_CHAR_LIMIT) {
    return { tier: "cheap", reason: "short_single_turn" };
  }

  return { tier: "standard", reason: "default" };
}
