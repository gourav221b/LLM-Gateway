import { createHash } from "node:crypto";
import type { VirtualKey, ModelAlias } from "@llm-gateway/contracts";

export function hashVirtualKey(rawKey: string): string {
  return createHash("sha256").update(rawKey, "utf8").digest("hex");
}

export interface Team {
  id: string;
  name: string;
  monthlyBudgetUsdMicros: number;
  failMode: "fail_open" | "fail_closed";
  status: "active" | "suspended";
}

export interface AuthSnapshot {
  version: number;
  keysByHash: ReadonlyMap<string, VirtualKey>;
  teamsById: ReadonlyMap<string, Team>;
  aliasesByName: ReadonlyMap<string, ModelAlias>;
}

export function buildSnapshot(
  keys: VirtualKey[],
  teams: Team[],
  aliases: ModelAlias[],
  version: number,
): AuthSnapshot {
  return {
    version,
    keysByHash: new Map(keys.map((k) => [k.keyHash, k])),
    teamsById: new Map(teams.map((t) => [t.id, t])),
    aliasesByName: new Map(aliases.map((a) => [a.alias, a])),
  };
}

export const EMPTY_SNAPSHOT: AuthSnapshot = {
  version: 0,
  keysByHash: new Map(),
  teamsById: new Map(),
  aliasesByName: new Map(),
};

export class SnapshotStore {
  private current: AuthSnapshot = EMPTY_SNAPSHOT;

  get(): AuthSnapshot {
    return this.current;
  }

  replace(snapshot: AuthSnapshot): void {
    this.current = snapshot;
  }

  get loaded(): boolean {
    return this.current.version > 0;
  }
}

export type AuthResult =
  | { ok: true; virtualKey: VirtualKey; team: Team }
  | { ok: false; status: 401 | 403; reason: string };

export function authenticate(snapshot: AuthSnapshot, authorizationHeader: string | undefined): AuthResult {
  if (!authorizationHeader?.startsWith("Bearer ")) {
    return { ok: false, status: 401, reason: "missing_bearer_token" };
  }

  const rawKey = authorizationHeader.slice("Bearer ".length).trim();
  if (!rawKey) {
    return { ok: false, status: 401, reason: "empty_token" };
  }

  const keyHash = hashVirtualKey(rawKey);
  const virtualKey = snapshot.keysByHash.get(keyHash);
  if (!virtualKey) {
    return { ok: false, status: 401, reason: "unknown_key" };
  }

  if (virtualKey.revokedAt !== null) {
    return { ok: false, status: 403, reason: "revoked_key" };
  }

  const team = snapshot.teamsById.get(virtualKey.teamId);
  if (!team || team.status !== "active") {
    return { ok: false, status: 403, reason: "team_suspended" };
  }

  return { ok: true, virtualKey, team };
}
