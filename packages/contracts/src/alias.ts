import { z } from "zod";

export const aliasTargetSchema = z.object({
  provider: z.enum(["groq", "openrouter", "gemini"]),
  model: z.string(),
  priority: z.number().int().nonnegative(),
  timeoutMs: z.number().int().positive(),
  maxTokensCap: z.number().int().positive(),
});

export const modelAliasSchema = z.object({
  alias: z.string(),
  version: z.number().int().nonnegative(),
  strategy: z.enum(["priority", "round_robin"]),
  targets: z.array(aliasTargetSchema).nonempty(),
});

export type AliasTarget = z.infer<typeof aliasTargetSchema>;
export type ModelAlias = z.infer<typeof modelAliasSchema>;
