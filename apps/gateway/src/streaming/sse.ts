import type { FastifyReply } from "fastify";

// reply.raw.writeHead() bypasses Fastify's normal response pipeline
// entirely -- including the @fastify/cors plugin's onSend hook, which
// only runs for responses sent through reply.send(). A streaming SSE
// response has to call writeHead() directly (there's no other way to
// start writing chunks before the body is known), so CORS headers for
// the playground's direct browser-to-gateway requests have to be set
// here explicitly, matching the same origin policy the cors plugin uses.
// Must mirror the exposedHeaders list in server.ts: a cross-origin fetch()
// cannot read a response header that isn't named here.
const EXPOSE = {
  "Access-Control-Expose-Headers":
    "x-gateway-cache, x-gateway-cache-similarity, x-gateway-tier, x-gateway-budget-remaining, x-gateway-chaos, retry-after",
};

function corsHeaders(reply: FastifyReply): Record<string, string> {
  const requestOrigin = reply.request.headers.origin;
  const allowedOrigins = process.env.CORS_ALLOWED_ORIGINS?.split(",").map((o) => o.trim());

  if (!requestOrigin) return {};
  if (!allowedOrigins) return { "Access-Control-Allow-Origin": "*", ...EXPOSE };
  if (allowedOrigins.includes(requestOrigin)) {
    return { "Access-Control-Allow-Origin": requestOrigin, Vary: "Origin", ...EXPOSE };
  }
  return {};
}

/**
 * `extra` carries headers set via reply.header() that writeHead() would
 * otherwise drop -- same reason CORS has to be re-applied here: nothing set
 * through Fastify's pipeline survives a raw writeHead.
 */
export function startSse(reply: FastifyReply, extra: Record<string, string> = {}): void {
  reply.raw.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "x-gateway-cache": "MISS",
    ...corsHeaders(reply),
    ...extra,
  });
}

export function writeSseChunk(reply: FastifyReply, raw: string): void {
  reply.raw.write(raw);
}

export function endSse(reply: FastifyReply): void {
  reply.raw.end();
}
