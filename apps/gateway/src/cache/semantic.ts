import { createHash } from "node:crypto";
import type { Redis } from "ioredis";
import type { ChatCompletionRequest, ChatCompletionResponse } from "@llm-gateway/contracts";

/**
 * Embedding-similarity cache: a reworded prompt can hit a cached answer the
 * exact-match cache would miss.
 *
 * OFF BY DEFAULT (SEMANTIC_CACHE_ENABLED), and it should stay off unless
 * you have measured the threshold against your own traffic. A false
 * positive here does not degrade gracefully -- it returns a confident,
 * fluent answer to a question nobody asked, which is strictly worse than a
 * cache miss. The default threshold is deliberately strict.
 *
 * Storage is a per-(team, alias) Redis list of {embedding, cacheKey}, scanned
 * linearly. No vector index: redis:7-alpine has no vector search, and a
 * bounded linear scan over a few hundred float arrays is microseconds --
 * far cheaper than the embedding call that precedes it.
 */

export interface SemanticCacheConfig {
  enabled: boolean;
  /** Cosine similarity above which a candidate counts as a hit. */
  threshold: number;
  /** Candidates retained per (team, alias). Bounds both memory and scan cost. */
  maxCandidates: number;
  ttlSeconds: number;
}

export function semanticConfigFromEnv(env: NodeJS.ProcessEnv = process.env): SemanticCacheConfig {
  return {
    enabled: env.SEMANTIC_CACHE_ENABLED === "true",
    // 0.95 is strict on purpose. Measured against nomic-embed-text with
    // "How do I reset my password?" as the anchor (see
    // test-results/semantic-cache-calibration/):
    //
    //   lowest true paraphrase  0.9241  "password reset -- how?"
    //   highest distractor      0.9037  "Why can't I reset my password?"
    //
    // That is a 0.02 separation band. 0.93 catches 4/5 paraphrases with no
    // false positives for that model; 0.90 starts serving a how-to answer to
    // a troubleshooting question. The safe window is narrow and
    // model-specific, so the default stays conservative -- recalibrate
    // before lowering it.
    threshold: Number(env.SEMANTIC_CACHE_THRESHOLD ?? 0.95),
    maxCandidates: Number(env.SEMANTIC_CACHE_MAX_CANDIDATES ?? 200),
    ttlSeconds: Number(env.SEMANTIC_CACHE_TTL_SECONDS ?? 3_600),
  };
}

export type Embedder = (text: string) => Promise<number[]>;

/**
 * Must match the embedder's own cap. Oversized prompts skip the cache
 * entirely rather than being truncated into a shared prefix that would embed
 * identically to a different prompt.
 */
const MAX_EMBED_CHARS = 8_000;

/** Cosine similarity. Returns 0 for a zero vector rather than NaN. */
export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i]! * b[i]!;
    normA += a[i]! * a[i]!;
    normB += b[i]! * b[i]!;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/**
 * The text a request is embedded as. Only user/system turns, matching the
 * classifier's reasoning: the assistant's own prior output is not part of
 * what the caller asked.
 */
export function embeddingText(request: ChatCompletionRequest): string {
  return request.messages
    .filter((m) => m.role === "user" || m.role === "system")
    .map((m) => m.content ?? "")
    .join("\n")
    .trim();
}

interface Candidate {
  embedding: number[];
  cacheKey: string;
}

/**
 * Namespaced by team, alias, AND the output-affecting parameters.
 *
 * Team keeps tenants apart; alias keeps a cheap model's answer from being
 * served for a request routed to an expensive one. The parameters matter for
 * the same reason they are in the exact-match key: a 64-token request must
 * not be answered from a 512-token one. Similarity only tells us the
 * QUESTION matches -- it says nothing about whether the cached answer was
 * generated under the same constraints.
 */
function indexKey(teamId: string, alias: string, request: ChatCompletionRequest): string {
  const h = createHash("sha256")
    .update(teamId)
    .update("\0")
    .update(alias)
    .update("\0")
    .update(
      JSON.stringify({
        temperature: request.temperature ?? null,
        top_p: request.top_p ?? null,
        max_tokens: request.max_tokens ?? null,
        stop: request.stop ?? null,
      }),
    )
    .digest("hex");
  return `cache:semantic:{${h}}`;
}

export interface SemanticCache {
  /** Nearest cached response above the threshold, or null. */
  lookup(teamId: string, alias: string, request: ChatCompletionRequest): Promise<
    { response: ChatCompletionResponse; similarity: number } | null
  >;
  index(teamId: string, alias: string, request: ChatCompletionRequest, cacheKey: string): Promise<void>;
}

export interface SemanticCacheDeps {
  redis: Redis;
  config: SemanticCacheConfig;
  embed: Embedder;
  /** Reads the response body a cacheKey points at (the exact-match cache). */
  getResponse(cacheKey: string): Promise<ChatCompletionResponse | null>;
  onError?(err: unknown): void;
}

export function createSemanticCache(deps: SemanticCacheDeps): SemanticCache {
  const { redis, config, embed, getResponse } = deps;

  const disabled: SemanticCache = {
    async lookup() {
      return null;
    },
    async index() {},
  };
  if (!config.enabled) return disabled;

  async function readCandidates(key: string): Promise<Candidate[]> {
    const raw = await redis.lrange(key, 0, config.maxCandidates - 1);
    const out: Candidate[] = [];
    for (const entry of raw) {
      try {
        out.push(JSON.parse(entry) as Candidate);
      } catch {
        // A corrupt entry is skipped, never fatal to the lookup.
      }
    }
    return out;
  }

  return {
    async lookup(teamId, alias, request) {
      try {
        const text = embeddingText(request);
        if (!text || text.length > MAX_EMBED_CHARS) return null;

        const key = indexKey(teamId, alias, request);
        const candidates = await readCandidates(key);
        if (candidates.length === 0) return null;

        // Embedding is the expensive step, so it runs only once there is
        // something to compare against.
        const embedding = await embed(text);

        let best: Candidate | undefined;
        let bestScore = -1;
        for (const candidate of candidates) {
          const score = cosineSimilarity(embedding, candidate.embedding);
          if (score > bestScore) {
            bestScore = score;
            best = candidate;
          }
        }

        if (!best || bestScore < config.threshold) return null;

        const response = await getResponse(best.cacheKey);
        // The body may have expired before the index entry did; treat a
        // dangling pointer as a miss.
        if (!response) return null;
        return { response, similarity: bestScore };
      } catch (err) {
        // A cache is never allowed to fail a request.
        deps.onError?.(err);
        return null;
      }
    },

    async index(teamId, alias, request, cacheKey) {
      try {
        const text = embeddingText(request);
        if (!text || text.length > MAX_EMBED_CHARS) return;
        const embedding = await embed(text);
        const key = indexKey(teamId, alias, request);
        await redis
          .multi()
          .lpush(key, JSON.stringify({ embedding, cacheKey } satisfies Candidate))
          // Trim on write so the list cannot grow past the scan bound.
          .ltrim(key, 0, config.maxCandidates - 1)
          .expire(key, config.ttlSeconds)
          .exec();
      } catch (err) {
        deps.onError?.(err);
      }
    },
  };
}
