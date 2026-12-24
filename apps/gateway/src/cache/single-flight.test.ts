import { test } from "node:test";
import assert from "node:assert";
import { createSingleFlight } from "./single-flight.js";

test("identical concurrent calls run the work once", async () => {
  const sf = createSingleFlight<string>();
  let calls = 0;
  const work = async (): Promise<string> => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 10));
    return "result";
  };
  const results = await Promise.all([sf.run("k", work), sf.run("k", work), sf.run("k", work)]);
  assert.equal(calls, 1);
  assert.deepEqual(results.map((r) => r.value), ["result", "result", "result"]);
  assert.deepEqual(results.map((r) => r.joined), [false, true, true]);
});

test("different keys do not share a result", async () => {
  const sf = createSingleFlight<string>();
  const [a, b] = await Promise.all([
    sf.run("a", async () => "A"),
    sf.run("b", async () => "B"),
  ]);
  assert.equal(a.value, "A");
  assert.equal(b.value, "B");
});

test("a rejection reaches every joiner", async () => {
  const sf = createSingleFlight<string>();
  const boom = async (): Promise<string> => {
    await new Promise((r) => setTimeout(r, 5));
    throw new Error("upstream down");
  };
  const results = await Promise.allSettled([sf.run("k", boom), sf.run("k", boom)]);
  assert.equal(results.filter((r) => r.status === "rejected").length, 2);
});

test("a failure is not cached for later callers", async () => {
  const sf = createSingleFlight<string>();
  await assert.rejects(() => sf.run("k", async () => { throw new Error("boom"); }));
  const { value } = await sf.run("k", async () => "recovered");
  assert.equal(value, "recovered");
});

test("the map is empty once calls settle, so it cannot leak", async () => {
  const sf = createSingleFlight<string>();
  await Promise.allSettled([
    sf.run("ok", async () => "x"),
    sf.run("bad", async () => { throw new Error("e"); }),
  ]);
  assert.equal(sf.inFlight(), 0);
});

test("a sequential call after settlement re-runs the work", async () => {
  const sf = createSingleFlight<number>();
  let calls = 0;
  const work = async (): Promise<number> => { calls += 1; return calls; };
  await sf.run("k", work);
  await sf.run("k", work);
  assert.equal(calls, 2, "coalescing must not behave as a cache");
});

test("one caller disconnecting does not kill the shared call for the others", async () => {
  // Regression: the shared upstream call used to run under the LEADER's
  // abort signal, so the leader disconnecting failed every joiner too.
  const sf = createSingleFlight<string>();
  let sawAbort = false;
  const work = async (signal: AbortSignal): Promise<string> => {
    await new Promise((r) => setTimeout(r, 40));
    sawAbort = signal.aborted;
    return "done";
  };

  const leader = new AbortController();
  const leaderCall = sf.run("k", work, leader.signal).catch(() => "leader-gone");
  const joiner = sf.run("k", work, new AbortController().signal);

  setTimeout(() => leader.abort(), 10);
  const [leaderResult, joinerResult] = await Promise.all([leaderCall, joiner]);

  assert.equal(leaderResult, "leader-gone", "the leader's own handler should see its abort");
  assert.equal(joinerResult.value, "done", "the joiner must still get its answer");
  assert.equal(sawAbort, false, "the shared call must not have been aborted");
});

test("the shared call is aborted once every waiter has gone", async () => {
  const sf = createSingleFlight<string>();
  let observed: AbortSignal | undefined;
  const work = async (signal: AbortSignal): Promise<string> => {
    observed = signal;
    await new Promise((r) => setTimeout(r, 60));
    return "done";
  };
  const a = new AbortController();
  const b = new AbortController();
  const pa = sf.run("k", work, a.signal).catch(() => "gone");
  const pb = sf.run("k", work, b.signal).catch(() => "gone");
  a.abort();
  b.abort();
  await Promise.all([pa, pb]);
  assert.equal(observed?.aborted, true, "with nobody left waiting, the upstream call should be cancelled");
});

test("a caller that is already aborted does not start work it cannot receive", async () => {
  const sf = createSingleFlight<string>();
  const c = new AbortController();
  c.abort();
  await assert.rejects(() => sf.run("k", async () => "x", c.signal), { name: "AbortError" });
});
