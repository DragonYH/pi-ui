// Exercise real pi-teams projections through the installed Pi loader, without model calls.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { setImmediate } from "node:timers";
import console from "node:console";
import process from "node:process";

process.env.FORCE_COLOR = "3";
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const teamsEntry = resolve(process.argv[2] ?? resolve(repo, "../pi-teams/dist/index.js"));
assert(existsSync(teamsEntry), "Build pi-teams first, or pass its dist/index.js path");
let dist = dirname(realpathSync(execFileSync("which", ["pi"], { encoding: "utf8" }).trim()));
while (!existsSync(resolve(dist, "core/extensions/loader.js"))) {
  const parent = dirname(dist);
  assert.notEqual(parent, dist, "Cannot locate installed Pi");
  dist = parent;
}
const hostImport = path => import(pathToFileURL(resolve(dist, path)).href);
const { loadExtensions } = await hostImport("core/extensions/loader.js");
const { InteractiveMode, ExtensionRunner, createEventBus, initTheme, getMarkdownTheme } = await hostImport("index.js");
const { Container, visibleWidth } = await import(pathToFileURL(resolve(dist, "../node_modules/@earendil-works/pi-tui/dist/index.js")).href);
const themes = await hostImport("modes/interactive/theme/theme.js");
initTheme("dark");
const { TeamView } = await import(pathToFileURL(resolve(dirname(teamsEntry), "ui.js")).href);
const uiEntry = resolve(repo, "src/index.ts");
const timestamp = new Date(2026, 7, 4, 12, 34, 56).getTime();
const tick = () => new Promise(resolve => setImmediate(resolve));
const plain = lines => lines.map(stripVTControlCharacters).filter(line => line.trim());
const messages = [
  { id: "director-chat", seq: 1, senderId: "director", senderName: "董事", text: "请检查 **登录** 与导出功能。", mentions: [], kind: "discussion", createdAt: timestamp },
  { id: "dev-chat", seq: 2, senderId: "dev", senderName: "开发", text: "已完成 **登录** 实现。\n\n```ts\nconst ready = true;\n```\n\n" + "中文🧪".repeat(30), mentions: [], kind: "result", createdAt: timestamp },
  { id: "system-chat", seq: 3, senderId: "system", senderName: "系统", text: "团队已恢复。", mentions: [], kind: "system", createdAt: timestamp },
];
const member = (name, status, extra = {}) => ({ name, role: "协作", status, ...extra });
const state = () => ({
  id: "fixture-team", name: "界面验收团队", mode: "running", seq: 3, wakes: [], messages,
  members: { leader: member("项目领导", "idle", { leader: true }), dev: member("开发", "working", { taskId: "login", run: {} }), test: member("测试", "waiting", { wait: { reason: "等待提交" } }) },
  tasks: { login: { title: "实现登录", status: "working" }, exports: { title: "验证导出", status: "accepted" } },
  workItems: { login: { status: "ready" } },
});
function host(runner) {
  const mode = Object.create(InteractiveMode.prototype);
  Object.defineProperty(mode, "session", { value: { extensionRunner: runner } });
  return Object.assign(mode, {
    isInitialized: true, chatContainer: new Container(), outputPad: 3,
    extensionWidgetsAbove: new Map(), extensionWidgetsBelow: new Map(), widgetContainerAbove: new Container(), widgetContainerBelow: new Container(),
    footerDataProvider: { setExtensionStatus() {} },
    ui: { terminal: { rows: 45 }, requestRender() {} },
    getMarkdownThemeWithSettings: () => getMarkdownTheme(),
  });
}
function context(mode, history = []) {
  return {
    hasUI: true, mode: "tui", sessionManager: { getBranch: () => history },
    ui: {
      get theme() { return themes.theme; },
      setWidget: (...args) => mode.setExtensionWidget(...args),
      setStatus() {}, notify(text) { assert.fail(text); },
    },
  };
}
async function startDisplay(loaded, ctx) {
  const owner = loaded.extensions.find(extension => extension.path === uiEntry);
  // Initialize the two display bridges only, leaving editor/welcome/model facilities unused.
  for (const handler of owner.handlers.get("session_start").slice(0, 2)) await handler({ type: "session_start", reason: "reload" }, ctx);
}
function check(mode, width) {
  const cards = mode.chatContainer.children;
  assert.equal(cards.length, 3);
  cards.forEach((component, index) => {
    const lines = plain(component.render(width));
    const size = visibleWidth(lines[0].trimStart());
    const offset = index === 0 ? width - 1 - size : 0;
    assert(size <= Math.floor((width - 1) * 2 / 3));
    assert(lines.every(line => visibleWidth(line) === offset + size));
    assert(lines.every(line => line.length - line.trimStart().length === offset));
    assert(lines[0].includes(messages[index].senderName));
    assert(lines.at(-1).includes("12:34:56"));
    assert.equal(lines.filter(line => line.trimStart().startsWith("╭")).length, 1);
    if (index === 1) assert(lines.join("\n").includes("const ready"));
  });
  assert.equal(mode.extensionWidgetsAbove.size, 1);
  const lines = plain(mode.extensionWidgetsAbove.get("pi-teams").render(width));
  assert(lines.every(line => visibleWidth(line) === width - 1));
  assert(lines[0].includes("界面验收团队"));
  assert(lines.join("").replace(/[│\s]/g, "").includes("任务1/2"), lines.join("\n"));
}
const capture = [];
for (const paths of [[teamsEntry, uiEntry], [uiEntry, teamsEntry]]) {
  const bus = createEventBus();
  let loaded = await loadExtensions(paths, repo, bus);
  assert.deepEqual(loaded.errors, []);
  let runner = new ExtensionRunner(loaded.extensions, loaded.runtime, repo, {}, {});
  const mode = host(runner);
  let ctx = context(mode);
  runner.setUIContext(ctx.ui, "tui");
  await startDisplay(loaded, runner.createContext());
  const coordinator = new EventEmitter();
  coordinator.state = state();
  const api = { events: bus, sendMessage: async message => mode.addMessageToChat({ ...message, role: "custom", timestamp: timestamp + 1000 }) };
  let view = new TeamView(api, ctx, coordinator);
  await tick();
  for (const name of ["dark", "light", "catppuccin-dark"]) {
    if (name === "catppuccin-dark") themes.setThemeInstance(themes.loadThemeFromPath(resolve(repo, "themes/catppuccin-dark.json")));
    else initTheme(name);
    mode.chatContainer.invalidate(); mode.widgetContainerAbove.invalidate();
    for (const width of [32, 40, 52, 80, 100, 101, 160]) check(mode, width);
    const user = mode.chatContainer.children[0].render(100).join("\n");
    const employee = mode.chatContainer.children[1].render(100).join("\n");
    assert(user.includes(themes.theme.fg("thinkingHigh", themes.theme.bold("董事"))));
    assert(employee.includes(themes.theme.fg("success", themes.theme.bold("开发"))));
    capture.push(`${paths[0] === teamsEntry ? "teams-first" : "ui-first"} / ${name}`, ...mode.chatContainer.render(100), ...mode.widgetContainerAbove.render(100), "");
  }
  coordinator.state = { ...coordinator.state, seq: 4, mode: "paused", name: "已改名团队" };
  coordinator.emit("event");
  assert(mode.widgetContainerAbove.render(100).join("\n").includes("已改名团队"));
  assert(mode.widgetContainerAbove.render(100).join("\n").includes("已暂停"));
  coordinator.state = { ...coordinator.state, seq: 5, mode: "running", name: "界面验收团队" };
  coordinator.emit("event");
  for (let reload = 0; reload < 2; reload++) {
    await view.close();
    assert.equal(mode.extensionWidgetsAbove.size, 0, "team detach must remove its panel");
    runner.invalidate();
    for (const width of [52, 100]) assert(mode.chatContainer.render(width).join("\n").includes("12:34:56"));
    loaded = await loadExtensions(paths, repo, bus);
    assert.deepEqual(loaded.errors, []);
    runner = new ExtensionRunner(loaded.extensions, loaded.runtime, repo, {}, {});
    mode.session.extensionRunner = runner;
    mode.chatContainer.clear();
    // Native reload restores history before session_start supplies its new context.
    for (const message of messages) mode.addMessageToChat({ role: "custom", customType: "pi-teams.message", content: message.text, details: message, timestamp, display: true });
    ctx = context(mode, messages.map(message => ({ type: "custom_message", customType: "pi-teams.message", details: message })));
    runner.setUIContext(ctx.ui, "tui");
    await startDisplay(loaded, runner.createContext());
    view = new TeamView(api, ctx, coordinator);
    await tick();
    for (const width of [52, 100, 160]) check(mode, width);
  }
  await view.close();
  runner.invalidate();
  // With pi-ui absent, native pi-teams must retain its own renderer.
  const teamOnly = await loadExtensions([teamsEntry], repo, bus);
  assert.deepEqual(teamOnly.errors, []);
  const foreign = new ExtensionRunner(teamOnly.extensions, teamOnly.runtime, repo, {}, {});
  assert.equal(foreign.getMessageRenderer("pi-teams.message"), teamOnly.extensions[0].messageRenderers.get("pi-teams.message"));
  foreign.invalidate();
}
mkdirSync(resolve(repo, ".pi"), { recursive: true });
writeFileSync(resolve(repo, ".pi/teams-preview.ansi"), capture.join("\n"));
console.log("Installed Pi + real pi-teams TeamView: both extension orders, three themes, seven widths, Markdown, sender colors, recorded timestamps, live task/status panels, rename/pause, detach, historical cards and two reloads passed. Preview: .pi/teams-preview.ansi");
