import type { AliasTarget, VirtualKey } from "@llm-gateway/contracts";
import type { AuthSnapshot } from "../auth/snapshot.js";

export type ResolveResult =
  | { ok: true; targets: AliasTarget[] }
  | { ok: false; status: 403 | 404; reason: string };

/**
 * Direct provider/model pass-through (model string like "groq/llama-3") is
 * only allowed when the virtual key's allowedAliases explicitly includes it;
 * otherwise only registered aliases may be requested (FR-ROUTE-3).
 */
export function resolveTargets(
  snapshot: AuthSnapshot,
  virtualKey: VirtualKey,
  requestedModel: string,
): ResolveResult {
  if (!virtualKey.allowedAliases.includes(requestedModel)) {
    return { ok: false, status: 403, reason: "alias_not_allowed_for_key" };
  }

  const alias = snapshot.aliasesByName.get(requestedModel);
  if (alias) {
    return { ok: true, targets: alias.targets };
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
