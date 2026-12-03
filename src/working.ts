import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { formatTokens } from "./footer.ts";

const SHOW_TIMER_AFTER_MS = 3_000;
const CJK_CHARS = /[\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/g;
type WorkingPhase = "Connecting" | "Waiting for model" | "Reasoning" | "Responding"
  | "Preparing tool" | "Running tools" | "Finishing";

export interface WorkingStatus {
  phase: WorkingPhase;
  tone: "success" | "warning" | "error";
  tokens?: string;
  elapsed?: string;
}

export interface WorkingIndicator {
  readonly status: WorkingStatus | undefined;
}

function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

/** Track task stats and let Pi own the spinner's animation and lifetime. */
export function registerWorkingIndicator(pi: ExtensionAPI): WorkingIndicator {
  let activeCtx: ExtensionContext | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let startedAt: number | undefined;
  let lastTokenAt = 0;
  let phase: WorkingPhase = "Connecting";
  let status: WorkingStatus | undefined;
  let completedTokens = 0;
  let messageTokens = 0;
  let reportedOutput = 0;

  function resetRun(): void {
    clearInterval(timer);
    timer = undefined;
    startedAt = undefined;
    completedTokens = 0;
    messageTokens = 0;
    reportedOutput = 0;
    lastTokenAt = 0;
    phase = "Connecting";
    status = undefined;
  }

  function dispose(): void {
    resetRun();
    activeCtx = undefined;
  }

  function withUI(update: (ui: ExtensionContext["ui"]) => void): void {
    try {
      if (activeCtx?.hasUI) update(activeCtx.ui);
    } catch {
      // Session replacement/reload invalidates captured contexts. Stop all callbacks.
      dispose();
    }
  }

  function refresh(): void {
    if (startedAt === undefined) return;
    const now = Date.now();
    const elapsedMs = now - startedAt;
    const idleMs = now - lastTokenAt;
    const output = Math.ceil(completedTokens + messageTokens);
    const tokens = output > 0 ? formatTokens(output) : undefined;
    const elapsed = elapsedMs >= SHOW_TIMER_AFTER_MS || tokens ? formatDuration(elapsedMs) : undefined;
    const tone = idleMs < 10_000 ? "success" : idleMs < 30_000 ? "warning" : "error";
    if (status?.phase === phase && status.tone === tone && status.tokens === tokens && status.elapsed === elapsed) return;
    status = { phase, tone, tokens, elapsed };
    // Pi requests a redraw when its loader message changes. It also displays this
    // label if another extension replaces the boxed editor while the run is active.
    withUI((ui) => ui.setWorkingMessage(phase));
  }

  function setPhase(next: WorkingPhase): void {
    if (startedAt === undefined || phase === next) return;
    phase = next;
    refresh();
  }

  function recordUsage(message: AssistantMessage, final = false): void {
    const output = message.usage?.output;
    if (!Number.isFinite(output) || output <= 0) return;
    if (final) {
      // A successful response's usage includes hidden reasoning and corrects estimates both ways.
      messageTokens = output;
      reportedOutput = output;
    } else if (output > reportedOutput) {
      // Repeated placeholders (e.g. Anthropic's initial output=1) must not erase deltas.
      messageTokens = message.stopReason === "error" || message.stopReason === "aborted"
        ? Math.max(messageTokens, output)
        : output;
      reportedOutput = output;
    }
  }

  pi.on("session_start", async (_event, ctx) => {
    dispose();
    if (!ctx.hasUI || ("mode" in ctx && ctx.mode !== "tui")) return;
    activeCtx = ctx;
  });

  pi.on("agent_start", () => {
    if (!activeCtx) return;
    resetRun();
    startedAt = Date.now();
    lastTokenAt = startedAt;
    refresh();
    // refresh may have discovered a stale context.
    if (startedAt === undefined) return;
    timer = setInterval(refresh, 100);
    timer.unref?.();
  });

  pi.on("turn_start", () => setPhase("Connecting"));
  pi.on("before_provider_request", () => { setPhase("Connecting"); });

  pi.on("after_provider_response", (event) => {
    if (phase === "Connecting" && event.status >= 200 && event.status < 300) setPhase("Waiting for model");
  });

  pi.on("message_start", (event) => {
    if (startedAt === undefined || event.message.role !== "assistant") return;
    messageTokens = 0;
    reportedOutput = 0;
    recordUsage(event.message);
    // Some providers do not expose HTTP response events.
    if (phase === "Connecting" && event.message.stopReason !== "error" && event.message.stopReason !== "aborted") {
      phase = "Waiting for model";
    }
    refresh();
  });

  pi.on("message_update", (event) => {
    if (startedAt === undefined || event.message.role !== "assistant") return;
    lastTokenAt = Date.now();
    const stream = event.assistantMessageEvent;
    switch (stream.type) {
      case "thinking_start": case "thinking_delta": phase = "Reasoning"; break;
      case "text_start": case "text_delta": phase = "Responding"; break;
      case "toolcall_start": case "toolcall_delta": phase = "Preparing tool"; break;
    }
    if (stream.type === "text_delta" || stream.type === "thinking_delta" || stream.type === "toolcall_delta") {
      const cjk = stream.delta.match(CJK_CHARS)?.length ?? 0;
      // Keep fractions until display so single-character chunks do not each count as a token.
      messageTokens += cjk + (stream.delta.length - cjk) / 4;
    }
    recordUsage(event.message, stream.type === "done");
    refresh();
  });

  pi.on("message_end", (event) => {
    if (startedAt === undefined || event.message.role !== "assistant") return;
    const failed = event.message.stopReason === "error" || event.message.stopReason === "aborted";
    recordUsage(event.message, !failed);
    completedTokens += messageTokens;
    messageTokens = 0;
    reportedOutput = 0;
    phase = event.message.stopReason === "toolUse" ? "Preparing tool" : "Finishing";
    refresh();
  });

  pi.on("tool_execution_start", () => setPhase("Running tools"));

  pi.on("agent_end", () => {
    resetRun();
    withUI((ui) => ui.setWorkingMessage());
  });

  pi.on("session_shutdown", () => {
    withUI((ui) => ui.setWorkingMessage());
    dispose();
  });

  return { get status() { return status; } };
}
