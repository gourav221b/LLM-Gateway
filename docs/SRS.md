# Software Requirements Specification (SRS)

## Multi-Provider LLM Gateway & Control Plane (`llm-gateway`)

* **Document Version:** 1.0.0
* **Status:** Draft for Implementation
* **Architecture Style:** Modular TypeScript Monorepo (Split Data Plane / Control Plane UI, zero Python/FastAPI on hot path)
* **Target Packaging:** Docker Compose (local parity) & Kubernetes Helm Chart (`charts/llm-gateway/`)

---

## 1. Purpose, Scope & System Boundaries

### 1.1 Purpose

Define the complete functional, non-functional, data, interface, operational, and verification requirements for building, benchmarking, and deploying a production-grade **LLM Gateway** and decoupled **Control Plane UI**.

### 1.2 Scope

The system provides:

1. A stateless **Data Plane** (`apps/gateway`) exposing an OpenAI-compatible `POST /v1/chat/completions` endpoint with zero-copy SSE streaming, snapshot-backed auth, tenant-scoped exact-match caching, atomic Redis Lua quota reservations, circuit-breaker failover, and OpenTelemetry (`gen_ai.*`) export.
2. A **Control Plane UI** (`apps/dashboard`) built with Next.js (`output: 'standalone'`) containing an Admin Console and a Streaming Playground.
3. Shared **contracts, Lua ledger scripts, and persistence schemas** (`packages/contracts`, `packages/redis-lua`, `packages/db`).
4. Local verification and release artifacts (`apps/mock-llm`, `bench/k6`, `deploy/docker-compose.yml`, `charts/llm-gateway/`).

### 1.3 Explicit Exclusions (Non-Goals for v1)

* No Python/FastAPI runtime in the gateway hot path.
* No Postgres queries on `/v1/chat/completions`.
* No proxying LLM SSE streams through Next.js server routes.
* No multi-tenant SSO/RBAC billing checkout or semantic/vector caching in v1.
* No mid-stream provider failover after the first SSE byte is flushed to the client.

---

## 2. System Context & Actors

| Actor / System | Role | Interaction |
| --- | --- | --- |
| **Client Application** | Calls gateway for completions | `POST /v1/chat/completions` with `Bearer sk-gw-...` |
| **Platform / Admin Operator** | Manages keys, aliases, budgets, inspects traces | Uses `apps/dashboard` (`/admin`) and Control Plane APIs |
| **QA / SRE Engineer** | Runs chaos & load verification | Uses `apps/mock-llm`, `bench/k6`, Helm probes |
| **Upstream LLM Providers** | Groq, Google Gemini, OpenRouter (`:free`) | Outbound HTTPS via pooled `undici` clients |
| **Redis 7.x** | Hot-path cache, Lua quotas, cooldowns, Pub/Sub | `EVALSHA`, `GET`/`SET`, `PUBLISH`/`SUBSCRIBE` |
| **PostgreSQL 16/17** | Source of truth & async rollups | Read/written by Control Plane & background batcher only |

---

## 3. Architectural Invariants

1. **Hot-Path Isolation:** `/v1/chat/completions` must never execute SQL against PostgreSQL.
2. **Single-Round-Trip Admission:** RPM, TPM, and USD budget reservation must execute atomically inside Redis Lua (`reserve.lua`).
3. **Two-Phase Settlement:** Every successful reservation must reconcile (`actual - reserved`) or refund in a `finally` block (`reconcile.lua`).
4. **Point-of-No-Return Streaming:** Once the first SSE chunk is written to the client, upstream failover is forbidden.
5. **Cancellation Propagation:** Client disconnects must trigger `AbortSignal` cancellation to the active upstream request.
6. **Privacy by Default:** Raw prompt and completion payloads must not be written to structured logs or OpenTelemetry spans by default.
7. **Container Hardening:** All Dockerfiles must use multi-stage builds and run as non-root (`USER node`).

---

## 4. Functional Requirements

### 4.1 Authentication & Snapshot Sync (`FR-AUTH`)

* **FR-AUTH-1:** Authenticate requests via `Authorization: Bearer sk-gw-...` by hashing the token (`SHA-256`) and looking up an immutable in-memory snapshot.
* **FR-AUTH-2:** Return `401 Unauthorized` for missing/malformed/unknown keys and `403 Forbidden` for revoked, expired, or alias-disallowed keys.
* **FR-AUTH-3:** Refresh snapshots via periodic background polling plus immediate invalidation triggered by Redis Pub/Sub when aliases or keys change.

### 4.2 Canonical API & Alias Resolution (`FR-ROUTE`)

* **FR-ROUTE-1:** Validate incoming `POST /v1/chat/completions` payloads against Zod schemas in `packages/contracts` (supporting `stream: false` and `stream: true`).
* **FR-ROUTE-2:** Resolve logical model aliases (e.g., `chat-fast`) into ordered provider target lists with per-target defaults (`max_tokens`, timeout, priority).
* **FR-ROUTE-3:** Support direct provider/model pass-through only when explicitly permitted by the virtual key policy.

### 4.3 Exact-Match Caching (`FR-CACHE`)

* **FR-CACHE-1:** Compute tenant-isolated cache keys using `SHA-256(team_id + alias + normalized_messages + temperature)`.
* **FR-CACHE-2:** Bypass cache reads/writes when `temperature > 0.2`, tool/function calling is requested, or header `x-gateway-cache: bypass` is present.
* **FR-CACHE-3:** Return `x-gateway-cache: HIT` or `MISS` headers accurately.

### 4.4 Estimate-and-Reconcile Rate Limiting (`FR-QUOTA`)

* **FR-QUOTA-1:** Estimate `input_tokens` locally prior to dispatch and reserve worst-case `max_tokens` + RPM + USD hold via `reserve.lua`.
* **FR-QUOTA-2:** Return `429 Too Many Requests` with `Retry-After` when admission is denied.
* **FR-QUOTA-3:** Reconcile actual token/cost usage via `reconcile.lua` on completion; refund 100% of the reservation on pre-stream failure.
* **FR-QUOTA-4:** Support configurable per-key/tenant Redis outage behavior (`fail-open` with local fallback vs. `fail-closed` returning `503`).

### 4.5 Health-Aware Failover & Circuit Breakers (`FR-RESILIENCE`)

* **FR-RESILIENCE-1:** Track per-provider/model circuit breaker state (`CLOSED`, `OPEN`, `HALF-OPEN`) and shared Redis cooldown timestamps parsed from `retry-after` / rate-limit headers.
* **FR-RESILIENCE-2:** Filter out ineligible targets (open circuit, active cooldown, insufficient context/TPM headroom) before attempting dispatch.
* **FR-RESILIENCE-3:** Fail over across remaining eligible targets only on pre-first-byte errors (`429`, `5xx`, connect/header timeout).

### 4.6 Provider Adapters & SSE Streaming (`FR-STREAM`)

* **FR-STREAM-1:** Implement normalized adapters for Groq (OpenAI-compatible), OpenRouter `:free` (OpenAI-compatible), and Gemini (native request/SSE translation).
* **FR-STREAM-2:** Stream SSE chunks directly using `undici` without buffering the full response.
* **FR-STREAM-3:** Propagate client disconnect (`req.raw.aborted` / close) to the upstream `AbortController` signal.

### 4.7 Control Plane & Playground UI (`FR-UI`)

* **FR-UI-1:** Provide `/admin` views for virtual key creation/revocation (displaying raw secret once), alias chain editing, circuit-breaker inspection/override, and live request waterfall logs.
* **FR-UI-2:** Provide `/playground` for streaming prompts, toggling cache bypass, and triggering chaos presets (burst load, oversized prompt, forced upstream failure) directly against `apps/gateway`.

---

## 5. Non-Functional Requirements

| ID | Category | Requirement / Target |
| --- | --- | --- |
| **NFR-PERF-1** | Gateway Overhead | `< 15ms p95` and `< 30ms p99` added overhead vs. direct upstream against `apps/mock-llm` |
| **NFR-AVAIL-1** | Graceful Draining | On `SIGTERM`, `/readyz` fails immediately; active SSE streams drain up to `terminationGracePeriodSeconds: 60` |
| **NFR-REL-1** | Dependency Isolation | Gateway serves traffic if Dashboard is down; obeys Redis fail-mode policy if Redis is down |
| **NFR-SEC-1** | Secret & Key Hygiene | Virtual keys stored as `SHA-256` hashes; provider secrets injected via K8s Secrets / `existingSecret` |
| **NFR-OBS-1** | Telemetry | OpenTelemetry spans/metrics using centralized `gen_ai.*` attribute constants; batched non-blocking export |
| **NFR-PORT-1** | Packaging | Reproducible `docker compose up` and `helm lint` / `helm install` with separate `gateway` and `dashboard` workloads |

---

## 6. Data & Package Contracts

### 6.1 Monorepo Layout

* `packages/contracts`: Zod schemas for requests, responses, SSE chunks, aliases, virtual keys, telemetry events, and `gen_ai.*` constants.
* `packages/redis-lua`: `reserve.lua`, `reconcile.lua`, `EVALSHA` loader with script-hash reload fallback, and integration tests.
* `packages/db`: Drizzle ORM schema (`teams`, `api_keys`, `model_aliases`, `alias_targets`, `usage_rollups`, `config_versions`) + migration runner.
* `apps/gateway`: Fastify v5 server, snapshot manager, cache, limiter, router, adapters, SSE handler, OTel setup.
* `apps/dashboard`: Next.js 16 standalone UI (`/admin`, `/playground`).
* `apps/mock-llm`: Deterministic SSE & error-injection server (`200`, `429`, `503`, latency, mid-stream drop).
* `bench/k6`: Overhead, burst-reservation, and failover load scripts.
* `deploy/docker-compose.yml`: Local stack (`postgres`, `redis`, `mock-llm`, `gateway`, `dashboard`, OTel viewer).
* `charts/llm-gateway/`: Helm chart with separate Deployments, Services, HPAs, `/healthz` + `/readyz` probes, migration hook Job, and `existingSecret` support.

### 6.2 Core Entities (PostgreSQL / Snapshot)

* **Team:** `id`, `name`, `monthly_budget_usd`, `fail_mode` (`fail_open` | `fail_closed`), `status`.
* **Virtual Key:** `id`, `team_id`, `key_hash`, `prefix`, `allowed_aliases[]`, `rpm_limit`, `tpm_limit`, `revoked_at`.
* **Model Alias & Targets:** `alias`, `version`, `strategy`, `targets[]` (`provider`, `model`, `priority`, `timeout_ms`, `max_tokens_cap`).
* **Usage Rollup:** `bucket_start`, `team_id`, `key_id`, `provider`, `model`, `request_count`, `input_tokens`, `output_tokens`, `cost_usd`, `cache_hits`, `failovers`.

---

## 7. API & Probe Specifications

* `POST /v1/chat/completions` — OpenAI-compatible chat completion & SSE stream (`200`, `400`, `401`, `403`, `429`, `502`, `503`).
* `GET /healthz` — Liveness probe (`200` while event loop is responsive).
* `GET /readyz` — Readiness probe (`200` when initial snapshot is loaded and draining has not started; `503` otherwise).
* Control Plane APIs (internal/admin-authenticated): CRUD for virtual keys & aliases, snapshot publish, circuit-breaker state/reset, recent request/telemetry feed.

---

## 8. Verification & Acceptance Criteria

1. **Quota Concurrency Test:** 50 parallel requests against a tight budget never double-spend or leave negative holds after reconciliation.
2. **Failover Test:** Primary target returning `429` or `503` before byte 1 falls over to secondary target; mid-stream failure after byte 1 terminates cleanly without duplicate chunks.
3. **Abort Test:** Client disconnect cancels upstream `undici` request within bounded timeout and refunds unused output reservation.
4. **Snapshot Sync Test:** Publishing a new alias or revoking a key in `/admin` reflects in gateway auth/routing without restarting gateway pods.
5. **Release Gate:** `pnpm typecheck`, Lua integration tests, `docker compose` boot, `k6` baseline capture, and `helm lint` + `pre-install,pre-upgrade` migration hook verification all pass.