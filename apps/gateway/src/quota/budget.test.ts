import { test } from "node:test";
import assert from "node:assert";
import { budgetSignal, formatFraction } from "./budget.js";

test("plenty of budget does not warn", () => {
  const s = budgetSignal(800, 1000);
  assert.equal(s.warn, false);
  assert.equal(s.fractionRemaining, 0.8);
});

test("crossing the threshold warns", () => {
  assert.equal(budgetSignal(200, 1000).warn, true);
  assert.equal(budgetSignal(199, 1000).warn, true);
  assert.equal(budgetSignal(201, 1000).warn, false);
});

test("an exhausted budget warns and reports zero", () => {
  const s = budgetSignal(0, 1000);
  assert.equal(s.warn, true);
  assert.equal(s.fractionRemaining, 0);
});

test("an unlimited budget never warns", () => {
  assert.deepEqual(budgetSignal(0, 0), { fractionRemaining: 1, warn: false });
});

test("an over-drawn budget clamps to zero rather than going negative", () => {
  assert.equal(budgetSignal(-500, 1000).fractionRemaining, 0);
});

test("remaining above total clamps to one", () => {
  assert.equal(budgetSignal(2000, 1000).fractionRemaining, 1);
});

test("formatFraction emits a stable header value", () => {
  assert.equal(formatFraction(0.123456), "0.1235");
  assert.equal(formatFraction(1), "1.0000");
});
