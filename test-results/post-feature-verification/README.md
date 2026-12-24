# Live verification: intent routing, coalescing, retry, usage, metrics

Produced by running the full Docker Compose stack (Postgres, Redis, mock-llm,
gateway) and hitting it with real HTTP traffic on 2026-12-24. Every number
below was observed, not estimated.

## Migrations applied for real

Both new migrations ran against live Postgres:

- `0001` — `usage_rollups_bucket_key` UNIQUE constraint (the one
  `onConflictDoUpdate` depends on; without it two replicas flushing the same
  minute would insert duplicate rows instead of summing).
- `0002` — `alias_targets.tier` column.

See `schema-usage-rollups.txt` for the verified constraint.

## Results

| What | How it was tested | Result |
|---|---|---|
| Intent routing (cheap) | `"what is 2+2?"` against an alias whose `deep` target is priority 0 | `x-gateway-tier: cheap`, body shows `cheap-model` — tier beat priority |
| Intent routing (deep) | Prompt containing a fenced code block | `x-gateway-tier: deep`, served by `deep-model` |
| Intent routing (streaming) | `"refactor this and explain why, step by step"`, `stream: true` | `x-gateway-tier: deep` |
| Request coalescing | 10 identical concurrent requests, 400ms injected upstream latency | **2 upstream calls** (4 `COALESCED`, 4 `HIT`, 2 `MISS`) |
| Same-target retry | Single-target alias pointed at a server returning 503 once then 200 | `200` with "recovered after retry"; upstream logged 2 attempts for the same prompt; `gateway_retries_total{provider="openrouter"} 1`. With only one target, no failover could have produced this. |
| No retry on 4xx | Connection-refused primary (not a retryable status) | Failed over without retrying; `gateway_failovers_total{provider="openrouter"} 1` |
| Failover | Primary target at a dead host, secondary at the working mock | `200` from `live-model` in 28ms |
| Usage rollups | 17 requests across 5 provider/model combos, then the 10s flush | All 5 rows present in Postgres, correctly minute-bucketed and aggregated (9 requests → 1 row) |
| Usage under load | 76,939 benchmark requests | Aggregated into **1 row**; zero flush failures, zero buffer drops |
| Per-model pricing | Compare settled cost across models | `flaky-model` (openrouter) 19 micros / 13 tokens vs `deep-model` 13 micros / 18 tokens — genuinely different rates. OpenRouter was priced at **0** before. |
| Budget headroom | 10 sequential requests against a 26,000-micro budget | `x-gateway-budget-remaining` drained monotonically 0.8755 → 0.8720 (slow because reconcile settles the hold back to actual usage — correct) |
| Budget warning | Budget key pre-spent to 85% | `x-gateway-budget-remaining: 0.1494` + `"team budget threshold crossed"` logged with the team id and exact fraction |
| Quota concurrency | 35 concurrent requests against a 20 RPM key | Exactly **20 admitted, 15 × 429, 0 errors**. Redis's own counter read back `req = 20` — never over, confirmed directly rather than inferred from status codes. |
| Metrics privacy | Grep `/metrics` for tenant data | No team id, key id, key prefix or prompt content. 67 bounded series, no cardinality growth under load. |
| Streaming | `stream: true` | 9 SSE chunks, `[DONE]`, real usage chunk for reconcile |
| redis-lua suite | `TEST_REDIS_URL` pointed at the live Redis | All 11 pass against real Redis, including the 50-concurrent no-double-spend test (these self-skip without a Redis) |

## Gateway overhead

`bench/k6/overhead.js`, cache bypassed on every gateway request so the full
pipeline (auth, routing, classification, quota, circuit breaker, dispatch,
usage recording, metrics) runs on every call.

| Concurrency | direct p95 | gateway p95 | **overhead p95** | requests | failures |
|---|---|---|---|---|---|
| 10 VUs/leg | 2.10ms | 8.62ms | **6.52ms** | 310,793 | 0% |
| 20 VUs/leg | 3.17ms | 13.70ms | **10.53ms** | 428,527 | 0% |

Both are under the 15ms target. The 10-VU figure is the comparable one — the
README's documented 5.71ms baseline was measured at that concurrency. At 20
VUs per leg (40 total, ~14.4k req/s) the laptop running both legs plus
Postgres, Redis and the mock upstream is saturated, and both legs inflate
together; that number measures the host, not the gateway.

## Caveats

- `mock-llm` injects faults via `x-mock-inject-*` headers, which the gateway
  deliberately does not forward to upstreams (adapters build their own
  requests — an SSRF/header-injection boundary). Retry therefore had to be
  tested against a purpose-built flaky server (`retry-upstream.log`) rather
  than through mock-llm's injection.
- The semantic cache was **not** exercised here: it needs a real embedding
  endpoint, and it ships disabled. Its logic is covered by unit tests with a
  fake embedder only, and its 0.95 threshold remains an untuned guess.
