import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createFooterUsageCache } from "../src/footer.ts";

function appendResponse(manager: SessionManager, input: number) {
  return manager.appendMessage({
    role: "assistant", content: [{ type: "text", text: "Fixture response" }],
    api: "openai-completions", provider: "fixture", model: "fixture", timestamp: 1, stopReason: "stop",
    usage: { input, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: input + 5,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 } },
  });
}

test("footer redraws do not rescan a long unchanged conversation", (t) => {
  const manager = SessionManager.inMemory();
  for (let index = 0; index < 5_000; index++) appendResponse(manager, 10);
  const getBranch = t.mock.method(manager, "getBranch");
  const getContextUsage = t.mock.fn(() => ({ tokens: 44, contextWindow: 100, percent: 44 }));
  const ctx = { sessionManager: manager, model: undefined, getContextUsage };
  const cache = createFooterUsageCache();
  const initial = cache.read(ctx);
  assert.equal(initial.totals.input, 50_000);
  assert.equal(initial.totals.output, 25_000);
  assert.equal(initial.totals.cost.toFixed(2), "50.00");
  assert.equal(initial.context, "44%");
  for (let keystroke = 0; keystroke < 200; keystroke++) assert.equal(cache.read(ctx), initial);
  assert.equal(getBranch.mock.callCount(), 1);
  assert.equal(getContextUsage.mock.callCount(), 1);
});

test("footer usage refreshes on new entries, moving between branches, model changes and invalidation", () => {
  const manager = SessionManager.inMemory();
  const rootId = appendResponse(manager, 10);
  const model = { id: "fixture", contextWindow: 100 } as NonNullable<ExtensionContext["model"]>;
  let tokens: number | null = 40;
  const ctx = {
    sessionManager: manager, model,
    getContextUsage: () => ({ tokens, contextWindow: ctx.model.contextWindow,
      percent: tokens === null ? null : 100 * tokens / ctx.model.contextWindow }),
  };
  const cache = createFooterUsageCache();
  assert.deepEqual(cache.read(ctx), { totals: { input: 10, output: 5, cost: 0.01 }, context: "40%" });

  const tip = appendResponse(manager, 30);
  tokens = 80;
  assert.deepEqual(cache.read(ctx), { totals: { input: 40, output: 10, cost: 0.02 }, context: "80%" });
  manager.branch(rootId);
  tokens = 40;
  assert.equal(cache.read(ctx).totals.input, 10);
  appendResponse(manager, 100);
  assert.equal(cache.read(ctx).totals.input, 110);
  manager.branch(tip);
  assert.equal(cache.read(ctx).totals.input, 40);

  ctx.model = { ...model, contextWindow: 200 };
  assert.equal(cache.read(ctx).context, "20%");
  ctx.model.contextWindow = 400;
  assert.equal(cache.read(ctx).context, "10%");
  manager.appendCompaction("Fixture summary", rootId, 40);
  tokens = null;
  assert.equal(cache.read(ctx).context, "-");
  assert.equal(cache.read(ctx).totals.input, 40, "compaction does not change billed totals");
  tokens = 8;
  cache.invalidate();
  assert.equal(cache.read(ctx).context, "2.0%");

  ctx.sessionManager = SessionManager.inMemory();
  assert.deepEqual(cache.read(ctx).totals, { input: 0, output: 0, cost: 0 });
});
