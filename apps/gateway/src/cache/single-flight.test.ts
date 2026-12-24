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
