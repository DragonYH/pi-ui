import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { AssistantMessage, AssistantMessageEvent } from "@earendil-works/pi-ai";
import { createExtensionRuntime, ExtensionRunner, type Extension, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerWorkingIndicator } from "../src/working.ts";

function assistant(output = 0, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
  return {
    role: "assistant", content: [], api: "anthropic-messages", provider: "anthropic", model: "fixture",
    timestamp: Date.now(), stopReason,
    usage: { input: 100, output, cacheRead: 200, cacheWrite: 0, totalTokens: 300 + output,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}

async function fixture(t: TestContext, hasUI = true, mode = "tui") {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1_000 });
  const handlers: Extension["handlers"] = new Map();
  const working = registerWorkingIndicator({ on(name, handler) {
    handlers.set(name, [async (...args: unknown[]) => Reflect.apply(handler, undefined, args)]);
  } } as ExtensionAPI);
  const messages: (string | undefined)[] = [];
  let stale = false;
  let probes = 0;
  const ctx = {
    get hasUI() { probes++; if (stale) throw new Error("stale context"); return hasUI; },
    mode,
    ui: {
      setWorkingMessage(message?: string) { messages.push(message); },
    },
  } as unknown as ExtensionContext;
  // Use Pi's actual event dispatcher so handler order and swallowed errors are covered.
  const runner = Reflect.construct(ExtensionRunner, [
    [{ path: "/work/working.ts", handlers }], createExtensionRuntime(), "/work", {}, {},
  ]) as ExtensionRunner;
  Object.defineProperty(runner, "createContext", { value: () => ctx });
  const errors: string[] = [];
  runner.onError((error) => errors.push(error.error));
  t.after(async () => {
    await runner.emit({ type: "session_shutdown", reason: "quit" });
    assert.deepEqual(errors, []);
  });
  await runner.emit({ type: "session_start", reason: "startup" });
  return {
    runner, messages, working,
    setStale() { stale = true; },
    probes: () => probes,
    async start() { await runner.emit({ type: "agent_start" }); },
    async begin(output = 0) { await runner.emit({ type: "message_start", message: assistant(output) }); },
    async delta(type: "text_delta" | "thinking_delta" | "toolcall_delta", delta: string, output = 0) {
      const message = assistant(output);
      await runner.emit({ type: "message_update", message,
        assistantMessageEvent: { type, delta, contentIndex: 0, partial: message } });
    },
    async end(output: number, reason: AssistantMessage["stopReason"] = "stop") {
      const message = assistant(output, reason);
      await runner.emitMessageEnd({ type: "message_end", message });
      return message;
    },
  };
}

test("working phases follow provider and tool events while stats span turns", async (t) => {
  const f = await fixture(t);
  await f.start();
  const status = () => f.working.status;
  assert.equal(f.messages.at(-1), "Connecting", "Pi’s fallback loader also receives the phase");
  assert.equal(status()?.elapsed, undefined);
  await f.runner.emit({ type: "after_provider_response", status: 503, headers: {} });
  assert.equal(status()?.phase, "Connecting");
  await f.runner.emit({ type: "after_provider_response", status: 200, headers: {} });
  assert.equal(status()?.phase, "Waiting for model");
  t.mock.timers.tick(3_000);
  assert.equal(status()?.elapsed, "3s");
  await f.begin();
  await f.delta("thinking_delta", "思考");
  assert.equal(status()?.phase, "Reasoning");
  for (const char of "abcd") await f.delta("text_delta", char);
  assert.equal(status()?.phase, "Responding");
  assert.equal(status()?.tokens, "3", "chunk size must not inflate estimates");
  await f.delta("toolcall_delta", "abcdefgh");
  assert.deepEqual(status(), { phase: "Preparing tool", tone: "success", tokens: "5", elapsed: "3s" });
  const message = assistant();
  await f.runner.emit({ type: "message_update", message,
    assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "abcd", partial: message } });
  assert.equal(status()?.tokens, "5", "full block ends do not recount deltas");
  assert.equal(status()?.phase, "Preparing tool", "end events do not restore older phases");
  const completed = await f.end(37, "toolUse");
  await f.runner.emit({ type: "tool_execution_start", toolCallId: "fixture", toolName: "bash", args: {} });
  assert.equal(status()?.phase, "Running tools");
  t.mock.timers.tick(2_000);
  assert.equal(status()?.elapsed, "5s");
  await f.runner.emitBoundary({
    type: "turn_end", turnIndex: 0, message: completed, toolResults: [],
    messageEntryId: "fixture-assistant-0", toolResultEntryIds: [], outcome: "completed",
  }, () => ({
    contextEntries: [], contextMessages: [completed], llmMessages: [completed], pendingMessages: [], canContinue: true,
  }));
  await f.runner.emit({ type: "turn_start", turnIndex: 1, timestamp: Date.now() });
  assert.deepEqual(status(), { phase: "Connecting", tone: "success", tokens: "37", elapsed: "5s" });
  await f.begin();
  assert.equal(status()?.phase, "Waiting for model", "non-HTTP providers fall back to assistant message start");
  await f.delta("text_delta", "abcdefgh");
  assert.equal(status()?.tokens, "39");
  await f.end(16);
  assert.deepEqual(status(), { phase: "Finishing", tone: "success", tokens: "53", elapsed: "5s" });
  await f.runner.emit({ type: "agent_end", messages: [] });
  assert.equal(status(), undefined);
  assert.equal(f.messages.at(-1), undefined);
  await f.start();
  await f.begin();
  await f.delta("text_delta", "abcdefgh");
  t.mock.timers.tick(2_100);
  assert.deepEqual(status(), { phase: "Responding", tone: "success", tokens: "2", elapsed: "2s" });
});

test("provider usage corrects estimates and includes hidden tokens without counting input/cache", async (t) => {
  const f = await fixture(t);
  await f.start();
  await f.begin(1);
  await f.delta("text_delta", "abcd", 1);
  await f.delta("text_delta", "abcd", 1);
  assert.equal(f.working.status?.tokens, "3");
  await f.delta("text_delta", "abcd", 10);
  assert.equal(f.working.status?.tokens, "10");
  await f.delta("text_delta", "abcd", 10);
  assert.equal(f.working.status?.tokens, "11", "unchanged usage must not erase estimates");
  const message = await f.end(7);
  assert.equal(f.working.status?.tokens, "7", "successful usage can revise an estimate downwards");
  assert.deepEqual(message.content, [], "display statistics do not alter messages");
  assert.equal(message.usage.output, 7);
  await f.begin();
  await f.end(99);
  assert.equal(f.working.status?.tokens, "106", "final-only usage includes hidden reasoning");
  await f.begin();
  await f.end(1_100);
  assert.equal(f.working.status?.tokens, "1.2k");
});

test("abort/error placeholders preserve streamed estimates and the next task starts fresh", async (t) => {
  const f = await fixture(t);
  for (const reason of ["error", "aborted"] as const) {
    await f.start();
    await f.begin();
    await f.delta("thinking_delta", "a".repeat(40));
    await f.end(1, reason);
    assert.equal(f.working.status?.tokens, "10");
    await f.runner.emit({ type: "agent_end", messages: [] });
    assert.equal(f.working.status, undefined);
  }
  await f.start();
  await f.begin();
  await f.delta("text_delta", "abcd");
  assert.equal(f.working.status?.tokens, "1");
});

test("stream terminal events and non-assistant messages do not double count", async (t) => {
  const f = await fixture(t);
  await f.start();
  await f.begin();
  const message = assistant(12);
  const done: AssistantMessageEvent = { type: "done", reason: "stop", message };
  await f.runner.emit({ type: "message_update", message, assistantMessageEvent: done });
  assert.equal(f.working.status?.tokens, "12");
  await f.end(12);
  await f.runner.emitMessageEnd({ type: "message_end", message: { role: "toolResult", toolCallId: "fixture",
    toolName: "bash", content: [{ type: "text", text: "a".repeat(200) }], isError: false, timestamp: Date.now() } });
  await f.begin();
  await f.end(3);
  assert.equal(f.working.status?.tokens, "15");
});

test("elapsed time advances during tool waits and adaptive colors recover with new tokens", async (t) => {
  const f = await fixture(t);
  await f.start();
  assert.equal(f.working.status?.tone, "success");
  t.mock.timers.tick(10_000);
  assert.equal(f.working.status?.tone, "warning");
  t.mock.timers.tick(20_000);
  assert.equal(f.working.status?.tone, "error");
  await f.begin();
  await f.delta("toolcall_delta", "abcd");
  assert.equal(f.working.status?.tone, "success");
  t.mock.timers.tick(32_000);
  assert.equal(f.working.status?.elapsed, "1m 2s");
  await f.runner.emit({ type: "session_shutdown", reason: "reload" });
  const writes = f.messages.length;
  t.mock.timers.tick(5_000);
  assert.equal(f.messages.length, writes, "shutdown releases all refresh callbacks");
  await f.runner.emit({ type: "session_start", reason: "reload" });
  await f.start();
  await f.begin();
  await f.delta("text_delta", "abcd");
  assert.deepEqual(f.working.status, { phase: "Responding", tone: "success", tokens: "1", elapsed: "0s" });
});

test("stale contexts stop refreshes quietly", async (t) => {
  const f = await fixture(t);
  await f.start();
  f.setStale();
  assert.doesNotThrow(() => t.mock.timers.tick(3_000));
  const probes = f.probes();
  t.mock.timers.tick(60_000);
  assert.equal(f.probes(), probes);
  await f.start();
  await f.delta("text_delta", "abcd");
  assert.equal(f.probes(), probes, "late events cannot restart a stale UI");
});

test("non-interactive sessions do not start working UI timers", async (t) => {
  const f = await fixture(t, true, "rpc");
  await f.start();
  await f.begin();
  await f.delta("text_delta", "abcd");
  t.mock.timers.tick(30_000);
  assert.deepEqual(f.messages, []);
  assert.equal(f.working.status, undefined);
});
