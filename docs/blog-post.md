---
title: "I Built an LLM Gateway From Scratch — Here's What Actually Breaks"
published: false
tags: typescript, redis, backend, llm
---

## TL;DR

I built a production-shaped gateway that sits in front of Groq, OpenRouter, and Gemini: one OpenAI-compatible endpoint, atomic per-key rate limiting in Redis, automatic failover between providers, exact-match caching, and a small admin console to run it all. It's a TypeScript monorepo — Fastify on the hot path, Next.js for the control plane, nothing touching Postgres while a request is actually in flight.

The interesting part wasn't the happy path. It was everything that goes wrong around money and concurrency when you're not looking — and how a chain of "fix the bug, fix the bug the fix introduced" taught me more about this system than writing it did.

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

## What I'd tell someone building this themselves

**Test against the real thing, not your mental model of it.** Every bug in this post existed in code that looked correct on a read-through. They only surfaced when I actually ran the containers, actually killed a connection mid-stream, actually checked what landed in Redis.

**Let an adversarial second pass happen on your own fixes, not just your first draft.** The bug chain above is three fixes deep — and every single one of those extra rounds caught something real. Your first fix for a bug is exactly as likely to be wrong as the original code was.

**Pick the invariant before you pick the implementation.** "No database on the hot path," "no failover after the first byte," "money is an integer, never a float" — these weren't optimizations I added later. I decided them up front, and they made a lot of later decisions make themselves.

If you want to see the rest — the Gemini translation layer, the Helm chart, the full test suite, the complete history of what broke and how it got fixed — it's all at [github.com/gourav221b/LLM-Gateway](https://github.com/gourav221b/LLM-Gateway). I'd rather you read the code than my description of it.
