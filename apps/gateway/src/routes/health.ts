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
    // Unauthenticated on purpose, like /healthz: it carries no prompt or
    // key content, and label cardinality is bounded to provider/model/
    // outcome so a team id can never leak through a series name. Keep it
    // off the public ingress (the Helm chart exposes it to the cluster
    // only) -- request volume per provider is still business information.
    app.get("/metrics", async (_request, reply) => {
      reply.header("content-type", "text/plain; version=0.0.4; charset=utf-8");
      return reply.send(metrics.render());
    });
  }
}
