import type { FastifyInstance } from "fastify";

export interface ReadinessState {
  ready: boolean;
}

export function registerHealthRoutes(app: FastifyInstance, readiness: ReadinessState): void {
  app.get("/healthz", async () => {
    return { status: "ok" };
  });

  app.get("/readyz", async (_request, reply) => {
    if (!readiness.ready) {
      return reply.code(503).send({ status: "not ready" });
    }
    return { status: "ready" };
  });
}
