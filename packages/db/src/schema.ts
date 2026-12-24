import {
  boolean,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  bigint,
  primaryKey,
  unique,
} from "drizzle-orm/pg-core";

export const teams = pgTable("teams", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  monthlyBudgetUsdMicros: bigint("monthly_budget_usd_micros", { mode: "number" }).notNull(),
  failMode: text("fail_mode", { enum: ["fail_open", "fail_closed"] }).notNull().default("fail_closed"),
  status: text("status", { enum: ["active", "suspended"] }).notNull().default("active"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const apiKeys = pgTable("api_keys", {
  id: text("id").primaryKey(),
  teamId: text("team_id")
    .notNull()
    .references(() => teams.id),
  keyHash: text("key_hash").notNull().unique(),
  prefix: text("prefix").notNull(),
  allowedAliases: jsonb("allowed_aliases").$type<string[]>().notNull(),
  rpmLimit: integer("rpm_limit").notNull(),
  tpmLimit: integer("tpm_limit").notNull(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const modelAliases = pgTable(
  "model_aliases",
  {
    alias: text("alias").notNull(),
    version: integer("version").notNull(),
    strategy: text("strategy", { enum: ["priority", "round_robin"] }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.alias, table.version] })],
);

export const aliasTargets = pgTable("alias_targets", {
  id: text("id").primaryKey(),
  alias: text("alias").notNull(),
  aliasVersion: integer("alias_version").notNull(),
  provider: text("provider", { enum: ["groq", "openrouter", "gemini"] }).notNull(),
  model: text("model").notNull(),
  priority: integer("priority").notNull(),
  timeoutMs: integer("timeout_ms").notNull(),
  maxTokensCap: integer("max_tokens_cap").notNull(),
  // Nullable: an untiered target routes by priority exactly as before, so
  // every alias written before intent routing existed keeps working.
  tier: text("tier", { enum: ["cheap", "standard", "deep"] }),
});

export const usageRollups = pgTable(
  "usage_rollups",
  {
    id: text("id").primaryKey(),
    bucketStart: timestamp("bucket_start", { withTimezone: true }).notNull(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id),
    keyId: text("key_id")
      .notNull()
      .references(() => apiKeys.id),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    requestCount: integer("request_count").notNull().default(0),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    costUsdMicros: bigint("cost_usd_micros", { mode: "number" }).notNull().default(0),
    cacheHits: integer("cache_hits").notNull().default(0),
    failovers: integer("failovers").notNull().default(0),
  },
  // The gateway upserts into this table on a timer; without a unique key on
  // the rollup dimensions, a retried or concurrent flush from a second
  // replica would insert duplicate rows for the same minute instead of
  // summing into the existing one.
  (table) => [
    unique("usage_rollups_bucket_key").on(
      table.bucketStart,
      table.teamId,
      table.keyId,
      table.provider,
      table.model,
    ),
  ],
);

export const auditLog = pgTable("audit_log", {
  id: text("id").primaryKey(),
  actorId: text("actor_id").notNull(),
  action: text("action").notNull(),
  targetType: text("target_type").notNull(),
  targetId: text("target_id").notNull(),
  metadata: jsonb("metadata").$type<Record<string, unknown>>(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
