import { stripVTControlCharacters } from "node:util";
import { AssistantMessageComponent, CustomMessageComponent, UserMessageComponent, type CustomEntry, type ExtensionAPI, type Theme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, HStack, Image, ScrollView, VStack, stripTerminalSequences, truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { CardFrameCache, cardEdge, cardRail } from "./card-frame.ts";

// A new generation also installs the fix over hooks retained by a running Pi.
const HOOKS_KEY = "@rokiy/pi-ui:message-card-hooks:v3";
const TEAM_MESSAGE = "pi-teams.message";
// Shell-integration zones belong around the complete card, including its timestamp.
// eslint-disable-next-line no-control-regex
const ZONE = /\x1b\]133;([ABC])(?:\x07|\x1b\\)/g;
const BACKGROUND_RESET = "\x1b[49m";
const STYLE_RESET = "\x1b[0m";
// eslint-disable-next-line no-control-regex
const BLACK_BACKGROUND = /^\x1b\[(?:40|48;5;0|48;2;0;0;0)m/;
// Images and cursor-positioned output rely on their original terminal coordinates.
// eslint-disable-next-line no-control-regex
const TERMINAL_DRAWING = /\x1b(?:_G|\]1337;File=|P[0-9;]*q|\[[0-?]*[ -/]*[A-HJKSTf])/;
interface Message { role: string; timestamp?: number; customType?: string }
interface NativeMessage extends Component {
  lastMessage?: Message;
  children?: Component[];
  setOutputPad?(padding: number): void;
}
interface Host {
  session: { extensionRunner: { extensions: { messageRenderers?: Map<string, unknown> }[] } };
  chatContainer: { children: Component[] };
  streamingComponent?: NativeMessage;
}
interface Binding { theme?: () => Theme; pending: Map<NativeMessage, Message> }
interface Hooks {
  owners: WeakMap<object, Binding>;
  patched: WeakSet<object>;
  decorate: typeof decorateMessage;
}
const decorated = new WeakSet<NativeMessage>();

function clock(timestamp: number | undefined): string {
  const date = new Date(timestamp ?? NaN);
  if (!Number.isFinite(date.getTime())) return "—";
  return [date.getHours(), date.getMinutes(), date.getSeconds()].map((part) => String(part).padStart(2, "0")).join(":");
}

function prepareUserContent(component: Component): void {
  const node = component as Component & {
    children?: Component[]; paddingX?: number; paddingY?: number;
    defaultTextStyle?: { bgColor?: unknown }; setBgFn?(fn: undefined): void;
  };
  let changed = false;
  for (const key of ["paddingX", "paddingY"] as const) {
    if (node[key]) { node[key] = 0; changed = true; }
  }
  if (node.defaultTextStyle?.bgColor) { node.defaultTextStyle.bgColor = undefined; changed = true; }
  node.setBgFn?.(undefined);
  if (changed) node.invalidate();
  for (const child of node.children ?? []) prepareUserContent(child);
}

interface BackgroundWrapper { opening: string; closing: string; body: string }

function backgroundWrapper(line: string, themeBackground: string | undefined): BackgroundWrapper | undefined {
  const opening = themeBackground && line.startsWith(themeBackground) ? themeBackground : BLACK_BACKGROUND.exec(line)?.[0];
  if (!opening) return;
  const closing = line.endsWith(BACKGROUND_RESET) ? BACKGROUND_RESET : line.endsWith(STYLE_RESET) ? STYLE_RESET : undefined;
  if (closing && line.length >= opening.length + closing.length) return { opening, closing, body: line.slice(opening.length, -closing.length) };
}

function withoutOuterBackground(line: string, themeBackground: string | undefined, padding: BackgroundWrapper | undefined): string {
  const wrapper = backgroundWrapper(line, themeBackground);
  if (!wrapper) return line;
  const { opening, closing, body } = wrapper;
  // Without matching Box padding, the first and last escapes may belong to different inline highlights.
  if (!(padding?.opening === opening && padding.closing === closing) && (body.includes(BACKGROUND_RESET) || body.includes(STYLE_RESET))) return line;
  return body.trimEnd() + (closing === STYLE_RESET ? closing : "");
}

function contentBounds(rows: readonly string[]): { start: number; end: number } {
  let start = 0;
  let end = rows.length;
  while (start < end && !stripVTControlCharacters(rows[start]).trim()) start++;
  while (end > start && !stripVTControlCharacters(rows[end - 1]).trim()) end--;
  return { start, end };
}

function hasOwnFrame(rows: readonly string[], start: number, end: number): boolean {
  if (end - start < 2) return false;
  const plain = (line: string) => stripTerminalSequences(line).trim();
  const top = plain(rows[start]);
  const bottom = plain(rows[end - 1]);
  if (/^[╭┌╔┏].*[╮┐╗┓]$/.test(top) && /^[╰└╚┗].*[╯┘╝┛]$/.test(bottom)) return true;
  return /^\+[-=].*\+$/.test(top) && /^\+[-=]+\+$/.test(bottom)
    && rows.slice(start + 1, end - 1).every((line) => /^\|.*\|$/.test(plain(line)));
}

function hasTerminalDrawing(rows: readonly string[]): boolean {
  return rows.some((line) => line.includes(CURSOR_MARKER) || TERMINAL_DRAWING.test(line));
}

export interface MessageCardStyle {
  title?: string;
  color?: "thinkingHigh" | "success" | "borderAccent";
  gap?: number;
}

/** Keep the native component identity, Markdown, thinking controls and update methods. */
export function decorateMessage(component: NativeMessage, message: Message, getTheme: () => Theme, style: MessageCardStyle = {}): void {
  if (decorated.has(component)) return;
  decorated.add(component);
  const user = message.role === "user";
  const extension = message.role === "custom";
  const title = style.title ?? (user ? "You" : extension ? "Extension" : "Assistant");
  const color = style.color ?? (user ? "thinkingHigh" : extension ? "borderAccent" : "success");
  const nativeRender = component.render;
  const nativeMouse = component.handleMouse;
  const nativeInvalidate = component.invalidate;
  const prototype = Object.getPrototypeOf(component);
  const isNative = prototype === UserMessageComponent.prototype || prototype === AssistantMessageComponent.prototype;
  const frame = isNative ? undefined : new CardFrameCache();
  let nativeFrame: { width: number; theme: Theme; timestamp: number | undefined; lines: string[] } | undefined;
  function invalidateFrame() {
    nativeFrame = undefined;
    frame?.invalidate();
  }
  component.invalidate = function() {
    invalidateFrame();
    nativeInvalidate.call(this);
  };
  // Built-in messages change through updateContent (including thinking toggles),
  // setOutputPad or invalidate. Custom components can change their rows on any render.
  if (prototype === AssistantMessageComponent.prototype) {
    const assistant = component as unknown as AssistantMessageComponent;
    const updateContent = assistant.updateContent;
    assistant.updateContent = function(...args) {
      invalidateFrame();
      return updateContent.apply(this, args);
    };
  }
  const setOutputPad = extension ? undefined : component.setOutputPad;
  if (setOutputPad) {
    component.setOutputPad = function() {
      invalidateFrame();
      setOutputPad.call(this, 0);
    };
    component.setOutputPad(0);
  }
  let layout: { x: number; y: number; width: number; nativeWidth: number; height: number; start: number; count: number } | "native" | undefined;
  let lastTimestamp: number | undefined;
  let time = "—";
  component.render = function(width) {
    const theme = getTheme();
    const timestamp = this.lastMessage?.timestamp ?? message.timestamp;
    if (nativeFrame && nativeFrame.width === width && nativeFrame.theme === theme && nativeFrame.timestamp === timestamp) {
      return nativeFrame.lines;
    }
    const available = Math.max(0, Math.floor(width) - 1);
    // Pi replaces customComponent on rebuild; a renderer that falls back to Markdown keeps the usual cap.
    const hasCustomComponent = extension && "customComponent" in this && Boolean(this.customComponent);
    const maxWidth = hasCustomComponent ? available : Math.floor(available * 2 / 3);
    if (!maxWidth) {
      invalidateFrame();
      layout = undefined;
      return [];
    }
    const renderUnframed = () => {
      if (layout !== "native") invalidateFrame();
      layout = "native";
      return nativeRender.call(this, width);
    };
    if (extension) {
      if (this.children?.some((child) => child instanceof Image || child instanceof HStack || child instanceof VStack || child instanceof ScrollView)) return renderUnframed();
      if (layout === "native") {
        const rows = nativeRender.call(this, width);
        if (hasTerminalDrawing(rows)) return rows;
        const { start, end } = contentBounds(rows);
        if (hasOwnFrame(rows, start, end)) return rows;
      }
    }
    // The outer frame owns padding and background for user messages. Native rebuilds can replace Markdown.
    if (user) for (const child of this.children ?? []) prepareUserContent(child);
    // Wrap once at the cap; every visible row will also fit the measured frame.
    const nativeWidth = Math.max(1, maxWidth - 4);
    const native = nativeRender.call(this, nativeWidth);
    // Pi's live theme proxy keeps its identity when its color tokens change.
    const themeBackground = extension ? theme.getBgAnsi?.("customMessageBg") : undefined;
    const inputs = extension ? [width, maxWidth, theme, timestamp, theme.fg(color, ""), theme.fg("dim", ""), themeBackground] : [width, theme, timestamp];
    const cached = frame?.get(inputs, native);
    if (cached) return cached;
    function save(lines: string[]): string[] {
      if (frame) return frame.set(inputs, native, lines);
      nativeFrame = { width, theme, timestamp, lines };
      return lines;
    }
    if (extension && hasTerminalDrawing(native)) return renderUnframed();
    const { start, end } = contentBounds(native);
    if (extension && hasOwnFrame(native, start, end)) return renderUnframed();
    layout = undefined;
    // Tool-call-only assistant messages and empty extension renderers have no visible bubble.
    if (start === end) return save([]);
    let zoneStart = "";
    let zoneEnd = "";
    const rows = native.map((line) => line.replace(ZONE, (escape: string, kind: string) => {
      if (kind === "A") zoneStart += escape;
      else zoneEnd += escape;
      return "";
    }));
    if (timestamp !== lastTimestamp) {
      lastTimestamp = timestamp;
      time = clock(timestamp);
    }
    const content = rows.slice(start, end);
    if (extension) {
      const top = rows[start - 1];
      const wrapper = top !== undefined && top === rows[end] ? backgroundWrapper(top, themeBackground) : undefined;
      const padding = wrapper && /^ +$/.test(wrapper.body) ? wrapper : undefined;
      // Trim native padding before clipping so an inline reset before that padding stays intact.
      for (let i = 0; i < content.length; i++) content[i] = withoutOuterBackground(content[i].trimEnd(), themeBackground, padding);
    }
    const longest = content.reduce((length, line) => Math.max(length, visibleWidth(stripVTControlCharacters(line).trimEnd())), 0);
    const cardWidth = Math.min(maxWidth, Math.max(longest + 4, visibleWidth(title) + 6, visibleWidth(time) + 6));
    const innerWidth = Math.max(1, cardWidth - 4);
    const x = user ? available - cardWidth : 0;
    const gap = style.gap ?? (user ? 0 : 1);
    const prefix = " ".repeat(x);
    const header = cardEdge(cardWidth, "╭", "╮", theme.fg(color, theme.bold(title)), theme, color, user ? "right" : "left");
    // Remove native line padding without introducing an ellipsis into short content.
    const body = content.map((line) => cardRail(truncateToWidth(line, innerWidth, ""), cardWidth, theme, color));
    const footer = cardEdge(cardWidth, "╰", "╯", theme.fg("dim", time), theme, color, user ? "right" : "left");
    layout = { x: x + 2, y: gap + 1, width: innerWidth, nativeWidth, height: native.length, start, count: end - start };
    return save([...(gap ? [""] : []), zoneStart + prefix + header, ...body.map((line) => prefix + line), zoneEnd + prefix + footer]);
  };
  if (nativeMouse) component.handleMouse = function(event) {
    if (layout === "native") return nativeMouse.call(this, event);
    if (!layout || event.x < layout.x || event.x >= layout.x + layout.width || event.y < layout.y || event.y >= layout.y + layout.count) return undefined;
    invalidateFrame();
    return nativeMouse.call(this, { ...event, x: event.x - layout.x, y: event.y - layout.y + layout.start, width: layout.nativeWidth, height: layout.height });
  };
}

function bindingFor(state: Hooks, host: Host): Binding | undefined {
  for (const extension of host.session?.extensionRunner?.extensions ?? []) {
    for (const renderer of extension.messageRenderers?.values() ?? []) {
      if (typeof renderer === "function") {
        const binding = state.owners.get(renderer);
        if (binding) return binding;
      }
    }
  }
  return undefined;
}

function attachCard(state: Hooks, binding: Binding, component: Component, message: Message): void {
  if (binding.theme) state.decorate(component, message, binding.theme);
  else binding.pending.set(component, message);
}

function isEntryComponent(component: Component | undefined, entry: CustomEntry): component is Component {
  return component !== undefined && "entry" in component && component.entry === entry;
}

/** Scope native transcript hooks to sessions that actually loaded this extension. */
export function installMessageCards(pi: ExtensionAPI, interactivePrototype: object, owner: object): void {
  const globals = globalThis as Record<string, unknown>;
  const shared = (globals[HOOKS_KEY] ??= { owners: new WeakMap(), patched: new WeakSet(), decorate: decorateMessage }) as Hooks;
  shared.decorate = decorateMessage;
  const binding: Binding = { pending: new Map() };
  shared.owners.set(owner, binding);
  pi.on("session_start", (_event, ctx) => {
    // Old cards can repaint after their session ctx expires; retain only the UI theme source.
    const ui = ctx.hasUI && (!("mode" in ctx) || ctx.mode === "tui") ? ctx.ui : undefined;
    binding.theme = ui ? () => ui.theme : undefined;
    // /reload rebuilds the transcript before session_start supplies its UI context.
    if (binding.theme) {
      for (const [component, message] of binding.pending) shared.decorate(component, message, binding.theme);
    }
    binding.pending.clear();
  });
  if (shared.patched.has(interactivePrototype)) return;
  const methods = interactivePrototype as Record<string, unknown>;
  const originalAdd = methods.addMessageToChat;
  const originalEvent = methods.handleEvent;
  if (typeof originalAdd !== "function" || typeof originalEvent !== "function") return;
  methods.addMessageToChat = function(this: Host, message: Message, ...args: unknown[]) {
    const extension = message.role === "custom" && message.customType !== TEAM_MESSAGE;
    const binding = extension || message.role === "user" || message.role === "assistant" ? bindingFor(shared, this) : undefined;
    const first = this.chatContainer.children.length;
    const result = originalAdd.call(this, message, ...args);
    if (binding) {
      for (const component of this.chatContainer.children.slice(first)) {
        if (extension ? component instanceof CustomMessageComponent : component instanceof UserMessageComponent || component instanceof AssistantMessageComponent) {
          attachCard(shared, binding, component, message);
        }
      }
    }
    return result;
  };
  const originalAddEntry = methods.addCustomEntryToChat;
  if (typeof originalAddEntry === "function") {
    methods.addCustomEntryToChat = function(this: Host, entry: CustomEntry, ...args: unknown[]) {
      const binding = entry.customType === TEAM_MESSAGE ? undefined : bindingFor(shared, this);
      const first = this.chatContainer.children.length;
      const result = originalAddEntry.call(this, entry, ...args);
      const children = this.chatContainer.children;
      if (binding && children.length === first + 1) {
        // Pi adds one component at the tail, or immediately before the live assistant.
        let component = children[first];
        if (!isEntryComponent(component, entry) && this.streamingComponent) {
          component = children[children.lastIndexOf(this.streamingComponent) - 1];
        }
        if (isEntryComponent(component, entry)) attachCard(shared, binding, component, { role: "custom", timestamp: Date.parse(entry.timestamp) });
      }
      return result;
    };
  }
  methods.handleEvent = function(this: Host, event: { type: string; message?: Message }, ...args: unknown[]) {
    const result = originalEvent.call(this, event, ...args);
    if (event.type !== "message_start" || event.message?.role !== "assistant") return result;
    const message = event.message;
    const attach = () => {
      const binding = bindingFor(shared, this);
      if (binding?.theme && this.streamingComponent) shared.decorate(this.streamingComponent, message, binding.theme);
    };
    attach();
    // The first event may await native init before creating its streaming component.
    return Promise.resolve(result).then((value) => { attach(); return value; });
  };
  shared.patched.add(interactivePrototype);
}
