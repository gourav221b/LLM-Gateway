import { test } from "node:test";
import assert from "node:assert";
import { hashPassword, verifyPassword } from "./password.js";

test("hashPassword produces a salt:hash hex pair", async () => {
  const hash = await hashPassword("correct-horse-battery-staple");
  const [salt, derived] = hash.split(":");
  assert.match(salt!, /^[0-9a-f]{32}$/);
  assert.match(derived!, /^[0-9a-f]{128}$/);
});

test("hashPassword produces a different salt each time, even for the same password", async () => {
  const h1 = await hashPassword("same-password");
  const h2 = await hashPassword("same-password");
  assert.notEqual(h1, h2);
});

test("verifyPassword accepts the correct password against its hash", async () => {
  const hash = await hashPassword("TestAdmin123!");
  assert.equal(await verifyPassword("TestAdmin123!", hash), true);
});

test("verifyPassword rejects an incorrect password", async () => {
  const hash = await hashPassword("TestAdmin123!");
  assert.equal(await verifyPassword("wrong-password", hash), false);
});

test("verifyPassword rejects a malformed stored hash", async () => {
  assert.equal(await verifyPassword("anything", "not-a-valid-hash-format"), false);
});

test("verifyPassword rejects an empty stored hash", async () => {
  assert.equal(await verifyPassword("anything", ""), false);
});
