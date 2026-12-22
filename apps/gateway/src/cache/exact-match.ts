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

export function computeCacheKey(teamId: string, alias: string, request: ChatCompletionRequest): string {
  const hash = createHash("sha256");
  hash.update(teamId);
  hash.update(alias);
  hash.update(normalizeMessages(request));
  hash.update(String(request.temperature ?? 0));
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
