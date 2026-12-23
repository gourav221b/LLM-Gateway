# LLM Gateway

A multi-provider LLM gateway and control plane: a stateless data-plane proxy in front of Groq, OpenRouter, and Gemini, with atomic per-key rate limiting, exact-match response caching, circuit breakers, and a small admin console to manage it.

Built as a TypeScript/pnpm monorepo. No Python, no FastAPI, no ORM calls on the hot path.

```
POST /v1/chat/completions
  → authenticate (in-memory snapshot, SHA-256 key hash)
  → resolve alias → ordered provider targets
  → check exact-match cache
  → reserve RPM/TPM/budget atomically in Redis (Lua)
  → filter out targets with an open circuit breaker
  → dispatch to the first eligible target, stream the response
  → reconcile the reservation against real usage
```

## Contents

- [What's here](#whats-here)
- [Architecture](#architecture)
- [Repository layout](#repository-layout)
- [Setup](#setup)
- [Running it](#running-it)
- [Using the gateway](#using-the-gateway)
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

Costs come from a per-model price table ([`apps/gateway/src/quota/estimate.ts`](apps/gateway/src/quota/estimate.ts)) with separate input and output prices. The admission estimate prices the prompt plus the full `max_tokens` the request could produce; reconcile then charges the real prompt and completion tokens the provider reported. The built-in table covers a few common models and can be overridden or extended per deployment with `MODEL_PRICING`. A model with no price is charged at a deliberately high fallback rate, and logged once, so an unpriced model can never slip past a team's budget as "free". OpenRouter's `:free` models are the one case priced at zero.

Two keys per reservation: a one-minute window for RPM/TPM, and a monthly window for the team's USD spend. [`reconcile.lua`](packages/redis-lua/src/scripts/reconcile.lua) adjusts both down (or up) to actual usage afterward; a full refund is just reconcile called with `actual = 0`, used when a request never reaches a provider at all.

A client disconnecting mid-request is handled deliberately: if the provider hasn't sent back any content yet, the reservation is kept in full rather than refunded — the request may already be running on the provider's side, and refunding on every abort would let a client cancel for free after real cost had already been incurred. Refund is reserved for cases where the request provably never reached a provider.

### Usage history

Redis decides admission; Postgres keeps the record. Every settled request adds its tokens and cost to an in-memory buffer in the gateway ([`apps/gateway/src/usage/recorder.ts`](apps/gateway/src/usage/recorder.ts)), grouped into one-minute buckets per team, key, provider and model, along with cache hits and failovers. A background timer writes the buffer to the `usage_rollups` table every 10 seconds (`USAGE_FLUSH_INTERVAL_MS`) and once more on shutdown. Each write is an upsert that adds onto the bucket's existing row, so several gateway replicas writing the same minute add up rather than overwrite each other. If Postgres is unreachable, rows stay buffered and are retried on the next flush; the request path never waits on the database.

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
| `MODEL_PRICING` | Optional per-model prices merged over the built-in table: JSON keyed by `provider/model`, in USD micros per million tokens, e.g. `{"openrouter/meta-llama/llama-3.3-70b-instruct":{"inputMicrosPerMTok":120000,"outputMicrosPerMTok":300000}}`. The gateway refuses to start if it's malformed. |
| `CORS_ALLOWED_ORIGINS` | Browser origins allowed to call the gateway, comma separated. Set it to the dashboard's URL so the playground can reach the gateway. Empty means no CORS headers. |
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

## The admin console

Sign in at `/login` with the `ADMIN_USERNAME`/password you configured. From `/admin`:

- **Virtual Keys** — create a key for a team, scoped to specific aliases, with RPM/TPM limits. The raw secret (`sk-gw-...`) is shown exactly once, at creation — the database only ever stores its hash. Revoke a key and it stops working on the very next request, no gateway restart needed.
- **Model Aliases** — create an alias and its fallback chain: provider, model, timeout and max-token cap for each target, in the order they're tried (move rows up or down to reorder). Saving an edit writes a new version of the alias rather than changing the old one, and the gateway switches to it immediately.
- **Circuit Breakers** — see which provider/model targets are currently in cooldown and force-reset one if you know it's recovered.

The **Playground** (`/playground`) streams prompts directly against the gateway from your browser (the gateway must list the dashboard's origin in `CORS_ALLOWED_ORIGINS`), with a cache-bypass toggle and three chaos presets for manually exercising the resilience paths:

- **Burst load** sends 20 requests at once and shows how many came back `200` and how many `429`, so you can watch the key's RPM limit work.
- **Oversized prompt** asks for 999,999 output tokens; the gateway caps it at the target's limit and reserves TPM for the worst case.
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
- **Quota integrity on client abort.** A client disconnecting before a provider responds does *not* get a free refund — the reservation is kept, since the provider may already be doing (and billing for) real work.

## Testing

```bash
pnpm test
```

130 automated tests across five packages, orchestrated by Turborepo, typically finishing in a few seconds:

| Package | Tests | Covers |
|---|---|---|
| `packages/contracts` | 18 | Zod schema acceptance/rejection for requests, responses, keys, aliases |
| `packages/db` | 3 | The usage upsert: conflict target and add-onto-existing counters |
| `packages/redis-lua` | 11 | Atomic reserve/reconcile/refund against a live Redis, a 50-concurrent-request race test, fail-open usage recording, and cross-window-bucket isolation |
| `apps/gateway` | 76 | Auth, alias routing, cache-key tenant isolation, per-model pricing, usage buffering and retry, tool-call translation for every adapter, CORS, chaos switch, circuit breaker state (live Redis) |
| `apps/dashboard` | 22 | Password hashing, CSRF token generation/comparison, session JWT signing/verification, alias validation and version selection |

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
- **No semantic/vector caching.** The response cache is exact-match only; a reworded prompt is always a cache miss.
- **Mock-llm doesn't model every provider error shape.** It's a deterministic stand-in (`apps/mock-llm`) for local development and the benchmarks above — useful for exercising the gateway's logic, not a substitute for testing against real provider rate limits or quirks.
