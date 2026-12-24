import { test } from "node:test";
import assert from "node:assert";
import { chaosEnabledFromEnv, wantsForcedFailure } from "./chaos.js";

test("chaos injection is off unless GATEWAY_ENABLE_CHAOS is exactly true", () => {
  assert.equal(chaosEnabledFromEnv({}), false);
  assert.equal(chaosEnabledFromEnv({ GATEWAY_ENABLE_CHAOS: "1" }), false);
  assert.equal(chaosEnabledFromEnv({ GATEWAY_ENABLE_CHAOS: "false" }), false);
  assert.equal(chaosEnabledFromEnv({ GATEWAY_ENABLE_CHAOS: "true" }), true);
});

test("wantsForcedFailure only matches the fail-first-target value", () => {
  assert.equal(wantsForcedFailure(undefined), false);
  assert.equal(wantsForcedFailure("something-else"), false);
  assert.equal(wantsForcedFailure("fail-first-target"), true);
  assert.equal(wantsForcedFailure(" Fail-First-Target "), true);
  assert.equal(wantsForcedFailure(["fail-first-target"]), true);
});
