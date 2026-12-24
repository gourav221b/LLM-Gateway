import { createHash } from "node:crypto";
import type { Redis } from "ioredis";
import type { ChatCompletionRequest, ChatCompletionResponse } from "@llm-gateway/contracts";

const CACHE_TTL_SECONDS = 300;
const CACHE_TEMPERATURE_THRESHOLD = 0.2;

export function shouldBypassCache(
  request: ChatCompletionRequest,
  bypassHeader: string | undefined,
): boolean {
  if (bypassHeader === "bypass") return true;
  if ((request.temperature ?? 0) > CACHE_TEMPERATURE_THRESHOLD) return true;
  if (request.tools && request.tools.length > 0) return true;
  if (request.tool_choice !== undefined && request.tool_choice !== "none") return true;
  return false;
}

function normalizeMessages(request: ChatCompletionRequest): string {
  return JSON.stringify(
    request.messages.map((m) => ({ role: m.role, content: m.content, name: m.name ?? null })),
  );
}

/**
 * Every parameter that changes the response the provider produces must be in
 * the key. Omitting one means two materially different requests share an
 * entry: with only the exact-match cache that serves a stale-but-plausible
 * answer, and with single-flight layered on top it makes them share a single
 * LIVE response. max_tokens in particular changes where a response gets
 * truncated, so a 64-token request must never be answered from a 4096-token
 * one (or vice versa).
 */
export function computeCacheKey(teamId: string, alias: string, request: ChatCompletionRequest): string {
  const hash = createHash("sha256");
  hash.update(teamId);
  hash.update("\0");
  hash.update(alias);
  hash.update("\0");
  hash.update(normalizeMessages(request));
  hash.update("\0");
  // Null-separated and explicitly typed so (temperature 1, top_p undefined)
  // can't collide with (temperature undefined, top_p 1).
  hash.update(JSON.stringify({
    temperature: request.temperature ?? null,
    top_p: request.top_p ?? null,
    max_tokens: request.max_tokens ?? null,
    stop: request.stop ?? null,
  }));
  return `cache:exact:{${hash.digest("hex")}}`;
}

export interface ExactMatchCache {
  get(cacheKey: string): Promise<ChatCompletionResponse | null>;
  set(cacheKey: string, response: ChatCompletionResponse): Promise<void>;
}

export function createExactMatchCache(redis: Redis): ExactMatchCache {
  return {
    async get(cacheKey) {
      const raw = await redis.get(cacheKey);
      if (!raw) return null;
      try {
        return JSON.parse(raw) as ChatCompletionResponse;
      } catch {
        return null;
      }
    },

    async set(cacheKey, response) {
      await redis.set(cacheKey, JSON.stringify(response), "EX", CACHE_TTL_SECONDS);
    },
  };
}
