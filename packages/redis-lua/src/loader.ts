import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import type { Redis } from "ioredis";

const scriptsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "scripts");

function readScript(name: string): string {
  return readFileSync(path.join(scriptsDir, name), "utf8");
}

function sha1(source: string): string {
  return createHash("sha1").update(source).digest("hex");
}

interface LoadedScript {
  source: string;
  sha: string;
}

async function evalWithFallback(
  redis: Redis,
  script: LoadedScript,
  numKeys: number,
  args: (string | number)[],
): Promise<unknown> {
  try {
    return await redis.evalsha(script.sha, numKeys, ...args.map(String));
  } catch (err) {
    if (err instanceof Error && err.message.includes("NOSCRIPT")) {
      return redis.eval(script.source, numKeys, ...args.map(String));
    }
    throw err;
  }
}

// Binds the RPM/TPM key to its window bucket (same idea as budgetKey's
// yyyymm suffix), so a reconcile that lands after the window has rolled
// over finds EXISTS == 0 on the *old* bucket rather than silently
// mutating a newer, unrelated window's counters. The bucket MUST be
// computed once, at reserve() time, and threaded through to the matching
// reconcile()/refund() call explicitly -- calling this fresh inside each
// of those functions (as the previous version did) lets a slow request
// straddle a window boundary and have its reconcile silently miss the
// bucket its reservation actually lives in, leaving that reservation
// stuck at its pre-dispatch estimate until TTL expiry.
export function windowBucket(windowSeconds: number): number {
  return Math.floor(Date.now() / 1000 / windowSeconds);
}

function rlKey(virtualKeyId: string, bucket: number): string {
  return `rl:{${virtualKeyId}}:${bucket}`;
}

function budgetKey(teamId: string, periodKey: string): string {
  return `budget:{${teamId}}:${periodKey}`;
}

export interface ReserveArgs {
  virtualKeyId: string;
  teamId: string;
  budgetPeriodKey: string;
  maxRequests: number;
  maxTokens: number;
  estimatedTokens: number;
  windowSeconds: number;
  /** Compute once per attempt with windowBucket(windowSeconds) before
   * calling reserve, and pass the SAME value to the matching
   * reconcile()/refund() call for this attempt -- never recompute it
   * independently at reconcile time, or a slow request straddling a
   * window boundary will reconcile against the wrong bucket. */
  windowBucket: number;
  maxBudgetMicros: number;
  estimatedCostMicros: number;
  budgetWindowSeconds: number;
}

export type ReserveDenialReason = "rpm_exceeded" | "tpm_exceeded" | "budget_exceeded";

export interface ReserveResult {
  allowed: boolean;
  remainingRequests: number;
  remainingTokens: number;
  remainingBudgetMicros: number;
  reason: ReserveDenialReason | null;
}

export interface ReconcileArgs {
  virtualKeyId: string;
  teamId: string;
  budgetPeriodKey: string;
  /** The SAME bucket value passed to the matching reserve() call for this
   * attempt (or any windowBucket(windowSeconds) value, for a fail-open
   * attempt that never called reserve() at all). */
  windowBucket: number;
  /** Needed to set a correct TTL if this reconcile must create the key
   * itself (no hold was ever taken, e.g. the fail-open path). Must match
   * the windowSeconds the bucket above was computed with. */
  windowSeconds: number;
  /** Used only if estimatedTokens/estimatedCostMicros are 0 and a key must
   * be created here (no hold was ever taken, e.g. the fail-open path). */
  budgetWindowSeconds: number;
  estimatedTokens: number;
  actualTokens: number;
  estimatedCostMicros: number;
  actualCostMicros: number;
}

const DENIAL_REASONS: Record<number, ReserveDenialReason> = {
  1: "rpm_exceeded",
  2: "tpm_exceeded",
  3: "budget_exceeded",
};

export interface RateLimitScripts {
  reserve(redis: Redis, args: ReserveArgs): Promise<ReserveResult>;
  reconcile(redis: Redis, args: ReconcileArgs): Promise<boolean>;
  /** Full refund of a reservation on pre-stream failure. */
  refund(redis: Redis, args: Omit<ReconcileArgs, "actualTokens" | "actualCostMicros">): Promise<boolean>;
  loadAll(redis: Redis): Promise<void>;
}

export function createRateLimitScripts(): RateLimitScripts {
  const reserveSource = readScript("reserve.lua");
  const reconcileSource = readScript("reconcile.lua");
  const reserveScript: LoadedScript = { source: reserveSource, sha: sha1(reserveSource) };
  const reconcileScript: LoadedScript = { source: reconcileSource, sha: sha1(reconcileSource) };

  return {
    async loadAll(redis) {
      await Promise.all([
        redis.script("LOAD", reserveScript.source),
        redis.script("LOAD", reconcileScript.source),
      ]);
    },

    async reserve(redis, args) {
      const result = (await evalWithFallback(redis, reserveScript, 2, [
        rlKey(args.virtualKeyId, args.windowBucket),
        budgetKey(args.teamId, args.budgetPeriodKey),
        args.maxRequests,
        args.maxTokens,
        args.estimatedTokens,
        args.windowSeconds,
        args.maxBudgetMicros,
        args.estimatedCostMicros,
        args.budgetWindowSeconds,
      ])) as [number, number, number, number, number];

      return {
        allowed: result[0] === 1,
        remainingRequests: result[1],
        remainingTokens: result[2],
        remainingBudgetMicros: result[3],
        reason: DENIAL_REASONS[result[4]] ?? null,
      };
    },

    async reconcile(redis, args) {
      const result = (await evalWithFallback(redis, reconcileScript, 2, [
        rlKey(args.virtualKeyId, args.windowBucket),
        budgetKey(args.teamId, args.budgetPeriodKey),
        args.estimatedTokens,
        args.actualTokens,
        args.estimatedCostMicros,
        args.actualCostMicros,
        args.windowSeconds,
        args.budgetWindowSeconds,
      ])) as number;

      return result === 1;
    },

    async refund(redis, args) {
      const result = (await evalWithFallback(redis, reconcileScript, 2, [
        rlKey(args.virtualKeyId, args.windowBucket),
        budgetKey(args.teamId, args.budgetPeriodKey),
        args.estimatedTokens,
        0,
        args.estimatedCostMicros,
        0,
        args.windowSeconds,
        args.budgetWindowSeconds,
      ])) as number;

      return result === 1;
    },
  };
}
