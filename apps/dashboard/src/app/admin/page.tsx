"use client";

import { useEffect, useState } from "react";
import { adminFetch } from "../../lib/auth/client-fetch";
import {
  latestAliasVersions,
  withPrioritiesFromOrder,
  PROVIDERS,
  type AliasRow,
  type AliasTargetRow,
  type AliasView,
  type Provider,
} from "../../lib/aliases/aliases";

interface ApiKeyRow {
  id: string;
  teamId: string;
  prefix: string;
  allowedAliases: string[];
  rpmLimit: number;
  tpmLimit: number;
  revokedAt: string | null;
}

interface CircuitState {
  provider: string;
  model: string;
  state: "OPEN";
  cooldownSecondsRemaining: number;
}

function KeysPanel() {
  const [keys, setKeys] = useState<ApiKeyRow[]>([]);
  const [newRawKey, setNewRawKey] = useState<string | null>(null);
  const [teamId, setTeamId] = useState("");
  const [aliasesCsv, setAliasesCsv] = useState("chat-fast");

  async function loadKeys() {
    const res = await adminFetch("/api/admin/keys");
    if (res.ok) setKeys((await res.json()).keys);
  }

  useEffect(() => {
    void loadKeys();
  }, []);

  async function createKey() {
    const res = await adminFetch("/api/admin/keys", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        teamId,
        allowedAliases: aliasesCsv.split(",").map((s) => s.trim()).filter(Boolean),
        rpmLimit: 60,
        tpmLimit: 100000,
      }),
    });
    if (res.ok) {
      setNewRawKey((await res.json()).rawKey);
      await loadKeys();
    }
  }

  async function revokeKey(id: string) {
    await adminFetch(`/api/admin/keys/${id}`, { method: "DELETE" });
    await loadKeys();
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex gap-2">
        <input
          placeholder="Team ID"
          value={teamId}
          onChange={(e) => setTeamId(e.target.value)}
          className="rounded border px-2 py-1"
        />
        <input
          placeholder="allowed aliases (comma separated)"
          value={aliasesCsv}
          onChange={(e) => setAliasesCsv(e.target.value)}
          className="rounded border px-2 py-1"
        />
        <button onClick={createKey} className="rounded bg-black px-3 py-1 text-white">
          Create key
        </button>
      </div>

      {newRawKey && (
        <div className="rounded border border-amber-400 bg-amber-50 p-3 text-sm">
          <strong>Raw key (shown once, copy it now):</strong>
          <pre className="mt-1 overflow-x-auto">{newRawKey}</pre>
        </div>
      )}

      <table className="w-full text-left text-sm">
        <thead>
          <tr className="border-b">
            <th className="py-1">Prefix</th>
            <th>Team</th>
            <th>Aliases</th>
            <th>RPM</th>
            <th>TPM</th>
            <th>Status</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {keys.map((k) => (
            <tr key={k.id} className="border-b">
              <td className="py-1 font-mono">{k.prefix}...</td>
              <td>{k.teamId}</td>
              <td>{k.allowedAliases.join(", ")}</td>
              <td>{k.rpmLimit}</td>
              <td>{k.tpmLimit}</td>
              <td>{k.revokedAt ? "revoked" : "active"}</td>
              <td>
                {!k.revokedAt && (
                  <button onClick={() => revokeKey(k.id)} className="text-red-600 underline">
                    Revoke
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

interface DraftTarget {
  /** Stable React key for the row; not sent to the server. */
  key: string;
  provider: Provider;
  model: string;
  timeoutMs: number;
  maxTokensCap: number;
}

interface AliasDraft {
  alias: string;
  isNew: boolean;
  strategy: "priority" | "round_robin";
  targets: DraftTarget[];
}

let draftKeyCounter = 0;
function newDraftTarget(overrides: Partial<DraftTarget> = {}): DraftTarget {
  draftKeyCounter += 1;
  return { key: `t${draftKeyCounter}`, provider: "groq", model: "", timeoutMs: 30_000, maxTokensCap: 1024, ...overrides };
}

function draftFromAlias(view: AliasView): AliasDraft {
  return {
    alias: view.alias,
    isNew: false,
    strategy: view.strategy,
    targets: view.targets.map((t) =>
      newDraftTarget({ provider: t.provider, model: t.model, timeoutMs: t.timeoutMs, maxTokensCap: t.maxTokensCap }),
    ),
  };
}

function describeIssues(body: unknown): string {
  const details = (body as { details?: { path?: (string | number)[]; message?: string }[] })?.details;
  if (!Array.isArray(details) || details.length === 0) return "Could not save the alias.";
  return details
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

function AliasEditor({ initial, onSaved, onCancel }: { initial: AliasDraft; onSaved: () => void; onCancel: () => void }) {
  const [draft, setDraft] = useState<AliasDraft>(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function updateTarget(key: string, patch: Partial<DraftTarget>) {
    setDraft((d) => ({ ...d, targets: d.targets.map((t) => (t.key === key ? { ...t, ...patch } : t)) }));
  }

  function moveTarget(index: number, delta: -1 | 1) {
    setDraft((d) => {
      const next = [...d.targets];
      const swapWith = index + delta;
      if (swapWith < 0 || swapWith >= next.length) return d;
      [next[index], next[swapWith]] = [next[swapWith]!, next[index]!];
      return { ...d, targets: next };
    });
  }

  function removeTarget(key: string) {
    setDraft((d) => ({ ...d, targets: d.targets.filter((t) => t.key !== key) }));
  }

  async function save() {
    setSaving(true);
    setError(null);
    try {
      const res = await adminFetch("/api/admin/aliases", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          alias: draft.alias.trim(),
          strategy: draft.strategy,
          targets: withPrioritiesFromOrder(
            draft.targets.map(({ provider, model, timeoutMs, maxTokensCap }) => ({
              provider,
              model: model.trim(),
              timeoutMs,
              maxTokensCap,
            })),
          ),
        }),
      });
      if (!res.ok) {
        setError(describeIssues(await res.json().catch(() => null)));
        return;
      }
      onSaved();
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex flex-col gap-3 rounded border p-4">
      <div className="flex items-center gap-2">
        <label className="text-sm text-gray-600" htmlFor="alias-name">
          Alias
        </label>
        <input
          id="alias-name"
          placeholder="chat-fast"
          value={draft.alias}
          disabled={!draft.isNew}
          onChange={(e) => setDraft((d) => ({ ...d, alias: e.target.value }))}
          className="rounded border px-2 py-1 font-mono text-sm disabled:bg-gray-100"
        />
        {!draft.isNew && <span className="text-xs text-gray-500">Saving creates a new version; the gateway switches to it right away.</span>}
      </div>

      <p className="text-xs text-gray-500">Targets are tried top to bottom. If one fails before sending anything back, the next one takes over.</p>

      <table className="w-full text-left text-sm">
        <thead>
          <tr className="border-b">
            <th className="py-1">#</th>
            <th>Provider</th>
            <th>Model</th>
            <th>Timeout (ms)</th>
            <th>Max tokens</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {draft.targets.map((t, i) => (
            <tr key={t.key} className="border-b">
              <td className="py-1 text-gray-500">{i + 1}</td>
              <td>
                <select
                  aria-label={`Target ${i + 1} provider`}
                  value={t.provider}
                  onChange={(e) => updateTarget(t.key, { provider: e.target.value as Provider })}
                  className="rounded border px-1 py-0.5"
                >
                  {PROVIDERS.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </select>
              </td>
              <td>
                <input
                  aria-label={`Target ${i + 1} model`}
                  placeholder="openai/gpt-oss-20b"
                  value={t.model}
                  onChange={(e) => updateTarget(t.key, { model: e.target.value })}
                  className="w-56 rounded border px-2 py-0.5 font-mono"
                />
              </td>
              <td>
                <input
                  aria-label={`Target ${i + 1} timeout in milliseconds`}
                  type="number"
                  min={1000}
                  step={1000}
                  value={t.timeoutMs}
                  onChange={(e) => updateTarget(t.key, { timeoutMs: Number(e.target.value) })}
                  className="w-24 rounded border px-2 py-0.5"
                />
              </td>
              <td>
                <input
                  aria-label={`Target ${i + 1} max tokens`}
                  type="number"
                  min={1}
                  value={t.maxTokensCap}
                  onChange={(e) => updateTarget(t.key, { maxTokensCap: Number(e.target.value) })}
                  className="w-24 rounded border px-2 py-0.5"
                />
              </td>
              <td className="whitespace-nowrap">
                <button onClick={() => moveTarget(i, -1)} disabled={i === 0} aria-label={`Move target ${i + 1} up`} className="px-1 disabled:opacity-30">
                  ↑
                </button>
                <button
                  onClick={() => moveTarget(i, 1)}
                  disabled={i === draft.targets.length - 1}
                  aria-label={`Move target ${i + 1} down`}
                  className="px-1 disabled:opacity-30"
                >
                  ↓
                </button>
                <button onClick={() => removeTarget(t.key)} disabled={draft.targets.length === 1} className="ml-2 text-red-600 underline disabled:opacity-30">
                  Remove
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="flex items-center gap-2">
        <button onClick={() => setDraft((d) => ({ ...d, targets: [...d.targets, newDraftTarget()] }))} className="rounded border px-3 py-1 text-sm">
          Add target
        </button>
        <div className="flex-1" />
        <button onClick={onCancel} className="rounded border px-3 py-1 text-sm">
          Cancel
        </button>
        <button onClick={save} disabled={saving} className="rounded bg-black px-3 py-1 text-sm text-white disabled:opacity-50">
          {saving ? "Saving..." : draft.isNew ? "Create alias" : "Save new version"}
        </button>
      </div>

      {error && <p className="text-sm text-red-600">{error}</p>}
    </div>
  );
}

function AliasesPanel() {
  const [aliases, setAliases] = useState<AliasView[]>([]);
  const [loadError, setLoadError] = useState(false);
  const [editing, setEditing] = useState<AliasDraft | null>(null);

  async function load() {
    const res = await adminFetch("/api/admin/aliases");
    if (!res.ok) {
      setLoadError(true);
      return;
    }
    const body = (await res.json()) as { aliases: AliasRow[]; targets: AliasTargetRow[] };
    setLoadError(false);
    setAliases(latestAliasVersions(body.aliases, body.targets));
  }

  useEffect(() => {
    void load();
  }, []);

  if (editing) {
    return (
      <AliasEditor
        key={editing.alias || "new"}
        initial={editing}
        onCancel={() => setEditing(null)}
        onSaved={() => {
          setEditing(null);
          void load();
        }}
      />
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <div>
        <button
          onClick={() => setEditing({ alias: "", isNew: true, strategy: "priority", targets: [newDraftTarget()] })}
          className="rounded bg-black px-3 py-1 text-white"
        >
          New alias
        </button>
      </div>

      {loadError && <p className="text-sm text-red-600">Could not load aliases.</p>}
      {!loadError && aliases.length === 0 && <p className="text-sm text-gray-500">No aliases yet. Create one to give keys a model name to call.</p>}

      {aliases.length > 0 && (
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b">
              <th className="py-1">Alias</th>
              <th>Fallback chain</th>
              <th>Version</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {aliases.map((a) => (
              <tr key={a.alias} className="border-b align-top">
                <td className="py-1 font-mono">{a.alias}</td>
                <td>
                  <ol className="list-decimal pl-4">
                    {a.targets.map((t) => (
                      <li key={t.id}>
                        <span className="font-mono">
                          {t.provider}/{t.model}
                        </span>{" "}
                        <span className="text-gray-500">
                          ({t.timeoutMs / 1000}s, up to {t.maxTokensCap} tokens)
                        </span>
                      </li>
                    ))}
                  </ol>
                </td>
                <td>
                  v{a.version}
                  {a.versionCount > 1 && <span className="text-gray-500"> of {a.versionCount}</span>}
                </td>
                <td>
                  <button onClick={() => setEditing(draftFromAlias(a))} className="text-blue-600 underline">
                    Edit
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function CircuitBreakersPanel() {
  const [circuits, setCircuits] = useState<CircuitState[]>([]);

  async function load() {
    const res = await adminFetch("/api/admin/circuit-breakers");
    if (res.ok) setCircuits((await res.json()).circuits);
  }

  useEffect(() => {
    void load();
    const interval = setInterval(() => void load(), 5000);
    return () => clearInterval(interval);
  }, []);

  async function reset(provider: string, model: string) {
    await adminFetch("/api/admin/circuit-breakers", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider, model }),
    });
    await load();
  }

  if (circuits.length === 0) {
    return <p className="text-sm text-gray-500">No open circuits. All targets healthy.</p>;
  }

  return (
    <table className="w-full text-left text-sm">
      <thead>
        <tr className="border-b">
          <th className="py-1">Provider</th>
          <th>Model</th>
          <th>State</th>
          <th>Cooldown (s)</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        {circuits.map((c) => (
          <tr key={`${c.provider}:${c.model}`} className="border-b">
            <td className="py-1">{c.provider}</td>
            <td>{c.model}</td>
            <td className="text-red-600">{c.state}</td>
            <td>{c.cooldownSecondsRemaining}</td>
            <td>
              <button onClick={() => reset(c.provider, c.model)} className="text-blue-600 underline">
                Force reset
              </button>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const TABS = [
  { id: "keys", label: "Virtual Keys" },
  { id: "aliases", label: "Model Aliases" },
  { id: "circuits", label: "Circuit Breakers" },
] as const;

type TabId = (typeof TABS)[number]["id"];

export default function AdminPage() {
  const [tab, setTab] = useState<TabId>("keys");

  return (
    <main className="mx-auto max-w-4xl p-8">
      <h1 className="mb-6 text-2xl font-semibold">Admin Console</h1>
      <div className="mb-4 flex gap-4 border-b">
        {TABS.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={`pb-2 ${tab === t.id ? "border-b-2 border-black font-medium" : "text-gray-500"}`}
          >
            {t.label}
          </button>
        ))}
      </div>
      {tab === "keys" && <KeysPanel />}
      {tab === "aliases" && <AliasesPanel />}
      {tab === "circuits" && <CircuitBreakersPanel />}
    </main>
  );
}
