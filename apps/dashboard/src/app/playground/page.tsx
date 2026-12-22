"use client";

import { useState, useRef } from "react";

const CHAOS_PRESETS = {
  none: {},
  burst: { note: "Fire this request 20x rapidly from your own script to test RPM limits" },
  oversized: { maxTokens: 999999 },
  forcedFailure: { note: "Point this virtual key's alias at a target with no provider credentials configured" },
} as const;

export default function PlaygroundPage() {
  const [gatewayUrl, setGatewayUrl] = useState("http://localhost:8080");
  const [apiKey, setApiKey] = useState("");
  const [model, setModel] = useState("chat-fast");
  const [prompt, setPrompt] = useState("");
  const [bypassCache, setBypassCache] = useState(false);
  const [chaosPreset, setChaosPreset] = useState<keyof typeof CHAOS_PRESETS>("none");
  const [output, setOutput] = useState("");
  const [streaming, setStreaming] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  async function sendPrompt() {
    setOutput("");
    setStreaming(true);
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const response = await fetch(`${gatewayUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
          ...(bypassCache ? { "x-gateway-cache": "bypass" } : {}),
        },
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content: prompt }],
          stream: true,
          ...(chaosPreset === "oversized" ? { max_tokens: CHAOS_PRESETS.oversized.maxTokens } : {}),
        }),
        signal: controller.signal,
      });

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
              onChange={(e) => setChaosPreset(e.target.value as keyof typeof CHAOS_PRESETS)}
              className="rounded border px-1 py-0.5"
            >
              <option value="none">None</option>
              <option value="burst">Burst load</option>
              <option value="oversized">Oversized prompt</option>
              <option value="forcedFailure">Forced upstream failure</option>
            </select>
          </label>
        </div>

        {chaosPreset !== "none" && (
          <p className="text-xs text-amber-600">
            {"note" in CHAOS_PRESETS[chaosPreset] ? (CHAOS_PRESETS[chaosPreset] as { note: string }).note : null}
          </p>
        )}

        <div className="flex gap-2">
          <button
            onClick={sendPrompt}
            disabled={streaming || !apiKey || !prompt}
            className="rounded bg-black px-3 py-2 text-white disabled:opacity-50"
          >
            {streaming ? "Streaming..." : "Send"}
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
