import { test } from "node:test";
import assert from "node:assert";
import { aliasInputSchema, latestAliasVersions, withPrioritiesFromOrder, type AliasRow, type AliasTargetRow } from "./aliases.js";

const target = { provider: "groq" as const, model: "openai/gpt-oss-20b", priority: 0, timeoutMs: 30_000, maxTokensCap: 1024 };

test("aliasInputSchema accepts a valid alias with ordered targets", () => {
  const parsed = aliasInputSchema.safeParse({
    alias: "chat-fast",
    strategy: "priority",
    targets: [target, { ...target, provider: "gemini", model: "gemini-3.5-flash-lite", priority: 1 }],
  });
  assert.equal(parsed.success, true);
});

test("aliasInputSchema rejects a name with a slash, which would shadow provider/model pass-through", () => {
  const parsed = aliasInputSchema.safeParse({ alias: "groq/llama", strategy: "priority", targets: [target] });
  assert.equal(parsed.success, false);
});

test("aliasInputSchema rejects duplicate priorities", () => {
  const parsed = aliasInputSchema.safeParse({ alias: "chat-fast", strategy: "priority", targets: [target, { ...target }] });
  assert.equal(parsed.success, false);
});

test("aliasInputSchema rejects an alias with no targets or an empty model", () => {
  assert.equal(aliasInputSchema.safeParse({ alias: "a", strategy: "priority", targets: [] }).success, false);
  assert.equal(aliasInputSchema.safeParse({ alias: "a", strategy: "priority", targets: [{ ...target, model: "  " }] }).success, false);
});

test("latestAliasVersions keeps only the newest version, with targets in priority order", () => {
  const aliases: AliasRow[] = [
    { alias: "chat-fast", version: 1, strategy: "priority", createdAt: "2026-12-01T00:00:00Z" },
    { alias: "chat-fast", version: 2, strategy: "priority", createdAt: "2026-12-02T00:00:00Z" },
    { alias: "chat-smart", version: 1, strategy: "priority", createdAt: "2026-12-03T00:00:00Z" },
  ];
  const targets: AliasTargetRow[] = [
    { id: "1", alias: "chat-fast", aliasVersion: 1, ...target, model: "old-model" },
    { id: "2", alias: "chat-fast", aliasVersion: 2, ...target, model: "second", priority: 1 },
    { id: "3", alias: "chat-fast", aliasVersion: 2, ...target, model: "first", priority: 0 },
    { id: "4", alias: "chat-smart", aliasVersion: 1, ...target, model: "smart" },
  ];

  const views = latestAliasVersions(aliases, targets);
  assert.deepEqual(views.map((v) => v.alias), ["chat-fast", "chat-smart"]);
  const fast = views[0]!;
  assert.equal(fast.version, 2);
  assert.equal(fast.versionCount, 2);
  assert.deepEqual(fast.targets.map((t) => t.model), ["first", "second"]);
});

test("withPrioritiesFromOrder numbers targets by their position", () => {
  const out = withPrioritiesFromOrder([
    { provider: "groq" as const, model: "a", timeoutMs: 1000, maxTokensCap: 1 },
    { provider: "gemini" as const, model: "b", timeoutMs: 1000, maxTokensCap: 1 },
  ]);
  assert.deepEqual(out.map((t) => [t.model, t.priority]), [["a", 0], ["b", 1]]);
});
