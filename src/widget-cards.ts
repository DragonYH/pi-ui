import type { ExtensionRunner } from "@earendil-works/pi-coding-agent";
import {
  Container, CURSOR_MARKER, HStack, Image, MouseRegion, ScrollView, VStack, stripTerminalSequences, truncateToWidth,
  type Component, type TUI, type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { CardFrameCache, cardEdge, cardRail } from "./card-frame.ts";

const HOOK_KEY = Symbol.for("@rokiy/pi-ui:widget-cards");
const SELF_FRAMED_WIDGETS = new Set(["pi-ui:model-cycle", "pi-teams"]);

type WidgetMap = Map<string, Component>;
type Runner = Pick<ExtensionRunner, "getUIContext"> & {
  extensions?: readonly { messageRenderers?: ReadonlyMap<string, unknown> }[];
};
interface Host {
  session?: { extensionRunner?: Runner };
  renderer?: Pick<TUI, "mode">;
  ui?: { readonly mode?: TUI["mode"] };
  widgetContainerAbove: Container;
  extensionWidgetsAbove: WidgetMap;
}
interface Hooks {
  patched: WeakSet<object>;
  owners: WeakSet<object>;
  cards: WeakMap<Host, WeakMap<Runner, WeakMap<Component, WidgetCard>>>;
  displayWidgets: typeof displayWidgets;
}
type RenderWidgetContainer = (this: Host, container: Container, widgets: WidgetMap, spacerWhenEmpty: boolean, leadingSpacer: boolean) => void;

function isImageLine(line: string): boolean {
  // Pi's Kitty and iTerm2 sequences can be preceded by cursor movement for multi-row images.
  return line.includes("\x1b_G") || line.includes("\x1b]1337;File=");
}

const plain = (line: string) => stripTerminalSequences(line).trim();
const isSpacer = (line: string) => !line.includes(CURSOR_MARKER) && !plain(line);

function hasOwnFrame(rows: readonly string[], start: number, end: number): boolean {
  if (end - start < 2) return false;
  const top = plain(rows[start]);
  const bottom = plain(rows[end - 1]);
  if (/^[╭┌╔┏].*[╮┐╗┓]$/.test(top) && /^[╰└╚┗].*[╯┘╝┛]$/.test(bottom)) return true;
  return /^\+[-=].*\+$/.test(top) && /^\+[-=]+\+$/.test(bottom) &&
    rows.slice(start + 1, end - 1).every(line => /^\|.*\|$/.test(plain(line)));
}

class WidgetCard extends Container {
  private readonly frame = new CardFrameCache();
  private readonly original: Component;
  private readonly runner: Runner;
  private readonly host: Host;
  private readonly mouse: MouseRegion;
  private layout?: { width: number; height: number; frame?: { start: number; end: number; edgeRows: 0 | 1 } };

  constructor(original: Component, runner: Runner, host: Host) {
    super();
    this.original = original;
    this.runner = runner;
    this.host = host;
    this.mouse = new MouseRegion(original, () => undefined);
    // Keep the original mounted for Pi's focus and capture identity checks.
    this.addChild(original);
  }

  override invalidate(): void {
    this.frame.invalidate();
    super.invalidate();
  }

  override render(width: number): readonly string[] {
    const innerWidth = width - 5;
    const nativeWidth = innerWidth < 3 ? width : innerWidth;
    const rows = this.original.render(nativeWidth);
    const height = rows.length;
    this.layout = { width: nativeWidth, height };
    if (rows.some(isImageLine)) return rows;

    const fit = (line: string) => truncateToWidth(line, width, "");
    if (innerWidth < 3) return rows.map(fit);

    let start = 0;
    let end = height;
    while (start < end && isSpacer(rows[start])) start++;
    while (end > start && isSpacer(rows[end - 1])) end--;
    if (start === end) return rows.map(fit);
    if (hasOwnFrame(rows, start, end)) return rows;

    // Pi can replace its renderer without rebuilding this widget; don't add border rows to the fullscreen dock.
    const mode = this.host.renderer?.mode ?? this.host.ui?.mode ?? "regular";
    const fullscreen = mode === "fullscreen";
    this.layout.frame = { start, end, edgeRows: fullscreen ? 0 : 1 };
    const outerWidth = width - 1;
    const theme = this.runner.getUIContext().theme;
    // Pi's live theme proxy keeps its identity even when the actual color changes.
    const keys = [mode, outerWidth, theme.fg("borderAccent", "")];
    const cached = this.frame.get(keys, rows);
    if (cached) return cached;

    const body = rows.slice(start, end).map((line, index, lines) => {
      if (fullscreen && lines.length > 1) {
        if (index === 0) return cardRail(line, outerWidth, theme, "borderAccent", ["╭", "╮"]);
        if (index === lines.length - 1) return cardRail(line, outerWidth, theme, "borderAccent", ["╰", "╯"]);
      }
      return cardRail(line, outerWidth, theme);
    });
    if (!fullscreen) {
      body.unshift(cardEdge(outerWidth, "╭", "╮", "", theme));
      body.push(cardEdge(outerWidth, "╰", "╯", "", theme));
    }
    return this.frame.set(keys, rows, [...rows.slice(0, start).map(fit), ...body, ...rows.slice(end).map(fit)]);
  }

  override handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
    if (!this.layout) return undefined;
    const { frame, width, height } = this.layout;
    let { x, y } = event;
    if (frame) {
      const { edgeRows } = frame;
      const start = frame.start + edgeRows;
      const end = frame.end + edgeRows;
      if (edgeRows && (y === start - 1 || y === end)) return undefined;
      if (y >= start && y < end) {
        x -= 2;
        y -= edgeRows;
      } else if (y >= end) {
        // Blank rows outside the rails still belong to the original widget.
        y -= 2 * edgeRows;
      }
    }
    if (x < 0 || x >= width || y < 0 || y >= height) return undefined;
    const result = this.mouse.handleMouse({ ...event, x, y, width, height });
    return result && "target" in result ? result : undefined;
  }
}

function ownedRunner(state: Hooks, host: Host): Runner | undefined {
  const runner = host.session?.extensionRunner;
  if (typeof runner?.getUIContext !== "function") return undefined;
  for (const extension of runner.extensions ?? []) {
    for (const renderer of extension.messageRenderers?.values() ?? []) {
      if (typeof renderer === "function" && state.owners.has(renderer)) return runner;
    }
  }
  return undefined;
}

function displayWidgets(state: Hooks, host: Host, runner: Runner, widgets: WidgetMap): WidgetMap {
  let runners = state.cards.get(host);
  if (!runners) state.cards.set(host, runners = new WeakMap());
  let cards = runners.get(runner);
  if (!cards) runners.set(runner, cards = new WeakMap());

  const display: WidgetMap = new Map();
  for (const [key, widget] of widgets) {
    // Leave self-framed docks, native images and Pi layout components untouched.
    if (SELF_FRAMED_WIDGETS.has(key) || widget instanceof HStack || widget instanceof Image || widget instanceof VStack || widget instanceof ScrollView) {
      display.set(key, widget);
      continue;
    }
    let card = cards.get(widget);
    if (!card) cards.set(widget, card = new WidgetCard(widget, runner, host));
    display.set(key, card);
  }
  return display;
}

/** Change only the above-editor display tree; Pi still owns registration, placement and disposal. */
export function installWidgetCards(prototype: object, owner: object): void {
  const globals = globalThis as Record<symbol, unknown>;
  const state = (globals[HOOK_KEY] ??= {
    patched: new WeakSet(), owners: new WeakSet(), cards: new WeakMap(), displayWidgets,
  }) as Hooks;
  state.owners.add(owner);
  state.displayWidgets = displayWidgets;
  if (state.patched.has(prototype)) return;

  const methods = prototype as Record<string, unknown>;
  const original = methods.renderWidgetContainer as RenderWidgetContainer | undefined;
  if (typeof original !== "function") return;
  methods.renderWidgetContainer = function(this: Host, container: Container, widgets: WidgetMap, spacerWhenEmpty: boolean, leadingSpacer: boolean) {
    if (container === this.widgetContainerAbove && widgets === this.extensionWidgetsAbove && widgets.size > 0) {
      const runner = ownedRunner(state, this);
      if (runner) widgets = state.displayWidgets(state, this, runner, widgets);
    }
    return original.call(this, container, widgets, spacerWhenEmpty, leadingSpacer);
  };
  state.patched.add(prototype);
}
