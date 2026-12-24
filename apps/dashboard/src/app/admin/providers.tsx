"use client";

import { useState } from "react";

/**
 * Provider credentials are process environment, not database rows, and this
 * panel explains that rather than pretending otherwise.
 *
 * The adapters read their key and base URL once at module load and bake them
 * into a connection pool (apps/gateway/src/adapters/*.ts). That is deliberate:
 * a base URL fixed at startup can never be redirected by request or alias
 * data, which is what closes the SSRF hole. Accepting provider secrets through
 * this form would mean storing third-party credentials in Postgres in a form
 * the gateway can read back -- strictly worse than an injected secret, and it
 * would buy nothing a deploy-time variable doesn't already do.
 */

const PROVIDERS = [
  { env: "GROQ_API_KEY", name: "Groq", url: "https://console.groq.com/keys" },
  { env: "OPENROUTER_API_KEY", name: "OpenRouter", url: "https://openrouter.ai/keys" },
  { env: "GEMINI_API_KEY", name: "Google Gemini", url: "https://aistudio.google.com/apikey" },
];

const TARGETS = {
  compose: {
    label: "Docker Compose",
    body: `# .env, next to docker-compose.yml — never committed
GROQ_API_KEY=gsk_…
OPENROUTER_API_KEY=sk-or-…
GEMINI_API_KEY=AIza…

docker compose --env-file .env -f deploy/docker-compose.yml up -d gateway`,
  },
  kubernetes: {
    label: "Kubernetes",
    body: `kubectl create secret generic llm-gateway-secrets \\
  --from-literal=GROQ_API_KEY=gsk_… \\
  --from-literal=OPENROUTER_API_KEY=sk-or-… \\
  --from-literal=GEMINI_API_KEY=AIza…

# Then point the chart at it — values.yaml holds the name, never the secret:
helm upgrade --install gw charts/llm-gateway \\
  --set existingSecret.name=llm-gateway-secrets`,
  },
  local: {
    label: "Running locally",
    body: `# apps/gateway reads these from the process environment at startup
export GROQ_API_KEY=gsk_…
export OPENROUTER_API_KEY=sk-or-…
export GEMINI_API_KEY=AIza…

pnpm --filter @llm-gateway/gateway dev`,
  },
} as const;

export function ProvidersPanel() {
  const [target, setTarget] = useState<keyof typeof TARGETS>("compose");
  const [copied, setCopied] = useState(false);

  return (
    <div style={{ display: "grid", gap: 16 }}>
      <section className="panel">
        <div className="panel-head">
          <h2>Provider credentials</h2>
        </div>
        <div className="panel-body" style={{ display: "grid", gap: 16 }}>
          <p style={{ color: "var(--text-dim)", maxWidth: "70ch" }}>
            Provider keys are injected as environment variables, not stored here. The gateway reads
            each one once at startup and fixes the provider&apos;s base URL at the same moment, so
            request or alias data can never redirect an outbound call to another host. There is
            deliberately no form on this page: putting third-party secrets in the database would mean
            keeping them in a form the gateway can read back, which protects them less than a deploy-time
            variable does.
          </p>

          <div>
            <span className="label">Where to get each key</span>
            <table style={{ marginTop: 4 }}>
              <tbody>
                {PROVIDERS.map((p) => (
                  <tr key={p.env}>
                    <td style={{ width: 170 }}>{p.name}</td>
                    <td className="mono" style={{ fontSize: 12 }}>{p.env}</td>
                    <td className="right">
                      <a href={p.url} target="_blank" rel="noreferrer noopener">
                        Get a key
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="hint">
              Only the providers you actually route to need a key. An alias pointing at a provider with
              no credential fails over to its next target.
            </p>
          </div>

          <div>
            <span className="label">How to set them</span>
            <div style={{ display: "flex", gap: 6, margin: "2px 0 10px" }}>
              {(Object.keys(TARGETS) as (keyof typeof TARGETS)[]).map((key) => (
                <button
                  key={key}
                  className="btn"
                  onClick={() => {
                    setTarget(key);
                    setCopied(false);
                  }}
                  style={
                    target === key
                      ? { borderColor: "var(--signal)", color: "var(--signal)" }
                      : undefined
                  }
                >
                  {TARGETS[key].label}
                </button>
              ))}
            </div>
            <div style={{ position: "relative" }}>
              <pre
                className="field"
                style={{ margin: 0, overflowX: "auto", fontSize: 12, lineHeight: 1.6, padding: "12px 14px" }}
              >
                {TARGETS[target].body}
              </pre>
              <button
                className="btn"
                style={{ position: "absolute", top: 8, right: 8 }}
                onClick={() => {
                  void navigator.clipboard.writeText(TARGETS[target].body).then(() => setCopied(true));
                }}
              >
                {copied ? "Copied" : "Copy"}
              </button>
            </div>
          </div>

          <p className="notice">
            Changing a provider key needs a gateway restart — the value is captured at startup. Virtual
            keys and aliases are different: those take effect on the next request, with no restart.
          </p>
        </div>
      </section>
    </div>
  );
}
