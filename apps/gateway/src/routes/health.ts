import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Metrics } from "../telemetry/metrics.js";

export interface ReadinessState {
  ready: boolean;
}

export function registerHealthRoutes(
  app: FastifyInstance,
  readiness: ReadinessState,
  metrics?: Metrics,
): void {
  app.get("/healthz", async () => {
    return { status: "ok" };
  });

  app.get("/readyz", async (_request, reply) => {
    if (!readiness.ready) {
      return reply.code(503).send({ status: "not ready" });
    }
    return { status: "ready" };
  });

  if (metrics) {
    // /metrics shares the API port, so it would ride along on any Ingress
    // someone adds later. It carries no prompt or key content and its label
    // cardinality is bounded to provider/model/outcome (a team id can never
    // leak through a series name), but request volume and spend per provider
    // are still business information.
    //
    // Set METRICS_TOKEN to require `Authorization: Bearer <token>`. Left
    // unset it stays open, like /healthz -- fine for a ClusterIP Service
    // (what the chart ships), not for anything publicly routable.
    const metricsToken = process.env.METRICS_TOKEN;

    app.get("/metrics", async (request, reply) => {
      if (metricsToken) {
        const provided = request.headers.authorization?.slice("Bearer ".length).trim() ?? "";
        const expected = Buffer.from(metricsToken);
        const actual = Buffer.from(provided);
        // Constant-time, and length-checked first since timingSafeEqual
        // throws on a length mismatch.
        const ok = actual.length === expected.length && timingSafeEqual(actual, expected);
        if (!ok) {
          return reply.code(401).send({ error: { message: "unauthorized", type: "auth_error" } });
        }
      }
      reply.header("content-type", "text/plain; version=0.0.4; charset=utf-8");
      return reply.send(metrics.render());
    });
  }
}
