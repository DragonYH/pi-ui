import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Text, visibleWidth } from "@earendil-works/pi-tui";
import { installNewSessionCard, renderNewSessionCard } from "../src/new-session.ts";

function theme(accent: number) {
  const colors: Record<string, number> = { accent, borderAccent: accent, success: 32, muted: 90, dim: 90, text: 37 };
  return {
    fg: (color: string, text: string) => `\x1b[${colors[color]}m${text}\x1b[39m`,
    bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
  } as Theme;
}

const notice = "✓ New session started";

test("the new conversation card reserves the scrollbar column and reflows its shortcut chips", () => {
  for (const width of [0, 1, 2, 12, 23, 24, 25, 32, 40, 52, 57, 80, 160]) {
    const lines = renderNewSessionCard(width, theme(35));
    assert(lines.every(line => visibleWidth(line) <= Math.min(56, Math.max(0, width - 1))), `overflow at width ${width}`);
    if (width < 25) {
      assert.equal(lines.length, width > 1 ? 1 : 0);
      continue;
    }
    const plain = lines.map(stripVTControlCharacters);
    assert.match(plain[0], /^╭─ ◈ pi-ui ─+╮$/);
    assert(plain[1].includes("New conversation"));
    assert.match(plain.at(-1)!, /^╰─+ ● Ready ─╯$/);
    assert(lines.every(line => visibleWidth(line) === Math.min(56, width - 1)));
    const hints = plain.filter(line => line.includes("["));
    assert.equal(hints.length, width >= 52 ? 1 : width >= 32 ? 2 : 3);
    for (const hint of ["[/] commands", "[!] shell", "[/hotkeys] keys"]) assert(hints.some(line => line.includes(hint)));
  }
});

test("only a fresh native success notice from an owning TUI runner is styled", async () => {
  let renders = 0;
  const prototype = {
    async handleClearCommand(this: { chatContainer: { children: Text[] } }, text: string | undefined) {
      if (text) this.chatContainer.children.push(new Text(text, 1, 1));
      return "native result";
    },
  };
  const owner = () => {};
  const extension = { messageRenderers: new Map([["fixture", owner]]) };
  function host(ownsRenderer: boolean) {
    return Object.assign(Object.create(prototype) as typeof prototype, {
      session: { extensionRunner: { extensions: ownsRenderer ? [extension] : [] } },
      chatContainer: { children: [] as Text[] },
      ui: { requestRender() { renders++; } },
    });
  }
  let start!: (event: unknown, ctx: ExtensionContext) => void;
  const pi = { on(_event: string, listener: typeof start) { start = listener; } } as ExtensionAPI;
  const active = host(true);
  const renderLast = (value = active) => value.chatContainer.children.at(-1)?.render(80).join("\n") ?? "";
  installNewSessionCard(pi, prototype, owner);
  const wrapped = prototype.handleClearCommand;
  installNewSessionCard(pi, prototype, owner);
  assert.equal(prototype.handleClearCommand, wrapped, "reload does not stack wrappers");

  let currentTheme = theme(35);
  const ui = { get theme() { return currentTheme; } };
  start({}, { hasUI: true, mode: "rpc", ui } as ExtensionContext);
  assert.equal(await active.handleClearCommand(notice), "native result");
  assert(renderLast().includes(notice));
  start({}, { hasUI: true, mode: "tui", ui } as ExtensionContext);
  await active.handleClearCommand(undefined);
  assert(renderLast().includes(notice), "a cancelled transition does not restyle the previous row");
  await active.handleClearCommand("Failed to create session");
  assert(renderLast().includes("Failed to create session"));
  const foreign = host(false);
  await foreign.handleClearCommand(notice);
  assert(renderLast(foreign).includes(notice));
  await active.handleClearCommand(notice);
  assert(renderLast().includes("\x1b[35m╭"));
  assert(!renderLast().includes(notice));
  currentTheme = theme(36);
  assert(renderLast().includes("\x1b[36m╭"), "the existing card follows live theme changes");
  assert.equal(renders, 1);
});
