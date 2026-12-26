import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { getMarkdownTheme, initTheme, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, type Component, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { registerTeamUI, renderTeamMessage, renderTeamPanel, TEAM_MESSAGE, type TeamProjection } from "../src/integrations/pi-teams.ts";

initTheme("dark");
const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as Theme;
const timestamp = new Date(2026, 7, 4, 12, 34, 56).getTime();
const plain = (lines: readonly string[]) => lines.map(stripVTControlCharacters);
const renderOptions = { expanded: false, outputPad: 0, keyText: String, keyHint: (_key: string, description: string) => description };
function chat(senderId = "director", text = "**消息** 中文 🧪 é") {
  return {
    role: "custom" as const, customType: TEAM_MESSAGE, content: "fallback", display: true, timestamp: timestamp + 1000,
    details: { senderId, senderName: senderId === "director" ? "董事" : senderId === "system" ? "系统" : "开发", text, createdAt: timestamp },
  };
}
function projection(): TeamProjection {
  return {
    version: 1, teamId: "team-1", name: "测试团队", mode: "running", seq: 10,
    members: {
      dev: { name: "开发", leader: false, role: "实现功能", status: "working", taskId: "task-1", run: {} },
      leader: { name: "领导", leader: true, role: "协调任务", status: "idle" },
      tester: { name: "测试", leader: false, role: "回归测试", status: "waiting", wait: { reason: "等待开发提交" } },
      reviewer: { name: "审核", leader: false, role: "代码审核", status: "error", health: "请检查日志" },
      queued: { name: "文档", leader: false, role: "编写文档", status: "queued", suspended: true },
    },
    tasks: {
      "task-1": { title: "实现登录", status: "working" },
      "task-2": { title: "验证导出", status: "submitted" },
      "task-3": { title: "准备发布", status: "accepted" },
      "task-4": { title: "旧任务", status: "cancelled" },
    },
    workItems: { login: { status: "delivered" }, exports: { status: "ready" }, old: { status: "removed" } },
  };
}

test("team messages use adaptive cards with sender names, alignment and persisted times", () => {
  for (const sender of ["director", "dev", "system"]) {
    const message = chat(sender);
    const component = renderTeamMessage(message, renderOptions, theme)!;
    for (const width of [0, 1, 2, 3, 8, 20, 32, 52, 100, 160]) {
      const lines = plain(component.render(width)).filter(line => line.trim());
      assert(lines.every(line => visibleWidth(line) <= Math.max(0, width - 1)));
      if (width < 32) continue;
      const cardWidth = visibleWidth(lines[0].trimStart());
      assert(cardWidth <= Math.floor((width - 1) * 2 / 3));
      const offset = sender === "director" ? width - 1 - cardWidth : 0;
      assert(lines.every(line => line.length - line.trimStart().length === offset));
      assert(lines.every(line => visibleWidth(line) === offset + cardWidth));
      assert(lines[0].includes(message.details.senderName));
      assert(lines.at(-1)!.includes("12:34:56"));
      assert(lines.join("\n").includes("消息"));
      assert(!lines.join("\n").includes("**"), "Markdown is rendered within the card");
      assert.equal(component.render(width), component.render(width), "history frames are cached");
    }
  }
});

test("long team messages preserve wrapped text and use the current role colors", () => {
  const text = "长消息🧪".repeat(80);
  const colors: string[] = [];
  const colored = { ...theme, fg: (color: string, text: string) => { colors.push(color); return text; } } as Theme;
  for (const [sender, color] of [["director", "thinkingHigh"], ["dev", "success"], ["system", "borderAccent"]]) {
    colors.length = 0;
    const component = renderTeamMessage(chat(sender, text), renderOptions, colored)!;
    for (const width of [40, 52, 100, 160]) {
      const lines = plain(component.render(width)).filter(line => line.trim());
      const body = lines.slice(1, -1).map(line => line.trimStart().slice(2, -2).trimEnd()).join("");
      assert.equal(body, text);
    }
    assert(colors.includes(color));
  }
});

test("team text removes terminal controls and tolerates missing historical details", () => {
  const message = chat("dev", "正文\x1b[2J\x1b]0;bad title\x07\x00\x1b[31m内容");
  message.details.senderName = "开发\n\x1b[2J成员";
  const rendered = plain(renderTeamMessage(message, { ...renderOptions, expanded: true }, theme)!.render(100)).join("\n");
  assert(rendered.includes("正文内容"));
  assert(rendered.includes("开发 成员"));
  assert(!rendered.includes("bad title"));
  const historical = { ...message, details: undefined, content: [{ type: "text" as const, text: "旧版消息" }] };
  const fallback = plain(renderTeamMessage(historical, renderOptions, theme)!.render(100)).join("\n");
  assert(fallback.includes("团队"));
  assert(fallback.includes("旧版消息"));
  assert(fallback.includes("12:34:57"));
});

test("team panels show live task, delivery and member state without overflowing", () => {
  const state = projection();
  for (const width of [0, 1, 2, 5, 8, 20, 32, 52, 100, 160]) {
    const lines = plain(renderTeamPanel(state, width, theme));
    assert(lines.every(line => visibleWidth(line) <= Math.max(0, width - 1)));
    if (width >= 20) assert(lines.every(line => visibleWidth(line) === width - 1));
  }
  const lines = renderTeamPanel(state, 120, theme, 45);
  const text = lines.join("\n");
  for (const expected of ["测试团队", "运行中", "执行 1", "排队 1", "任务 1/3", "待验收 1", "交付 1/2", "实现登录", "等待开发提交", "请检查日志", "已停止", "/team 菜单"]) assert(text.includes(expected), expected);
  assert(text.indexOf("◆ 领导") < text.indexOf("· 开发"));
  assert(renderTeamPanel({ ...state, mode: "paused" }, 120, theme).join("\n").includes("已暂停"));
  const bounded = renderTeamPanel(state, 100, theme, 18);
  assert(bounded.length <= 6);
  assert(bounded.join("\n").includes("另有 3 位成员"));
  const unsafe = { ...state, name: "团队\n\x1b[2J🧪", members: { leader: { ...state.members.leader, name: "领导\n\x1b[31m", role: "控制\x1b]0;title\x07字符" } } };
  assert(!renderTeamPanel(unsafe, 100, theme).join("\n").includes("\x1b"));
  assert(renderTeamPanel({ ...state, members: {}, tasks: {}, workItems: {} }, 100, theme).join("\n").includes("0 位成员"));
});

function fixture(mode = "tui") {
  const handlers = new Map<string, ((event: unknown, ctx: ExtensionContext) => void)[]>();
  const listeners = new Set<(value: unknown) => void>();
  const renderers = new Map<string, Parameters<ExtensionAPI["registerMessageRenderer"]>[1]>();
  const widgets = new Map<string, Component>();
  const calls: string[] = [];
  const tui = { terminal: { rows: 45 } } as TUI;
  const ui = {
    theme,
    setWidget(key: string, factory: ((tui: TUI, theme: Theme) => Component) | undefined) {
      calls.push(key);
      if (factory) widgets.set(key, factory(tui, theme));
      else widgets.delete(key);
    },
  };
  const pi = {
    registerMessageRenderer: (type: string, renderer: Parameters<ExtensionAPI["registerMessageRenderer"]>[1]) => renderers.set(type, renderer),
    on: (event: string, callback: (event: unknown, ctx: ExtensionContext) => void) => handlers.set(event, [...handlers.get(event) ?? [], callback]),
    events: { on: (event: string, callback: (value: unknown) => void) => {
      assert.equal(event, "pi-teams:state"); listeners.add(callback);
      return () => listeners.delete(callback);
    } },
  } as unknown as ExtensionAPI;
  const prototype = { getMessageRenderer(this: { extensions: { messageRenderers: typeof renderers }[] }, type: string) { return this.extensions.map(extension => extension.messageRenderers.get(type)).find(Boolean); } };
  registerTeamUI(pi, prototype);
  const ctx = { hasUI: true, mode, ui } as unknown as ExtensionContext;
  return {
    renderers, prototype, widgets, calls, listeners,
    emit: (event: string) => handlers.get(event)?.forEach(handler => handler({}, ctx)),
    state: (value: unknown) => listeners.forEach(listener => listener(value)),
  };
}

test("team renderer wins both extension orders and leaves other runners and message types alone", () => {
  const setup = fixture();
  const native = () => new Markdown("native team", 0, 0, getMarkdownTheme());
  const team = { messageRenderers: new Map([[TEAM_MESSAGE, native], ["unrelated", native]]) };
  const owner = { messageRenderers: setup.renderers };
  for (const extensions of [[team, owner], [owner, team]]) {
    const runner = Object.assign(Object.create(setup.prototype), { extensions });
    assert.equal(runner.getMessageRenderer(TEAM_MESSAGE), setup.renderers.get(TEAM_MESSAGE));
    assert.equal(runner.getMessageRenderer("unrelated"), native);
  }
  const foreign = Object.assign(Object.create(setup.prototype), { extensions: [team] });
  assert.equal(foreign.getMessageRenderer(TEAM_MESSAGE), native);
});

test("state events replace the original widget, reject stale updates and release subscriptions", () => {
  const setup = fixture();
  setup.state(projection());
  assert.equal(setup.widgets.size, 0);
  setup.emit("session_start");
  assert.equal(setup.listeners.size, 1);
  setup.widgets.set("pi-teams", new Container());
  setup.state(projection());
  assert.equal(setup.widgets.size, 1);
  const component = setup.widgets.get("pi-teams")!;
  const before = component.render(100);
  assert(before.join("\n").includes("实现登录"));
  assert.equal(component.render(100), before);
  setup.state({ ...projection(), seq: 9, name: "过期团队" });
  setup.state({ ...projection(), version: 2 });
  setup.state({ ...projection(), members: { broken: null } });
  setup.state(null);
  assert.equal(setup.calls.length, 1);
  setup.state({ ...projection(), seq: 11, name: "新名称", mode: "paused" });
  assert(setup.widgets.get("pi-teams")!.render(100).join("\n").includes("新名称"));
  setup.state({ ...projection(), teamId: "team-2", seq: 1, name: "另一团队" });
  assert(setup.widgets.get("pi-teams")!.render(100).join("\n").includes("另一团队"));
  setup.emit("session_shutdown");
  assert.equal(setup.listeners.size, 0);
  assert.equal(setup.widgets.size, 0);
  assert.deepEqual(component.render(100), [], "old widgets can repaint after session disposal");
  setup.emit("session_start"); setup.emit("session_start");
  assert.equal(setup.listeners.size, 1, "session changes cannot accumulate subscriptions");
  setup.emit("session_shutdown");
  const rpc = fixture("rpc");
  rpc.emit("session_start"); rpc.state(projection()); rpc.emit("session_shutdown");
  assert.equal(rpc.listeners.size, 0);
  assert.equal(rpc.calls.length, 0);
});
