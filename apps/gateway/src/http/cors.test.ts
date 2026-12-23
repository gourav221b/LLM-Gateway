import { test } from "node:test";
import assert from "node:assert";
import Fastify from "fastify";
import { parseAllowedOrigins, registerCors } from "./cors.js";

function buildApp(origins: string) {
  const app = Fastify();
  registerCors(app, parseAllowedOrigins(origins));
  app.post("/v1/chat/completions", async () => ({ ok: true }));
  return app;
}

test("parseAllowedOrigins trims entries and trailing slashes", () => {
  assert.deepEqual([...parseAllowedOrigins(" http://localhost:3000/ , https://admin.example.com")], [
    "http://localhost:3000",
    "https://admin.example.com",
  ]);
  assert.equal(parseAllowedOrigins(undefined).size, 0);
});

test("an allowed origin gets CORS headers on preflight and on the real request", async () => {
  const app = buildApp("http://localhost:3000");
  const preflight = await app.inject({
    method: "OPTIONS",
    url: "/v1/chat/completions",
    headers: { origin: "http://localhost:3000", "access-control-request-method": "POST" },
  });
  assert.equal(preflight.statusCode, 204);
  assert.equal(preflight.headers["access-control-allow-origin"], "http://localhost:3000");
  assert.match(String(preflight.headers["access-control-allow-headers"]), /x-gateway-chaos/);

  const res = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: { origin: "http://localhost:3000" } });
  assert.equal(res.headers["access-control-allow-origin"], "http://localhost:3000");
  assert.match(String(res.headers["access-control-expose-headers"]), /x-gateway-cache/);
});

test("an origin that is not listed gets no CORS headers", async () => {
  const app = buildApp("http://localhost:3000");
  const res = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: { origin: "https://evil.example" } });
  assert.equal(res.headers["access-control-allow-origin"], undefined);
});

test("with no origins configured, nothing changes", async () => {
  const app = buildApp("");
  const res = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: { origin: "http://localhost:3000" } });
  assert.equal(res.headers["access-control-allow-origin"], undefined);
});
