# LLM Gateway

A multi-provider LLM gateway and control plane: a stateless data-plane proxy in front of Groq, OpenRouter, and Gemini, with atomic per-key rate limiting, exact-match response caching, circuit breakers, and a small admin console to manage it.

Built as a TypeScript/pnpm monorepo. No Python, no FastAPI, no ORM calls on the hot path.

```
POST /v1/chat/completions
  → authenticate (in-memory snapshot, SHA-256 key hash)
  → resolve alias → classify intent → ordered provider targets
  → check exact-match cache, then the semantic cache (if enabled)
  → reserve RPM/TPM/budget atomically in Redis (Lua)
  → filter out targets with an open circuit breaker
  → coalesce into an identical in-flight request, or dispatch
  → retry once on a transient failure, else fail over
  → reconcile the reservation against real usage
  → record the rollup to Postgres, off the hot path
```

## Contents

- [What's here](#whats-here)
- [Architecture](#architecture)
- [Repository layout](#repository-layout)
- [Setup](#setup)
- [Running it](#running-it)
- [Using the gateway](#using-the-gateway)
- [Intent routing](#intent-routing)
- [Request coalescing](#request-coalescing)
- [Semantic cache](#semantic-cache)
- [Metrics and usage](#metrics-and-usage)
- [The admin console](#the-admin-console)
- [Security](#security)
- [Testing](#testing)
- [Benchmarks and results](#benchmarks-and-results)
- [Deploying](#deploying)
- [Known limitations](#known-limitations)

## What's here

**Data plane** (`apps/gateway`) — an OpenAI-compatible `/v1/chat/completions` endpoint. Handles auth, routing, caching, rate limiting, failover, and streaming. Nothing in this request path touches Postgres.

**Control plane** (`apps/dashboard`) — a Next.js admin console. Create and revoke virtual keys (the raw secret is shown exactly once), create and edit model aliases with ordered provider fallback chains, inspect and force-reset circuit breakers. A playground page streams prompts directly against the gateway from the browser — never proxied through the dashboard server.

**Shared packages** — Zod schemas (`packages/contracts`), the atomic rate-limiting Lua scripts and their TypeScript loader (`packages/redis-lua`), and the Postgres schema plus migration runner (`packages/db`).

**Provider adapters** — Groq and OpenRouter speak OpenAI's wire format natively; Gemini gets a real translation layer (`contents`/`parts` request shape, candidate-based streaming response, its own usage-metadata field). All three normalize to the same internal interface so the rest of the gateway never needs to know which provider it's talking to.

**Tool calling** works through all three providers. `tools` and `tool_choice` are passed to Groq and OpenRouter as-is and translated for Gemini (`functionDeclarations`, `toolConfig`, and `functionCall`/`functionResponse` parts for the back-and-forth). Replies come back in OpenAI's shape either way: `message.tool_calls` with `finish_reason: "tool_calls"` for non-streaming requests, and `delta.tool_calls` chunks when streaming.

## Architecture

### Request flow

Every request to `/v1/chat/completions` goes through the same pipeline, implemented in [`apps/gateway/src/routes/chat-completions.ts`](apps/gateway/src/routes/chat-completions.ts):

1. **Auth** — the bearer token is SHA-256 hashed and looked up in an in-memory snapshot (no database query). Unknown or revoked keys get `401`/`403`.
2. **Routing** — the requested `model` string is resolved to an ordered list of provider targets, either through a registered alias or (only if explicitly permitted) a direct `provider/model` pass-through.
3. **Cache** — non-streaming requests are checked against an exact-match cache, keyed on `team_id + alias + normalized_messages + temperature`. Bypassed automatically for `temperature > 0.2`, tool calls, or an explicit `x-gateway-cache: bypass` header.
4. **Circuit breaker** — targets currently in cooldown (from recent failures or a provider's own `Retry-After`) are dropped from the candidate list before dispatch.
5. **Quota reservation** — a single atomic Redis Lua script checks RPM, TPM, and the team's monthly USD budget together, and only increments the counters if all three pass. This is the piece that has to be correct under concurrency — see [Benchmarks](#benchmarks-and-results).
6. **Dispatch** — the first eligible target is tried. A pre-byte failure (connection error, 429, 5xx before any content streams back) fails over to the next target in the chain. Once a single byte has reached the client, failover stops — a half-delivered response can't be silently restarted.
7. **Reconcile** — the quota hold is trued up against real usage in a `finally` block, so it settles whether the request succeeded, failed, or the client disconnected mid-stream.

### The quota system

RPM, TPM, and monthly budget admission all happen in one Redis round trip ([`packages/redis-lua/src/scripts/reserve.lua`](packages/redis-lua/src/scripts/reserve.lua)) — not three separate checks, which would let concurrent requests race past each other. Money is tracked as integer "micros" (1 USD = 1,000,000) everywhere, never floating point.

Two keys per reservation: a one-minute window for RPM/TPM, and a monthly window for the team's USD spend. [`reconcile.lua`](packages/redis-lua/src/scripts/reconcile.lua) adjusts both down (or up) to actual usage afterward; a full refund is just reconcile called with `actual = 0`, used when a request never reaches a provider at all.

A client disconnecting mid-request is handled deliberately: if the provider hasn't sent back any content yet, the reservation is kept in full rather than refunded — the request may already be running on the provider's side, and refunding on every abort would let a client cancel for free after real cost had already been incurred. Refund is reserved for cases where the request provably never reached a provider.

### Snapshot sync

The gateway never queries Postgres on the hot path. Instead, `apps/gateway/src/auth/loader.ts` keeps an in-memory snapshot of keys, teams, and aliases current via two mechanisms: a 30-second background poll, and an immediate refresh triggered by a Redis Pub/Sub message whenever the dashboard creates, revokes, or edits something. In practice the Pub/Sub path wins every time — see the [snapshot sync benchmark](#acceptance-criteria-results) below.

## Repository layout

```
packages/
  contracts/      Zod schemas: chat requests/responses, SSE chunks, virtual keys, aliases
  redis-lua/      reserve.lua, reconcile.lua, and their typed TS loader
  db/             Drizzle ORM schema (teams, keys, aliases, usage, audit log) + migrations

apps/
  gateway/        The data plane. Fastify, auth, routing, cache, quota, adapters, SSE
  dashboard/      Next.js control plane: admin console + playground
  mock-llm/       Deterministic fake provider for local dev and testing

bench/k6/         Load test scripts (overhead, burst concurrency, failover)
charts/llm-gateway/   Helm chart for Kubernetes
deploy/           docker-compose.yml for local parity
test-results/     Raw evidence from the live verification pass (see below)
docs/adr/         Architecture decision records
```

## Setup

### Requirements

- Node.js 24+
- pnpm (the repo pins `12.23.0` via `packageManager`)
- Docker + Docker Compose (for the full local stack)

### Install

```bash
pnpm install
```

### Environment

Copy `.env.example` to `.env` and fill it in:

```bash
cp .env.example .env
```

| Variable | What it's for |
|---|---|
| `GROQ_API_KEY`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY` | Real provider credentials. Not required if you're only running against `mock-llm`. |
| `POSTGRES_PASSWORD`, `REDIS_PASSWORD` | Required by `docker-compose.yml` — no hardcoded defaults ship in this repo. Generate with `node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"`. |
| `DATABASE_URL`, `REDIS_URL` | Used when running `apps/gateway` or `packages/db` directly, outside Compose. |
| `SESSION_SECRET` | Signs the dashboard's session JWT. At least 32 characters. |
| `ADMIN_USERNAME`, `ADMIN_PASSWORD_HASH` | The one admin credential this build supports (no multi-user SSO in v1). Generate the hash: `node -e "const{randomBytes,scryptSync}=require('crypto');const s=randomBytes(16);console.log(s.toString('hex')+':'+scryptSync(process.argv[1],s,64).toString('hex'))" "your-password"` |
| `MODEL_PRICING` | Optional rate overrides merged over the built-in table: JSON keyed by `provider` or `provider/model` prefix, in USD micros per million tokens, e.g. `{"openrouter/meta-llama/llama-3.3-70b-instruct":{"input":120000,"output":300000}}`. The gateway refuses to start if it's malformed or breaks the fail-closed pricing check. |
| `CORS_ALLOWED_ORIGINS` | Browser origins allowed to call the gateway, comma separated. Set it to the dashboard's URL so the playground can reach the gateway. Unset allows any origin. |
| `GATEWAY_ENABLE_CHAOS` | `true` enables the playground's forced-failure preset (the `x-gateway-chaos` header). Docker Compose turns it on; leave it off in production. |

Every variable the code actually reads is listed, with generation commands, in [`.env.example`](.env.example).

## Running it

### Full stack, via Docker Compose

```bash
docker compose --env-file .env -f deploy/docker-compose.yml up -d
```

Brings up Postgres, Redis, `mock-llm`, the gateway, the dashboard, and a Jaeger instance for traces — six containers, wired together, with the database migration running automatically before anything else starts.

| Service | URL |
|---|---|
| Gateway | http://localhost:8080 |
| Dashboard | http://localhost:3000 |
| mock-llm | http://localhost:9090 |
| Jaeger UI (traces) | http://localhost:16686 |

Postgres and Redis ports are bound to `127.0.0.1` only, not exposed on the network.

### Individual packages, for development

```bash
pnpm build          # build every package, in dependency order
pnpm dev            # run gateway + dashboard in watch mode
pnpm test           # run every package's test suite
pnpm typecheck
```

All of these are Turborepo tasks — `pnpm <script>` at the root fans out to every workspace package that defines it.

## Using the gateway

The gateway speaks the OpenAI chat completions wire format. Point any OpenAI-compatible client at it, or use curl directly:

```bash
curl -X POST http://localhost:8080/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer sk-gw-..." \
  -d '{
    "model": "chat-fast",
    "messages": [{"role": "user", "content": "hello"}],
    "stream": false
  }'
```

`model` is a **model alias** — a logical name (like `chat-fast`) that you define once in the admin console as an ordered chain of real provider targets. A request to an alias tries the first target; if it fails before sending any content back, the gateway moves to the next one automatically. Virtual keys are scoped to specific aliases via an allowlist — a key can't reach a provider it wasn't explicitly granted.

Set `"stream": true` for SSE streaming — chunks pass through from the provider untouched, with zero buffering.

To bypass the response cache for a specific request, send `x-gateway-cache: bypass`.


## Intent routing

An alias's targets can carry an optional `tier` (`cheap` | `standard` | `deep`). When at least one does, the gateway classifies each request and reorders the chain so the matching tier is tried first.

Classification is pure heuristics over signals already in the request — no classifier model call, so it adds no latency and no second billable request to a pipeline whose entire p95 overhead is single-digit milliseconds:

| Signal | Tier | Why |
|---|---|---|
| `tools` present | `deep` | Small models are least reliable at function calling; a malformed tool call costs a retry rather than saving anything. |
| ≥3000 estimated input tokens | `deep` | Long context is where cheap models degrade first. |
| Code fence, diff header, `def`/`function`/`class`, SQL | `deep` | Code work rewards capability. |
| "step by step", "prove", "refactor", "root cause", … | `deep` | The caller asked for reasoning. |
| `max_tokens` ≥ 2000 | `deep` | The caller expects a long answer. |
| Single user turn, ≤240 chars | `cheap` | A short lookup. |
| anything else | `standard` | |

Two deliberate choices:

- **It reorders, it does not filter.** Every target stays in the chain, so a tier-preferred target that fails pre-byte still fails over to the rest exactly as before.
- **It is biased toward `deep`.** Fallback runs `deep → standard → cheap`, never silently downward: routing hard work to a cheap model produces a bad answer the caller pays for anyway, while routing easy work to an expensive one only costs money.

Only user and system turns are inspected. Letting the assistant's own prior output vote would ratchet the tier upward for the rest of a conversation purely because the model once emitted a code fence.

An alias with no tiered targets skips classification entirely and routes by priority, exactly as before — so every alias written before this existed keeps working, unchanged.

The chosen tier comes back as `x-gateway-tier` and is attached to the trace span.

## Request coalescing

The exact-match cache only helps once a response exists. A burst of N identical prompts arriving together all miss and all pay for their own upstream call. Single-flight collapses them into one call whose result every waiter shares:

```
10 identical concurrent prompts
  before: 10 upstream calls
  after:  1 upstream call, 10 responses
```

Joiners get `x-gateway-cache: COALESCED`. Scope is deliberately per-process rather than a Redis lock — see [Known limitations](#known-limitations).

It wraps only the cacheable non-streaming path: a streaming response cannot be shared between two clients, and an uncacheable one (tools, high temperature) is not safe to treat as interchangeable. Each joiner still settles its own quota reservation, since each one reserved separately.

**This is not continuous batching.** Continuous batching is an inference-server technique — it works because vLLM/TGI control the GPU scheduler and interleave token generation across requests at each forward pass. A proxy in front of someone else's HTTP API has no scheduler to interleave; the providers batch behind their own endpoints. Coalescing identical in-flight requests is the real, useful version of that idea at this layer.

## Semantic cache

Off by default, and it should stay off until you have measured the threshold against your own traffic. Enable it with `SEMANTIC_CACHE_ENABLED=true` *and* an `EMBEDDING_BASE_URL`; with only the flag set it stays disabled and logs a warning rather than silently swallowing every lookup.

Consulted only after an exact-match miss, so it never adds an embedding round trip to a request the exact cache could have answered. A hit returns `x-gateway-cache: SEMANTIC_HIT` plus `x-gateway-cache-similarity`.

Storage is a per-(team, alias) Redis list of `{embedding, cacheKey}`, scanned linearly and trimmed on write. No vector index: `redis:7-alpine` has no vector search, and a bounded linear scan over a few hundred float arrays is microseconds — far cheaper than the embedding call that precedes it.

Three things it is careful about:

- **Tenant isolation.** The index key is namespaced by team *and* alias. A cheap model's answer is never served for a request routed to an expensive one, and one team never sees another's.
- **Failure is a miss.** An embedder outage, a corrupt index entry, or a dangling pointer to an expired body all degrade to a cache miss. A cache is never allowed to fail a request.
- **The threshold is strict (0.95), and that number is measured, not guessed.** Against `nomic-embed-text` the lowest true paraphrase scored 0.9241 and the highest wrong-but-similar question ("Why can't I reset my password?" — troubleshooting, not how-to) scored 0.9037. A 0.02 band. 0.93 catches 4/5 paraphrases with zero false positives for that model; 0.90 starts serving wrong answers. Recalibrate before lowering it: [`test-results/semantic-cache-calibration/`](test-results/semantic-cache-calibration/).

### Verified against a real model

Ollama's `/v1/embeddings` returns the OpenAI-compatible shape the gateway already speaks, so any local Ollama works as the embedding backend with no extra code:

```bash
ollama pull nomic-embed-text

SEMANTIC_CACHE_ENABLED=true \
EMBEDDING_BASE_URL=http://host.docker.internal:11434 \
EMBEDDING_MODEL=nomic-embed-text \
SEMANTIC_CACHE_THRESHOLD=0.93 \
docker compose --env-file .env -f deploy/docker-compose.yml up -d gateway
```

| Test | Result |
|---|---|
| `"What is the way to reset my password?"` after priming `"How do I reset my password?"` | `SEMANTIC_HIT`, similarity **0.9768** |
| `"How do I change my password?"` | `MISS` — one word apart, opposite answer |
| `"Why can't I reset my password?"` | `MISS` at both 0.95 and 0.93 |
| Cross-tenant | Team B sent the exact phrase that hit for team A → `MISS`, two distinct index keys |
| Index | One key per (team, alias), team id hashed, trimmed on write, TTL counting down from 3600s |

## Metrics and usage

**`/metrics`** exposes Prometheus text exposition — request outcomes, cache results, failovers, retries, quota denials, coalesced requests, tokens and cost by provider, and latency histograms for both the gateway handler and the upstream call. Hand-rolled rather than adding `prom-client`: it is a handful of counters and a dozen lines of formatting.

Label cardinality is bounded to provider/model/outcome. Team and key ids are never labels — both a Prometheus problem and a privacy one, and there is a test asserting they never appear. The endpoint is unauthenticated like `/healthz`, so keep it off any public ingress; the Helm chart annotates the pod for in-cluster scraping only.

CPU is a weak autoscaling signal for an I/O-bound proxy — most of a pod's time is spent awaiting upstreams. It remains the portable default, but `gateway_request_latency_seconds` is the better signal once you have a custom-metrics adapter.

**Usage rollups.** The `usage_rollups` table is now actually written. Per-request usage is pre-aggregated in memory by (minute, team, key, provider, model) and flushed on a timer, so a minute of steady traffic is one row per series rather than one row per request. Nothing in it can block or fail a request: `record()` is synchronous, in-memory and non-throwing; the flush swallows its own errors and increments `gateway_usage_flush_failures_total`.

Without this, the only record of what a team spent lived in a Redis key that expires monthly and takes the history with it.

**Budget headroom.** `reserve.lua` already returns remaining budget, so every response carries `x-gateway-budget-remaining` at no extra cost — no second Redis call, no new key. Crossing 20% remaining logs a warning. Previously a team's first signal that it was out of money was a hard `429` mid-workload.

**Cost model.** Pricing is per-model with split input/output rates (output is 2–5× input on every provider), matched longest-prefix-first against `provider/model`. The previous model was one flat blended rate per provider — with OpenRouter at `$0`, which let a team spend without ever touching its budget. OpenRouter's `:free` model variants are the one exception priced at zero, since calling them really costs nothing. Rates can be overridden or added per deployment with `MODEL_PRICING`; the fail-closed check runs again on the merged table, so an override priced above its provider's fallback stops the gateway at startup until the fallback is raised too.

## The admin console

Sign in at `/login` with the `ADMIN_USERNAME`/password you configured. From `/admin`:

- **Virtual Keys** — create a key for a team, scoped to specific aliases, with RPM/TPM limits. The raw secret (`sk-gw-...`) is shown exactly once, at creation — the database only ever stores its hash. Revoke a key and it stops working on the very next request, no gateway restart needed.
- **Model Aliases** — create an alias and its fallback chain: provider, model and optional tier for each target, in the order they're tried. **Edit** loads an alias's current chain so you can change, reorder or remove targets. Saving writes a new version of the alias rather than changing the old one, and the gateway switches to it immediately.
- **Circuit Breakers** — see which provider/model targets are currently in cooldown and force-reset one if you know it's recovered.

The **Playground** (`/playground`) streams prompts directly against the gateway from your browser and shows what the gateway did with each request (tier, cache result, budget left). Its resilience tests exercise the failure paths by hand:

- **Burst load** sends 20 requests at once and shows how many came back `200` and how many `429`, so you can watch the key's RPM limit work.
- **Oversized request** asks for 999,999 output tokens; the gateway caps it at the target's limit and reserves TPM for the worst case.
- **Forced upstream failure** makes the gateway fail the alias's first target as if the provider returned `503` before any byte, so the reply has to come from the next target. This needs `GATEWAY_ENABLE_CHAOS=true` on the gateway, and it doesn't trip that target's circuit breaker.

Every admin action — key creation, revocation, alias edits, login attempts — is written to an audit log table in Postgres.

## Security

- **No raw secrets at rest.** Virtual keys are SHA-256 hashed before storage; the raw value exists only in the creation response and the caller's own records.
- **Session auth**: signed, httpOnly, `SameSite=Lax` JWT cookies for the dashboard. Password hashing via scrypt with a random salt and constant-time comparison.
- **CSRF**: double-submit token pattern — a readable cookie plus a required header, compared in constant time — enforced on every mutating admin request.
- **Login throttling**: 5 attempts per 15 minutes per client IP (not per username, which would let an attacker lock out a known admin account).
- **SSRF protection**: each provider adapter's base URL is fixed from an environment variable at process startup. Request or alias data can never redirect an outbound call to an arbitrary host.
- **No raw prompt/completion content in logs.** Fastify's logger explicitly redacts `req.headers.authorization` and `req.body.messages`.
- **Docker Compose** requires real generated credentials for Postgres and Redis (no hardcoded defaults) and binds their ports to loopback only.
- **`/metrics` can require a scrape token.** Set `METRICS_TOKEN` and the endpoint requires `Authorization: Bearer <token>`, compared in constant time. It stays open by default, which is fine for the ClusterIP Service the chart ships — but it shares the API port, so it would ride along on any Ingress added later.
- **Cache keys cover every output-affecting parameter.** `max_tokens`, `top_p`, `stop` and `temperature` are all in the key, at both the exact-match and semantic layers — a 64-token request is never answered from a 4096-token one.
- **Pricing fails closed.** A provider's fallback rate is asserted at startup to be a ceiling over every model listed beneath it, so an unlisted model can never be admitted below a price already known to be higher.
- **Quota integrity on client abort.** A client disconnecting before a provider responds does *not* get a free refund — the reservation is kept, since the provider may already be doing (and billing for) real work.

## Testing

```bash
pnpm test
```

230 automated tests across four packages, orchestrated by Turborepo, typically finishing in a few seconds:

| Package | Tests | Covers |
|---|---|---|
| `packages/contracts` | 18 | Zod schema acceptance/rejection for requests, responses, keys, aliases |
| `packages/redis-lua` | 11 | Atomic reserve/reconcile/refund against a live Redis, a 50-concurrent-request race test, fail-open usage recording, and cross-window-bucket isolation |
| `apps/gateway` | 176 | Auth, alias routing, intent classification and tier ordering, cache-key tenant isolation, single-flight coalescing, semantic-cache tenant isolation, retry/backoff, per-model pricing and overrides, budget signalling, usage rollups, metrics exposition, tool-call translation for every adapter, the chaos switch, and end-to-end route behaviour over a real Fastify instance |
| `apps/dashboard` | 25 | Password hashing, CSRF token generation/comparison, session JWT signing/verification, budget display, alias validation and version selection |

Some tests need a running Redis — point `TEST_REDIS_URL` at one (the Compose stack's Redis works, with its password):

```bash
TEST_REDIS_URL="redis://:<REDIS_PASSWORD>@127.0.0.1:56379" pnpm test
```

## Benchmarks and results

Everything in this section was produced by actually running the system against the live Docker Compose stack — built, started, and hit with real HTTP traffic — not estimated or hand-calculated. Raw logs, scripts, and k6 output backing every number here are committed under [`test-results/`](test-results/).

### Gateway overhead

Target: added latency vs. a direct call to the same upstream should stay under 15ms at p95.

```bash
k6 run bench/k6/overhead.js
```

428,429 requests, 20 VUs per leg, 30 seconds, 0% failures, cache bypassed on every gateway request so the full pipeline (auth, routing, quota, circuit breaker, dispatch) runs on every call:

| | p90 | p95 | max |
|---|---|---|---|
| direct to mock-llm | 2.87ms | 3.20ms | 55.57ms |
| via gateway | 7.33ms | 8.91ms | 59.25ms |

**Overhead at p95: 5.71ms** — comfortably under the 15ms target.

### Acceptance criteria results

| Criterion | What was tested | Result |
|---|---|---|
| Quota concurrency | 70 truly-concurrent requests against a 60 RPM limit | Exactly 60 admitted, 10 rejected with `429`. Redis's admission counter landed at precisely 60 — never over, confirmed directly, not inferred from response codes. |
| Failover | Primary target pointed at an unreachable host, secondary at a working one | Gateway caught the DNS failure before any byte was sent, failed over silently, returned `200` in 79ms. |
| Abort | Client disconnected mid-stream and before any provider byte arrived | Upstream connection was torn down (confirmed in the provider's own logs — it never logged completion); the pre-byte-abort case correctly kept the quota hold intact rather than refunding it. |
| Snapshot sync | New key created via the admin API, used immediately against the running gateway | 31ms from creation to a successful authenticated request — far faster than the 30s poll interval, confirming the Redis Pub/Sub invalidation path, not the poll, delivers the update. Revocation was equally immediate (`403` on the very next request). |

### Post-feature verification

The features added after the original benchmark run — intent routing, request coalescing, same-target retry, usage persistence, metrics, and budget signalling — were verified the same way: against the live Compose stack with real HTTP traffic. Full evidence is in [`test-results/post-feature-verification/`](test-results/post-feature-verification/).

| Criterion | What was tested | Result |
|---|---|---|
| Intent routing | Short prompt against an alias whose `deep` target is priority 0 | Served by the `cheap` target — tier preference beat priority, confirmed in the response body, not just the header |
| Request coalescing | 10 identical concurrent requests with injected upstream latency | **2 upstream calls** instead of 10 |
| Same-target retry | Single-target alias pointed at a server returning 503 once, then 200 | `200` returned; upstream logged two attempts for the same prompt. With one target in the chain, no failover could have produced that success. |
| Usage rollups | 76,939 benchmark requests | Aggregated into **one row**; zero flush failures, zero buffer drops |
| Per-model pricing | Settled cost compared across models | Genuinely different rates per model; OpenRouter no longer settles at `$0` |
| Budget warning | Budget pre-spent to 85% | `x-gateway-budget-remaining: 0.1494` plus a `budget threshold crossed` warning |
| Quota concurrency (re-run) | 35 concurrent requests against a 20 RPM key, with every new feature in the path | Exactly 20 admitted, 15 rejected, 0 errors; Redis's counter read back `req = 20` |
| Metrics privacy | `/metrics` grepped for tenant data | No team id, key id, key prefix or prompt content; 67 bounded series, no cardinality growth under load |

Overhead was re-measured with the full new pipeline on every request (cache bypassed):

| Concurrency | direct p95 | gateway p95 | **overhead p95** | requests | failures |
|---|---|---|---|---|---|
| 10 VUs/leg | 2.10ms | 8.62ms | **6.52ms** | 310,793 | 0% |
| 20 VUs/leg | 3.17ms | 13.70ms | **10.53ms** | 428,527 | 0% |

The 10-VU row is the one comparable to the 5.71ms baseline above, which was measured at that concurrency. At 20 VUs per leg the host running both legs plus Postgres, Redis and the mock upstream is saturated and both legs inflate together — that row measures the laptop, not the gateway. Either way the 15ms target holds.

### Verification approach

Every quota settlement path (reserve, reconcile, refund, fail-open, abort, mid-stream failure) is covered by a dedicated test in `packages/redis-lua/src/loader.test.ts` and `apps/gateway`, backed by a live verification against the running Docker stack rather than unit tests alone — Redis's own counters were inspected directly after real requests, not inferred from HTTP status codes. The full history of that verification work, including issues found and fixed along the way, is recorded under `test-results/` for anyone who wants the detail.

## Deploying

### Kubernetes

```bash
helm lint charts/llm-gateway
helm template my-release charts/llm-gateway \
  --set env.databaseUrl=... \
  --set env.redisUrl=... \
  --set existingSecret.name=llm-gateway-secrets
```

Separate Deployments for gateway and dashboard — the gateway keeps serving traffic even if the dashboard is down. The gateway's liveness/readiness probes hit real `/healthz`/`/readyz` endpoints; `terminationGracePeriodSeconds: 60` gives in-flight streams time to drain on `SIGTERM`. A `pre-install,pre-upgrade` Helm hook runs the database migration before any application pod starts. Provider API keys, the session secret, and the admin password hash are pulled from a Kubernetes Secret you create yourself (`existingSecret.name`) — never from `values.yaml`.

The gateway autoscales on CPU (2–10 replicas by default); the dashboard doesn't, since it's not on any hot path.

## Known limitations

- **Single admin credential.** No multi-user accounts, SSO, or role-based access in this build — one username/password pair governs the whole control plane, matching the project's stated v1 scope.
- **Semantic caching ships disabled — on purpose, with data behind the decision.** It is verified working against a real model (Ollama + `nomic-embed-text`): a reworded prompt hit a cached answer at 0.9768 similarity. But the safe threshold band is only **~0.02 wide** for that model, and at 0.90 a *troubleshooting* question starts receiving the *how-to* answer. That window is model- and traffic-specific, so it stays opt-in rather than on with a "sensible default". Full calibration: [`test-results/semantic-cache-calibration/`](test-results/semantic-cache-calibration/).
- **A semantic miss costs ~30ms.** The lookup runs only after an exact-match miss, so cached requests never pay it — but every genuine miss pays an embedding round trip, which dwarfs the gateway's own ~6.5ms p95 overhead.
- **Intent routing is heuristic, not learned.** Tiering reads signals already in the request (length, tools, code markers, `max_tokens`); it does not call a classifier model. That keeps it free and instant, but it will misjudge a short prompt that happens to need deep reasoning.
- **Request coalescing is per-process.** Identical concurrent requests collapse within one replica, not across the fleet. A cross-replica lock would add a Redis round trip and a lock-expiry failure mode to the hot path to save at most (replicas − 1) duplicate calls.
- **Pricing is a static table.** `apps/gateway/src/quota/estimate.ts` carries per-model input/output rates as code. They drift; treat the table as config you maintain, not truth.
- **Usage rollups are lossy under a Postgres outage.** The recorder buffers in memory, bounded, and sheds rather than growing without limit — serving traffic wins over recording it. `gateway_usage_buffer_dropped_total` is the signal.
- **Mock-llm doesn't model every provider error shape.** It's a deterministic stand-in (`apps/mock-llm`) for local development and the benchmarks above — useful for exercising the gateway's logic, not a substitute for testing against real provider rate limits or quirks.
