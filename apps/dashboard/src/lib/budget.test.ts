import { test } from "node:test";
import assert from "node:assert";
import { z } from "zod";

/**
 * Pins the budget contract between this console and reserve.lua.
 *
 * reserve.lua compares `wouldBeCostMicros > maxBudgetMicros` unconditionally,
 * so a stored budget of 0 rejects every request. A UI that offers 0 as
 * "unlimited" therefore creates a team that cannot serve traffic at all.
 */
const monthlyBudgetUsd = z.number().positive();
const toMicros = (usd: number): number => Math.max(1, Math.round(usd * 1_000_000));

test("a zero budget is rejected rather than stored as unlimited", () => {
  assert.equal(monthlyBudgetUsd.safeParse(0).success, false);
  assert.equal(monthlyBudgetUsd.safeParse(-5).success, false);
});

test("a normal budget converts to exact micros", () => {
  assert.equal(toMicros(250), 250_000_000);
  assert.equal(toMicros(0.5), 500_000);
});

test("a sub-micro budget never rounds down to the reject-everything value", () => {
  assert.ok(toMicros(0.0000001) > 0);
});
