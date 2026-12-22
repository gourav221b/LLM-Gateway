import { z } from "zod";

export const virtualKeySchema = z.object({
  id: z.string(),
  teamId: z.string(),
  keyHash: z.string(),
  prefix: z.string(),
  allowedAliases: z.array(z.string()).nonempty(),
  rpmLimit: z.number().int().positive(),
  tpmLimit: z.number().int().positive(),
  revokedAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
});

export type VirtualKey = z.infer<typeof virtualKeySchema>;
