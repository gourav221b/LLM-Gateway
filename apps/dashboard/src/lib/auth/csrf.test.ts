import { test } from "node:test";
import assert from "node:assert";
import { generateCsrfToken, csrfTokensMatch } from "./csrf.js";

test("generateCsrfToken produces a 64-char hex string (32 bytes)", () => {
  const token = generateCsrfToken();
  assert.match(token, /^[0-9a-f]{64}$/);
});

test("generateCsrfToken produces distinct tokens on each call", () => {
  const a = generateCsrfToken();
  const b = generateCsrfToken();
  assert.notEqual(a, b);
});

test("csrfTokensMatch accepts identical tokens", () => {
  const token = generateCsrfToken();
  assert.equal(csrfTokensMatch(token, token), true);
});

test("csrfTokensMatch rejects differing tokens of the same length", () => {
  assert.equal(csrfTokensMatch("a".repeat(64), "b".repeat(64)), false);
});

test("csrfTokensMatch rejects tokens of different lengths", () => {
  assert.equal(csrfTokensMatch("short", "a".repeat(64)), false);
});

test("csrfTokensMatch rejects when either side is undefined", () => {
  assert.equal(csrfTokensMatch(undefined, "a".repeat(64)), false);
  assert.equal(csrfTokensMatch("a".repeat(64), undefined), false);
  assert.equal(csrfTokensMatch(undefined, undefined), false);
});
