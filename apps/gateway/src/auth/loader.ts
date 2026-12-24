import type { DbClient } from "@llm-gateway/db";
import { apiKeys, teams, modelAliases, aliasTargets } from "@llm-gateway/db";
import type { VirtualKey, ModelAlias, AliasTarget } from "@llm-gateway/contracts";
import type { Redis } from "ioredis";
import { buildSnapshot, SnapshotStore, type Team } from "./snapshot.js";

export const SNAPSHOT_INVALIDATE_CHANNEL = "llm-gateway:snapshot:invalidate";

export interface MinimalLogger {
  info(obj: Record<string, unknown>, msg?: string): void;
  info(msg: string): void;
  error(obj: Record<string, unknown>, msg?: string): void;
}

async function fetchSnapshotData(
  db: DbClient,
): Promise<{ keys: VirtualKey[]; teams: Team[]; aliases: ModelAlias[] }> {
  const [keyRows, teamRows, aliasRows, targetRows] = await Promise.all([
    db.select().from(apiKeys),
    db.select().from(teams),
    db.select().from(modelAliases),
    db.select().from(aliasTargets),
  ]);

  const keys: VirtualKey[] = keyRows.map((row) => ({
    id: row.id,
    teamId: row.teamId,
    keyHash: row.keyHash,
    prefix: row.prefix,
    allowedAliases: row.allowedAliases as [string, ...string[]],
    rpmLimit: row.rpmLimit,
    tpmLimit: row.tpmLimit,
    revokedAt: row.revokedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  }));

  const teamRecords: Team[] = teamRows.map((row) => ({
    id: row.id,
    name: row.name,
    monthlyBudgetUsdMicros: row.monthlyBudgetUsdMicros,
    failMode: row.failMode,
    status: row.status,
  }));

  // Only the latest version of each alias is served; targets are grouped
  // by (alias, version) and sorted by priority ascending (lower = tried first).
  const latestVersionByAlias = new Map<string, number>();
  for (const row of aliasRows) {
    const current = latestVersionByAlias.get(row.alias) ?? -1;
    if (row.version > current) latestVersionByAlias.set(row.alias, row.version);
  }

  const aliases: ModelAlias[] = aliasRows
    .filter((row) => latestVersionByAlias.get(row.alias) === row.version)
    .map((row) => {
      const targets = targetRows
        .filter((t) => t.alias === row.alias && t.aliasVersion === row.version)
        .sort((a, b) => a.priority - b.priority)
        .map((t): AliasTarget => ({
          provider: t.provider,
          model: t.model,
          priority: t.priority,
          timeoutMs: t.timeoutMs,
          maxTokensCap: t.maxTokensCap,
          // Spread rather than set to undefined: exactOptionalPropertyTypes
          // treats an explicit undefined as a different type than absent.
          ...(t.tier ? { tier: t.tier } : {}),
        }));

      return {
        alias: row.alias,
        version: row.version,
        strategy: row.strategy,
        targets,
      };
    })
    .filter((alias): alias is ModelAlias => alias.targets.length > 0);

  return { keys, teams: teamRecords, aliases };
}

export interface SnapshotLoaderOptions {
  db: DbClient;
  redis: Redis;
  store: SnapshotStore;
  logger: MinimalLogger;
  pollIntervalMs?: number;
}

export class SnapshotLoader {
  private readonly db: DbClient;
  private readonly redis: Redis;
  private readonly subscriber: Redis;
  private readonly store: SnapshotStore;
  private readonly logger: MinimalLogger;
  private readonly pollIntervalMs: number;
  private version = 0;
  private pollTimer: NodeJS.Timeout | undefined;
  private stopped = false;

  constructor(options: SnapshotLoaderOptions) {
    this.db = options.db;
    this.redis = options.redis;
    this.subscriber = options.redis.duplicate();
    this.store = options.store;
    this.logger = options.logger;
    this.pollIntervalMs = options.pollIntervalMs ?? 30_000;
  }

  async start(): Promise<void> {
    await this.refresh();

    await this.subscriber.subscribe(SNAPSHOT_INVALIDATE_CHANNEL);
    this.subscriber.on("message", (channel) => {
      if (channel === SNAPSHOT_INVALIDATE_CHANNEL) {
        this.logger.info("snapshot invalidation received, refreshing");
        void this.refresh();
      }
    });

    this.pollTimer = setInterval(() => void this.refresh(), this.pollIntervalMs);
    this.pollTimer.unref();
  }

  async refresh(): Promise<void> {
    try {
      const { keys, teams: teamRecords, aliases } = await fetchSnapshotData(this.db);
      this.version += 1;
      this.store.replace(buildSnapshot(keys, teamRecords, aliases, this.version));
      this.logger.info({ version: this.version, keyCount: keys.length }, "snapshot refreshed");
    } catch (err) {
      this.logger.error({ err }, "snapshot refresh failed");
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    await this.subscriber.unsubscribe(SNAPSHOT_INVALIDATE_CHANNEL);
    this.subscriber.disconnect();
  }
}

export async function publishSnapshotInvalidation(redis: Redis): Promise<void> {
  await redis.publish(SNAPSHOT_INVALIDATE_CHANNEL, "invalidate");
}
