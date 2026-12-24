"use client";

import { useRef, useState } from "react";
import Link from "next/link";

/**
 * The point of this page is not to chat -- it is to show what the gateway did
 * with the request. The response headers are the interesting part (which tier
 * it picked, whether it was a cache hit, how much budget is left), so they are
 * rendered as first-class output alongside the text.
 */

interface Verdict {
  status: number;
  ms: number;
  cache?: string;
  similarity?: string;
  tier?: string;
  budgetRemaining?: string;
  retryAfter?: string;
}

const CACHE_MEANING: Record<string, string> = {
  MISS: "No cached answer; the request went to a provider.",
  HIT: "Served from the exact-match cache. No provider call, no spend.",
  SEMANTIC_HIT: "A differently-worded question matched a cached answer.",
  COALESCED: "An identical request was already in flight; this one shared its result.",
};

export default function PlaygroundPage() {
  const [gatewayUrl, setGatewayUrl] = useState("http://localhost:8080");
  const [apiKey, setApiKey] = useState("");
  const [model, setModel] = useState("chat-fast");
  const [prompt, setPrompt] = useState("");
  const [bypassCache, setBypassCache] = useState(false);
  const [stream, setStream] = useState(true);
  const [output, setOutput] = useState("");
  const [verdict, setVerdict] = useState<Verdict | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  async function send(): Promise<void> {
    setOutput("");
    setError(null);
    setVerdict(null);
    setRunning(true);
    const controller = new AbortController();
    abortRef.current = controller;
    const startedAt = performance.now();

    try {
      const response = await fetch(`${gatewayUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
          ...(bypassCache ? { "x-gateway-cache": "bypass" } : {}),
        },
        body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }], stream }),
        signal: controller.signal,
      });

      const h = response.headers;
      setVerdict({
        status: response.status,
        ms: Math.round(performance.now() - startedAt),
        ...(h.get("x-gateway-cache") ? { cache: h.get("x-gateway-cache")! } : {}),
        ...(h.get("x-gateway-cache-similarity") ? { similarity: h.get("x-gateway-cache-similarity")! } : {}),
        ...(h.get("x-gateway-tier") ? { tier: h.get("x-gateway-tier")! } : {}),
        ...(h.get("x-gateway-budget-remaining")
          ? { budgetRemaining: h.get("x-gateway-budget-remaining")! }
          : {}),
        ...(h.get("retry-after") ? { retryAfter: h.get("retry-after")! } : {}),
      });

      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as
          | { error?: { message?: string } }
          | null;
        setError(explain(response.status, body?.error?.message));
        return;
      }

      if (!stream) {
        const body = (await response.json()) as { choices: { message: { content: string } }[] };
        setOutput(body.choices[0]?.message.content ?? "");
        return;
      }

      if (!response.body) {
        setError("The response had no body — it may have failed before streaming started.");
        return;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        // Buffer across reads: a chunk boundary can split an SSE frame.
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split("\n\n");
        buffer = frames.pop() ?? "";
        for (const frame of frames) {
          for (const line of frame.split("\n")) {
            if (!line.startsWith("data:")) continue;
            const payload = line.slice("data:".length).trim();
            if (!payload || payload === "[DONE]") continue;
            try {
              const chunk = JSON.parse(payload);
              const delta = chunk.choices?.[0]?.delta?.content ?? "";
              if (delta) setOutput((prev) => prev + delta);
            } catch {
              // Not JSON (an error payload, say) -- nothing to append.
            }
          }
        }
      }
    } catch (err) {
      setError(
        controller.signal.aborted
          ? "Stopped. Whatever had already streamed is above."
          : `Could not reach the gateway at ${gatewayUrl}. Check it is running and that this origin is allowed by CORS_ALLOWED_ORIGINS. (${String(err)})`,
      );
    } finally {
      setRunning(false);
    }
  }

  return (
    <div style={{ minHeight: "100vh" }}>
      <header style={{ borderBottom: "1px solid var(--line)", background: "var(--surface)" }}>
        <div
          style={{
            maxWidth: 1080,
            margin: "0 auto",
            padding: "0 24px",
            height: 52,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <div style={{ display: "flex", alignItems: "baseline", gap: 14 }}>
            <Link href="/" style={{ color: "var(--text)", fontWeight: 560 }}>
              LLM Gateway
            </Link>
            <span style={{ color: "var(--text-faint)", fontSize: 13 }}>Playground</span>
          </div>
          <Link href="/admin" style={{ fontSize: 13 }}>
            Control plane
          </Link>
        </div>
      </header>

      <main
        style={{
          maxWidth: 1080,
          margin: "0 auto",
          padding: 24,
          display: "grid",
          gridTemplateColumns: "minmax(320px, 400px) 1fr",
          gap: 20,
          alignItems: "start",
        }}
      >
        <section className="panel">
          <div className="panel-head">
            <h2>Request</h2>
          </div>
          <div className="panel-body" style={{ display: "grid", gap: 14 }}>
            <div>
              <label className="label" htmlFor="pg-url">Gateway URL</label>
              <input id="pg-url" className="field" value={gatewayUrl} onChange={(e) => setGatewayUrl(e.target.value)} />
              <p className="hint">Called straight from this browser tab, never proxied through the dashboard.</p>
            </div>

            <div>
              <label className="label" htmlFor="pg-key">Virtual key</label>
              <input
                id="pg-key"
                className="field"
                type="password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder="sk-gw-…"
              />
              <p className="hint">
                Issue one under <Link href="/admin">Keys</Link>. It stays in this tab.
              </p>
            </div>

            <div>
              <label className="label" htmlFor="pg-model">Model alias</label>
              <input id="pg-model" className="field" value={model} onChange={(e) => setModel(e.target.value)} />
              <p className="hint">Must be an alias this key is allowed to call.</p>
            </div>

            <div>
              <label className="label" htmlFor="pg-prompt">Prompt</label>
              <textarea
                id="pg-prompt"
                className="field"
                rows={5}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder="Ask something short to see cheap-tier routing, or paste code to see deep."
              />
            </div>

            <div>
              <div style={{ display: "flex", gap: 18, fontSize: 13 }}>
                <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <input type="checkbox" checked={stream} onChange={(e) => setStream(e.target.checked)} />
                  Stream
                </label>
                <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <input
                    type="checkbox"
                    checked={bypassCache}
                    onChange={(e) => setBypassCache(e.target.checked)}
                  />
                  Bypass cache
                </label>
              </div>
              {/* Streaming responses are never cached -- a live stream can't be
                  replayed -- so say so instead of letting the cache row look broken. */}
              <p className="hint">
                {bypassCache
                  ? "Skipping the cache: this request will always reach a provider."
                  : stream
                    ? "Streaming responses are never cached. Turn off Stream to see cache and semantic-cache hits."
                    : "Send the same question twice to see a cache hit, or reword it to see a semantic hit."}
              </p>
            </div>

            <div style={{ display: "flex", gap: 8 }}>
              <button
                className="btn btn-primary"
                onClick={() => void send()}
                disabled={running || !apiKey || !prompt}
              >
                {running ? "Sending…" : "Send request"}
              </button>
              {running && (
                <button
                  className="btn"
                  onClick={() => {
                    abortRef.current?.abort();
                  }}
                >
                  Stop
                </button>
              )}
            </div>
          </div>
        </section>

        <div style={{ display: "grid", gap: 20 }}>
          <section className="panel">
            <div className="panel-head">
              <h2>What the gateway did</h2>
              {verdict && (
                <span className="num" style={{ fontSize: 12, color: "var(--text-faint)" }}>
                  {verdict.ms} ms
                </span>
              )}
            </div>
            {!verdict ? (
              <p className="empty">Send a request to see how it was routed.</p>
            ) : (
              <table>
                <tbody>
                  <tr>
                    <td style={{ width: 150, color: "var(--text-dim)" }}>Status</td>
                    <td>
                      <span
                        className={`dot ${
                          verdict.status < 400 ? "dot-healthy" : verdict.status < 500 ? "dot-warning" : "dot-fault"
                        }`}
                      />
                      <span className="num">{verdict.status}</span>
                    </td>
                  </tr>
                  {verdict.tier && (
                    <tr>
                      <td style={{ color: "var(--text-dim)" }}>Tier chosen</td>
                      <td>
                        <span className="mono" style={{ color: "var(--signal)" }}>{verdict.tier}</span>
                        <span className="hint" style={{ marginTop: 0, marginLeft: 10 }}>
                          picked from the request itself, with no classifier call
                        </span>
                      </td>
                    </tr>
                  )}
                  {verdict.cache && (
                    <tr>
                      <td style={{ color: "var(--text-dim)" }}>Cache</td>
                      <td>
                        <span className="mono">{verdict.cache}</span>
                        {verdict.similarity && (
                          <span className="num" style={{ color: "var(--signal)", marginLeft: 10 }}>
                            {verdict.similarity} similarity
                          </span>
                        )}
                        <p className="hint">
                          {verdict.cache === "MISS" && stream
                            ? "Streaming responses are never cached, so a stream always reports a miss."
                            : (CACHE_MEANING[verdict.cache] ?? "")}
                        </p>
                      </td>
                    </tr>
                  )}
                  {verdict.budgetRemaining && (
                    <tr>
                      <td style={{ color: "var(--text-dim)" }}>Budget left</td>
                      <td>
                        <BudgetBar fraction={Number(verdict.budgetRemaining)} />
                      </td>
                    </tr>
                  )}
                  {verdict.retryAfter && (
                    <tr>
                      <td style={{ color: "var(--text-dim)" }}>Retry after</td>
                      <td className="num">{verdict.retryAfter}s</td>
                    </tr>
                  )}
                </tbody>
              </table>
            )}
          </section>

          <section className="panel">
            <div className="panel-head">
              <h2>Response</h2>
            </div>
            {error ? (
              <div className="panel-body">
                <p className="notice notice-fault">{error}</p>
                {output && (
                  <pre className="field" style={{ marginTop: 12, whiteSpace: "pre-wrap", fontFamily: "var(--sans)" }}>
                    {output}
                  </pre>
                )}
              </div>
            ) : output ? (
              <div className="panel-body">
                <div style={{ whiteSpace: "pre-wrap", lineHeight: 1.65, maxWidth: "76ch" }}>{output}</div>
              </div>
            ) : (
              <p className="empty">{running ? "Waiting for the first token…" : "Nothing yet."}</p>
            )}
          </section>
        </div>
      </main>
    </div>
  );
}

function BudgetBar({ fraction }: { fraction: number }) {
  const pct = Math.max(0, Math.min(1, fraction)) * 100;
  // Matches the gateway's own 20%-remaining warning threshold.
  const tone = pct <= 20 ? "var(--fault)" : pct <= 40 ? "var(--warning)" : "var(--healthy)";
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
      <div
        style={{ width: 140, height: 6, background: "var(--ground)", borderRadius: 3, overflow: "hidden" }}
        role="img"
        aria-label={`${pct.toFixed(1)} percent of the monthly budget remaining`}
      >
        <div style={{ width: `${pct}%`, height: "100%", background: tone }} />
      </div>
      <span className="num" style={{ fontSize: 12 }}>{pct.toFixed(1)}%</span>
    </div>
  );
}

function explain(status: number, message?: string): string {
  if (status === 401) return "The gateway did not recognise that key. Check it was copied in full and has not been revoked.";
  if (status === 403) return "That key exists but is not allowed to call this alias. Add the alias to the key, or use one it already has.";
  if (status === 404) return "No such alias. Create it under Aliases, or correct the name.";
  if (status === 429) return `Limit reached: ${message ?? "rate limited"}. Either the key's per-minute limit or the team's monthly budget.`;
  if (status === 503) return "Every target for this alias has an open circuit breaker. Check Circuits in the control plane.";
  if (status >= 500) return `The upstream provider failed and no fallback target succeeded. ${message ?? ""}`;
  return message ?? `Request failed with status ${status}.`;
}
