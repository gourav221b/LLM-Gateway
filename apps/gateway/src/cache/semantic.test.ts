import { test } from "node:test";
import assert from "node:assert";
import type { ChatCompletionRequest, ChatCompletionResponse } from "@llm-gateway/contracts";
import {
  cosineSimilarity,
  createSemanticCache,
  embeddingText,
  semanticConfigFromEnv,
  type SemanticCacheConfig,
} from "./semantic.js";

function req(content: string, role: "user" | "system" = "user"): ChatCompletionRequest {
  return { model: "chat", messages: [{ role, content }] };
}

const response = { id: "x", object: "chat.completion", created: 0, model: "m", choices: [], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } } as unknown as ChatCompletionResponse;

const enabled: SemanticCacheConfig = { enabled: true, threshold: 0.95, maxCandidates: 200, ttlSeconds: 3600 };

/** Minimal in-memory stand-in for the Redis list operations used. */
function fakeRedis() {
  const lists = new Map<string, string[]>();
  return {
    lists,
    lrange: async (key: string, start: number, stop: number) =>
      (lists.get(key) ?? []).slice(start, stop + 1),
    multi() {
      const ops: (() => void)[] = [];
      const chain = {
        lpush(key: string, value: string) {
          ops.push(() => lists.set(key, [value, ...(lists.get(key) ?? [])]));
          return chain;
        },
        ltrim(key: string, start: number, stop: number) {
          ops.push(() => lists.set(key, (lists.get(key) ?? []).slice(start, stop + 1)));
          return chain;
        },
        expire() {
          return chain;
        },
        async exec() {
          for (const op of ops) op();
          return [];
        },
      };
      return chain;
    },
  };
}

test("cosineSimilarity is 1 for identical vectors and 0 for orthogonal", () => {
  assert.equal(cosineSimilarity([1, 0], [1, 0]), 1);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
});

test("cosineSimilarity returns 0 rather than NaN for degenerate input", () => {
  assert.equal(cosineSimilarity([0, 0], [1, 1]), 0);
  assert.equal(cosineSimilarity([], []), 0);
  assert.equal(cosineSimilarity([1, 2], [1, 2, 3]), 0, "mismatched dimensions must not compare");
});

test("embeddingText excludes assistant turns", () => {
  const r: ChatCompletionRequest = {
    model: "m",
    messages: [
      { role: "user", content: "question" },
      { role: "assistant", content: "answer" },
    ],
  };
  assert.equal(embeddingText(r), "question");
});

test("the cache is disabled unless explicitly switched on", () => {
  assert.equal(semanticConfigFromEnv({}).enabled, false);
  assert.equal(semanticConfigFromEnv({ SEMANTIC_CACHE_ENABLED: "true" }).enabled, true);
});

test("a disabled cache never calls the embedder", async () => {
  let embedCalls = 0;
  const cache = createSemanticCache({
    redis: fakeRedis() as never,
    config: { ...enabled, enabled: false },
    embed: async () => { embedCalls += 1; return [1, 0]; },
    getResponse: async () => response,
  });
  assert.equal(await cache.lookup("t", "a", req("hi")), null);
  await cache.index("t", "a", req("hi"), "k");
  assert.equal(embedCalls, 0, "a disabled cache must cost nothing");
});

test("a near-identical prompt hits above the threshold", async () => {
  const redis = fakeRedis();
  const cache = createSemanticCache({
    redis: redis as never,
    config: enabled,
    embed: async (t) => (t === "how do I reset my password" ? [1, 0] : [0.999, 0.0447]),
    getResponse: async () => response,
  });
  await cache.index("t", "a", req("how do I reset my password"), "ck-1");
  const hit = await cache.lookup("t", "a", req("how to reset the password"));
  assert.ok(hit, "a paraphrase above threshold should hit");
  assert.ok(hit.similarity >= enabled.threshold);
});

test("a dissimilar prompt misses", async () => {
  const redis = fakeRedis();
  const cache = createSemanticCache({
    redis: redis as never,
    config: enabled,
    embed: async (t) => (t === "a" ? [1, 0] : [0, 1]),
    getResponse: async () => response,
  });
  await cache.index("t", "a", req("a"), "ck-1");
  assert.equal(await cache.lookup("t", "a", req("b")), null);
});

test("one team never sees another team's cached response", async () => {
  const redis = fakeRedis();
  const cache = createSemanticCache({
    redis: redis as never,
    config: enabled,
    embed: async () => [1, 0],
    getResponse: async () => response,
  });
  await cache.index("team-a", "alias", req("secret question"), "ck-a");
  assert.equal(await cache.lookup("team-b", "alias", req("secret question")), null);
});

test("an answer cached for one alias is not served for another", async () => {
  const redis = fakeRedis();
  const cache = createSemanticCache({
    redis: redis as never,
    config: enabled,
    embed: async () => [1, 0],
    getResponse: async () => response,
  });
  await cache.index("t", "cheap-alias", req("q"), "ck-cheap");
  assert.equal(await cache.lookup("t", "deep-alias", req("q")), null);
});

test("a dangling index entry is a miss, not a crash", async () => {
  const redis = fakeRedis();
  const cache = createSemanticCache({
    redis: redis as never,
    config: enabled,
    embed: async () => [1, 0],
    getResponse: async () => null, // body expired before the index entry
  });
  await cache.index("t", "a", req("q"), "ck-gone");
  assert.equal(await cache.lookup("t", "a", req("q")), null);
});

test("an embedder failure degrades to a miss and never throws", async () => {
  const redis = fakeRedis();
  let reported: unknown;
  const cache = createSemanticCache({
    redis: redis as never,
    config: enabled,
    embed: async () => { throw new Error("embedding service down"); },
    getResponse: async () => response,
    onError: (e) => { reported = e; },
  });
  redis.lists.set([...redis.lists.keys()][0] ?? "seed", ['{"embedding":[1,0],"cacheKey":"ck"}']);
  // index() must also swallow its own failure.
  await assert.doesNotReject(() => cache.index("t", "a", req("q"), "ck"));
  assert.ok(reported instanceof Error);
});

test("a corrupt index entry is skipped rather than failing the lookup", async () => {
  const redis = fakeRedis();
  const cache = createSemanticCache({
    redis: redis as never,
    config: enabled,
    embed: async () => [1, 0],
    getResponse: async () => response,
  });
  await cache.index("t", "a", req("q"), "ck-good");
  const key = [...redis.lists.keys()][0]!;
  redis.lists.set(key, ["{not json", ...redis.lists.get(key)!]);
  const hit = await cache.lookup("t", "a", req("q"));
  assert.ok(hit, "the valid entry must still be found past the corrupt one");
});

test("the candidate list is trimmed to the configured bound", async () => {
  const redis = fakeRedis();
  const config = { ...enabled, maxCandidates: 3 };
  const cache = createSemanticCache({
    redis: redis as never,
    config,
    embed: async () => [1, 0],
    getResponse: async () => response,
  });
  for (let i = 0; i < 10; i += 1) await cache.index("t", "a", req(`q${i}`), `ck-${i}`);
  const key = [...redis.lists.keys()][0]!;
  assert.equal(redis.lists.get(key)!.length, 3);
});

test("an empty prompt is neither indexed nor looked up", async () => {
  const redis = fakeRedis();
  let embedCalls = 0;
  const cache = createSemanticCache({
    redis: redis as never,
    config: enabled,
    embed: async () => { embedCalls += 1; return [1, 0]; },
    getResponse: async () => response,
  });
  await cache.index("t", "a", req("   "), "ck");
  assert.equal(await cache.lookup("t", "a", req("   ")), null);
  assert.equal(embedCalls, 0);
});

/**
 * Guards the threshold against the measured behaviour of a real embedding
 * model (nomic-embed-text, 768-dim). Scores come from
 * test-results/semantic-cache-calibration/ -- rerun calibrate.mjs if the
 * model changes. The point is the SEPARATION: the safe band between a true
 * paraphrase and a same-topic-opposite-intent question is ~0.02 wide, so a
 * default that drifts down silently starts serving wrong answers.
 */
const MEASURED = {
  paraphrases: [
    { text: "how can i reset my password", score: 0.9819 },
    { text: "What is the way to reset my password?", score: 0.9768 },
    { text: "I need to reset my password", score: 0.9487 },
    { text: "Help me reset my password please", score: 0.9452 },
    { text: "password reset - how?", score: 0.9241 },
  ],
  distractors: [
    { text: "Why can't I reset my password?", score: 0.9037 },
    { text: "How do I change my password?", score: 0.8586 },
    { text: "How do I reset my password to 'hunter2'?", score: 0.8224 },
    { text: "How do I reset my username?", score: 0.8156 },
    { text: "How do I delete my account?", score: 0.6723 },
    { text: "What is the capital of France?", score: 0.3440 },
  ],
};

test("the default threshold admits no measured distractor", () => {
  const { threshold } = semanticConfigFromEnv({ SEMANTIC_CACHE_ENABLED: "true" });
  for (const d of MEASURED.distractors) {
    assert.ok(
      d.score < threshold,
      `${JSON.stringify(d.text)} (${d.score}) would FALSELY HIT at threshold ${threshold}`,
    );
  }
});

test("the default threshold still admits the closest paraphrases", () => {
  const { threshold } = semanticConfigFromEnv({ SEMANTIC_CACHE_ENABLED: "true" });
  const caught = MEASURED.paraphrases.filter((p) => p.score >= threshold);
  assert.ok(caught.length > 0, "a threshold that catches nothing makes the feature pointless");
});

test("lowering the threshold to 0.90 is unsafe for this model", () => {
  // Documents WHY the default is not lower: at 0.90 a troubleshooting
  // question ("Why can't I reset my password?") receives the how-to answer.
  const unsafe = MEASURED.distractors.filter((d) => d.score >= 0.9);
  assert.equal(unsafe.length, 1);
  assert.match(unsafe[0]!.text, /Why can't I/);
});

test("the safe threshold band is narrow enough to require recalibration", () => {
  const lowestParaphrase = Math.min(...MEASURED.paraphrases.map((p) => p.score));
  const highestDistractor = Math.max(...MEASURED.distractors.map((d) => d.score));
  const separation = lowestParaphrase - highestDistractor;
  assert.ok(separation > 0, "a model with no separation cannot be used for this at all");
  assert.ok(
    separation < 0.05,
    `separation ${separation.toFixed(4)} -- if this grew, the docs claiming a narrow band need updating`,
  );
});

test("an oversized prompt skips the cache rather than being truncated", async () => {
  // Truncating to a fixed prefix would make two different long prompts embed
  // identically -- a guaranteed false hit. Skipping costs only a miss.
  const redis = fakeRedis();
  let embedCalls = 0;
  const cache = createSemanticCache({
    redis: redis as never,
    config: enabled,
    embed: async () => { embedCalls += 1; return [1, 0]; },
    getResponse: async () => response,
  });
  const huge = req("x".repeat(9_000));
  await cache.index("t", "a", huge, "ck");
  assert.equal(await cache.lookup("t", "a", huge), null);
  assert.equal(embedCalls, 0, "an oversized prompt must not be embedded at all");
  assert.equal(redis.lists.size, 0, "and must not be indexed");
});

test("a different max_tokens does not share a semantic index", async () => {
  // Regression found live: the exact-match key split on max_tokens but the
  // semantic index did not, so a 512-token request was served a semantic hit
  // from a 64-token answer. Similarity matches the QUESTION; it says nothing
  // about the constraints the cached answer was generated under.
  const redis = fakeRedis();
  const cache = createSemanticCache({
    redis: redis as never,
    config: enabled,
    embed: async () => [1, 0],
    getResponse: async () => response,
  });
  const short: ChatCompletionRequest = { model: "m", messages: [{ role: "user", content: "q" }], max_tokens: 64 };
  const long: ChatCompletionRequest = { model: "m", messages: [{ role: "user", content: "q" }], max_tokens: 512 };
  await cache.index("t", "a", short, "ck-short");
  assert.equal(await cache.lookup("t", "a", long), null);
  assert.ok(await cache.lookup("t", "a", short), "the matching constraint should still hit");
});

test("a different temperature does not share a semantic index", async () => {
  const redis = fakeRedis();
  const cache = createSemanticCache({
    redis: redis as never,
    config: enabled,
    embed: async () => [1, 0],
    getResponse: async () => response,
  });
  const cold: ChatCompletionRequest = { model: "m", messages: [{ role: "user", content: "q" }], temperature: 0 };
  const warm: ChatCompletionRequest = { model: "m", messages: [{ role: "user", content: "q" }], temperature: 0.2 };
  await cache.index("t", "a", cold, "ck-cold");
  assert.equal(await cache.lookup("t", "a", warm), null);
});
