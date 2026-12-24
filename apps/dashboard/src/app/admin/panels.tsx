"use client";

import { useCallback, useEffect, useState } from "react";
import { adminFetch } from "../../lib/auth/client-fetch";

export interface Team {
  id: string;
  name: string;
  monthlyBudgetUsdMicros: number;
  failMode: "fail_open" | "fail_closed";
  status: "active" | "suspended";
}

interface ApiKeyRow {
  id: string;
  teamId: string;
  prefix: string;
  allowedAliases: string[];
  rpmLimit: number;
  tpmLimit: number;
  revokedAt: string | null;
}

interface AliasRow {
  alias: string;
  version: number;
  strategy: "priority" | "round_robin";
}

interface AliasTargetRow {
  alias: string;
  aliasVersion: number;
  provider: string;
  model: string;
  priority: number;
  timeoutMs: number;
  maxTokensCap: number;
  tier: "cheap" | "standard" | "deep" | null;
}

interface Circuit {
  provider: string;
  model: string;
  state: "OPEN";
  cooldownSecondsRemaining: number;
}

/**
 * Never renders a non-zero budget as "$0": a sub-cent budget shown as zero
 * reads as "broken team" when it is actually just tiny. Falls back to the
 * micro count once two decimals would round the value away.
 */
const usd = (micros: number): string => {
  if (micros === 0) return "$0";
  const dollars = micros / 1_000_000;
  if (dollars < 0.01) return `${micros.toLocaleString()} micros`;
  return `$${dollars.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
};

/** Surfaces why a write failed instead of silently doing nothing. */
async function errorFrom(res: Response): Promise<string> {
  const body = (await res.json().catch(() => null)) as { error?: string; details?: unknown } | null;
  if (body?.error === "team_already_exists") return "That team ID is already taken.";
  if (body?.details) return "Check the highlighted fields.";
  return body?.error ?? `Request failed (${res.status}).`;
}

export function TeamsPanel({ teams, reload }: { teams: Team[]; reload: () => Promise<void> }) {
  const [id, setId] = useState("");
  const [name, setName] = useState("");
  const [budget, setBudget] = useState("100");
  const [failMode, setFailMode] = useState<Team["failMode"]>("fail_closed");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function create(): Promise<void> {
    setSaving(true);
    setError(null);
    const res = await adminFetch("/api/admin/teams", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, name, monthlyBudgetUsd: Number(budget), failMode }),
    });
    setSaving(false);
    if (!res.ok) {
      setError(await errorFrom(res));
      return;
    }
    setId("");
    setName("");
    await reload();
  }

  return (
    <div style={{ display: "grid", gap: 16 }}>
      <section className="panel">
        <div className="panel-head">
          <h2>New team</h2>
        </div>
        <div className="panel-body" style={{ display: "grid", gap: 14 }}>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 14 }}>
            <div>
              <label className="label" htmlFor="team-id">Team ID</label>
              <input
                id="team-id"
                className="field"
                value={id}
                onChange={(e) => setId(e.target.value)}
                placeholder="acme-prod"
              />
              <p className="hint">Lowercase letters, digits and hyphens. Permanent once created.</p>
            </div>
            <div>
              <label className="label" htmlFor="team-name">Display name</label>
              <input
                id="team-name"
                className="field"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Acme Production"
              />
            </div>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 14 }}>
            <div>
              <label className="label" htmlFor="team-budget">Monthly budget (USD)</label>
              <input
                id="team-budget"
                className="field"
                type="number"
                min="1"
                step="1"
                value={budget}
                onChange={(e) => setBudget(e.target.value)}
              />
              <p className="hint">
                Tracked as integer micros, never floats. Must be above zero — the gateway compares
                spend against this on every request, so a budget of 0 would reject all of them.
              </p>
            </div>
            <div>
              <label className="label" htmlFor="team-failmode">When the budget runs out</label>
              <select
                id="team-failmode"
                className="field"
                value={failMode}
                onChange={(e) => setFailMode(e.target.value as Team["failMode"])}
              >
                <option value="fail_closed">Reject requests</option>
                <option value="fail_open">Keep serving, record the spend</option>
              </select>
              <p className="hint">
                {failMode === "fail_closed"
                  ? "Requests get 429 once the budget is spent."
                  : "Traffic continues past the budget. Spend is still recorded."}
              </p>
            </div>
          </div>

          {error && <p className="notice notice-fault">{error}</p>}

          <div>
            <button className="btn btn-primary" onClick={() => void create()} disabled={saving || !id || !name || Number(budget) <= 0}>
              {saving ? "Creating…" : "Create team"}
            </button>
          </div>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2>Teams</h2>
          <span className="num" style={{ color: "var(--text-faint)", fontSize: 12 }}>{teams.length}</span>
        </div>
        {teams.length === 0 ? (
          <p className="empty">No teams yet. Create one above to start issuing keys.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>ID</th>
                <th>Name</th>
                <th className="right">Monthly budget</th>
                <th>On exhaustion</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {teams.map((t) => (
                <tr key={t.id}>
                  <td className="mono">{t.id}</td>
                  <td>{t.name}</td>
                  <td className="right num">
                    {/* A 0 here predates the positive-budget rule and rejects
                        every request, so it is flagged rather than dressed up. */}
                    {t.monthlyBudgetUsdMicros === 0 ? (
                      <span style={{ color: "var(--fault)" }}>0 — blocks all requests</span>
                    ) : (
                      usd(t.monthlyBudgetUsdMicros)
                    )}
                  </td>
                  <td style={{ color: "var(--text-dim)" }}>
                    {t.failMode === "fail_closed" ? "Reject" : "Keep serving"}
                  </td>
                  <td>
                    <span className={`dot ${t.status === "active" ? "dot-healthy" : "dot-off"}`} />
                    {t.status}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}

interface DraftRow {
  provider: string;
  model: string;
  tier: string;
  /** Kept from the version being edited so saving doesn't reset them. */
  timeoutMs: number;
  maxTokensCap: number;
}

const emptyRow = (): DraftRow => ({ provider: "groq", model: "", tier: "", timeoutMs: 30_000, maxTokensCap: 4096 });
const emptyRows = (): DraftRow[] => [emptyRow(), emptyRow()];

/** Turns the API's validation issues into a sentence naming the field. */
async function aliasErrorFrom(res: Response): Promise<string> {
  const body = (await res.clone().json().catch(() => null)) as {
    details?: { path?: (string | number)[]; message?: string }[];
  } | null;
  if (!Array.isArray(body?.details) || body.details.length === 0) return errorFrom(res);
  return body.details
    .map((d) => {
      const path = d.path ?? [];
      const where =
        path[0] === "targets" && typeof path[1] === "number"
          ? `Target ${path[1] + 1}${path[2] ? ` ${String(path[2])}` : ""}`
          : path.join(".") || "Alias";
      return `${where}: ${d.message ?? "invalid"}`;
    })
    .join(" · ");
}

export function AliasesPanel() {
  const [aliases, setAliases] = useState<AliasRow[]>([]);
  const [targets, setTargets] = useState<AliasTargetRow[]>([]);
  const [alias, setAlias] = useState("");
  const [rows, setRows] = useState<DraftRow[]>(emptyRows);
  /** Name of the alias being edited; null while creating a new one. */
  const [editing, setEditing] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    const res = await adminFetch("/api/admin/aliases");
    if (!res.ok) return;
    const body = (await res.json()) as { aliases: AliasRow[]; targets: AliasTargetRow[] };
    setAliases(body.aliases);
    setTargets(body.targets);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function create(): Promise<void> {
    setSaving(true);
    setError(null);
    const filled = rows.filter((r) => r.model.trim());
    const res = await adminFetch("/api/admin/aliases", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        alias,
        strategy: "priority",
        targets: filled.map((r, i) => ({
          provider: r.provider,
          model: r.model.trim(),
          priority: i,
          timeoutMs: r.timeoutMs,
          maxTokensCap: r.maxTokensCap,
          ...(r.tier ? { tier: r.tier } : {}),
        })),
      }),
    });
    setSaving(false);
    if (!res.ok) {
      setError(await aliasErrorFrom(res));
      return;
    }
    resetForm();
    await load();
  }

  function resetForm(): void {
    setEditing(null);
    setAlias("");
    setRows(emptyRows());
    setError(null);
  }

  /** Loads an alias's current chain into the form; saving writes a new version. */
  function edit(name: string, version: number): void {
    const chain = targets
      .filter((t) => t.alias === name && t.aliasVersion === version)
      .sort((a, b) => a.priority - b.priority)
      .map((t) => ({ provider: t.provider, model: t.model, tier: t.tier ?? "", timeoutMs: t.timeoutMs, maxTokensCap: t.maxTokensCap }));
    setEditing(name);
    setAlias(name);
    setRows(chain.length > 0 ? chain : emptyRows());
    setError(null);
  }

  function moveRow(index: number, delta: -1 | 1): void {
    const swapWith = index + delta;
    if (swapWith < 0 || swapWith >= rows.length) return;
    const next = [...rows];
    [next[index], next[swapWith]] = [next[swapWith]!, next[index]!];
    setRows(next);
  }

  // Only the newest version of each alias is what the gateway serves.
  const latest = new Map<string, number>();
  for (const a of aliases) latest.set(a.alias, Math.max(latest.get(a.alias) ?? -1, a.version));

  return (
    <div style={{ display: "grid", gap: 16 }}>
      <section className="panel">
        <div className="panel-head">
          <h2>{editing ? `Edit ${editing}` : "New alias"}</h2>
        </div>
        <div className="panel-body" style={{ display: "grid", gap: 14 }}>
          <div style={{ maxWidth: 320 }}>
            <label className="label" htmlFor="alias-name">Alias</label>
            <input
              id="alias-name"
              className="field"
              value={alias}
              disabled={editing !== null}
              onChange={(e) => setAlias(e.target.value)}
              placeholder="chat-fast"
            />
            <p className="hint">The name your application sends as `model`.</p>
          </div>

          <div>
            <span className="label">Targets, tried in order</span>
            <div style={{ display: "grid", gap: 8 }}>
              {rows.map((row, i) => (
                <div key={i} style={{ display: "grid", gridTemplateColumns: "26px 130px 1fr 150px auto", gap: 8, alignItems: "center" }}>
                  <span className="num" style={{ color: "var(--text-faint)", fontSize: 12 }}>
                    {i + 1}
                  </span>
                  <select
                    className="field"
                    aria-label={`Target ${i + 1} provider`}
                    value={row.provider}
                    onChange={(e) =>
                      setRows(rows.map((r, j) => (i === j ? { ...r, provider: e.target.value } : r)))
                    }
                  >
                    <option value="groq">groq</option>
                    <option value="openrouter">openrouter</option>
                    <option value="gemini">gemini</option>
                  </select>
                  <input
                    className="field"
                    aria-label={`Target ${i + 1} model`}
                    value={row.model}
                    onChange={(e) => setRows(rows.map((r, j) => (i === j ? { ...r, model: e.target.value } : r)))}
                    placeholder={i === 0 ? "llama-3.3-70b-versatile" : "fallback model (optional)"}
                  />
                  <select
                    className="field"
                    aria-label={`Target ${i + 1} tier`}
                    value={row.tier}
                    onChange={(e) => setRows(rows.map((r, j) => (i === j ? { ...r, tier: e.target.value } : r)))}
                  >
                    <option value="">No tier</option>
                    <option value="cheap">cheap</option>
                    <option value="standard">standard</option>
                    <option value="deep">deep</option>
                  </select>
                  <div style={{ display: "flex", gap: 2 }}>
                    <button
                      className="btn btn-quiet"
                      aria-label={`Move target ${i + 1} up`}
                      disabled={i === 0}
                      onClick={() => moveRow(i, -1)}
                    >
                      ↑
                    </button>
                    <button
                      className="btn btn-quiet"
                      aria-label={`Move target ${i + 1} down`}
                      disabled={i === rows.length - 1}
                      onClick={() => moveRow(i, 1)}
                    >
                      ↓
                    </button>
                    <button
                      className="btn btn-quiet"
                      aria-label={`Remove target ${i + 1}`}
                      disabled={rows.length === 1}
                      onClick={() => setRows(rows.filter((_, j) => j !== i))}
                    >
                      Remove
                    </button>
                  </div>
                </div>
              ))}
            </div>
            <p className="hint">
              Target 1 is tried first; the rest are fallbacks. Tag targets with a tier and the gateway
              routes each request to the matching one — short prompts to cheap, code and tool use to
              deep. Leave every tier blank to route purely in order.
            </p>
            <button
              className="btn btn-quiet"
              style={{ marginTop: 6 }}
              onClick={() => setRows([...rows, emptyRow()])}
            >
              Add another target
            </button>
          </div>

          {error && <p className="notice notice-fault">{error}</p>}

          <div>
            <button
              className="btn btn-primary"
              onClick={() => void create()}
              disabled={saving || !alias || !rows.some((r) => r.model.trim())}
            >
              {saving ? "Saving…" : editing ? "Save new version" : "Create alias"}
            </button>
            {editing && (
              <button className="btn btn-quiet" style={{ marginLeft: 8 }} onClick={resetForm}>
                Cancel
              </button>
            )}
            <span className="hint" style={{ marginLeft: 12 }}>
              Editing an alias writes a new version; the old one is never mutated, and the gateway switches to it right away.
            </span>
          </div>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2>Aliases</h2>
          <span className="num" style={{ color: "var(--text-faint)", fontSize: 12 }}>{latest.size}</span>
        </div>
        {latest.size === 0 ? (
          <p className="empty">No aliases yet. A key can only call aliases that exist.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Alias</th>
                <th className="right">Version</th>
                <th>Targets, in order</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {[...latest.entries()].map(([name, version]) => (
                <tr key={name}>
                  <td className="mono">{name}</td>
                  <td className="right num" style={{ color: "var(--text-dim)" }}>v{version}</td>
                  <td>
                    <div style={{ display: "grid", gap: 3 }}>
                      {targets
                        .filter((t) => t.alias === name && t.aliasVersion === version)
                        .sort((a, b) => a.priority - b.priority)
                        .map((t) => (
                          <div key={`${t.provider}:${t.model}`} className="mono" style={{ fontSize: 12 }}>
                            <span style={{ color: "var(--text-dim)" }}>{t.provider}/</span>
                            {t.model}
                            {t.tier && (
                              // Visually separated by spacing and colour; the
                              // comma keeps it from running together when read
                              // aloud as one string.
                              <span style={{ color: "var(--signal)", marginLeft: 8 }}>
                                <span style={{ position: "absolute", left: -9999 }}>, tier </span>
                                {t.tier}
                              </span>
                            )}
                          </div>
                        ))}
                    </div>
                  </td>
                  <td className="right">
                    <button className="btn btn-quiet" onClick={() => edit(name, version)}>
                      Edit
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}

export function KeysPanel({ teams }: { teams: Team[] }) {
  const [keys, setKeys] = useState<ApiKeyRow[]>([]);
  const [aliasNames, setAliasNames] = useState<string[]>([]);
  const [newRawKey, setNewRawKey] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [teamId, setTeamId] = useState("");
  const [selectedAliases, setSelectedAliases] = useState<string[]>([]);
  const [rpm, setRpm] = useState("60");
  const [tpm, setTpm] = useState("100000");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    const [keysRes, aliasRes] = await Promise.all([
      adminFetch("/api/admin/keys"),
      adminFetch("/api/admin/aliases"),
    ]);
    if (keysRes.ok) setKeys((await keysRes.json()).keys);
    if (aliasRes.ok) {
      const body = (await aliasRes.json()) as { aliases: AliasRow[] };
      setAliasNames([...new Set(body.aliases.map((a) => a.alias))]);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!teamId && teams.length > 0) setTeamId(teams[0]!.id);
  }, [teams, teamId]);

  async function create(): Promise<void> {
    setSaving(true);
    setError(null);
    const res = await adminFetch("/api/admin/keys", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        teamId,
        allowedAliases: selectedAliases,
        rpmLimit: Number(rpm),
        tpmLimit: Number(tpm),
      }),
    });
    setSaving(false);
    if (!res.ok) {
      setError(await errorFrom(res));
      return;
    }
    setNewRawKey((await res.json()).rawKey);
    setCopied(false);
    await load();
  }

  async function revoke(id: string): Promise<void> {
    await adminFetch(`/api/admin/keys/${id}`, { method: "DELETE" });
    await load();
  }

  const blocked = teams.length === 0 || aliasNames.length === 0;

  return (
    <div style={{ display: "grid", gap: 16 }}>
      {newRawKey && (
        // The one-time reveal is the most consequential moment in this console,
        // so it gets the page's only piece of visual weight.
        <section
          className="panel"
          style={{ borderColor: "var(--signal-dim)", boxShadow: "0 0 0 1px rgb(88 166 255 / 0.25)" }}
        >
          <div className="panel-head" style={{ borderBottomColor: "var(--signal-dim)" }}>
            <h2>Copy this key now</h2>
            <button className="btn btn-quiet" onClick={() => setNewRawKey(null)}>
              Dismiss
            </button>
          </div>
          <div className="panel-body" style={{ display: "grid", gap: 12 }}>
            <p style={{ color: "var(--text-dim)" }}>
              This is the only time the secret is shown. Only its hash is stored — there is no way to
              recover it later.
            </p>
            <div style={{ display: "flex", gap: 8 }}>
              <code
                className="field"
                style={{ flex: 1, overflowX: "auto", whiteSpace: "nowrap", userSelect: "all" }}
              >
                {newRawKey}
              </code>
              <button
                className="btn"
                onClick={() => {
                  void navigator.clipboard.writeText(newRawKey).then(() => setCopied(true));
                }}
              >
                {copied ? "Copied" : "Copy"}
              </button>
            </div>
          </div>
        </section>
      )}

      <section className="panel">
        <div className="panel-head">
          <h2>New virtual key</h2>
        </div>
        <div className="panel-body" style={{ display: "grid", gap: 14 }}>
          {blocked && (
            <p className="notice">
              {teams.length === 0
                ? "Create a team before issuing a key — a key has to bill against something."
                : "Create an alias first. A key grants access to specific aliases, so there has to be one to grant."}
            </p>
          )}

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 14 }}>
            <div>
              <label className="label" htmlFor="key-team">Team</label>
              <select
                id="key-team"
                className="field"
                value={teamId}
                onChange={(e) => setTeamId(e.target.value)}
                disabled={teams.length === 0}
              >
                {teams.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name} ({t.id})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <span className="label">Allowed aliases</span>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 12, paddingTop: 5 }}>
                {aliasNames.length === 0 ? (
                  <span className="hint" style={{ marginTop: 0 }}>None available</span>
                ) : (
                  aliasNames.map((name) => (
                    <label key={name} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13 }}>
                      <input
                        type="checkbox"
                        checked={selectedAliases.includes(name)}
                        onChange={(e) =>
                          setSelectedAliases(
                            e.target.checked
                              ? [...selectedAliases, name]
                              : selectedAliases.filter((a) => a !== name),
                          )
                        }
                      />
                      <span className="mono">{name}</span>
                    </label>
                  ))
                )}
              </div>
            </div>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 14, maxWidth: 420 }}>
            <div>
              <label className="label" htmlFor="key-rpm">Requests per minute</label>
              <input id="key-rpm" className="field" type="number" min="1" value={rpm} onChange={(e) => setRpm(e.target.value)} />
            </div>
            <div>
              <label className="label" htmlFor="key-tpm">Tokens per minute</label>
              <input id="key-tpm" className="field" type="number" min="1" value={tpm} onChange={(e) => setTpm(e.target.value)} />
            </div>
          </div>

          {error && <p className="notice notice-fault">{error}</p>}

          <div>
            <button
              className="btn btn-primary"
              onClick={() => void create()}
              disabled={saving || blocked || !teamId || selectedAliases.length === 0}
            >
              {saving ? "Creating…" : "Create key"}
            </button>
          </div>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2>Virtual keys</h2>
          <span className="num" style={{ color: "var(--text-faint)", fontSize: 12 }}>
            {keys.filter((k) => !k.revokedAt).length} active
          </span>
        </div>
        {keys.length === 0 ? (
          <p className="empty">No keys issued yet.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Key</th>
                <th>Team</th>
                <th>Aliases</th>
                <th className="right">RPM</th>
                <th className="right">TPM</th>
                <th>Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {keys.map((k) => (
                <tr key={k.id} style={k.revokedAt ? { color: "var(--text-faint)" } : undefined}>
                  <td className="mono">{k.prefix}…</td>
                  <td className="mono">{k.teamId}</td>
                  <td className="mono" style={{ fontSize: 12 }}>{k.allowedAliases.join(", ")}</td>
                  <td className="right num">{k.rpmLimit.toLocaleString()}</td>
                  <td className="right num">{k.tpmLimit.toLocaleString()}</td>
                  <td>
                    <span className={`dot ${k.revokedAt ? "dot-off" : "dot-healthy"}`} />
                    {k.revokedAt ? "revoked" : "active"}
                  </td>
                  <td className="right">
                    {!k.revokedAt && (
                      <button className="btn btn-quiet btn-danger" onClick={() => void revoke(k.id)}>
                        Revoke
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}

export function CircuitsPanel() {
  const [circuits, setCircuits] = useState<Circuit[]>([]);

  const load = useCallback(async () => {
    const res = await adminFetch("/api/admin/circuit-breakers");
    if (res.ok) setCircuits((await res.json()).circuits);
  }, []);

  useEffect(() => {
    void load();
    const interval = setInterval(() => void load(), 5000);
    return () => clearInterval(interval);
  }, [load]);

  async function reset(provider: string, model: string): Promise<void> {
    await adminFetch("/api/admin/circuit-breakers", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider, model }),
    });
    await load();
  }

  return (
    <section className="panel">
      <div className="panel-head">
        <h2>Circuit breakers</h2>
        <span className="hint" style={{ marginTop: 0 }}>Refreshes every 5s</span>
      </div>
      {circuits.length === 0 ? (
        <p className="empty">
          <span className="dot dot-healthy" />
          Every target is accepting traffic.
        </p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Provider</th>
              <th>Model</th>
              <th>State</th>
              <th className="right">Cooldown</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {circuits.map((c) => (
              <tr key={`${c.provider}:${c.model}`}>
                <td className="mono">{c.provider}</td>
                <td className="mono">{c.model}</td>
                <td>
                  <span className="dot dot-fault" />
                  open
                </td>
                <td className="right num">{c.cooldownSecondsRemaining}s</td>
                <td className="right">
                  <button className="btn btn-quiet" onClick={() => void reset(c.provider, c.model)}>
                    Reset now
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
