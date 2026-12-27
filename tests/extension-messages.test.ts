import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  createExtensionRuntime, CustomMessageComponent, ExtensionRunner, getMarkdownTheme, initTheme, InteractiveMode,
  type CustomEntry, type EntryRenderer, type Extension, type ExtensionAPI, type ExtensionContext,
  type ExtensionHandler, type ExtensionUIContext, type MessageRenderer, type SessionStartEvent, type Theme,
} from "@earendil-works/pi-coding-agent";
import { Box, Container, MouseRegion, Text, stripTerminalSequences, truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { installMessageCards } from "../src/message-cards.ts";

initTheme("dark");
const prototype = InteractiveMode.prototype;
const timestamp = new Date(2026, 7, 4, 12, 34, 56).getTime();
const width = 80;
const message = (customType: string, content = "Default Markdown", display = true): Parameters<MessageRenderer>[0] => ({
  role: "custom", customType, content, display, timestamp,
});
const entry = (customType: string): CustomEntry => ({
  type: "custom", customType, id: "fixture-entry", parentId: null, timestamp: new Date(timestamp + 1000).toISOString(),
});

// The pi-subagents pattern: a full-row themed Box around a clickable, rebuilding child.
function notice(label: string, expanded: boolean, theme: Theme): Component {
  const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
  function rebuild() {
    box.clear();
    const title = theme.bg("selectedBg", label) + " status";
    box.addChild(new MouseRegion(new Text(expanded ? `${title}\nExpanded detail` : title, 0, 0), (event) => {
      if (event.type !== "click" || event.button !== "left") return;
      expanded = !expanded;
      rebuild();
      return { handled: true };
    }));
  }
  rebuild();
  return box;
}

interface Host {
  chatContainer: Container;
  streamingComponent?: Component;
  addMessageToChat(value: ReturnType<typeof message>): void;
  addCustomEntryToChat(entry: CustomEntry): void;
  handleEvent(event: { type: "message_start"; message: AssistantMessage }): Promise<void>;
  createExtensionUIContext(): ExtensionUIContext;
}

function fixture(owned = true) {
  const messageRenderers = new Map<string, MessageRenderer>([
    ["notice", (_message, { expanded }, theme) => notice("[agent]", expanded, theme)],
    ["empty", () => undefined],
  ]);
  const entryRenderers = new Map<string, EntryRenderer>([
    ["notice", (_entry, { expanded }, theme) => notice("[entry]", expanded, theme)],
    ["empty", () => undefined],
  ]);
  const plugin: Pick<Extension, "path" | "handlers" | "messageRenderers" | "entryRenderers"> = {
    path: "fixture-plugin", handlers: new Map(), messageRenderers, entryRenderers,
  };
  const owner: MessageRenderer = () => new Text("owner");
  const handlers: Extension["handlers"] = new Map();
  const extensions = [plugin];
  if (owned) {
    const api = {
      on(_event: "session_start", handler: ExtensionHandler<SessionStartEvent>) {
        handlers.set("session_start", [async (event, ctx) => handler(event as SessionStartEvent, ctx as ExtensionContext)]);
      },
    } as unknown as ExtensionAPI;
    installMessageCards(api, prototype, owner);
    extensions.push({ path: "pi-ui", handlers, messageRenderers: new Map([["assistant", owner]]) });
  }
  // Use Pi's real runner, native transcript methods and UI theme; only host state is stubbed.
  const runner = Reflect.construct(ExtensionRunner, [extensions, createExtensionRuntime(), "/work", {}, {}]) as ExtensionRunner;
  const host = Object.setPrototypeOf({
    session: { extensionRunner: runner }, chatContainer: new Container(), outputPad: 3,
    isInitialized: true, toolOutputExpanded: false, hideThinkingBlock: false,
    getMarkdownThemeWithSettings: getMarkdownTheme, getMarkdownTransformers: () => [],
    ui: { requestRender() {} }, footer: { invalidate() {} }, programStatus: { handleEvent() {} },
  }, prototype) as Host;
  runner.setUIContext(host.createExtensionUIContext(), "tui");
  return { host, messageRenderers, entryRenderers, theme: runner.getUIContext().theme, start: (reason: SessionStartEvent["reason"] = "startup") => runner.emit({ type: "session_start", reason }) };
}

function assertExtensionCard(component: Component, theme: Theme, columns: number, time: string, maxWidth = columns - 1) {
  const raw = component.render(columns);
  const rows = raw.map(stripTerminalSequences).filter((row) => row.trim());
  const cardWidth = visibleWidth(rows[0] ?? "");
  assert.match(rows[0] ?? "", /^╭─ Extension ─+╮$/);
  assert.match(rows.at(-1)!, new RegExp(`^╰─ ${time} ─+╯$`));
  assert(cardWidth <= maxWidth, "card fits the width cap");
  assert(rows.slice(1, -1).every((row) => /^│.*│$/.test(row) && !/[╭╮╰╯]/.test(row)), "one frame, no nested corners");
  assert(rows.every((row) => visibleWidth(row) === cardWidth), "flush-left, aligned edges");
  assert(raw.some((row) => row.includes(`${theme.getFgAnsi("borderAccent")}╭`)), "Extension frames use borderAccent");
  assert(!raw.join("\n").includes(theme.getBgAnsi("customMessageBg")), "no full-row customMessageBg");
  return rows.join("\n");
}

test("native addMessageToChat frames both custom-message fallbacks and retains Markdown", async () => {
  const { host, theme, start } = fixture();
  const content = "**Saved notice**\n\n中文 🧪\n\n" + "word ".repeat(40);
  // /reload rebuilds history before the new runner emits session_start.
  host.addMessageToChat(message("no-renderer", content));
  await start("reload");
  host.addMessageToChat(message("empty", content));
  for (const [i, type] of ["no-renderer", "empty"].entries()) {
    const component = host.chatContainer.children[i];
    assert(component instanceof CustomMessageComponent);
    for (const columns of [40, width]) {
      const rows = assertExtensionCard(component, theme, columns, "12:34:56", Math.floor((columns - 1) * 2 / 3));
      assert(rows.includes(`[${type}]`));
      assert(rows.includes("Saved notice") && rows.includes("中文 🧪"), rows);
      assert(!rows.includes("**"));
      assert.equal(rows.match(/\bword\b/g)?.length, 40, "wrap Markdown without dropping words");
    }
  }
});

test("a single-line pi-subagents renderer keeps unanswered visible at 56 columns", async () => {
  const { host, messageRenderers, theme, start } = fixture();
  const title = "[subagent] completion results unanswered (ctrl+o to expand)";
  messageRenderers.set("subagent", () => ({
    render: (columns) => [truncateToWidth(title, columns)],
    invalidate() {},
  }));
  await start();
  host.addMessageToChat(message("subagent"));
  const rows = assertExtensionCard(host.chatContainer.children[0], theme, 56, "12:34:56");
  assert.match(rows, /^│ .*\[subagent\] completion results unanswered.* │$/m);
  assert.equal(rows.split("\n").length, 3, "the renderer stays on one content row");
});

test("an explicit black Box loses only its outer background", async () => {
  const { host, messageRenderers, theme, start } = fixture();
  const black = "\x1b[40m";
  const content = `before ${theme.bg("selectedBg", "selected")} after`;
  messageRenderers.set("black-box", () => {
    const box = new Box(1, 1, (line) => `${black}${line}\x1b[49m`);
    box.addChild(new Text(content, 0, 0));
    return box;
  });
  await start();
  host.addMessageToChat(message("black-box"));
  const component = host.chatContainer.children[0];
  assert.match(assertExtensionCard(component, theme, width, "12:34:56"), /before selected after/);
  const raw = component.render(width).join("\n");
  assert(!raw.includes(black), "remove the explicit outer black background");
  assert(raw.includes(content), "retain the selectedBg highlight and its reset");
});

test("a renderer without an outer Box keeps both inline backgrounds and the final reset", async () => {
  const { host, messageRenderers, theme, start } = fixture();
  const content = theme.bg("customMessageBg", "tag") + " text " + theme.bg("selectedBg", "code");
  messageRenderers.set("inline-backgrounds", () => new Text(content, 0, 0));
  await start();
  host.addMessageToChat(message("inline-backgrounds"));
  const raw = host.chatContainer.children[0].render(width).join("\n");
  assert(raw.includes(content), "preserve both highlighted runs with their closing resets");
});

test("native custom messages and entries keep plugin highlights and MouseRegion behavior through rebuilds", async () => {
  for (const isEntry of [false, true]) {
    const { host, theme, start } = fixture();
    await start();
    if (isEntry) host.addCustomEntryToChat(entry("notice"));
    else host.addMessageToChat(message("notice"));
    const label = isEntry ? "[entry]" : "[agent]";
    const time = isEntry ? "12:34:57" : "12:34:56";
    const component = host.chatContainer.children[0];
    assert(component && "setExpanded" in component && typeof component.setExpanded === "function");
    assert("setOutputPad" in component && typeof component.setOutputPad === "function");
    const check = (expanded: boolean) => {
      const rows = assertExtensionCard(component, theme, width, time);
      assert.equal(rows.includes("Expanded detail"), expanded);
      assert(!rows.includes("Default Markdown"));
      assert(component.render(width).some((row) => row.includes(theme.bg("selectedBg", label))), "keep the plugin's inline highlight");
    };
    check(false);
    const click = () => {
      const screen = host.chatContainer.render(width).map(stripTerminalSequences);
      const y = screen.findIndex((row) => row.includes(label));
      assert(y >= 0);
      const x = screen[y].indexOf(label);
      assert(host.chatContainer.handleMouse({
        type: "click", button: "left", x, y, screenX: x, screenY: y, width, height: screen.length,
        shift: false, alt: false, ctrl: false,
      })?.handled);
    };
    click();
    check(true);
    click();
    check(false);
    component.setExpanded(true);
    check(true);
    component.setOutputPad(5);
    check(true);
    host.chatContainer.invalidate();
    check(true);
    click();
    check(false);
  }
});

test("native addCustomEntryToChat decorates the entry inserted before the streaming reply", async () => {
  const { host, theme, start } = fixture();
  await start();
  await host.handleEvent({ type: "message_start", message: {
    role: "assistant", content: [{ type: "text", text: "Streaming reply" }], timestamp,
    api: "openai-completions", provider: "openai", model: "fixture", stopReason: "stop",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  } });
  const streaming = host.streamingComponent;
  assert(streaming);
  host.addCustomEntryToChat(entry("notice"));
  assert.equal(host.chatContainer.children.length, 2);
  assert.equal(host.chatContainer.children[1], streaming);
  assert.match(assertExtensionCard(host.chatContainer.children[0], theme, width, "12:34:57"), /\[entry\] status/);
  assert.match(streaming.render(width).map(stripTerminalSequences).join("\n"), /╭─ Assistant ─+╮/);
});

test("an existing extension frame renders once on a stable frame and adapts when its content changes", async (t) => {
  const { host, entryRenderers, theme, start } = fixture();
  const existingFrame = ["┌─ plugin ─┐", "│ original │", "└──────────┘"];
  const framed = new Text(existingFrame.join("\n"), 0, 0);
  const render = t.mock.method(framed, "render");
  entryRenderers.set("framed", () => framed);
  await start();
  host.addCustomEntryToChat(entry("framed"));
  const first = host.chatContainer.render(width);
  assert.deepEqual(first.map((row) => stripTerminalSequences(row).trimEnd()).filter(Boolean), existingFrame);
  const calls = render.mock.callCount();
  assert.deepEqual(host.chatContainer.render(width), first);
  assert.equal(render.mock.callCount() - calls, 1, "an unchanged frame only renders once on the next pass");

  framed.setText("Plain plugin text");
  assert.match(assertExtensionCard(host.chatContainer.children[0], theme, width, "12:34:57"), /Plain plugin text/);
});

test("extension hooks respect hidden, missing content and unowned sessions", async () => {
  const { host, start } = fixture();
  await start();
  host.addMessageToChat(message("notice", "Hidden", false));
  host.addCustomEntryToChat(entry("no-renderer"));
  host.addCustomEntryToChat(entry("empty"));
  assert.deepEqual(host.chatContainer.children, []);

  const foreign = fixture(false);
  foreign.host.addMessageToChat(message("notice"));
  foreign.host.addCustomEntryToChat(entry("notice"));
  assert.equal(foreign.host.chatContainer.children.length, 2);
  for (const component of foreign.host.chatContainer.children) {
    const rows = component.render(width).join("\n");
    assert(rows.includes(foreign.theme.getBgAnsi("customMessageBg")), "native plugins keep their background without pi-ui ownership");
    assert(!stripTerminalSequences(rows).includes("╭"));
  }
});
