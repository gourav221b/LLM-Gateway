import Link from "next/link";

/**
 * Orientation screen. A new operator's first question is "what do I do
 * first", so the setup order is the content -- not a feature list.
 */
const STEPS = [
  {
    n: 1,
    title: "Create a team",
    body: "Teams own the monthly budget and decide what happens when it runs out. Every key belongs to one.",
  },
  {
    n: 2,
    title: "Define a model alias",
    body: "An alias is a name your app calls, pointing at an ordered list of provider models. Later targets are the fallback when earlier ones fail.",
  },
  {
    n: 3,
    title: "Issue a virtual key",
    body: "Scoped to a team and a set of aliases, with its own per-minute request and token limits. The secret is shown once.",
  },
  {
    n: 4,
    title: "Send a request",
    body: "Use the playground, or point any OpenAI-compatible client at the gateway with your new key.",
  },
];

export default function Home() {
  return (
    <main style={{ maxWidth: 620, margin: "0 auto", padding: "clamp(48px, 12vh, 112px) 24px" }}>
      <h1 style={{ fontSize: 26 }}>LLM Gateway</h1>
      <p style={{ color: "var(--text-dim)", marginTop: 8, maxWidth: "62ch" }}>
        One OpenAI-compatible endpoint in front of Groq, OpenRouter and Gemini, with per-key rate
        limits, budget enforcement and automatic failover.
      </p>

      <ol style={{ listStyle: "none", padding: 0, margin: "40px 0 0", display: "grid", gap: 2 }}>
        {STEPS.map((step) => (
          <li
            key={step.n}
            style={{
              display: "grid",
              gridTemplateColumns: "28px 1fr",
              gap: 14,
              padding: "16px 0",
              borderTop: "1px solid var(--line)",
            }}
          >
            <span className="num" style={{ color: "var(--text-faint)", fontSize: 13 }}>
              {String(step.n).padStart(2, "0")}
            </span>
            <div>
              <h2>{step.title}</h2>
              <p style={{ color: "var(--text-dim)", marginTop: 4, maxWidth: "58ch" }}>{step.body}</p>
            </div>
          </li>
        ))}
      </ol>

      <div style={{ display: "flex", gap: 10, marginTop: 36 }}>
        <Link href="/admin" className="btn btn-primary">
          Open the console
        </Link>
        <Link href="/playground" className="btn">
          Try the playground
        </Link>
      </div>
    </main>
  );
}
