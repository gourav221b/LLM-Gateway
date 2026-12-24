---
title: "I Built an LLM Gateway From Scratch — Here's What Actually Breaks"
published: false
tags: typescript, redis, backend, llm
---

## TL;DR

I built a production-shaped gateway that sits in front of Groq, OpenRouter, and Gemini: one OpenAI-compatible endpoint, atomic per-key rate limiting in Redis, automatic failover between providers, exact-match caching, and a small admin console to run it all. It's a TypeScript monorepo — Fastify on the hot path, Next.js for the control plane, nothing touching Postgres while a request is actually in flight.

The interesting part wasn't the happy path. It was everything that goes wrong around money and concurrency when you're not looking — and how a chain of "fix the bug, fix the bug the fix introduced" taught me more about this system than writing it did.

Then I came back and added intent-based routing, request coalescing, usage persistence and a semantic cache — and three of the four turned out to be wrong in ways reading about them couldn't have told me. That's the second half.

Repo's at [github.com/gourav221b/LLM-Gateway](https://github.com/gourav221b/LLM-Gateway) if you want to poke at the code directly instead of taking my word for anything below.

## The problem I was actually solving

If you've called more than one LLM provider from the same app, you already know the shape of this pain: every provider has its own auth header, its own rate-limit headers, its own streaming format, its own idea of what "usage" means in a response. Groq and OpenRouter are at least OpenAI-shaped. Gemini is not — it wants `contents` and `parts` instead of `messages`, and streams candidates instead of chunks.

Multiply that by needing per-customer API keys, needing to know *before* you call a provider whether this customer has budget left this month, and needing the whole thing to not fall over when 50 requests land in the same second — and you've got a gateway, whether you meant to build one or not.

So I built one on purpose instead of growing one by accident.

## The shape of it

```
POST /v1/chat/completions
  → authenticate (in-memory snapshot, SHA-256 key hash, zero DB hits)
  → resolve alias → ordered list of provider targets
  → check exact-match cache
  → reserve RPM/TPM/budget atomically in Redis (one Lua script)
  → drop any target whose circuit breaker is open
  → dispatch to the first eligible target, stream the response
  → reconcile the reservation against real usage
```

Every one of those seven steps earned its place the hard way, so let me walk through the ones that actually mattered.

There's a small admin console sitting on top of all this — create a key, scope it to an alias, watch it work:

![Admin console showing a list of virtual keys, their teams, aliases, RPM/TPM limits, and revoke buttons](./blog-assets/admin-keys.png)

### No database on the hot path. Ever.

This was the first real architectural call, and it's the one I'd defend hardest. The gateway authenticates every request by hashing the bearer token and looking it up in an **in-memory snapshot** — a plain `Map`, rebuilt from Postgres every 30 seconds in the background, and refreshed instantly whenever the admin console creates or revokes a key, via a Redis Pub/Sub message.

```ts
// apps/gateway/src/auth/snapshot.ts
export function authenticate(snapshot: AuthSnapshot, authorizationHeader: string | undefined): AuthResult {
  const rawKey = authorizationHeader?.slice("Bearer ".length).trim();
  const keyHash = hashVirtualKey(rawKey);
  const virtualKey = snapshot.keysByHash.get(keyHash);
  // ...401/403 checks, then return { ok: true, virtualKey, team }
}
```

No SQL query, ever, in the request path. I measured what this actually bought me later — more on that below — but the *reason* for it is simpler than a number: a database call on your hot path is a single point of failure you didn't need. If Postgres hiccups, the gateway doesn't even notice, because it was never asking.

The tradeoff is real and I'm not going to pretend it isn't: a revoked key is only *guaranteed* gone within the poll interval, not instantly, unless the Pub/Sub message gets through. In practice it's near-instant — I measured 31ms from "admin clicks revoke" to "gateway rejects the next request" — but it's eventually consistent, not strongly consistent, and that's a conscious trade for a stateless, databaseless hot path.

### The quota problem is a concurrency problem wearing a billing costume

Here's the thing nobody tells you about rate limiting until you've shipped a buggy version of it: "check if under the limit, then increment" is two operations, and if you do them as two separate Redis calls, you've built a race condition. Fifty requests can all check "yep, under the limit" in the same millisecond, before any of them has incremented anything.

The fix is one atomic Lua script that checks RPM, TPM, *and* the team's monthly USD budget together, and only touches the counters if all three pass:

```lua
-- packages/redis-lua/src/scripts/reserve.lua (trimmed)
local wouldBeRequests = currentRequests + 1
local wouldBeTokens = currentTokens + estimatedTokens

if wouldBeRequests > maxRequests then
  return { 0, maxRequests - currentRequests, ..., 1 } -- denied, reason: rpm
end
-- ...same idea for tokens and budget

redis.call("HINCRBY", rlKey, "req", 1)
redis.call("HINCRBY", rlKey, "tok", estimatedTokens)
return { 1, ..., 0 } -- allowed
```

One round trip to Redis, one script, no gap for a race to live in. I proved this with the test I'm proudest of in the whole repo: fire 70 genuinely concurrent requests at a key capped at 60 requests per minute, then don't trust the HTTP status codes — go read Redis's own counter afterward.

```
60 requests -> HTTP 200
10 requests -> HTTP 429
Redis ground truth: req = 60   (exactly the limit. never 61.)
```

That last line is the whole point. HTTP responses can lie to you if your test harness has its own bugs (mine did, more on that in a second). The database doesn't.

### Estimate first, true up later

Money is a two-phase problem. You don't know how many tokens a response will use until the provider tells you — but you can't wait until after the call to check whether the customer has budget, or you'll go over before you find out. So the gateway estimates a worst-case cost, *reserves* that estimate atomically before calling the provider, then *reconciles* the reservation down to real usage once the provider's response comes back:

```ts
const reservation = await rateLimitScripts.reserve(redis, { estimatedTokens, estimatedCostMicros, ... });
// ...dispatch to the provider...
await rateLimitScripts.reconcile(redis, { estimatedTokens, actualTokens, ... }); // in a finally block
```

A full refund is just reconcile called with `actual = 0` — same mechanism, reused, instead of inventing a second code path. And it all runs in micros (1 USD = 1,000,000) as integers, never floats, because nobody wants to debug a billing discrepancy that turns out to be `0.1 + 0.2 !== 0.3`.

### Point of no return: streaming makes failover harder than it looks

If a provider returns a 503 before sending a single byte, failing over to the next provider in the chain is easy and invisible to the client. If a provider sends you three words and *then* the connection dies, you cannot fail over — the client already has three words of one response; starting over with a different provider would mean sending a second, different answer after the first one already started. So the rule is blunt and non-negotiable: once the first byte reaches the client, failover is off the table, period.

```ts
if (firstByteFlushed) {
  // Point-of-no-return. End the stream cleanly, no retry, no failover.
  endSse(reply);
  return;
}
```

I tested this by pointing a provider chain's primary target at a hostname that doesn't resolve, and the secondary at a real (mock) provider. The gateway caught the DNS failure, never sent anything to the client, and failed over silently — 79ms round trip, client never knew there was a problem at all.

There's also a playground for poking at all this without curl — it streams straight from the browser to the gateway, which is actually how I caught a real CORS bug while taking the screenshot below (the gateway had never set `Access-Control-Allow-Origin`, because every test up to that point had been server-to-server, not from an actual browser tab):

![Playground page showing a streamed response to a prompt about circuit breakers, sent directly from the browser to the gateway](./blog-assets/playground-streaming.png)

## The part where things actually broke

I could write the rest of this post describing the architecture like it arrived this way. It didn't. The genuinely instructive part of building this was running it for real against live Docker containers and watching an automated security reviewer find problems in my own fixes — three rounds of it, each one catching something the last one introduced.

The one I'll tell you about: client disconnects and money.

My first instinct for "what happens if the client closes the connection mid-stream" was to listen for the socket closing and cancel the upstream request. Reasonable. I wired up an `AbortController`, hooked it to the response stream's `close` event, and tested it by killing `curl` mid-request. It worked — sort of. The abort fired, but when I checked the mock provider's own logs, its request had run to full completion anyway. My listener was on the wrong stream (the already-consumed request body, not the live response socket — an easy mistake, since both objects exist and only one of them actually tracks a live disconnect). Fixed that, confirmed via the provider's logs that the connection really was torn down this time.

Then the fix I'd just shipped got flagged: I was now refunding the customer's quota hold on *every* abort — including a disconnect that happened after the request had already reached the provider and started real work. A customer could, in principle, cancel every single request right before it finished and get every one refunded. The fix for a cancellation bug had quietly introduced a way to get free API calls.

The actual fix was to check *when* the abort happened: if the provider never got a chance to start, refund freely. If it might already be working, keep the hold — the cost may be real even if the client never saw the answer. Two states that look identical from the client's side (disconnect + no response) need opposite accounting depending on something the client can't see.

Nothing in this chain was visible from reading the code in isolation. Every one of them needed a real request, a real abort, and a real look at what Redis actually recorded — not what the HTTP response claimed.

## What I actually measured

Every request also exports an OpenTelemetry span — async, batched, off the hot path — so you can actually see where time goes instead of guessing:

![Jaeger UI showing a list of chat.completions traces with real latencies, from 2.75ms up to 391.94ms](./blog-assets/jaeger-traces.png)

Running the full stack in Docker (real Postgres, real Redis, a deterministic mock provider standing in for the real LLM APIs), with `k6` sending real HTTP traffic:

| | p90 | p95 | max |
|---|---|---|---|
| direct to the mock provider | 2.87ms | 3.20ms | 55.57ms |
| through the gateway | 7.33ms | 8.91ms | 59.25ms |

**5.71ms of added latency at p95**, with the full pipeline running on every request — auth, routing, cache check, the atomic quota reservation, circuit-breaker filtering, dispatch. That's the number the "no database on the hot path" decision was actually buying.

And the concurrency test from earlier, which matters more to me than the latency number: 70 simultaneous requests against a 60-RPM key landed Redis at exactly 60, never 61, confirmed by reading the counter directly rather than trusting response codes.


## Round two: the features I thought I wanted

Months later I came back to this with a list: continuous batching, smart model routing, semantic caching. The kind of list you write when you want a project to sound impressive.

One of those three turned out to be the wrong idea entirely, one needed to be built a different way than I planned, and one worked exactly as hoped — and then taught me something uncomfortable about why I shouldn't turn it on.

### Continuous batching is not a thing a proxy can do

I wanted this because vLLM has it and it sounds fast. Then I actually thought about what it is.

Continuous batching works because an inference server owns the GPU scheduler. It can interleave token generation across many requests at each forward pass, filling slots as sequences finish. That's the whole mechanism — it lives *inside* the thing doing the generating.

My gateway is a proxy in front of Groq, OpenRouter, and Gemini over HTTP. There is no scheduler to interleave. The providers batch behind their own endpoints; I can't reach into their GPUs any more than I can reach into Cloudflare's.

What a proxy *can* do is notice that ten identical requests arrived in the same second and only make one upstream call. That's single-flight, and it's about twenty lines:

```ts
async run(key, fn, callerSignal) {
  let entry = inFlight.get(key);
  const joined = entry !== undefined;
  if (!entry) { /* ...start the call, store the promise... */ }
  entry.waiters += 1;
  // ...
}
```

Ten identical concurrent requests, measured against the running stack: **two upstream calls instead of ten.** (Two rather than one because `curl` processes don't launch simultaneously — a second wave started just after the first settled but before the cache write landed. Real behaviour, not a bug, and I'd rather report the honest number.)

The lesson isn't "single-flight is clever." It's that I'd picked a technique because of where I'd heard the name, not because I understood the mechanism. Five minutes of thinking about *why* continuous batching works would have told me it couldn't apply here.

### Routing by intent, without asking a model what the intent is

The obvious way to route by intent is to call a small fast model, ask it to classify the request, then route on the answer. I almost built that.

Then I looked at my own latency number. The entire gateway adds ~6ms at p95. A classifier call is 200-400ms. I'd have made the classification step **fifty times more expensive than everything else the gateway does combined**, and added a second billable request to every single call, and introduced a new failure mode (classifier down → now what?) that needs a fallback path anyway.

So the fallback path became the whole implementation. Tier the request from signals that are already sitting in the payload:

```ts
if (request.tools?.length) return { tier: "deep", reason: "tools_requested" };
if (estimatedTokens >= 3000) return { tier: "deep", reason: "long_context" };
if (CODE_MARKERS.some((m) => inspectable.includes(m))) return { tier: "deep", reason: "code_content" };
// ...
if (userMessages.length === 1 && inspectable.length <= 240) return { tier: "cheap", reason: "short_single_turn" };
```

Zero network calls. Microseconds. Two decisions in there I'd defend:

**It reorders the chain, it doesn't filter it.** Every target stays available, so a tier-preferred target that fails pre-byte still fails over to the rest. Filtering would have quietly broken the failover guarantee I'd spent the first half of this project getting right.

**It never falls back downward.** `deep → standard → cheap`, never the reverse. Routing hard work to a cheap model produces a bad answer the customer pays for anyway; routing easy work to an expensive model only costs money. Those aren't symmetric, so the error bias shouldn't be either.

And it only inspects user and system turns — never the assistant's own output. Letting the assistant's prior turns vote means the tier ratchets upward for the rest of a conversation because the model once emitted a code fence. There's a test named after exactly that.

### The semantic cache works. That's the problem.

This one I was genuinely excited about, and it's the one I ended up shipping **disabled**.

It works. Local Ollama running `nomic-embed-text`, 768 dimensions, cosine similarity against a bounded per-tenant candidate list in Redis. Prime it with "How do I reset my password?", then ask "how can i reset my password":

```
x-gateway-cache: SEMANTIC_HIT
x-gateway-cache-similarity: 0.9819
```

A real hit on a reworded prompt that the exact-match cache cannot possibly catch. Exactly what I built it for.

So I wrote a calibration script to pick the threshold properly instead of guessing, and that's where it got uncomfortable. Anchored on that same question:

| Similarity | Prompt | Should hit? |
|---|---|---|
| 0.9819 | how can i reset my password | yes |
| 0.9487 | I need to reset my password | yes |
| 0.9241 | password reset — how? | yes |
| **0.9037** | **Why can't I reset my password?** | **no** |
| 0.8586 | How do I change my password? | no |
| 0.3440 | What is the capital of France? | no |

Look at the gap between the lowest true paraphrase (0.9241) and the highest thing that must *not* match (0.9037).

**0.0204.**

Two percentage points of cosine similarity separate "serve the cached answer" from "serve a how-to guide to someone asking why something is broken." And that distractor isn't a contrived edge case — "Why can't I reset my password?" is a completely ordinary support question whose correct answer has nothing to do with the reset instructions.

Threshold at 0.90: catches all five paraphrases, and one false positive. At 0.93: four of five, zero false positives. At 0.95 (my original guess): only two of five, but safe.

A two-point safe band that moves with your embedding model and your prompt mix is not something you ship enabled with a sensible default. So it ships off, the default stays conservative, the calibration script is committed so anyone can re-run it against their own model, and four tests now fail if the default ever drifts into the unsafe zone.

The feature I was most excited to build is the feature I'd most strongly tell you to leave switched off until you've measured it yourself.

### The table that was lying to me

While wiring up spend tracking I went to read the cost table and found this:

```ts
const COST_PER_1K_TOKENS_MICROS = { groq: 50_000, openrouter: 0, gemini: 100_000 };
```

OpenRouter: zero. One flat rate per *provider*, regardless of which model you actually called, and one of them priced at nothing. Every budget this gateway had ever enforced — including the concurrency test I was so proud of in the first half of this post — was being enforced against a number I'd made up and then forgotten about.

The fix is per-model rates split by direction, because output tokens cost 2-5x input on every provider. But the part worth keeping is what the automated security reviewer caught in *my fix*: I'd set OpenRouter's fallback to 3.0/Mtok while leaving a listed OpenRouter model at 4.0. So any model not explicitly in my table got admitted at a price I already knew was too low.

That's now an assertion that runs at module load and refuses to start if a provider's fallback is ever cheaper than one of its own listed models. Pricing should fail closed; a too-large hold just gets refunded at reconcile, while a too-small one is how a budget quietly overruns.

### Writing the bug, finding the bug, in the same afternoon

Two more worth telling, because they're the same lesson from the first half of this post arriving again.

**The header that vanished on streams.** I added `x-gateway-tier` to every response, tested it, saw it working. Then tested a streaming request and it wasn't there. `startSse` writes the response head with `reply.raw.writeHead()`, which bypasses Fastify's pipeline entirely and silently drops anything set via `reply.header()`.

There was already a comment in that exact file explaining this — about CORS, which had been bitten by it before. I'd read that comment while writing the code and still didn't apply it to my own headers.

**The abort signal I shared by accident.** Single-flight ran the shared upstream call under the *leader's* abort signal. So if the first caller disconnected, the upstream call was cancelled and **every joiner's request failed** — clients who were still perfectly connected, waiting for an answer that got killed because someone else closed their laptop.

The fix is reference-counted waiters: the shared call gets its own `AbortController`, each caller races the shared promise against its own signal, and the upstream call is cancelled only once *every* waiter has gone. Then, while writing the regression test, I found the next layer of it — an already-aborted caller could still become the leader and start work nobody would ever receive.

Then the test I wrote to verify a *different* fix caught a third one. I'd added `max_tokens` to the exact-match cache key, verified it live... and the semantic index key still had the same gap, so a 512-token request happily took a semantic hit from a 64-token answer. Similarity tells you the *question* matches. It says nothing about the constraints the cached answer was generated under.

Three bugs, all in code I'd written that day, all found by actually running the thing rather than re-reading it.

### What round two actually cost

| | p90 | p95 |
|---|---|---|
| direct to the mock provider | 1.77ms | 2.10ms |
| through the gateway | 7.13ms | 8.62ms |

**6.52ms at p95**, with classification, coalescing, retry, usage recording and metrics all now running on every request — against 5.71ms before any of it existed. 310,793 requests, zero failures.

(I first measured 10.86ms and nearly reported a regression. That run was at double the concurrency on a laptop also running Postgres, Redis and the mock upstream; both legs inflated together. The number was measuring my hardware, not my code. Worth checking before you panic — and worth publishing both numbers rather than only the flattering one.)

The quota test from the first half of this post still holds with all of it in the path: 35 concurrent requests against a 20-RPM key, exactly 20 admitted, Redis's own counter reading `req = 20`.

### The actual takeaway

The first half of this post was about bugs I found by running the system. The second half is about something slightly worse: **three of the four things I set out to build were wrong in a way that reading about them couldn't have told me.** Continuous batching was the wrong mechanism for this layer. The LLM classifier was the wrong cost structure. The semantic cache was right but unshippable-by-default, and I only know that because I measured a 0.02 gap instead of trusting my own 0.95 guess.

The common thread with the original bug chain is that none of it showed up from reading. It showed up from running a real model, against a real stack, and looking at the actual numbers — including the ones that made my work look worse than I'd hoped.

## What I'd tell someone building this themselves

**Test against the real thing, not your mental model of it.** Every bug in this post existed in code that looked correct on a read-through. They only surfaced when I actually ran the containers, actually killed a connection mid-stream, actually checked what landed in Redis.

**Let an adversarial second pass happen on your own fixes, not just your first draft.** The bug chain above is three fixes deep — and every single one of those extra rounds caught something real. Your first fix for a bug is exactly as likely to be wrong as the original code was.

**Pick the invariant before you pick the implementation.** "No database on the hot path," "no failover after the first byte," "money is an integer, never a float" — these weren't optimizations I added later. I decided them up front, and they made a lot of later decisions make themselves.

**Understand the mechanism before you borrow the technique.** I put continuous batching on a roadmap because I'd heard the name next to "fast LLM serving," not because I knew why it works. It cannot work in a proxy. Five minutes of thinking about the actual mechanism would have saved me from putting it on the list at all.

**Measure the thing you're about to make a default.** My semantic similarity threshold of 0.95 was a guess that happened to be safe. The measured safe band was 0.02 wide, with an ordinary support question sitting right at the edge. "Sensible default" is a claim about data you either have or don't.

If you want to see the rest — the Gemini translation layer, the Helm chart, the full test suite, the complete history of what broke and how it got fixed — it's all at [github.com/gourav221b/LLM-Gateway](https://github.com/gourav221b/LLM-Gateway). I'd rather you read the code than my description of it.
