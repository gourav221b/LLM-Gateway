import { Pool } from "undici";
import type { Embedder } from "./semantic.js";

/**
 * OpenAI-compatible embeddings client for the semantic cache.
 *
 * Base URL is fixed from the environment at startup, never derived from
 * request data -- same SSRF rule the provider adapters follow.
 */
const EMBEDDING_BASE_URL = process.env.EMBEDDING_BASE_URL ?? "";
const EMBEDDING_API_KEY = process.env.EMBEDDING_API_KEY ?? "";
const EMBEDDING_MODEL = process.env.EMBEDDING_MODEL ?? "text-embedding-3-small";
const EMBEDDING_TIMEOUT_MS = Number(process.env.EMBEDDING_TIMEOUT_MS ?? 2_000);

/**
 * Oversized prompts are REFUSED, not truncated. Truncating would make two
 * different long prompts that share a prefix embed identically -- a
 * guaranteed false hit, which is the one failure mode this cache must never
 * have. A huge prompt is a "deep" request anyway, and skipping the cache for
 * it costs only a miss.
 */
export const MAX_EMBED_CHARS = 8_000;

export function createEmbedder(): Embedder | undefined {
  if (!EMBEDDING_BASE_URL) return undefined;

  const pool = new Pool(EMBEDDING_BASE_URL, { connections: 8, pipelining: 1 });

  return async function embed(text: string): Promise<number[]> {
    if (text.length > MAX_EMBED_CHARS) {
      throw new Error(`text of ${text.length} chars exceeds the ${MAX_EMBED_CHARS} embedding limit`);
    }
    const response = await pool.request({
      path: "/v1/embeddings",
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(EMBEDDING_API_KEY ? { authorization: `Bearer ${EMBEDDING_API_KEY}` } : {}),
      },
      body: JSON.stringify({ model: EMBEDDING_MODEL, input: text }),
      headersTimeout: EMBEDDING_TIMEOUT_MS,
      bodyTimeout: EMBEDDING_TIMEOUT_MS,
    });

    if (response.statusCode >= 400) {
      // Drained so the connection returns to the pool instead of leaking.
      await response.body.dump();
      throw new Error(`embedding request failed: ${response.statusCode}`);
    }

    const json = (await response.body.json()) as { data?: { embedding?: number[] }[] };
    const embedding = json.data?.[0]?.embedding;
    if (!Array.isArray(embedding)) throw new Error("embedding response missing data[0].embedding");
    return embedding;
  };
}
