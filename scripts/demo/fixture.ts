import { setTimeout as delay } from "node:timers/promises";
import { createAssistantMessageEventStream, type AssistantMessage, type ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const clock = Date.UTC(2026, 0, 9, 10, 30);
const steps: Omit<ToolCall, "type" | "id">[] = [
  { name: "read", arguments: { path: "slug.mjs" } },
  {
    name: "edit", arguments: {
      path: "slug.mjs",
      edits: [{ oldText: '.replaceAll(" ", "-")', newText: '.replace(/\\s+/g, "-")' }],
    },
  },
  { name: "bash", arguments: { command: "node slug.test.mjs", timeout: 5 } },
];

export default function (pi: ExtensionAPI) {
  let turn = 0;
  pi.on("message_start", ({ message }) => {
    if (message.role === "user") message.timestamp = clock;
  });
  pi.on("tool_call", (event) => {
    const step = steps[turn - 1];
    const input = event.input as Record<string, unknown>;
    if (!step || event.toolName !== step.name || Object.entries(input).length !== Object.keys(step.arguments).length
      || Object.entries(step.arguments).some(([key, value]) => JSON.stringify(input[key]) !== JSON.stringify(value))) {
      return { block: true, reason: "Only the scripted demo tools are allowed", terminate: true };
    }
  });

  // A local event stream, not an HTTP mock. Pi still owns the session, tools and UI.
  pi.registerProvider("offline", {
    api: "pi-ui-demo", baseUrl: "http://127.0.0.1:1", apiKey: "unused-demo-placeholder",
    models: ["spruce-1", "cedar-1", "birch-1"].map(id => ({
      id, name: id, reasoning: true, input: ["text"], contextWindow: 32000, maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    })),
    streamSimple(model, ctx, opts) {
      const index = turn++;
      const stream = createAssistantMessageEventStream();
      const pause = (ms: number) => delay(ms, undefined, { signal: opts?.signal });
      const message: AssistantMessage = {
        role: "assistant", api: model.api, provider: model.provider, model: model.id,
        content: [], timestamp: clock + [1000, 4000, 6000, 8000][index], stopReason: "stop",
        usage: { input: 420, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 420,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      void (async () => {
        try {
          const results = ctx.messages.filter(msg => msg.role === "toolResult");
          if (index > steps.length || results.length !== index
            || results.some((result, i) => result.isError || result.toolName !== steps[i].name)) {
            throw new Error("Unexpected demo tool result");
          }
          await opts?.onPayload?.({}, model);
          await pause(index === 0 ? 330 : 100);
          await opts?.onResponse?.({ status: 200, headers: {} }, model);
          await pause(index === 0 ? 430 : 500);
          stream.push({ type: "start", partial: message });

          if (index === 0) {
            const block = { type: "thinking" as const, thinking: "" };
            message.content.push(block);
            stream.push({ type: "thinking_start", contentIndex: 0, partial: message });
            for (const delta of ["Check how slug()", " handles repeated spaces."]) {
              block.thinking += delta;
              stream.push({ type: "thinking_delta", contentIndex: 0, delta, partial: message });
              await pause(680);
            }
            stream.push({ type: "thinking_end", contentIndex: 0, content: block.thinking, partial: message });
          }

          if (index < steps.length) {
            const contentIndex = message.content.length;
            const toolCall = { type: "toolCall" as const, id: `demo-${index}`, ...steps[index] };
            message.content.push(toolCall);
            stream.push({ type: "toolcall_start", contentIndex, partial: message });
            stream.push({ type: "toolcall_delta", contentIndex, delta: JSON.stringify(toolCall.arguments), partial: message });
            await pause(440);
            stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: message });
            message.stopReason = "toolUse";
          } else {
            const block = { type: "text" as const, text: "" };
            message.content.push(block);
            stream.push({ type: "text_start", contentIndex: 0, partial: message });
            for (const delta of ["### Fixed `slug()`", "\n\n- Whitespace", " becomes one dash.", " **3 tests", " passed.**"]) {
              block.text += delta;
              stream.push({ type: "text_delta", contentIndex: 0, delta, partial: message });
              await pause(370);
            }
            stream.push({ type: "text_end", contentIndex: 0, content: block.text, partial: message });
          }
          message.usage.output = index === 3 ? 62 : 36 + index * 12;
          message.usage.totalTokens += message.usage.output;
          stream.push({ type: "done", reason: index < steps.length ? "toolUse" : "stop", message });
        } catch (error) {
          const reason = opts?.signal?.aborted ? "aborted" : "error";
          Object.assign(message, { stopReason: reason, errorMessage: String(error) });
          stream.push({ type: "error", reason, error: message });
        } finally {
          stream.end();
        }
      })();
      return stream;
    },
  });
}
