import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { chatCompletionRequestSchema, type ChatCompletionResponse } from "@llm-gateway/contracts";
import { createRateLimitScripts, windowBucket } from "@llm-gateway/redis-lua";
import type { Redis } from "ioredis";
import { authenticate, type SnapshotStore } from "../auth/snapshot.js";
import { resolveTargets } from "../routing/resolve.js";
import { computeCacheKey, createExactMatchCache, shouldBypassCache } from "../cache/exact-match.js";
import { createSingleFlight } from "../cache/single-flight.js";
import type { SemanticCache } from "../cache/semantic.js";
import { createCircuitBreaker } from "../resilience/circuit-breaker.js";
import { retryDelayMs, sleep } from "../resilience/retry.js";
import { actualCostMicros, estimateCostMicros, estimateInputTokens } from "../quota/estimate.js";
import { budgetSignal, formatFraction } from "../quota/budget.js";
import { adapterRegistry } from "../adapters/registry.js";
import type { DispatchContext, DispatchError, DispatchJsonResult } from "../adapters/types.js";
import { CHAOS_HEADER, chaosEnabledFromEnv, wantsForcedFailure } from "../resilience/chaos.js";
import { startSse, writeSseChunk, endSse } from "../streaming/sse.js";
import { getTracer } from "../telemetry/otel.js";
import type { Metrics } from "../telemetry/metrics.js";
import type { UsageRecorder } from "../usage/recorder.js";

const RPM_TPM_WINDOW_SECONDS = 60;
const BUDGET_WINDOW_SECONDS = 2_592_000;

function currentBudgetPeriodKey(): string {
  const now = new Date();
  return `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

function isDispatchError(err: unknown): err is DispatchError {
  return typeof err === "object" && err !== null && "kind" in err;
}

/** A failure injected through the chaos header, not a real provider error. */
function isChaosError(err: unknown): boolean {
  return typeof err === "object" && err !== null && "chaos" in err;
}

/** Builds the OpenAI-shaped reply, keeping any tool calls the model made. */
function toChatCompletion(model: string, result: DispatchJsonResult): ChatCompletionResponse {
  return {
    id: `chatcmpl-${Date.now()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: result.content,
          ...(result.toolCalls ? { tool_calls: result.toolCalls } : {}),
        },
        finish_reason: result.finishReason as "stop" | "length" | "tool_calls" | "content_filter",
      },
    ],
    usage: {
      prompt_tokens: result.usage.promptTokens,
      completion_tokens: result.usage.completionTokens,
      total_tokens: result.usage.totalTokens,
    },
  };
}

export interface ChatRouteDeps {
  redis: Redis;
  snapshotStore: SnapshotStore;
  metrics: Metrics;
  usage?: UsageRecorder;
  semanticCache?: SemanticCache;
  /** Honor the x-gateway-chaos test header. Off unless GATEWAY_ENABLE_CHAOS=true. */
  chaosEnabled?: boolean;
}

export function registerChatCompletionsRoute(app: FastifyInstance, deps: ChatRouteDeps): void {
  const rateLimitScripts = createRateLimitScripts();
  const circuitBreaker = createCircuitBreaker(deps.redis);
  const cache = createExactMatchCache(deps.redis);
  const tracer = getTracer();
  const { metrics } = deps;
  const chaosEnabled = deps.chaosEnabled ?? chaosEnabledFromEnv();
  // Collapses identical concurrent cache-miss requests into a single
  // upstream call. Keyed by the exact-match cache key, which already
  // includes the team id, so no cross-tenant sharing is possible.
  const singleFlight = createSingleFlight<ChatCompletionResponse>();

  app.post("/v1/chat/completions", async (request: FastifyRequest, reply: FastifyReply) => {
    return tracer.startActiveSpan("chat.completions", async (span) => {
      const startedAt = process.hrtime.bigint();
      let outcome = "error";
      try {
        const snapshot = deps.snapshotStore.get();
        const auth = authenticate(snapshot, request.headers.authorization);
        if (!auth.ok) {
          outcome = "auth_error";
          return reply.code(auth.status).send({ error: { message: auth.reason, type: "auth_error" } });
        }
        const { virtualKey, team } = auth;

        const parsed = chatCompletionRequestSchema.safeParse(request.body);
        if (!parsed.success) {
          outcome = "invalid_request";
          return reply.code(400).send({ error: { message: "invalid_request", details: parsed.error.issues } });
        }
        const chatRequest = parsed.data;

        const resolved = resolveTargets(snapshot, virtualKey, chatRequest.model, chatRequest);
        if (!resolved.ok) {
          outcome = "routing_error";
          return reply.code(resolved.status).send({ error: { message: resolved.reason, type: "routing_error" } });
        }
        // Mirrored into sseHeaders because the streaming path writes its
        // head with reply.raw.writeHead(), which drops anything set through
        // reply.header() (same reason CORS is re-applied in streaming/sse.ts).
        const sseHeaders: Record<string, string> = {};
        if (resolved.tier) {
          span.setAttribute("gateway.tier", resolved.tier);
          span.setAttribute("gateway.tier_reason", resolved.tierReason ?? "");
          reply.header("x-gateway-tier", resolved.tier);
          sseHeaders["x-gateway-tier"] = resolved.tier;
        }

        const cacheBypassHeader = request.headers["x-gateway-cache"] as string | undefined;
        const bypassCache = shouldBypassCache(chatRequest, cacheBypassHeader);
        const cacheKey = computeCacheKey(team.id, chatRequest.model, chatRequest);
        const cacheable = !chatRequest.stream && !bypassCache;

        if (cacheable) {
          const cached = await cache.get(cacheKey);
          if (cached) {
            metrics.incr("gateway_cache_total", { result: "hit" });
            deps.usage?.record({
              teamId: team.id,
              keyId: virtualKey.id,
              provider: "cache",
              model: chatRequest.model,
              inputTokens: 0,
              outputTokens: 0,
              costUsdMicros: 0,
              cacheHit: true,
              failovers: 0,
            });
            outcome = "cache_hit";
            reply.header("x-gateway-cache", "HIT");
            return reply.send(cached);
          }

          // Only consulted after an exact miss, and only when enabled --
          // it costs an embedding round trip, so it must never be on the
          // path of a request the exact cache could have answered.
          if (deps.semanticCache) {
            const similar = await deps.semanticCache.lookup(team.id, chatRequest.model, chatRequest);
            if (similar) {
              metrics.incr("gateway_cache_total", { result: "semantic_hit" });
              reply.header("x-gateway-cache", "SEMANTIC_HIT");
              reply.header("x-gateway-cache-similarity", similar.similarity.toFixed(4));
              outcome = "semantic_hit";
              return reply.send(similar.response);
            }
          }
          metrics.incr("gateway_cache_total", { result: "miss" });
        } else {
          metrics.incr("gateway_cache_total", { result: "bypass" });
        }

        const eligibleTargets = await circuitBreaker.filterEligible(resolved.targets);
        if (eligibleTargets.length === 0) {
          metrics.incr("gateway_requests_total", { outcome: "no_eligible_targets" });
          outcome = "no_eligible_targets";
          return reply.code(503).send({ error: { message: "no_eligible_targets", type: "resilience_error" } });
        }

        const estimatedInputTokens = estimateInputTokens(chatRequest);
        const budgetPeriodKey = currentBudgetPeriodKey();

        const abortController = new AbortController();
        let responseFinished = false;
        // reply.raw (the ServerResponse) is the correct signal for a client
        // disconnect: its "close" fires whenever the underlying socket goes
        // away, including mid-stream. request.raw's body stream is already
        // fully consumed by the time this handler runs, so it never reflects
        // a live disconnect. Guard with responseFinished so a normal,
        // successful completion doesn't also trigger an abort.
        reply.raw.on("close", () => {
          if (!responseFinished) abortController.abort();
        });

        let lastDispatchError: DispatchError | undefined;
        let firstByteFlushed = false;
        let failovers = 0;

        // Test-only failure injection: makes the first eligible target fail
        // as if the provider had returned 503 before any byte, so failover
        // can be exercised on demand from the playground. Ignored unless
        // GATEWAY_ENABLE_CHAOS is set, so it can never be triggered against
        // a production gateway.
        const forceFirstTargetFailure = chaosEnabled && wantsForcedFailure(request.headers[CHAOS_HEADER]);
        if (forceFirstTargetFailure) {
          reply.header(CHAOS_HEADER, "forced-failure-applied");
          sseHeaders[CHAOS_HEADER] = "forced-failure-applied";
        }

        for (const [attemptIndex, target] of eligibleTargets.entries()) {
          const estimatedTotalTokens = estimatedInputTokens + Math.min(chatRequest.max_tokens ?? target.maxTokensCap, target.maxTokensCap);
          const estimatedCost = estimateCostMicros(target.provider, estimatedTotalTokens, target.model);

          // Computed once per attempt and reused for every reserve/
          // reconcile/refund call below -- recomputing it independently
          // at reconcile time would let a slow request straddle a window
          // boundary and reconcile against the wrong bucket (see
          // packages/redis-lua/src/loader.ts for why that matters).
          const rlWindowBucket = windowBucket(RPM_TPM_WINDOW_SECONDS);

          const reservation = await rateLimitScripts.reserve(deps.redis, {
            virtualKeyId: virtualKey.id,
            teamId: team.id,
            budgetPeriodKey,
            maxRequests: virtualKey.rpmLimit,
            maxTokens: virtualKey.tpmLimit,
            estimatedTokens: estimatedTotalTokens,
            windowSeconds: RPM_TPM_WINDOW_SECONDS,
            windowBucket: rlWindowBucket,
            maxBudgetMicros: team.monthlyBudgetUsdMicros,
            estimatedCostMicros: estimatedCost,
            budgetWindowSeconds: BUDGET_WINDOW_SECONDS,
          });

          // Tracks whether reserve.lua actually incremented a counter for
          // this attempt. On the fail-open path below, it did not -- so
          // reconcile/refund must never subtract the estimate from a hold
          // that was never taken (that would silently deflate the team's
          // recorded usage on every fail-open request).
          const reservationHeld = reservation.allowed;

          // Surfaced on every response, denied or not: a caller should
          // learn it is near the wall before it hits one.
          const signal = budgetSignal(reservation.remainingBudgetMicros, team.monthlyBudgetUsdMicros);
          reply.header("x-gateway-budget-remaining", formatFraction(signal.fractionRemaining));
          sseHeaders["x-gateway-budget-remaining"] = formatFraction(signal.fractionRemaining);
          if (signal.warn) {
            request.log.warn(
              { teamId: team.id, fractionRemaining: signal.fractionRemaining },
              "team budget threshold crossed",
            );
          }

          if (!reservation.allowed) {
            if (reservation.reason === "budget_exceeded" && team.failMode === "fail_open") {
              // fail-open: proceed without a hold when the team's Redis budget
              // state denies but policy says keep serving traffic
            } else {
              metrics.incr("gateway_quota_denials_total", { reason: reservation.reason ?? "unknown" });
              outcome = "rate_limited";
              reply.header("Retry-After", "60");
              return reply.code(429).send({
                error: { message: reservation.reason ?? "rate_limited", type: "quota_error" },
              });
            }
          }

          const dispatchCtx: DispatchContext = {
            request: chatRequest,
            model: target.model,
            maxTokensCap: target.maxTokensCap,
            timeoutMs: target.timeoutMs,
            signal: abortController.signal,
          };

          // Streaming-only: tracks real usage as chunks arrive so a
          // mid-stream failure (caught below, after firstByteFlushed is
          // already true) can still settle with the best information
          // available, rather than silently never reconciling at all.
          let streamActualTokens = estimatedTotalTokens;
          let streamUsage: { promptTokens: number; completionTokens: number } | undefined;
          const dispatchStartedAt = process.hrtime.bigint();

          const recordUpstreamLatency = (): void => {
            metrics.observeLatency(
              "gateway_upstream_latency_seconds",
              Number(process.hrtime.bigint() - dispatchStartedAt) / 1e9,
              { provider: target.provider },
            );
          };

          /** Settles this attempt's hold against real usage. */
          const settle = async (
            actualTokens: number,
            usage?: { promptTokens: number; completionTokens: number },
          ): Promise<void> => {
            await rateLimitScripts.reconcile(deps.redis, {
              virtualKeyId: virtualKey.id,
              teamId: team.id,
              budgetPeriodKey,
              windowBucket: rlWindowBucket,
              windowSeconds: RPM_TPM_WINDOW_SECONDS,
              budgetWindowSeconds: BUDGET_WINDOW_SECONDS,
              estimatedTokens: reservationHeld ? estimatedTotalTokens : 0,
              actualTokens,
              estimatedCostMicros: reservationHeld ? estimatedCost : 0,
              // Prefer the provider's real input/output split; fall back to
              // pricing the whole total at the output rate when it never
              // reported one.
              actualCostMicros: usage
                ? actualCostMicros(target.provider, usage, target.model)
                : estimateCostMicros(target.provider, actualTokens, target.model),
            });
          };

          const recordUsage = (usage: { promptTokens: number; completionTokens: number }): void => {
            metrics.incr("gateway_tokens_total", { direction: "input", provider: target.provider }, usage.promptTokens);
            metrics.incr("gateway_tokens_total", { direction: "output", provider: target.provider }, usage.completionTokens);
            const cost = actualCostMicros(target.provider, usage, target.model);
            metrics.incr("gateway_cost_micros_total", { provider: target.provider }, cost);
            deps.usage?.record({
              teamId: team.id,
              keyId: virtualKey.id,
              provider: target.provider,
              model: target.model,
              inputTokens: usage.promptTokens,
              outputTokens: usage.completionTokens,
              costUsdMicros: cost,
              cacheHit: false,
              failovers,
            });
          };

          try {
            if (forceFirstTargetFailure && attemptIndex === 0) {
              throw { kind: "pre_byte_error", status: 503, chaos: true } satisfies DispatchError & { chaos: true };
            }

            const adapter = adapterRegistry[target.provider];

            if (chatRequest.stream) {
              for await (const chunk of adapter.dispatchStream(dispatchCtx)) {
                if (!firstByteFlushed) {
                  startSse(reply, sseHeaders);
                  firstByteFlushed = true;
                }
                writeSseChunk(reply, chunk.raw);
                if (chunk.usage) {
                  streamActualTokens = chunk.usage.totalTokens;
                  streamUsage = chunk.usage;
                }
              }
              responseFinished = true;
              endSse(reply);
              recordUpstreamLatency();
              await circuitBreaker.recordSuccess(target.provider, target.model);
              // Settles this attempt exactly once. A throw from
              // dispatchStream above skips this and falls to the catch
              // block below instead, which owns settlement for every
              // failure/abort case -- reconciling here AND there would
              // double-settle the same reservation.
              await settle(streamActualTokens, streamUsage);
              if (streamUsage) recordUsage(streamUsage);
              metrics.incr("gateway_requests_total", { outcome: "ok_stream" });
              outcome = "ok_stream";
              return;
            }

            // Single-flight only wraps the cacheable non-streaming path.
            // A streaming response cannot be shared between two clients,
            // and an uncacheable one (tools, high temperature) is not
            // safe to treat as interchangeable.
            const dispatch = async (signal: AbortSignal = abortController.signal): Promise<ChatCompletionResponse> => {
              // When coalescing, this runs under single-flight's shared
              // signal -- which aborts only once every waiter has gone, not
              // when the leader alone disconnects.
              const result = await adapter.dispatchJson({ ...dispatchCtx, signal });
              return toChatCompletion(target.model, result);
            };

            const { value: responseBody, joined } = cacheable
              ? await singleFlight.run(cacheKey, dispatch, abortController.signal)
              : { value: await dispatch(), joined: false };

            recordUpstreamLatency();
            await circuitBreaker.recordSuccess(target.provider, target.model);

            const usage = {
              promptTokens: responseBody.usage.prompt_tokens,
              completionTokens: responseBody.usage.completion_tokens,
            };

            // Every joiner still settles its own reservation: each one
            // reserved separately, so each must reconcile separately or
            // the holds leak until TTL.
            await settle(responseBody.usage.total_tokens, usage);
            recordUsage(usage);

            if (joined) metrics.incr("gateway_coalesced_total", { provider: target.provider });

            if (!bypassCache) {
              await cache.set(cacheKey, responseBody);
              // Indexed after the body is stored, so the pointer can never
              // outlive what it points at by more than the body's TTL.
              if (deps.semanticCache && !joined) {
                await deps.semanticCache.index(team.id, chatRequest.model, chatRequest, cacheKey);
              }
            }
            reply.header("x-gateway-cache", joined ? "COALESCED" : "MISS");
            responseFinished = true;
            metrics.incr("gateway_requests_total", { outcome: "ok" });
            outcome = "ok";
            return reply.send(responseBody);
          } catch (err) {
            if (firstByteFlushed) {
              // Point-of-no-return: once bytes are flushed, no failover.
              // Settle with whatever usage was captured before the drop,
              // then end the stream cleanly rather than attempting
              // another target.
              request.log.error({ err }, "mid-stream error after first byte, terminating");
              responseFinished = true;
              endSse(reply);
              await settle(streamActualTokens, streamUsage);
              if (streamUsage) recordUsage(streamUsage);
              metrics.incr("gateway_requests_total", { outcome: "mid_stream_error" });
              outcome = "mid_stream_error";
              return;
            }

            if (abortController.signal.aborted) {
              // Client disconnected. The request may already have reached
              // the provider and incurred real cost before any byte was
              // flushed back -- refunding here would let a client cancel
              // for free after the provider started working. Keep the
              // reservation as-is (reconcile is a no-op: actual ==
              // estimated) rather than failing over to another target or
              // refunding the hold.
              request.log.warn({ provider: target.provider, model: target.model }, "client aborted before first byte");
              await rateLimitScripts.reconcile(deps.redis, {
                virtualKeyId: virtualKey.id,
                teamId: team.id,
                budgetPeriodKey,
                windowBucket: rlWindowBucket,
                windowSeconds: RPM_TPM_WINDOW_SECONDS,
                budgetWindowSeconds: BUDGET_WINDOW_SECONDS,
                estimatedTokens: reservationHeld ? estimatedTotalTokens : 0,
                actualTokens: estimatedTotalTokens,
                estimatedCostMicros: reservationHeld ? estimatedCost : 0,
                actualCostMicros: estimatedCost,
              });
              responseFinished = true;
              metrics.incr("gateway_requests_total", { outcome: "client_abort" });
              outcome = "client_abort";
              return;
            }

            // Same-target retry, before any failover and before the hold
            // is given back: a transient 429/503 is usually gone in a few
            // hundred ms, and the already-warm target answers the same way
            // a different model would not. Streams are never retried --
            // dispatchStream may have thrown after partial provider work,
            // and there is no safe way to restart it.
            // An injected chaos failure is never retried: retrying would call
            // the same target again and skip the failover it exists to test.
            const retryDelay = chatRequest.stream || isChaosError(err) ? undefined : retryDelayMs(err, 0);
            if (retryDelay !== undefined) {
              // Reuses this attempt's existing reservation and window
              // bucket rather than taking a second hold.
              const retried = await (async (): Promise<boolean> => {
                try {
                  await sleep(retryDelay, abortController.signal);
                } catch {
                  return false; // aborted during backoff
                }
                metrics.incr("gateway_retries_total", { provider: target.provider });
                try {
                  const result = await adapterRegistry[target.provider].dispatchJson(dispatchCtx);
                  recordUpstreamLatency();
                  await circuitBreaker.recordSuccess(target.provider, target.model);
                  const retryUsage = {
                    promptTokens: result.usage.promptTokens,
                    completionTokens: result.usage.completionTokens,
                  };
                  await settle(result.usage.totalTokens, retryUsage);
                  recordUsage(retryUsage);
                  const body = toChatCompletion(target.model, result);
                  if (!bypassCache) await cache.set(cacheKey, body);
                  reply.header("x-gateway-cache", "MISS");
                  responseFinished = true;
                  metrics.incr("gateway_requests_total", { outcome: "ok_retried" });
                  outcome = "ok_retried";
                  await reply.send(body);
                  return true;
                } catch {
                  // If the client vanished during the retry, the provider may
                  // already be doing real work -- settle like the
                  // first-attempt abort path rather than refunding and
                  // failing over, or a client could cancel for free after
                  // cost was incurred.
                  if (abortController.signal.aborted) {
                    request.log.warn(
                      { provider: target.provider, model: target.model },
                      "client aborted during retry",
                    );
                    await settle(estimatedTotalTokens);
                    responseFinished = true;
                    metrics.incr("gateway_requests_total", { outcome: "client_abort" });
                    outcome = "client_abort";
                    return true; // handled: do not refund, do not fail over
                  }
                  // Retry failed for an upstream reason; fall through to
                  // refund + failover below, which settles this attempt once.
                  return false;
                }
              })();
              if (retried) return;
            }

            // Nothing to give back if no hold was ever taken.
            if (reservationHeld) {
              await rateLimitScripts.refund(deps.redis, {
                virtualKeyId: virtualKey.id,
                teamId: team.id,
                budgetPeriodKey,
                windowBucket: rlWindowBucket,
                windowSeconds: RPM_TPM_WINDOW_SECONDS,
                budgetWindowSeconds: BUDGET_WINDOW_SECONDS,
                estimatedTokens: estimatedTotalTokens,
                estimatedCostMicros: estimatedCost,
              });
            }

            if (isDispatchError(err) && err.kind === "pre_byte_error") {
              lastDispatchError = err;
              // An injected chaos failure says nothing about the provider's
              // health, so it must not open a real circuit breaker.
              if (!isChaosError(err)) {
                await circuitBreaker.recordFailure(target.provider, target.model, err.retryAfterSeconds);
              }
              failovers += 1;
              metrics.incr("gateway_failovers_total", { provider: target.provider });
              continue;
            }

            request.log.error({ err }, "adapter dispatch failed");
            lastDispatchError = { kind: "mid_stream_error", message: String(err) };
            failovers += 1;
            metrics.incr("gateway_failovers_total", { provider: target.provider });
            continue;
          }
        }

        responseFinished = true;
        const status = lastDispatchError?.kind === "pre_byte_error" ? lastDispatchError.status : 502;
        metrics.incr("gateway_requests_total", { outcome: "all_targets_exhausted" });
        outcome = "all_targets_exhausted";
        return reply.code(status >= 400 && status < 600 ? status : 502).send({
          error: { message: "all_targets_exhausted", type: "upstream_error" },
        });
      } finally {
        metrics.observeLatency(
          "gateway_request_latency_seconds",
          Number(process.hrtime.bigint() - startedAt) / 1e9,
          { outcome },
        );
        span.end();
      }
    });
  });
}
