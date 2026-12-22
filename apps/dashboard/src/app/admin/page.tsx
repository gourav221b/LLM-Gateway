"use client";

import { useEffect, useState } from "react";
import { adminFetch } from "../../lib/auth/client-fetch";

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

export default function AdminPage() {
  const [tab, setTab] = useState<"keys" | "circuits">("keys");

  return (
    <main className="mx-auto max-w-4xl p-8">
      <h1 className="mb-6 text-2xl font-semibold">Admin Console</h1>
      <div className="mb-4 flex gap-4 border-b">
        <button
          onClick={() => setTab("keys")}
          className={`pb-2 ${tab === "keys" ? "border-b-2 border-black font-medium" : "text-gray-500"}`}
        >
          Virtual Keys
        </button>
        <button
          onClick={() => setTab("circuits")}
          className={`pb-2 ${tab === "circuits" ? "border-b-2 border-black font-medium" : "text-gray-500"}`}
        >
          Circuit Breakers
        </button>
      </div>
      {tab === "keys" ? <KeysPanel /> : <CircuitBreakersPanel />}
    </main>
  );
}
