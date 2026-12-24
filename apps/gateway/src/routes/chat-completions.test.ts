import { test } from "node:test";
import assert from "node:assert";
import { createHash } from "node:crypto";
import type { ModelAlias, VirtualKey } from "@llm-gateway/contracts";
import { buildSnapshot, SnapshotStore, type Team } from "../auth/snapshot.js";
import { buildServer } from "../server.js";
import { adapterRegistry } from "../adapters/registry.js";

/**
 * End-to-end over the real Fastify instance with Redis and the provider
 * adapters faked, so the route's own wiring -- headers, metrics, cache
 * outcomes, tier selection -- is exercised rather than mocked around.
 */

const RAW_KEY = "sk-gw-test-key";
const KEY_HASH = createHash("sha256").update(RAW_KEY).digest("hex");

function virtualKey(allowedAliases: [string, ...string[]]): VirtualKey {
  return {
    id: "key-1",
    teamId: "team-1",
    keyHash: KEY_HASH,
    prefix: "sk-gw-",
    allowedAliases,
    rpmLimit: 1000,
    tpmLimit: 1_000_000,
    revokedAt: null,
    createdAt: new Date().toISOString(),
  };
}

const team: Team = {
  id: "team-1",
  name: "Test",
  monthlyBudgetUsdMicros: 1_000_000_000,
  failMode: "fail_closed",
  status: "active",
};

const tieredAlias: ModelAlias = {
  alias: "smart",
  version: 1,
  strategy: "priority",
  targets: [
    { provider: "groq", model: "deep-model", priority: 0, timeoutMs: 5000, maxTokensCap: 4096, tier: "deep" },
    { provider: "groq", model: "cheap-model", priority: 1, timeoutMs: 5000, maxTokensCap: 4096, tier: "cheap" },
  ],
};

/** Redis stand-in covering only what the route's dependencies call. */
function fakeRedis() {
  const store = new Map<string, string>();
  return {
    store,
    get: async (k: string) => store.get(k) ?? null,
    exists: async (k: string) => (store.has(k) ? 1 : 0),
    set: async (k: string, v: string) => { store.set(k, v); return "OK"; },
    mget: async (...keys: string[]) => keys.flat().map((k) => store.get(k) ?? null),
    del: async () => 1,
    incr: async () => 1,
    expire: async () => 1,
    eval: async () => [1, 999, 999_999, 999_000_000, 0],
    evalsha: async () => [1, 999, 999_999, 999_000_000, 0],
    script: async () => "ok",
    pipeline() {
      const self = this;
      const cmds: string[] = [];
      return {
        get(k: string) { cmds.push(k); return this; },
        async exec() { return cmds.map((k) => [null, store.get(k) ?? null]); },
      };
    },
    multi() {
      const chain = { lpush: () => chain, ltrim: () => chain, expire: () => chain, exec: async () => [] };
      return chain;
    },
  };
}

async function harness(alias: ModelAlias, allowed: [string, ...string[]]) {
  const snapshotStore = new SnapshotStore();
  snapshotStore.replace(buildSnapshot([virtualKey(allowed)], [team], [alias], 1));
  const redis = fakeRedis();
  const { app, metrics } = buildServer({ redis: redis as never, snapshotStore });
  await app.ready();
  return { app, metrics, redis };
}

function body(content: string, extra: Record<string, unknown> = {}) {
  return { model: "smart", messages: [{ role: "user", content }], ...extra };
}

const auth = { authorization: `Bearer ${RAW_KEY}` };

/**
 * Replaces the groq adapter for the duration of one test so dispatch
 * actually completes -- without this the route 500s at the first upstream
 * call and the assertions below pass for the wrong reason.
 */
async function withFakeGroq<T>(
  impl: { content?: string; fail?: boolean; delayMs?: number },
  fn: (dispatched: { models: string[] }) => Promise<T>,
): Promise<T> {
  const original = adapterRegistry.groq;
  const dispatched = { models: [] as string[] };
  (adapterRegistry as Record<string, unknown>).groq = {
    provider: "groq",
    async *dispatchStream() {},
    async dispatchJson(ctx: { model: string }) {
      dispatched.models.push(ctx.model);
      if (impl.delayMs) await new Promise((r) => setTimeout(r, impl.delayMs));
      if (impl.fail) throw { kind: "pre_byte_error", status: 503 };
      return {
        content: impl.content ?? "ok",
        finishReason: "stop",
        usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
      };
    },
  };
  try {
    return await fn(dispatched);
  } finally {
    (adapterRegistry as Record<string, unknown>).groq = original;
  }
}

test("a short prompt routes to the cheap tier", async () => {
  const { app } = await harness(tieredAlias, ["smart"]);
  await withFakeGroq({}, async (dispatched) => {
    const res = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: auth, payload: body("hi?") });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["x-gateway-tier"], "cheap");
    // The header alone would pass even if routing ignored the tier.
    assert.equal(dispatched.models[0], "cheap-model");
  });
  await app.close();
});

test("a code prompt routes to the deep tier", async () => {
  const { app } = await harness(tieredAlias, ["smart"]);
  await withFakeGroq({}, async (dispatched) => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: auth,
      payload: body("fix this:\n```js\nlet x\n```"),
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["x-gateway-tier"], "deep");
    assert.equal(dispatched.models[0], "deep-model");
  });
  await app.close();
});

test("every response carries budget headroom", async () => {
  const { app } = await harness(tieredAlias, ["smart"]);
  await withFakeGroq({}, async () => {
    const res = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: auth, payload: body("hi") });
    assert.equal(res.statusCode, 200);
    const remaining = Number(res.headers["x-gateway-budget-remaining"]);
    assert.ok(remaining >= 0 && remaining <= 1, `expected a fraction, got ${remaining}`);
  });
  await app.close();
});

test("an unauthenticated request is rejected before any routing", async () => {
  const { app } = await harness(tieredAlias, ["smart"]);
  const res = await app.inject({ method: "POST", url: "/v1/chat/completions", payload: body("hi") });
  assert.equal(res.statusCode, 401);
  assert.equal(res.headers["x-gateway-tier"], undefined);
  await app.close();
});

test("an alias outside the key's allowlist is rejected", async () => {
  const { app } = await harness(tieredAlias, ["other-alias"]);
  const res = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: auth, payload: body("hi") });
  assert.equal(res.statusCode, 403);
  await app.close();
});

test("/metrics exposes the Prometheus exposition format", async () => {
  const { app } = await harness(tieredAlias, ["smart"]);
  await withFakeGroq({}, async () => {
    await app.inject({ method: "POST", url: "/v1/chat/completions", headers: auth, payload: body("hi") });
  });
  const res = await app.inject({ method: "GET", url: "/metrics" });
  assert.equal(res.statusCode, 200);
  assert.match(res.headers["content-type"] as string, /text\/plain/);
  assert.match(res.body, /# TYPE gateway_request_latency_seconds histogram/);
  assert.match(res.body, /gateway_cache_total\{result="(miss|bypass)"\}/);
  await app.close();
});

test("/metrics never contains a team or key id", async () => {
  const { app } = await harness(tieredAlias, ["smart"]);
  await withFakeGroq({}, async () => {
    await app.inject({ method: "POST", url: "/v1/chat/completions", headers: auth, payload: body("hi") });
  });
  const res = await app.inject({ method: "GET", url: "/metrics" });
  // Unbounded label cardinality is both a Prometheus and a privacy problem.
  assert.ok(!res.body.includes("team-1"), "team id must not appear in a metric label");
  assert.ok(!res.body.includes("key-1"), "key id must not appear in a metric label");
  await app.close();
});

test("healthz still answers with metrics registered", async () => {
  const { app } = await harness(tieredAlias, ["smart"]);
  assert.equal((await app.inject({ method: "GET", url: "/healthz" })).statusCode, 200);
  await app.close();
});

test("an untiered alias sends no tier header", async () => {
  const untiered: ModelAlias = {
    alias: "smart",
    version: 1,
    strategy: "priority",
    targets: [{ provider: "groq", model: "m", priority: 0, timeoutMs: 5000, maxTokensCap: 4096 }],
  };
  const { app } = await harness(untiered, ["smart"]);
  await withFakeGroq({}, async () => {
    const res = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: auth, payload: body("hi") });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["x-gateway-tier"], undefined, "no tier was configured, so none should be claimed");
  });
  await app.close();
});

test("a second identical request is served from the exact-match cache", async () => {
  const { app } = await harness(tieredAlias, ["smart"]);
  await withFakeGroq({}, async (dispatched) => {
    const first = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: auth, payload: body("cache me") });
    const second = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: auth, payload: body("cache me") });
    assert.equal(first.headers["x-gateway-cache"], "MISS");
    assert.equal(second.headers["x-gateway-cache"], "HIT");
    assert.equal(dispatched.models.length, 1, "the cached hit must not reach the provider");
  });
  await app.close();
});

test("identical concurrent requests collapse into one upstream call", async () => {
  const { app } = await harness(tieredAlias, ["smart"]);
  // A delay is required for the requests to genuinely overlap: with an
  // instant adapter the first completes before the second arrives, which
  // the exact-match cache would absorb -- passing the "one upstream call"
  // assertion without single-flight doing anything.
  await withFakeGroq({ delayMs: 50 }, async (dispatched) => {
    const payload = body("coalesce me");
    const [a, b, c] = await Promise.all([
      app.inject({ method: "POST", url: "/v1/chat/completions", headers: auth, payload }),
      app.inject({ method: "POST", url: "/v1/chat/completions", headers: auth, payload }),
      app.inject({ method: "POST", url: "/v1/chat/completions", headers: auth, payload }),
    ]);
    for (const res of [a, b, c]) assert.equal(res.statusCode, 200);
    assert.equal(dispatched.models.length, 1, "three identical concurrent requests should cost one upstream call");
    const coalesced = [a, b, c].filter((r) => r.headers["x-gateway-cache"] === "COALESCED");
    assert.equal(coalesced.length, 2);
  });
  await app.close();
});

test("a retryable upstream failure is retried on the same target", async () => {
  const { app } = await harness(tieredAlias, ["smart"]);
  const original = adapterRegistry.groq;
  let calls = 0;
  (adapterRegistry as Record<string, unknown>).groq = {
    provider: "groq",
    async *dispatchStream() {},
    async dispatchJson() {
      calls += 1;
      if (calls === 1) throw { kind: "pre_byte_error", status: 503 };
      return { content: "recovered", finishReason: "stop", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
    },
  };
  try {
    const res = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: auth, payload: body("retry me") });
    assert.equal(res.statusCode, 200);
    assert.equal(calls, 2, "a 503 should be retried once before failover");
    assert.match(res.body, /recovered/);
  } finally {
    (adapterRegistry as Record<string, unknown>).groq = original;
    await app.close();
  }
});

test("a non-retryable failure is not retried", async () => {
  const { app } = await harness(tieredAlias, ["smart"]);
  const original = adapterRegistry.groq;
  let calls = 0;
  (adapterRegistry as Record<string, unknown>).groq = {
    provider: "groq",
    async *dispatchStream() {},
    async dispatchJson() {
      calls += 1;
      throw { kind: "pre_byte_error", status: 400 };
    },
  };
  try {
    await app.inject({ method: "POST", url: "/v1/chat/completions", headers: auth, payload: body("bad request") });
    // Two targets in the chain, one attempt each, no retries.
    assert.equal(calls, 2, "a 400 must fail over without retrying");
  } finally {
    (adapterRegistry as Record<string, unknown>).groq = original;
    await app.close();
  }
});

test("a malformed body is rejected with 400", async () => {
  const { app } = await harness(tieredAlias, ["smart"]);
  const res = await app.inject({
    method: "POST",
    url: "/v1/chat/completions",
    headers: auth,
    payload: { model: "smart" },
  });
  assert.equal(res.statusCode, 400);
  await app.close();
});

test("a streaming response still carries the tier and budget headers", async () => {
  // Regression: startSse writes the head with reply.raw.writeHead(), which
  // silently drops anything set via reply.header() -- the tier header was
  // present on JSON responses and missing on streams.
  const { app } = await harness(tieredAlias, ["smart"]);
  const original = adapterRegistry.groq;
  (adapterRegistry as Record<string, unknown>).groq = {
    provider: "groq",
    async *dispatchStream() {
      yield { raw: "data: {}\n\n", isFinal: false };
      yield { raw: "data: [DONE]\n\n", isFinal: true, usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
    },
    async dispatchJson() {
      throw new Error("should not be called for a stream");
    },
  };
  try {
    const res = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: auth,
      payload: body("hi", { stream: true }),
    });
    assert.equal(res.headers["x-gateway-tier"], "cheap");
    assert.ok(res.headers["x-gateway-budget-remaining"], "budget headroom must survive writeHead too");
    assert.match(res.headers["content-type"] as string, /text\/event-stream/);
  } finally {
    (adapterRegistry as Record<string, unknown>).groq = original;
    await app.close();
  }
});

test("/metrics requires the token when METRICS_TOKEN is set", async () => {
  process.env.METRICS_TOKEN = "scrape-secret";
  try {
    const { app } = await harness(tieredAlias, ["smart"]);
    try {
      assert.equal((await app.inject({ method: "GET", url: "/metrics" })).statusCode, 401);
      assert.equal(
        (await app.inject({ method: "GET", url: "/metrics", headers: { authorization: "Bearer wrong" } })).statusCode,
        401,
      );
      const ok = await app.inject({
        method: "GET",
        url: "/metrics",
        headers: { authorization: "Bearer scrape-secret" },
      });
      assert.equal(ok.statusCode, 200);
    } finally {
      await app.close();
    }
  } finally {
    delete process.env.METRICS_TOKEN;
  }
});

test("/metrics stays open when no token is configured", async () => {
  const { app } = await harness(tieredAlias, ["smart"]);
  assert.equal((await app.inject({ method: "GET", url: "/metrics" })).statusCode, 200);
  await app.close();
});

test("the gateway's own headers are readable by a cross-origin browser client", async () => {
  // Regression: the headers were sent but not listed in
  // Access-Control-Expose-Headers, so a cross-origin fetch() could not read
  // any of them -- the playground showed only the status code.
  const { app } = await harness(tieredAlias, ["smart"]);
  await withFakeGroq({}, async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { ...auth, origin: "http://localhost:3000" },
      payload: body("hi"),
    });
    const exposed = (res.headers["access-control-expose-headers"] as string) ?? "";
    for (const header of ["x-gateway-tier", "x-gateway-cache", "x-gateway-budget-remaining"]) {
      assert.ok(exposed.includes(header), `${header} must be exposed, got: ${exposed || "(none)"}`);
    }
  });
  await app.close();
});

const twoTargetAlias: ModelAlias = {
  alias: "smart",
  version: 1,
  strategy: "priority",
  targets: [
    { provider: "groq", model: "primary-model", priority: 0, timeoutMs: 5000, maxTokensCap: 4096 },
    { provider: "groq", model: "backup-model", priority: 1, timeoutMs: 5000, maxTokensCap: 4096 },
  ],
};

test("a non-streaming reply keeps the model's tool calls", async () => {
  const { app } = await harness(twoTargetAlias, ["smart"]);
  const original = adapterRegistry.groq;
  const toolCalls = [{ id: "call_1", type: "function" as const, function: { name: "get_weather", arguments: '{"city":"Kolkata"}' } }];
  (adapterRegistry as Record<string, unknown>).groq = {
    provider: "groq",
    async *dispatchStream() {},
    async dispatchJson() {
      return { content: null, toolCalls, finishReason: "tool_calls", usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } };
    },
  };
  try {
    const res = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: auth,
      payload: body("weather?", { tools: [{ type: "function", function: { name: "get_weather", parameters: { type: "object" } } }] }),
    });
    assert.equal(res.statusCode, 200);
    const choice = res.json().choices[0];
    assert.equal(choice.finish_reason, "tool_calls");
    assert.equal(choice.message.content, null);
    assert.deepEqual(choice.message.tool_calls, toolCalls);
  } finally {
    (adapterRegistry as Record<string, unknown>).groq = original;
    await app.close();
  }
});

test("the chaos header fails the first target over to the next without tripping its breaker", async () => {
  process.env.GATEWAY_ENABLE_CHAOS = "true";
  const { app, redis } = await harness(twoTargetAlias, ["smart"]);
  delete process.env.GATEWAY_ENABLE_CHAOS;
  let breakerWrites = 0;
  redis.incr = async () => {
    breakerWrites += 1;
    return 1;
  };
  await withFakeGroq({}, async (dispatched) => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { ...auth, "x-gateway-chaos": "fail-first-target", "x-gateway-cache": "bypass" },
      payload: body("chaos"),
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["x-gateway-chaos"], "forced-failure-applied");
    assert.deepEqual(dispatched.models, ["backup-model"], "the first target is never called, and not retried");
    assert.equal(breakerWrites, 0, "an injected failure must not count against the provider");
  });
  await app.close();
});

test("the chaos header is ignored unless chaos is enabled", async () => {
  const { app } = await harness(twoTargetAlias, ["smart"]);
  await withFakeGroq({}, async (dispatched) => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { ...auth, "x-gateway-chaos": "fail-first-target", "x-gateway-cache": "bypass" },
      payload: body("no chaos"),
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["x-gateway-chaos"], undefined);
    assert.deepEqual(dispatched.models, ["primary-model"]);
  });
  await app.close();
});
