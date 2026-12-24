"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { adminFetch } from "../../lib/auth/client-fetch";
import { TeamsPanel, AliasesPanel, KeysPanel, CircuitsPanel, type Team } from "./panels";
import { ProvidersPanel } from "./providers";

// Ordered by the sequence an operator actually works through, not alphabetically.
const TABS = [
  { id: "teams", label: "Teams" },
  { id: "aliases", label: "Aliases" },
  { id: "keys", label: "Keys" },
  { id: "circuits", label: "Circuits" },
  { id: "providers", label: "Providers" },
] as const;

type TabId = (typeof TABS)[number]["id"];

export default function AdminPage() {
  const [tab, setTab] = useState<TabId>("teams");
  const [teams, setTeams] = useState<Team[]>([]);

  // Hoisted: both Teams and Keys need it, and Keys is useless without it.
  const loadTeams = useCallback(async () => {
    const res = await adminFetch("/api/admin/teams");
    if (res.ok) setTeams((await res.json()).teams);
  }, []);

  useEffect(() => {
    void loadTeams();
  }, [loadTeams]);

  return (
    <div style={{ minHeight: "100vh" }}>
      <header
        style={{
          borderBottom: "1px solid var(--line)",
          background: "var(--surface)",
          position: "sticky",
          top: 0,
          zIndex: 10,
        }}
      >
        <div
          style={{
            maxWidth: 1080,
            margin: "0 auto",
            padding: "0 24px",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            height: 52,
          }}
        >
          <div style={{ display: "flex", alignItems: "baseline", gap: 14 }}>
            <Link href="/" style={{ color: "var(--text)", fontWeight: 560 }}>
              LLM Gateway
            </Link>
            <span style={{ color: "var(--text-faint)", fontSize: 13 }}>Control plane</span>
          </div>
          <nav style={{ display: "flex", alignItems: "center", gap: 16 }}>
            <Link href="/playground" style={{ fontSize: 13 }}>
              Playground
            </Link>
            <button
              className="btn"
              onClick={() => {
                void adminFetch("/api/admin/logout", { method: "POST" }).then(() => {
                  window.location.href = "/login";
                });
              }}
            >
              Sign out
            </button>
          </nav>
        </div>
      </header>

      <main style={{ maxWidth: 1080, margin: "0 auto", padding: "24px" }}>
        <div
          role="tablist"
          style={{ display: "flex", gap: 2, borderBottom: "1px solid var(--line)", marginBottom: 20 }}
        >
          {TABS.map((t) => (
            <button
              key={t.id}
              role="tab"
              aria-selected={tab === t.id}
              onClick={() => setTab(t.id)}
              className="btn"
              style={{
                background: "none",
                border: "none",
                borderBottom: `2px solid ${tab === t.id ? "var(--signal)" : "transparent"}`,
                borderRadius: 0,
                color: tab === t.id ? "var(--text)" : "var(--text-dim)",
                padding: "8px 12px",
                marginBottom: -1,
              }}
            >
              {t.label}
            </button>
          ))}
        </div>

        {tab === "teams" && <TeamsPanel teams={teams} reload={loadTeams} />}
        {tab === "aliases" && <AliasesPanel />}
        {tab === "keys" && <KeysPanel teams={teams} />}
        {tab === "circuits" && <CircuitsPanel />}
        {tab === "providers" && <ProvidersPanel />}
      </main>
    </div>
  );
}
