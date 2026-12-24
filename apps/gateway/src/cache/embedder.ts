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

/** Caps what gets embedded; a huge prompt is a "deep" request anyway. */
const MAX_EMBED_CHARS = 8_000;

export function createEmbedder(): Embedder | undefined {
  if (!EMBEDDING_BASE_URL) return undefined;

  const pool = new Pool(EMBEDDING_BASE_URL, { connections: 8, pipelining: 1 });

  return async function embed(text: string): Promise<number[]> {
    const response = await pool.request({
      path: "/v1/embeddings",
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(EMBEDDING_API_KEY ? { authorization: `Bearer ${EMBEDDING_API_KEY}` } : {}),
      },
      body: JSON.stringify({ model: EMBEDDING_MODEL, input: text.slice(0, MAX_EMBED_CHARS) }),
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
