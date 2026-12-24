import { z } from "zod";

export const aliasTargetSchema = z.object({
  provider: z.enum(["groq", "openrouter", "gemini"]),
  model: z.string(),
  priority: z.number().int().nonnegative(),
  timeoutMs: z.number().int().positive(),
  maxTokensCap: z.number().int().positive(),
  /**
   * Optional cost/capability tier. When at least one target in an alias is
   * tagged, the gateway classifies the request and prefers targets matching
   * its tier; an alias with no tagged targets routes by priority exactly as
   * before, so this is backward compatible with every existing alias.
   */
  tier: z.enum(["cheap", "standard", "deep"]).optional(),
});

export const modelAliasSchema = z.object({
  alias: z.string(),
  version: z.number().int().nonnegative(),
  strategy: z.enum(["priority", "round_robin"]),
  targets: z.array(aliasTargetSchema).nonempty(),
});

export type AliasTarget = z.infer<typeof aliasTargetSchema>;
export type ModelAlias = z.infer<typeof modelAliasSchema>;
