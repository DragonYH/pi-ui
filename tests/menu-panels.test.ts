import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { ExtensionInputComponent, ExtensionSelectorComponent, initTheme, type ExtensionAPI, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, CURSOR_MARKER, Text, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { decorateMenu, installMenuPanels } from "../src/menu-panels.ts";

initTheme("dark");
const theme = { fg: (_color: string, text: string) => text } as Theme;
const plain = (rows: readonly string[]) => rows.map(stripVTControlCharacters);

function checkFrame(component: Component, width: number): string[] {
  const rows = plain(component.render(width));
  assert.match(rows[0], /^╭─+╮$/);
  assert.match(rows.at(-1)!, /^╰─+╯$/);
  assert(rows.every(row => visibleWidth(row) === width - 1), "rails align and reserve the scrollbar column");
  assert(rows.slice(1, -1).every(row => row.startsWith("│ ") && row.endsWith(" │")));
  return rows;
}

test("native extension selectors retain navigation, results, cancellation and Unicode layout", () => {
  let selected: string | undefined;
  let cancelled = 0;
  const options = ["一级选项", "二级菜单 🧪 é", "中文说明".repeat(30)];
  const selector = new ExtensionSelectorComponent("团队操作", options, value => { selected = value; }, () => { cancelled++; });
  decorateMenu(selector, () => theme);
  for (const width of [24, 40, 52, 80, 100, 160]) {
    const rows = checkFrame(selector, width);
    assert(rows.join("\n").includes("团队操作"));
    assert.equal(rows.filter(row => row.startsWith("╭")).length, 1);
  }
  selector.handleInput("\x1b[B");
  selector.handleInput("\r");
  assert.equal(selected, options[1]);
  selector.handleInput("\x1b");
  assert.equal(cancelled, 1);
  decorateMenu(selector, () => theme);
  checkFrame(selector, 80);
  for (const width of [0, 1, 2, 3, 5, 6, 7, 8]) assert(selector.render(width).every(row => visibleWidth(row) <= width));
  selector.dispose();
});

test("native text input keeps its focus and IME marker inside the frame after resize", () => {
  let submitted: string | undefined;
  const input = new ExtensionInputComponent("输入名称", "名称", value => { submitted = value; }, () => {});
  decorateMenu(input, () => theme);
  input.focused = true;
  input.handleInput("中文名称");
  for (const width of [24, 52, 100]) {
    checkFrame(input, width);
    const rows = input.render(width);
    const cursor = rows.findIndex(row => row.includes(CURSOR_MARKER));
    assert(cursor > 0 && cursor < rows.length - 1);
    assert(visibleWidth(rows[cursor].split(CURSOR_MARKER)[0]) >= 2);
  }
  input.handleInput("\r");
  assert.equal(submitted, "中文名称");
  input.dispose();
});

test("menu frames map pointer coordinates back to the original content rows", () => {
  let clicked: unknown;
  const component = {
    render: (width: number) => ["─".repeat(width), "", "选项", "", "─".repeat(width)],
    invalidate() {},
    handleMouse: (event: unknown) => { clicked = event; return { handled: true }; },
  };
  decorateMenu(component, () => theme);
  checkFrame(component, 80);
  const event = { x: 4, y: 2, width: 80, height: 5, screenX: 4, screenY: 18, type: "press", button: "left", shift: false, alt: false, ctrl: false } as const;
  const mouse = component as Component;
  assert.deepEqual(mouse.handleMouse!(event), { handled: true });
  assert.deepEqual(clicked, { ...event, x: 2, y: 2, width: 75, height: 5 });
  clicked = undefined;
  for (const [x, y] of [[0, 2], [79, 2], [3, 0], [3, 4]]) assert.equal(mouse.handleMouse!({ ...event, x, y }), undefined);
  assert.equal(clicked, undefined);
});

test("unbordered custom screens, mutable rows and live themes survive framing", () => {
  let color = "red";
  let currentTheme = { fg: (_color: string, text: string) => `${color}:${text}` } as Theme;
  const rows = ["first"];
  const component = { render: (_width: number) => rows, invalidate() {} };
  decorateMenu(component, () => currentTheme);
  const first = component.render(80);
  assert.equal(component.render(80), first);
  rows[0] = "second";
  assert(component.render(80).join("\n").includes("second"));
  color = "blue";
  component.invalidate();
  assert(component.render(80)[0].startsWith("blue:"));
  currentTheme = theme;
  checkFrame(component, 52);
  rows.length = 0;
  assert.deepEqual(component.render(80), []);
});

test("extensions with a complete frame retain their own width and pointer coordinates", () => {
  const widths: number[] = [];
  let clicked: unknown;
  const component = {
    render(width: number) { widths.push(width); return [`╭${"─".repeat(width - 2)}╮`, "│ custom │", `╰${"─".repeat(width - 2)}╯`]; },
    invalidate() {},
    handleMouse: (event: unknown) => { clicked = event; return { handled: true }; },
  };
  decorateMenu(component, () => theme);
  assert.equal(visibleWidth(component.render(80)[0]), 80);
  assert.equal(widths.at(-1), 80);
  const event = { x: 2, y: 1, width: 80, height: 3, screenX: 2, screenY: 10, type: "press", button: "left", shift: false, alt: false, ctrl: false } as const;
  (component as Component).handleMouse!(event);
  assert.equal(clicked, event);
});

test("editor-slot hooks scope themselves to pi-ui and survive replacement bindings", async () => {
  type Start = (event: { type: string }, ctx: { hasUI: boolean; mode: string; ui: { theme: Theme } }) => void;
  const starts: Start[] = [];
  const pi = { on: (_name: string, handler: Start) => starts.push(handler) } as unknown as ExtensionAPI;
  const prototype = { setCustomEditorComponent() {} };
  const owner = () => {};
  installMenuPanels(pi, prototype, owner);
  await starts.at(-1)!({ type: "session_start" }, { hasUI: true, mode: "tui", ui: { theme } });
  const host = Object.assign(Object.create(prototype), {
    session: { extensionRunner: { extensions: [{ messageRenderers: new Map([["assistant", owner]]) }] } },
    editor: new Text("editor"), defaultEditor: new Text("default"), editorContainer: new Container(),
  });
  host.setCustomEditorComponent();
  host.editorContainer.addChild(host.editor);
  assert(!host.editor.render(80).join("\n").includes("╭"));
  const screen = new Text("menu", 0, 0);
  host.editorContainer.addChild(screen);
  checkFrame(screen, 80);
  const addChild = host.editorContainer.addChild;
  const replacement = () => {};
  installMenuPanels(pi, prototype, replacement);
  await starts.at(-1)!({ type: "session_start" }, { hasUI: true, mode: "tui", ui: { theme } });
  host.session.extensionRunner.extensions = [{ messageRenderers: new Map([["assistant", replacement]]) }];
  host.setCustomEditorComponent();
  assert.equal(host.editorContainer.addChild, addChild, "reload must not stack hooks");
  const next = new Text("new menu", 0, 0);
  host.editorContainer.addChild(next);
  checkFrame(next, 80);
  host.session.extensionRunner.extensions = [];
  const foreign = new Text("foreign", 0, 0);
  const nativeRows = foreign.render(80);
  host.editorContainer.addChild(foreign);
  assert.deepEqual(foreign.render(80), nativeRows);
});
