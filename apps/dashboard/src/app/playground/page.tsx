"use client";

import { useState, useRef } from "react";

const BURST_SIZE = 20;
const OVERSIZED_MAX_TOKENS = 999_999;

const CHAOS_PRESETS = {
  none: { note: "" },
  burst: {
    note: `Sends ${BURST_SIZE} requests at once (cache bypassed) and counts the responses, so you can watch the key's RPM limit turn the extras into 429s.`,
  },
  oversized: {
    note: `Asks for ${OVERSIZED_MAX_TOKENS.toLocaleString("en-US")} output tokens. The gateway caps it at the target's limit and reserves TPM for the worst case.`,
  },
  forcedFailure: {
    note: "Makes the gateway fail the alias's first target as if the provider returned 503, so the reply should come from the next target. Needs GATEWAY_ENABLE_CHAOS=true on the gateway.",
  },
} as const;

type ChaosPreset = keyof typeof CHAOS_PRESETS;

function summarizeStatuses(statuses: (number | "network error")[]): string {
  const counts = new Map<string, number>();
  for (const s of statuses) counts.set(String(s), (counts.get(String(s)) ?? 0) + 1);
  return [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([status, n]) => `${status}: ${n}`)
    .join(", ");
}

export default function PlaygroundPage() {
  const [gatewayUrl, setGatewayUrl] = useState("http://localhost:8080");
  const [apiKey, setApiKey] = useState("");
  const [model, setModel] = useState("chat-fast");
  const [prompt, setPrompt] = useState("");
  const [bypassCache, setBypassCache] = useState(false);
  const [chaosPreset, setChaosPreset] = useState<ChaosPreset>("none");
  const [output, setOutput] = useState("");
  const [streaming, setStreaming] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  function requestHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
      ...(bypassCache ? { "x-gateway-cache": "bypass" } : {}),
      ...extra,
    };
  }

  async function runBurst(signal: AbortSignal) {
    setOutput(`Sending ${BURST_SIZE} requests at once...`);
    const statuses = await Promise.all(
      Array.from({ length: BURST_SIZE }, async (_, i) => {
        try {
          const res = await fetch(`${gatewayUrl}/v1/chat/completions`, {
            method: "POST",
            headers: requestHeaders({ "x-gateway-cache": "bypass" }),
            body: JSON.stringify({
              model,
              // A unique suffix keeps every request distinct, so none is
              // served from cache even if the gateway ignored the header.
              messages: [{ role: "user", content: `${prompt} (burst ${i + 1})` }],
              stream: false,
              max_tokens: 16,
            }),
            signal,
          });
          return res.status;
        } catch {
          return "network error" as const;
        }
      }),
    );
    setOutput(`Burst of ${BURST_SIZE} finished. Responses by status: ${summarizeStatuses(statuses)}`);
  }

  async function sendPrompt() {
    setOutput("");
    setStreaming(true);
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      if (chaosPreset === "burst") {
        await runBurst(controller.signal);
        return;
      }

      const response = await fetch(`${gatewayUrl}/v1/chat/completions`, {
        method: "POST",
        headers: requestHeaders(chaosPreset === "forcedFailure" ? { "x-gateway-chaos": "fail-first-target" } : {}),
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content: prompt }],
          stream: true,
          ...(chaosPreset === "oversized" ? { max_tokens: OVERSIZED_MAX_TOKENS } : {}),
        }),
        signal: controller.signal,
      });

      if (chaosPreset === "forcedFailure") {
        const applied = response.headers.get("x-gateway-chaos") === "forced-failure-applied";
        setOutput(
          applied
            ? "[first target failed on purpose; this reply comes from the next target]\n"
            : "[the gateway ignored the forced failure: set GATEWAY_ENABLE_CHAOS=true on it]\n",
        );
      }

      if (!response.ok) {
        const body = await response.text().catch(() => "");
        setOutput((prev) => `${prev}HTTP ${response.status}${body ? `: ${body}` : ""}`);
        return;
      }

      if (!response.body) {
        setOutput("No response body (request may have failed before streaming started).");
        return;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        const text = decoder.decode(value);
        for (const line of text.split("\n")) {
          if (!line.startsWith("data:")) continue;
          const payload = line.slice("data:".length).trim();
          if (payload === "[DONE]" || !payload) continue;
          try {
            const chunk = JSON.parse(payload);
            const delta = chunk.choices?.[0]?.delta?.content ?? "";
            setOutput((prev) => prev + delta);
          } catch {
            // non-JSON line (e.g. an error payload on a non-stream response); ignore
          }
        }
      }
    } catch (err) {
      setOutput((prev) => `${prev}\n[stream error: ${String(err)}]`);
    } finally {
      setStreaming(false);
    }
  }

  function abort() {
    abortRef.current?.abort();
    setStreaming(false);
  }

  return (
    <main className="mx-auto max-w-3xl p-8">
      <h1 className="mb-2 text-2xl font-semibold">Playground</h1>
      <p className="mb-6 text-sm text-gray-500">
        Streams directly against the gateway from your browser &mdash; never proxied through this dashboard.
      </p>

      <div className="flex flex-col gap-3">
        <div className="flex gap-2">
          <input
            value={gatewayUrl}
            onChange={(e) => setGatewayUrl(e.target.value)}
            placeholder="Gateway URL"
            className="flex-1 rounded border px-2 py-1 font-mono text-sm"
          />
          <input
            value={model}
            onChange={(e) => setModel(e.target.value)}
            placeholder="Model alias"
            className="w-40 rounded border px-2 py-1 font-mono text-sm"
          />
        </div>
        <input
          type="password"
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
          placeholder="Virtual key (sk-gw-...)"
          className="rounded border px-2 py-1 font-mono text-sm"
        />
        <textarea
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder="Your prompt"
          rows={4}
          className="rounded border px-2 py-2"
        />

        <div className="flex items-center gap-4 text-sm">
          <label className="flex items-center gap-1">
            <input type="checkbox" checked={bypassCache} onChange={(e) => setBypassCache(e.target.checked)} />
            Bypass cache
          </label>
          <label className="flex items-center gap-1">
            Chaos preset:
            <select
              value={chaosPreset}
              onChange={(e) => setChaosPreset(e.target.value as ChaosPreset)}
              className="rounded border px-1 py-0.5"
            >
              <option value="none">None</option>
              <option value="burst">Burst load</option>
              <option value="oversized">Oversized prompt</option>
              <option value="forcedFailure">Forced upstream failure</option>
            </select>
          </label>
        </div>

        {chaosPreset !== "none" && <p className="text-xs text-amber-600">{CHAOS_PRESETS[chaosPreset].note}</p>}

        <div className="flex gap-2">
          <button
            onClick={sendPrompt}
            disabled={streaming || !apiKey || !prompt}
            className="rounded bg-black px-3 py-2 text-white disabled:opacity-50"
          >
            {streaming ? (chaosPreset === "burst" ? "Sending..." : "Streaming...") : chaosPreset === "burst" ? `Send ${BURST_SIZE}` : "Send"}
          </button>
          {streaming && (
            <button onClick={abort} className="rounded border px-3 py-2">
              Abort
            </button>
          )}
        </div>

        <pre className="min-h-[120px] whitespace-pre-wrap rounded border bg-gray-50 p-3 text-sm">{output}</pre>
      </div>
    </main>
  );
}
