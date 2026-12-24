import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { chatCompletionRequestSchema } from "@llm-gateway/contracts";
import { createRateLimitScripts, windowBucket } from "@llm-gateway/redis-lua";
import type { Redis } from "ioredis";
import { authenticate, type SnapshotStore } from "../auth/snapshot.js";
import { resolveTargets } from "../routing/resolve.js";
import { computeCacheKey, createExactMatchCache, shouldBypassCache } from "../cache/exact-match.js";
import { createCircuitBreaker } from "../resilience/circuit-breaker.js";
import { costMicros, createPriceBook, estimateInputTokens, type PriceBook, type TokenUsage } from "../quota/estimate.js";
import { adapterRegistry } from "../adapters/registry.js";
import type { DispatchContext, DispatchError, StreamUsage } from "../adapters/types.js";
import type { UsageRecorder } from "../usage/recorder.js";
import { chaosEnabledFromEnv, wantsForcedFailure, CHAOS_HEADER } from "../resilience/chaos.js";
import { startSse, writeSseChunk, endSse } from "../streaming/sse.js";
import { getTracer } from "../telemetry/otel.js";

const RPM_TPM_WINDOW_SECONDS = 60;
const BUDGET_WINDOW_SECONDS = 2_592_000;

function currentBudgetPeriodKey(): string {
  const now = new Date();
  return `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

function isDispatchError(err: unknown): err is DispatchError {
  return typeof err === "object" && err !== null && "kind" in err;
}

export interface ChatCompletionsDeps {
  redis: Redis;
  snapshotStore: SnapshotStore;
  /** Per-model prices; defaults to the built-in price table. */
  priceBook?: PriceBook;
  /** Durable usage history; when absent, usage is only tracked in Redis. */
  usageRecorder?: UsageRecorder;
  /** Honor the x-gateway-chaos test header. Off unless GATEWAY_ENABLE_CHAOS=true. */
  chaosEnabled?: boolean;
}

export function registerChatCompletionsRoute(app: FastifyInstance, deps: ChatCompletionsDeps): void {
  const priceBook = deps.priceBook ?? createPriceBook();
  const chaosEnabled = deps.chaosEnabled ?? chaosEnabledFromEnv();
  const warnedFallbackPrices = new Set<string>();
  const rateLimitScripts = createRateLimitScripts();
  const circuitBreaker = createCircuitBreaker(deps.redis);
  const cache = createExactMatchCache(deps.redis);
  const tracer = getTracer();

  function priceFor(provider: string, model: string, log: FastifyRequest["log"]) {
    if (priceBook.isFallback(provider, model)) {
      const key = `${provider}/${model}`;
      if (!warnedFallbackPrices.has(key)) {
        warnedFallbackPrices.add(key);
        log.warn({ provider, model }, "no price configured for model, using the conservative fallback rate (set MODEL_PRICING)");
      }
    }
    return priceBook.priceFor(provider, model);
  }

  app.post("/v1/chat/completions", async (request: FastifyRequest, reply: FastifyReply) => {
    return tracer.startActiveSpan("chat.completions", async (span) => {
      try {
        const snapshot = deps.snapshotStore.get();
        const auth = authenticate(snapshot, request.headers.authorization);
        if (!auth.ok) {
          return reply.code(auth.status).send({ error: { message: auth.reason, type: "auth_error" } });
        }
        const { virtualKey, team } = auth;

        const parsed = chatCompletionRequestSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply.code(400).send({ error: { message: "invalid_request", details: parsed.error.issues } });
        }
        const chatRequest = parsed.data;

        const resolved = resolveTargets(snapshot, virtualKey, chatRequest.model);
        if (!resolved.ok) {
          return reply.code(resolved.status).send({ error: { message: resolved.reason, type: "routing_error" } });
        }

        const cacheBypassHeader = request.headers["x-gateway-cache"] as string | undefined;
        const bypassCache = shouldBypassCache(chatRequest, cacheBypassHeader);
        const cacheKey = computeCacheKey(team.id, chatRequest.model, chatRequest);

        if (!chatRequest.stream && !bypassCache) {
          const cached = await cache.get(cacheKey);
          if (cached) {
            const servedBy = resolved.targets.find((t) => t.model === cached.model);
            deps.usageRecorder?.record({
              teamId: team.id,
              keyId: virtualKey.id,
              provider: servedBy?.provider ?? "cache",
              model: cached.model,
              cacheHits: 1,
            });
            reply.header("x-gateway-cache", "HIT");
            return reply.send(cached);
          }
        }

        const eligibleTargets = await circuitBreaker.filterEligible(resolved.targets);
        if (eligibleTargets.length === 0) {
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

        // Test-only failure injection: makes the first eligible target fail
        // as if the provider had returned 503 before any byte, so failover
        // can be exercised on demand. Ignored unless GATEWAY_ENABLE_CHAOS is
        // set, so it can never be triggered against a production gateway.
        const forceFirstTargetFailure = chaosEnabled && wantsForcedFailure(request.headers[CHAOS_HEADER]);
        if (forceFirstTargetFailure) reply.raw.setHeader(CHAOS_HEADER, "forced-failure-applied");

        for (const [attemptIndex, target] of eligibleTargets.entries()) {
          const price = priceFor(target.provider, target.model, request.log);
          const estimatedOutputTokens = Math.min(chatRequest.max_tokens ?? target.maxTokensCap, target.maxTokensCap);
          const estimatedTotalTokens = estimatedInputTokens + estimatedOutputTokens;
          const estimatedUsage: TokenUsage = { promptTokens: estimatedInputTokens, completionTokens: estimatedOutputTokens };
          const estimatedCostMicros = costMicros(price, estimatedUsage);

          const recordUsage = (usage: TokenUsage, cost: number) =>
            deps.usageRecorder?.record({
              teamId: team.id,
              keyId: virtualKey.id,
              provider: target.provider,
              model: target.model,
              requests: 1,
              inputTokens: usage.promptTokens,
              outputTokens: usage.completionTokens,
              costUsdMicros: cost,
            });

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
            estimatedCostMicros,
            budgetWindowSeconds: BUDGET_WINDOW_SECONDS,
          });

          // Tracks whether reserve.lua actually incremented a counter for
          // this attempt. On the fail-open path below, it did not -- so
          // reconcile/refund must never subtract the estimate from a hold
          // that was never taken (that would silently deflate the team's
          // recorded usage on every fail-open request).
          const reservationHeld = reservation.allowed;

          if (!reservation.allowed) {
            if (reservation.reason === "budget_exceeded" && team.failMode === "fail_open") {
              // fail-open: proceed without a hold when the team's Redis budget
              // state denies but policy says keep serving traffic
            } else {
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
          let streamUsage: StreamUsage = { ...estimatedUsage, totalTokens: estimatedTotalTokens };

          try {
            if (forceFirstTargetFailure && attemptIndex === 0) {
              throw { kind: "pre_byte_error", status: 503, chaos: true } satisfies DispatchError & { chaos: true };
            }

            const adapter = adapterRegistry[target.provider];

            if (chatRequest.stream) {
              for await (const chunk of adapter.dispatchStream(dispatchCtx)) {
                if (!firstByteFlushed) {
                  startSse(reply);
                  firstByteFlushed = true;
                }
                writeSseChunk(reply, chunk.raw);
                if (chunk.usage) streamUsage = chunk.usage;
              }
              responseFinished = true;
              endSse(reply);
              await circuitBreaker.recordSuccess(target.provider, target.model);
              // Settles this attempt exactly once. A throw from
              // dispatchStream above skips this and falls to the catch
              // block below instead, which owns settlement for every
              // failure/abort case -- reconciling here AND there would
              // double-settle the same reservation.
              await rateLimitScripts.reconcile(deps.redis, {
                virtualKeyId: virtualKey.id,
                teamId: team.id,
                budgetPeriodKey,
                windowBucket: rlWindowBucket,
                windowSeconds: RPM_TPM_WINDOW_SECONDS,
                budgetWindowSeconds: BUDGET_WINDOW_SECONDS,
                estimatedTokens: reservationHeld ? estimatedTotalTokens : 0,
                actualTokens: streamUsage.totalTokens,
                estimatedCostMicros: reservationHeld ? estimatedCostMicros : 0,
                actualCostMicros: costMicros(price, streamUsage),
              });
              recordUsage(streamUsage, costMicros(price, streamUsage));
              return;
            }

            const result = await adapter.dispatchJson(dispatchCtx);
            await circuitBreaker.recordSuccess(target.provider, target.model);
            const resultCostMicros = costMicros(price, result.usage);

            await rateLimitScripts.reconcile(deps.redis, {
              virtualKeyId: virtualKey.id,
              teamId: team.id,
              budgetPeriodKey,
              windowBucket: rlWindowBucket,
              windowSeconds: RPM_TPM_WINDOW_SECONDS,
              budgetWindowSeconds: BUDGET_WINDOW_SECONDS,
              estimatedTokens: reservationHeld ? estimatedTotalTokens : 0,
              actualTokens: result.usage.totalTokens,
              estimatedCostMicros: reservationHeld ? estimatedCostMicros : 0,
              actualCostMicros: resultCostMicros,
            });
            recordUsage(result.usage, resultCostMicros);

            const responseBody = {
              id: `chatcmpl-${Date.now()}`,
              object: "chat.completion" as const,
              created: Math.floor(Date.now() / 1000),
              model: target.model,
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant" as const,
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

            if (!bypassCache) await cache.set(cacheKey, responseBody);
            reply.header("x-gateway-cache", "MISS");
            responseFinished = true;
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
              await rateLimitScripts.reconcile(deps.redis, {
                virtualKeyId: virtualKey.id,
                teamId: team.id,
                budgetPeriodKey,
                windowBucket: rlWindowBucket,
                windowSeconds: RPM_TPM_WINDOW_SECONDS,
                budgetWindowSeconds: BUDGET_WINDOW_SECONDS,
                estimatedTokens: reservationHeld ? estimatedTotalTokens : 0,
                actualTokens: streamUsage.totalTokens,
                estimatedCostMicros: reservationHeld ? estimatedCostMicros : 0,
                actualCostMicros: costMicros(price, streamUsage),
              });
              recordUsage(streamUsage, costMicros(price, streamUsage));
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
                estimatedCostMicros: reservationHeld ? estimatedCostMicros : 0,
                actualCostMicros: estimatedCostMicros,
              });
              recordUsage(estimatedUsage, estimatedCostMicros);
              responseFinished = true;
              return;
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
                estimatedCostMicros,
              });
            }

            // Counted on the target that failed, and only when another
            // target is left to take over the request.
            if (attemptIndex < eligibleTargets.length - 1) {
              deps.usageRecorder?.record({
                teamId: team.id,
                keyId: virtualKey.id,
                provider: target.provider,
                model: target.model,
                failovers: 1,
              });
            }

            if (isDispatchError(err) && err.kind === "pre_byte_error") {
              lastDispatchError = err;
              // An injected chaos failure says nothing about the provider's
              // health, so it must not open a real circuit breaker.
              if (!("chaos" in err)) {
                await circuitBreaker.recordFailure(target.provider, target.model, err.retryAfterSeconds);
              }
              continue;
            }

            request.log.error({ err }, "adapter dispatch failed");
            lastDispatchError = { kind: "mid_stream_error", message: String(err) };
            continue;
          }
        }

        responseFinished = true;
        const status = lastDispatchError?.kind === "pre_byte_error" ? lastDispatchError.status : 502;
        return reply.code(status >= 400 && status < 600 ? status : 502).send({
          error: { message: "all_targets_exhausted", type: "upstream_error" },
        });
      } finally {
        span.end();
      }
    });
  });
}
