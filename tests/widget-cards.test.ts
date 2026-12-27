import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createExtensionRuntime, ExtensionRunner, InteractiveMode, initTheme,
  type Extension, type ExtensionContext, type ExtensionUIContext, type MessageRenderer,
} from "@earendil-works/pi-coding-agent";
import {
  Container, CURSOR_MARKER, Image, Input, ScrollView, Spacer, Text, TuiAltScreen, TuiMainScreen, VStack,
  getCapabilities, setCapabilities, stripTerminalSequences, visibleWidth,
  type Component, type Terminal, type TUI, type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { installWidgetCards } from "../src/widget-cards.ts";

initTheme("dark");
const prototype = InteractiveMode.prototype;
const width = 80;
const newOwner = (): MessageRenderer => () => new Text("owner");
const owner = newOwner();
installWidgetCards(prototype, owner);

type Widget = Component & { dispose?(): void };
type WidgetMap = Map<string, Widget>;
interface Host {
  session: { extensionRunner: ExtensionRunner };
  ui: Pick<TUI, "requestRender">;
  renderer?: TUI;
  widgetContainerAbove: Container;
  widgetContainerBelow: Container;
  statusContainer: Container;
  extensionWidgetsAbove: WidgetMap;
  extensionWidgetsBelow: WidgetMap;
  createExtensionUIContext(): ExtensionUIContext;
  renderWidgets(): void;
  renderWidgetContainer(container: Container, widgets: WidgetMap, spacerWhenEmpty: boolean, leadingSpacer: boolean): void;
  clearExtensionWidgets(): void;
}

function extension(path: string, renderer?: MessageRenderer, start?: (ctx: ExtensionContext) => void): Pick<Extension, "path" | "messageRenderers" | "handlers"> {
  const handlers: Extension["handlers"] = new Map();
  if (start) handlers.set("session_start", [async (_event, ctx) => start(ctx as ExtensionContext)]);
  return { path, handlers, messageRenderers: new Map(renderer ? [["assistant", renderer]] : []) };
}

function bindRunner(host: Host, extensions: ReturnType<typeof extension>[]): ExtensionRunner {
  const runner = Reflect.construct(ExtensionRunner, [extensions, createExtensionRuntime(), "/work", {}, {}]) as ExtensionRunner;
  host.session.extensionRunner = runner;
  runner.setUIContext(host.createExtensionUIContext(), "tui");
  return runner;
}

function fixture(extensions = [extension("pi-ui", owner)], ui: Host["ui"] = { requestRender() {} }) {
  // Only the host state is a fixture: Pi supplies its UI context, widget methods and runner.
  const host = Object.setPrototypeOf({
    ui, session: {}, statusContainer: new Container(),
    widgetContainerAbove: new Container(), widgetContainerBelow: new Container(),
    extensionWidgetsAbove: new Map(), extensionWidgetsBelow: new Map(),
  }, prototype) as Host;
  const runner = bindRunner(host, extensions);
  return { host, runner, get ui() { return host.session.extensionRunner.getUIContext(); } };
}

const plain = (rows: readonly string[]) => rows.map(stripTerminalSequences);
const rowsOf = (component: Component) => plain(component.render(width));
const mouse = (x: number, y: number, height: number, type: TuiMouseEvent["type"] = "click"): TuiMouseEvent => ({
  type, button: "left", x, y, screenX: x + 10, screenY: y + 20, width, height, shift: false, alt: false, ctrl: false,
});

function displayed(host: Host, key: string): Container {
  const original = host.extensionWidgetsAbove.get(key);
  const card = host.widgetContainerAbove.children[1 + [...host.extensionWidgetsAbove.keys()].indexOf(key)];
  assert(card instanceof Container);
  assert.notEqual(card, original);
  assert.deepEqual(card.children, [original]);
  return card;
}

test("the real Pi runner mounts text and factory widgets even from an earlier session_start handler", async () => {
  const loaded: string[] = [];
  let calls = 0;
  const widgets = new Container();
  widgets.render = (w) => [`Agent (width ${w})`];
  const { host, runner } = fixture([
    extension("earlier", undefined, (ctx) => {
      loaded.push("earlier");
      ctx.ui.setWidget("plain-text", Array.from({ length: 11 }, (_, i) => `line ${i + 1}`));
      ctx.ui.setWidget("agent", (ui, theme) => {
        calls++;
        assert.equal(ui, host.ui);
        assert.equal(theme, ctx.ui.theme);
        return widgets;
      });
      assert.equal(displayed(host, "agent").children[0], widgets);
      assert.match(rowsOf(host.widgetContainerAbove).join("\n"), /Agent \(width 75\)/);
    }),
    extension("pi-ui", owner, () => { loaded.push("owner"); }),
  ]);
  const errors: string[] = [];
  runner.onError(error => errors.push(error.error));
  await runner.emit({ type: "session_start", reason: "startup" });
  assert.deepEqual(errors, []);
  assert.deepEqual(loaded, ["earlier", "owner"]);
  assert.deepEqual([...host.extensionWidgetsAbove.keys()], ["plain-text", "agent"]);
  assert(host.widgetContainerAbove.children[0] instanceof Spacer);
  const text = rowsOf(displayed(host, "plain-text"));
  assert.match(text[0], /^╭─+╮$/);
  assert.match(text.at(-1)!, /^╰─+╯$/);
  assert(text.every(line => visibleWidth(line) === width - 1));
  assert.match(text[10], /line 10/);
  assert.match(text[11], /\.\.\. \(widget truncated\)/);
  assert(!text.join("\n").includes("line 11"));
  assert.equal(calls, 1);
});

test("only the owned above slot is decorated, with stable wrappers and fresh runner ownership on reload", async () => {
  const { host, ui } = fixture();
  const original = new Text("native", 0, 0);
  const unowned = fixture([extension("other", newOwner())]);
  unowned.ui.setWidget("generic", () => original);
  assert.equal(unowned.host.widgetContainerAbove.children[1], original);

  ui.setWidget("generic", () => original);
  const card = displayed(host, "generic");
  const other = new Container();
  host.renderWidgetContainer(other, host.extensionWidgetsAbove, false, false);
  assert.deepEqual(other.children, [original]);
  host.renderWidgetContainer(host.widgetContainerAbove, new Map(host.extensionWidgetsAbove), false, false);
  assert.deepEqual(host.widgetContainerAbove.children, [original]);
  host.renderWidgets();
  assert.equal(displayed(host, "generic"), card);

  const independent = fixture();
  independent.host.session.extensionRunner = host.session.extensionRunner;
  independent.host.extensionWidgetsAbove.set("generic", original);
  independent.host.renderWidgets();
  assert.notEqual(displayed(independent.host, "generic"), card);

  const method = host.renderWidgetContainer;
  const reloaded = await import(new URL("../src/widget-cards.ts?reload", import.meta.url).href) as { installWidgetCards: typeof installWidgetCards };
  const replacement = newOwner();
  reloaded.installWidgetCards(prototype, replacement);
  assert.equal(host.renderWidgetContainer, method);
  bindRunner(host, [extension("pi-ui-reloaded", replacement)]);
  host.renderWidgets();
  const next = displayed(host, "generic");
  assert.notEqual(next, card);
  host.renderWidgets();
  assert.equal(displayed(host, "generic"), next);
  bindRunner(host, [extension("other", newOwner())]);
  host.renderWidgets();
  assert.equal(host.widgetContainerAbove.children[1], original);
});

test("Pi retains disposal, insertion order, migration and spacers; native docks and below widgets are unchanged", () => {
  const { host, ui } = fixture();
  const { extensionWidgetsAbove, extensionWidgetsBelow } = host;
  const status = new Text("Working…");
  host.statusContainer.addChild(status);
  host.renderWidgets();
  assert.deepEqual(host.widgetContainerAbove.render(width), [""]);
  assert.deepEqual(host.widgetContainerBelow.render(width), []);

  const disposals = new Map<string, number>();
  const make = (name: string) => ({
    render: (w: number) => [`${name}: ${w}`], invalidate() {},
    dispose: () => disposals.set(name, (disposals.get(name) ?? 0) + 1),
  });
  const first = make("first");
  const fleet = make("fleet");
  const model = make("model");
  const team = make("team");
  const layout = new VStack([new Text("layout")]);
  ui.setWidget("first", () => first);
  ui.setWidget("fleet", () => fleet, { placement: "belowEditor" });
  ui.setWidget("pi-ui:model-cycle", () => model);
  ui.setWidget("pi-teams", () => team);
  ui.setWidget("layout", () => layout);
  assert.deepEqual(host.widgetContainerBelow.children, [fleet]);
  assert.deepEqual(host.widgetContainerBelow.render(width), ["fleet: 80"]);
  assert.deepEqual(host.widgetContainerAbove.children.slice(2), [model, team, layout]);
  assert.match(rowsOf(host.widgetContainerAbove).join("\n"), /model: 80\nteam: 80/);

  const second = make("second");
  ui.setWidget("first", () => second);
  assert.equal(disposals.get("first"), 1);
  const card = displayed(host, "first");
  assert(!("dispose" in card));
  assert.deepEqual([...host.extensionWidgetsAbove.keys()], ["pi-ui:model-cycle", "pi-teams", "layout", "first"]);
  ui.setWidget("fleet", () => fleet, { placement: "aboveEditor" });
  assert.equal(disposals.get("fleet"), 1);
  assert.deepEqual(host.widgetContainerBelow.children, []);
  const fleetCard = displayed(host, "fleet");
  ui.setWidget("fleet", () => fleet, { placement: "belowEditor" });
  assert.equal(disposals.get("fleet"), 2);
  assert(!host.widgetContainerAbove.children.includes(fleetCard));
  assert.equal(displayed(host, "first"), card);
  ui.setWidget("first", undefined);
  assert.equal(disposals.get("second"), 1);
  host.clearExtensionWidgets();
  assert.equal(host.extensionWidgetsAbove, extensionWidgetsAbove);
  assert.equal(host.extensionWidgetsBelow, extensionWidgetsBelow);
  assert.deepEqual(Object.fromEntries(disposals), { first: 1, fleet: 3, second: 1, model: 1, team: 1 });
  assert.deepEqual(host.widgetContainerAbove.render(width), [""]);
  assert.deepEqual(host.widgetContainerBelow.render(width), []);
  assert.deepEqual(host.statusContainer.children, [status]);
});

test("dynamic widget rows cache by value and active theme, with Unicode-safe rails and native narrow rendering", () => {
  const { host, ui } = fixture();
  const spacer = "\x1b[2m   \x1b[22m";
  const styled = "\x1b[32m中文👩🏽‍💻 e\u0301\x1b[39m";
  const source = [spacer, styled, "", "x".repeat(100), ""];
  const widths: number[] = [];
  let invalidations = 0;
  const original = {
    render(w: number) { widths.push(w); return source; },
    invalidate() { invalidations++; },
  };
  ui.setWidget("todos", () => original);
  const card = displayed(host, "todos");
  const first = card.render(width);
  assert.deepEqual(widths, [75]);
  assert.equal(card.render(width), first);
  assert.deepEqual(widths, [75, 75], "the original runs once even when the frame can be reused");
  assert.equal(first[0], spacer);
  assert.equal(first[6], "");
  assert(first[2].includes(styled));
  assert.match(plain(first)[3], /^│ +│$/);
  assert(first.slice(1, -1).every(line => visibleWidth(line) === 79));
  assert.deepEqual(source, [spacer, styled, "", "x".repeat(100), ""]);

  source[1] = "Updated";
  assert.match(rowsOf(card)[2], /Updated/);
  const dark = card.render(width);
  const theme = ui.theme;
  try {
    initTheme("light");
    assert.equal(ui.theme, theme, "Pi changes the real color behind its theme proxy");
    const light = card.render(width);
    assert.notEqual(light[1], dark[1]);
    assert.deepEqual(plain(light), plain(dark));
    card.invalidate();
    assert.equal(invalidations, 1);
    assert.notEqual(card.render(width), light);
  } finally {
    initTheme("dark");
  }

  source.length = 0;
  assert.deepEqual(card.render(width), []);
  assert.deepEqual(host.widgetContainerAbove.render(width), [""]);
  source.push(spacer, "");
  assert.deepEqual(card.render(width), source);
  source.push(CURSOR_MARKER);
  assert(card.render(width)[3].includes(CURSOR_MARKER));

  source.splice(0, source.length, "👩🏽‍💻 中文 e\u0301 zzzzzz");
  for (const w of [0, 1, 4, 7]) {
    const [line] = card.render(w);
    assert.equal(widths.at(-1), w);
    assert(visibleWidth(line) <= w);
    assert(!/^[╭│]/.test(line));
  }
  assert.match(card.render(8)[0], /╭─+╮/);
  assert.equal(widths.at(-1), 3);
});

test("unknown ANSI frames and terminal images pass through the original rows from one render", () => {
  const { host, ui } = fixture();
  const widths: number[] = [];
  const seen: TuiMouseEvent[] = [];
  let rows = ["", "\x1b[36m┌─ title ─┐\x1b[39m", "│ native  │", "\x1b[36m└─────────┘\x1b[39m", ""];
  ui.setWidget("unknown", () => ({
    render(w) { widths.push(w); return rows; }, invalidate() {},
    handleMouse(event) { seen.push(event); return { handled: true }; },
  }));
  const card = displayed(host, "unknown");
  assert.equal(card.render(width), rows);
  assert.deepEqual(widths, [75]);
  const event = mouse(4, 2, rows.length);
  assert.equal(card.handleMouse(event)?.target.component, card.children[0]);
  assert.deepEqual(seen, [{ ...event, width: 75 }]);
  assert.equal(card.handleMouse({ ...event, x: 75 }), undefined);
  rows = ["+-- title --+", "| native    |", "+-----------+"];
  assert.equal(card.render(width), rows);
  for (const image of ["\x1b[2A\x1b_Ga=p,i=4;\x1b\\", "\x1b]1337;File=inline=1:YQ==\x07"]) {
    rows = ["x".repeat(100), image];
    for (const w of [80, 7]) assert.equal(card.render(w), rows);
  }
  assert.deepEqual(widths, [75, 75, 75, 7, 75, 7]);
});

test("a direct Pi Image keeps its full terminal width; a nested image renders at the inner width", (t) => {
  const capabilities = getCapabilities();
  setCapabilities({ ...capabilities, images: "iterm2" });
  t.after(() => setCapabilities(capabilities));

  const { host, ui } = fixture();
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aVQcAAAAASUVORK5CYII=";
  const image = new Image(png, "image/png", { fallbackColor: text => text }, { maxWidthCells: width });
  ui.setWidget("image", () => image);
  assert.match(host.widgetContainerAbove.render(width).at(-1)!, /1337;File=.*;width=78;/);
  assert.equal(host.widgetContainerAbove.children[1], image);

  const nested = new Container();
  nested.addChild(image);
  ui.setWidget("image", () => nested);
  assert.match(displayed(host, "image").render(width).at(-1)!, /1337;File=.*;width=73;/);
});

function fullscreenFixture(rows = 20) {
  let input: (data: string) => void = () => {};
  const terminal: Terminal = {
    columns: width, rows, kittyProtocolActive: false,
    start: (onInput) => { input = onInput; }, stop() {}, async drainInput() {}, write() {},
    moveBy() {}, hideCursor() {}, showCursor() {}, clearLine() {}, clearFromCursor() {}, clearScreen() {},
    setTitle() {}, setProgress() {}, setProgramStatus() {},
  };
  const fullscreen = new TuiAltScreen(terminal);
  const send = (button: number, x: number, y: number, release = false) => input(`\x1b[<${button};${x + 1};${y + 1}${release ? "m" : "M"}`);
  const click = (x: number, y: number) => { send(0, x, y); send(0, x, y, true); };
  return { fullscreen, send, click, input: (data: string) => input(data) };
}

test("Pi fullscreen fits two 9-row widget cards, the editor and the footer on a 24-row screen", () => {
  const { fullscreen } = fullscreenFixture(24);
  const { host, ui } = fixture(undefined, fullscreen);
  const widgetRows = (name: string) => Array.from({ length: 9 }, (_, i) => `${name} ${i + 1}`);
  const first = widgetRows("Todos");
  const second = widgetRows("Agent");
  const editor = ["Editor top", "Prompt", "Editor bottom"];
  ui.setWidget("todos", first);
  ui.setWidget("agent", second);

  const transcript = new ScrollView(new Text("Transcript", 0, 0), { primary: true, follow: "end" });
  const dock = new VStack([
    { component: host.widgetContainerAbove, shrink: 1, minSize: 0 },
    { component: new Text(editor.join("\n"), 0, 0), shrink: 1, minSize: 3 },
    { component: new Text("Footer", 0, 0), shrink: 1, minSize: 0 },
  ]);
  fullscreen.setLayoutRoot(new VStack([
    { component: transcript, basis: 0, grow: 1, shrink: 1, minSize: 1 },
    { component: dock, basis: "auto", grow: 0, shrink: 1, minSize: 1 },
  ]));
  fullscreen.start();
  try {
    fullscreen.renderNow();
    const screen = plain(fullscreen.getScreenLines()).map(line => line.trimEnd());
    assert.equal(screen.length, 24);
    assert.deepEqual(screen.slice(0, 2), ["Transcript", ""]);
    assert.deepEqual(screen.slice(2, 20).map(line => line.slice(1, -1).trim()), [...first, ...second]);
    assert.deepEqual(screen.slice(20), [...editor, "Footer"]);
  } finally {
    fullscreen.stop({ preserveScreen: true });
  }
});

test("widget cards follow renderer replacements without remounting and cache and map mouse coordinates per mode", () => {
  const { fullscreen } = fullscreenFixture();
  const regular = new TuiMainScreen(fullscreen.terminal);
  const { host, ui } = fixture();
  host.renderer = regular;
  const source = ["\x1b[2m   \x1b[22m", "First", "", "Last", ""];
  const widths: number[] = [];
  const seen: TuiMouseEvent[] = [];
  ui.setWidget("switching", () => ({
    render(w) { widths.push(w); return source; }, invalidate() {},
    handleMouse(event) { seen.push(event); return { handled: true }; },
  }));
  const card = displayed(host, "switching");
  const expectNative = (displayX: number, displayY: number, nativeX: number, nativeY: number, height: number) => {
    const event = mouse(displayX, displayY, height);
    assert.equal(card.handleMouse(event)?.target.component, card.children[0]);
    assert.deepEqual(seen.pop(), { ...event, x: nativeX, y: nativeY, width: 75, height: source.length });
  };

  const regularRows = card.render(width);
  assert.equal(regularRows.length, 7);
  assert.match(plain(regularRows)[1], /^╭─+╮$/);
  assert.match(plain(regularRows)[5], /^╰─+╯$/);
  assert.equal(card.render(width), regularRows);
  assert.equal(card.handleMouse(mouse(3, 1, 7)), undefined);
  assert.equal(card.handleMouse(mouse(3, 5, 7)), undefined);
  assert.deepEqual(seen, []);
  expectNative(3, 2, 1, 1, 7);
  expectNative(0, 6, 0, 4, 7);

  host.renderer = fullscreen;
  const fullscreenRows = card.render(width);
  assert.equal(fullscreenRows.length, source.length);
  assert.equal(fullscreenRows[0], source[0]);
  assert.match(plain(fullscreenRows)[1], /^╭ First +╮$/);
  assert.match(plain(fullscreenRows)[2], /^│ +│$/);
  assert.match(plain(fullscreenRows)[3], /^╰ Last +╯$/);
  assert.equal(fullscreenRows[4], source[4]);
  assert.equal(card.render(width), fullscreenRows);
  for (const y of [1, 2, 3]) {
    for (const x of [0, 1, width - 3, width - 2]) {
      assert.equal(card.handleMouse(mouse(x, y, 5)), undefined);
    }
    expectNative(3, y, 1, y, 5);
  }
  assert.deepEqual(seen, []);
  expectNative(0, 0, 0, 0, 5);
  expectNative(0, 4, 0, 4, 5);

  host.renderer = regular;
  assert.deepEqual(card.render(width), regularRows);
  expectNative(3, 2, 1, 1, 7);
  assert.deepEqual(widths, [75, 75, 75, 75, 75], "the original renders once even on frame cache hits");
  assert.equal(displayed(host, "switching"), card);
});

test("Pi fullscreen focuses empty native Inputs on leading, trailing and unframed rows, but not on frame cells", () => {
  const { fullscreen, click, input } = fullscreenFixture();
  const { host, ui } = fixture(undefined, fullscreen);
  const editor = new Text("editor");
  const leading = new Input({ prompt: "" });
  const middle = new Input({ prompt: "Search" });
  const trailing = new Input({ prompt: "" });
  const blank = new Input({ prompt: "" });
  const mixed = new Container();
  for (const field of [leading, middle, trailing]) mixed.addChild(field);
  ui.setWidget("mixed", () => mixed);
  ui.setWidget("blank", () => blank);
  assert.match(rowsOf(displayed(host, "mixed")).map(line => line.trim()).join("\n"), /^\n│ Search +│\n$/);
  assert.deepEqual(rowsOf(displayed(host, "blank")).map(line => line.trim()), [""]);

  fullscreen.setLayoutRoot(new VStack([host.widgetContainerAbove, editor]));
  fullscreen.setFocus(editor);
  fullscreen.start();
  try {
    fullscreen.renderNow();
    const searchY = plain(fullscreen.getScreenLines()).findIndex(row => row.includes("Search"));
    assert(searchY >= 2);
    for (const x of [0, 1, width - 3, width - 2]) {
      click(x, searchY);
      assert.equal(fullscreen.getFocusedComponent(), editor, `frame cell (${x}, ${searchY})`);
    }
    for (const [x, y, field] of [[0, searchY - 1, leading], [2, searchY, middle], [0, searchY + 1, trailing], [0, searchY + 2, blank]] as const) {
      click(x, y);
      assert.equal(fullscreen.getFocusedComponent(), field, `input at (${x}, ${y})`);
      assert(field.focused);
      if (field !== blank) {
        fullscreen.setFocus(editor);
        fullscreen.renderNow();
      }
    }
    input("z");
    assert.equal(blank.getValue(), "z");
  } finally {
    fullscreen.stop({ preserveScreen: true });
  }
});

test("Pi fullscreen maps a todos heading, ignores frame cells and keeps nested capture and focus on the original", () => {
  const { fullscreen, send, click, input } = fullscreenFixture();
  const { host, ui } = fixture(undefined, fullscreen);
  const editor = new Text("editor");
  const headingEvents: TuiMouseEvent[] = [];
  let collapsed = false;
  ui.setWidget("todos", () => ({
    render: () => collapsed ? ["Todos", ""] : ["Todos", "First todo", ""],
    invalidate() {},
    handleMouse(event) {
      headingEvents.push(event);
      if (event.type !== "click" || event.button !== "left" || event.y !== 0 || event.shift || event.alt || event.ctrl) return undefined;
      collapsed = !collapsed;
      return { handled: true };
    },
  }));
  const agent = new Container();
  const events: TuiMouseEvent[] = [];
  const keys: string[] = [];
  const control = {
    focused: false,
    render: () => ["Agent control"], invalidate() {},
    handleInput: (data: string) => { keys.push(data); },
    handleMouse(event: TuiMouseEvent) {
      events.push(event);
      return event.type === "press" ? { capture: true, focus: true } : { handled: true };
    },
  };
  agent.addChild(new Spacer());
  agent.addChild(control);
  ui.setWidget("agent", () => agent);
  fullscreen.setLayoutRoot(new VStack([host.widgetContainerAbove, editor]));
  fullscreen.setFocus(editor);
  fullscreen.start();
  try {
    fullscreen.renderNow();
    const headingY = plain(fullscreen.getScreenLines()).findIndex(row => row.includes("Todos"));
    assert(headingY > 0);
    for (const x of [0, 1, width - 2]) click(x, headingY);
    assert.deepEqual(headingEvents, []);
    click(3, headingY);
    assert(collapsed);
    assert.deepEqual(headingEvents.at(-1), {
      type: "click", button: "left", x: 1, y: 0, screenX: 3, screenY: headingY,
      width: 75, height: 3, shift: false, alt: false, ctrl: false, clickCount: 1,
    });
    assert.equal(fullscreen.getFocusedComponent(), editor);
    fullscreen.renderNow();
    assert(!plain(fullscreen.getScreenLines()).join("\n").includes("First todo"));

    const agentY = plain(fullscreen.getScreenLines()).findIndex(row => row.includes("Agent control"));
    assert(agentY > 0);
    const regionResult = host.widgetContainerAbove.handleMouse(mouse(4, agentY, host.widgetContainerAbove.render(width).length, "press"));
    assert.equal(regionResult?.target.component, control);
    assert.equal(regionResult.focusTarget, control);
    assert.equal(regionResult.capture, true);
    events.length = 0;

    send(0, 4, agentY);
    send(32, 0, 0);
    send(0, 0, 0, true);
    assert.deepEqual(events.map(({ type, x, y, screenX, screenY, width, height }) => [type, x, y, screenX, screenY, width, height]), [
      ["press", 2, 0, 4, agentY, 75, 1],
      ["drag", -2, -agentY, 0, 0, 75, 1],
      ["release", -2, -agentY, 0, 0, 75, 1],
    ]);
    assert(control.focused);
    assert.equal(fullscreen.getFocusedComponent(), control);
    input("z");
    assert.deepEqual(keys, ["z"]);
  } finally {
    fullscreen.stop({ preserveScreen: true });
  }
});
