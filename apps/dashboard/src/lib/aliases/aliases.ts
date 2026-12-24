import { z } from "zod";

export const PROVIDERS = ["groq", "openrouter", "gemini"] as const;
export type Provider = (typeof PROVIDERS)[number];

export const MAX_TARGETS_PER_ALIAS = 10;

/**
 * Alias names can't contain "/": the gateway reads "provider/model" as a
 * direct pass-through, so a slash in an alias name would be ambiguous.
 */
export const ALIAS_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

export const aliasTargetInputSchema = z.object({
  provider: z.enum(PROVIDERS),
  model: z.string().trim().min(1).max(200),
  priority: z.number().int().nonnegative(),
  timeoutMs: z.number().int().min(1_000).max(600_000),
  maxTokensCap: z.number().int().positive().max(1_000_000),
  // Optional: omit it and the target is routed purely by priority.
  tier: z.enum(["cheap", "standard", "deep"]).optional(),
});

export const aliasInputSchema = z
  .object({
    alias: z.string().trim().regex(ALIAS_NAME_PATTERN, "use letters, digits, '.', '_', ':' or '-' (no '/'), up to 64 characters"),
    strategy: z.enum(["priority", "round_robin"]),
    targets: z.array(aliasTargetInputSchema).min(1).max(MAX_TARGETS_PER_ALIAS),
  })
  .superRefine((value, ctx) => {
    const seen = new Set<number>();
    for (const [i, target] of value.targets.entries()) {
      if (seen.has(target.priority)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["targets", i, "priority"], message: "priorities must be unique" });
      }
      seen.add(target.priority);
    }
  });

export type AliasInput = z.infer<typeof aliasInputSchema>;
export type AliasTargetInput = z.infer<typeof aliasTargetInputSchema>;

/** Rows as returned by GET /api/admin/aliases. */
export interface AliasRow {
  alias: string;
  version: number;
  strategy: "priority" | "round_robin";
  createdAt: string;
}

export interface AliasTargetRow {
  id: string;
  alias: string;
  aliasVersion: number;
  provider: Provider;
  model: string;
  priority: number;
  timeoutMs: number;
  maxTokensCap: number;
  tier?: "cheap" | "standard" | "deep" | null;
}

export interface AliasView {
  alias: string;
  version: number;
  versionCount: number;
  strategy: "priority" | "round_robin";
  updatedAt: string;
  targets: AliasTargetRow[];
}

/**
 * The gateway only serves the latest version of each alias; this gives the
 * console the same view, with targets in the order they're tried.
 */
export function latestAliasVersions(aliases: AliasRow[], targets: AliasTargetRow[]): AliasView[] {
  const byName = new Map<string, AliasRow[]>();
  for (const row of aliases) {
    const list = byName.get(row.alias) ?? [];
    list.push(row);
    byName.set(row.alias, list);
  }

  const views: AliasView[] = [];
  for (const [name, versions] of byName) {
    const latest = versions.reduce((a, b) => (b.version > a.version ? b : a));
    views.push({
      alias: name,
      version: latest.version,
      versionCount: versions.length,
      strategy: latest.strategy,
      updatedAt: latest.createdAt,
      targets: targets
        .filter((t) => t.alias === name && t.aliasVersion === latest.version)
        .sort((a, b) => a.priority - b.priority),
    });
  }
  return views.sort((a, b) => a.alias.localeCompare(b.alias));
}

/**
 * The editor keeps targets as an ordered list; priority is simply the
 * position in that list, so reordering rows is how an admin changes the
 * failover order.
 */
export function withPrioritiesFromOrder<T extends Omit<AliasTargetInput, "priority">>(targets: T[]): (T & { priority: number })[] {
  return targets.map((t, i) => ({ ...t, priority: i }));
}
