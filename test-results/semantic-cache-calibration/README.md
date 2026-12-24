# Semantic cache: calibration against a real embedding model

Run against **Ollama + `nomic-embed-text`** (768-dim), served locally. Ollama's
`/v1/embeddings` route returns the OpenAI-compatible shape the gateway's
embedder already speaks, so no adapter code was needed.

Reproduce with `node calibrate.mjs` (needs `ollama pull nomic-embed-text`).

## The numbers

Anchor: `"How do I reset my password?"`

| Similarity | Prompt | Should hit? |
|---|---|---|
| 0.9819 | how can i reset my password | yes |
| 0.9768 | What is the way to reset my password? | yes |
| 0.9487 | I need to reset my password | yes |
| 0.9452 | Help me reset my password please | yes |
| 0.9241 | password reset — how? | yes |
| **0.9037** | **Why can't I reset my password?** | **NO** |
| 0.8586 | How do I change my password? | NO |
| 0.8224 | How do I reset my password to 'hunter2'? | NO |
| 0.8156 | How do I reset my username? | NO |
| 0.7951 | How do I stop someone resetting my password? | NO |
| 0.6723 | How do I delete my account? | NO |
| 0.3440 | What is the capital of France? | NO |

**Separation between the lowest true paraphrase (0.9241) and the highest
distractor (0.9037) is 0.0204.**

| Threshold | Paraphrases caught | False positives |
|---|---|---|
| 0.90 | 5/5 | **1** — serves a how-to answer to a troubleshooting question |
| 0.93 | 4/5 | 0 |
| 0.95 (default) | 2/5 | 0 |
| 0.98 | 1/5 | 0 |

## What this means

- **The feature genuinely works.** A reworded prompt hit a cached answer at
  0.9768 live through the gateway — a hit the exact-match cache cannot produce.
- **The default 0.95 is safe but conservative**, catching under half the real
  paraphrases.
- **0.93 is the sweet spot for this model**: 4/5 caught, zero false positives.
- **0.90 is where it breaks.** "Why can't I reset my password?" is a
  *troubleshooting* question that would receive the *how-to* answer. The
  failure is silent and plausible-looking — the exact risk that justified
  shipping this disabled.
- **The safe band is ~0.02 wide and model-specific.** Anyone enabling this
  must re-run this calibration against their own model and prompt mix. That
  is why it ships off rather than on with a "sensible default".

## Verified live through the gateway

| Test | Result |
|---|---|
| Reworded prompt | `SEMANTIC_HIT`, similarity 0.9768 |
| "How do I change my password?" | `MISS` (correct — opposite intent) |
| "How do I delete my account?" | `MISS` (correct) |
| "Why can't I reset my password?" | `MISS` at both 0.95 and 0.93 (correct) |
| 0.93 threshold, live | "Help me reset my password please" hit at 0.9452; both dangerous distractors missed |
| **Cross-tenant isolation** | Team B sent the exact phrase that hit for team A → `MISS`. Two distinct index keys, no leakage. |
| Index bounds | One key per (team, alias), team id SHA-256'd (no plaintext), trimmed on write, TTL 3600s counting down |
| Metrics | `gateway_cache_total{result="semantic_hit"}` counted separately from `hit`/`miss` |

## Latency cost

| Path | Observed |
|---|---|
| Exact cache hit (no embedding call) | ~4.4ms |
| Raw embedding call alone | ~9–10ms warm |
| Semantic miss (embed + scan + dispatch) | ~32–39ms |

The ordering matters and was verified: the semantic lookup runs **only after an
exact-match miss**, so a request the exact cache can answer never pays the
embedding round trip. But every genuine miss does pay it — roughly 30ms added
to the slowest path. On a gateway whose own p95 overhead is ~6.5ms, that is the
dominant cost when enabled, and another reason it is opt-in.
