import type { FastifyReply } from "fastify";

export function startSse(reply: FastifyReply): void {
  reply.raw.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "x-gateway-cache": "MISS",
  });
}

export function writeSseChunk(reply: FastifyReply, raw: string): void {
  reply.raw.write(raw);
}

export function endSse(reply: FastifyReply): void {
  reply.raw.end();
}
