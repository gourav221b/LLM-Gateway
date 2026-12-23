import type { FastifyInstance } from "fastify";

/**
 * CORS for the dashboard's playground, which calls the gateway straight
 * from the browser on another origin (dashboard :3000, gateway :8080).
 * Origins must be listed explicitly in CORS_ALLOWED_ORIGINS; with none set
 * the gateway sends no CORS headers at all, as before.
 *
 * Headers are set on the raw response so they also reach streamed (SSE)
 * replies, which bypass Fastify's own header handling.
 */
export function parseAllowedOrigins(raw: string | undefined): Set<string> {
  return new Set(
    (raw ?? "")
      .split(",")
      .map((o) => o.trim().replace(/\/$/, ""))
      .filter(Boolean),
  );
}

const ALLOWED_HEADERS = "authorization, content-type, x-gateway-cache, x-gateway-chaos";
const EXPOSED_HEADERS = "x-gateway-cache, x-gateway-chaos, retry-after";

export function registerCors(app: FastifyInstance, allowedOrigins: Set<string>): void {
  if (allowedOrigins.size === 0) return;

  app.addHook("onRequest", async (request, reply) => {
    const origin = request.headers.origin;
    if (!origin || !allowedOrigins.has(origin)) return;

    reply.raw.setHeader("access-control-allow-origin", origin);
    reply.raw.setHeader("vary", "Origin");
    reply.raw.setHeader("access-control-expose-headers", EXPOSED_HEADERS);

    if (request.method === "OPTIONS") {
      reply.raw.setHeader("access-control-allow-methods", "POST, OPTIONS");
      reply.raw.setHeader("access-control-allow-headers", ALLOWED_HEADERS);
      reply.raw.setHeader("access-control-max-age", "600");
      return reply.code(204).send();
    }
  });

  // Gives preflight requests a route to land on; the hook above answers them.
  app.options("/v1/chat/completions", async (_request, reply) => reply.code(204).send());
}
