import type { AliasTarget, VirtualKey, ChatCompletionRequest } from "@llm-gateway/contracts";
import type { AuthSnapshot } from "../auth/snapshot.js";
import { classifyRequest, type Tier } from "./classify.js";

export type ResolveResult =
  | { ok: true; targets: AliasTarget[]; tier?: Tier; tierReason?: string }
  | { ok: false; status: 403 | 404; reason: string };

/** Fallback order when no target carries the classified tier. */
const TIER_FALLBACK: Record<Tier, Tier[]> = {
  // Prefer up, never silently down: a request classified "deep" served by a
  // cheap model produces a bad answer the caller still pays for.
  cheap: ["cheap", "standard", "deep"],
  standard: ["standard", "deep", "cheap"],
  deep: ["deep", "standard", "cheap"],
};

/**
 * Orders an alias's targets for a classified request.
 *
 * Reorders rather than filters: every target stays in the chain, so a
 * tier-preferred target that fails pre-byte still fails over to the rest
 * exactly as before. Within a tier, the alias's own priority order wins.
 */
export function orderByTier(targets: AliasTarget[], tier: Tier): AliasTarget[] {
  if (!targets.some((t) => t.tier !== undefined)) return targets;

  const preference = TIER_FALLBACK[tier];
  const rank = (target: AliasTarget): number => {
    if (target.tier === undefined) {
      // Untagged targets sit after every tagged one rather than being
      // dropped -- a partially-tagged alias must still be fully usable.
      return preference.length;
    }
    return preference.indexOf(target.tier);
  };

  return [...targets].sort((a, b) => rank(a) - rank(b) || a.priority - b.priority);
}

/**
 * Direct provider/model pass-through (model string like "groq/llama-3") is
 * only allowed when the virtual key's allowedAliases explicitly includes it;
 * otherwise only registered aliases may be requested (FR-ROUTE-3).
 */
export function resolveTargets(
  snapshot: AuthSnapshot,
  virtualKey: VirtualKey,
  requestedModel: string,
  request?: ChatCompletionRequest,
): ResolveResult {
  if (!virtualKey.allowedAliases.includes(requestedModel)) {
    return { ok: false, status: 403, reason: "alias_not_allowed_for_key" };
  }

  const alias = snapshot.aliasesByName.get(requestedModel);
  if (alias) {
    // Classification is skipped entirely for an alias with no tiered
    // targets -- there is nothing for it to decide, so it costs nothing.
    if (!request || !alias.targets.some((t) => t.tier !== undefined)) {
      return { ok: true, targets: alias.targets };
    }
    const { tier, reason } = classifyRequest(request);
    return { ok: true, targets: orderByTier(alias.targets, tier), tier, tierReason: reason };
  }

  const directMatch = /^(groq|openrouter|gemini)\/(.+)$/.exec(requestedModel);
  if (directMatch) {
    const [, provider, model] = directMatch;
    return {
      ok: true,
      targets: [
        {
          provider: provider as AliasTarget["provider"],
          model: model!,
          priority: 0,
          timeoutMs: 30_000,
          maxTokensCap: 4096,
        },
      ],
    };
  }

  return { ok: false, status: 404, reason: "unknown_alias" };
}
