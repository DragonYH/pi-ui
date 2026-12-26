import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import type { Component, Container } from "@earendil-works/pi-tui";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { CardFrameCache, cardEdge, cardRail } from "./card-frame.ts";

const HOOKS_KEY = "@rokiy/pi-ui:menu-panel-hooks";
const decorated = new WeakSet<Component>();
interface Binding { theme?: () => Theme }
interface Host {
  session: { extensionRunner?: { extensions: { messageRenderers?: Map<string, unknown> }[] } };
  editor: Component;
  defaultEditor: Component;
  editorContainer: Container;
}
interface Hooks {
  owners: WeakMap<object, Binding>;
  prototypes: WeakSet<object>;
  containers: WeakSet<object>;
  decorate: typeof decorateMenu;
}

/** Decorate in place so native focus, IME, input, disposal and dialog identities survive. */
export function decorateMenu(component: Component, getTheme: () => Theme): void {
  if (decorated.has(component)) return;
  decorated.add(component);
  const nativeRender = component.render;
  const nativeInvalidate = component.invalidate;
  const nativeMouse = component.handleMouse;
  const frame = new CardFrameCache();
  let layout: { width: number; height: number; start: number; count: number; framed: boolean } | undefined;
  component.invalidate = function() {
    frame.invalidate();
    nativeInvalidate.call(this);
  };
  component.render = function(width) {
    const available = Math.max(0, Math.floor(width) - 1);
    layout = undefined;
    if (!available) return [];
    if (available < 6) return nativeRender.call(this, available).map(line => truncateToWidth(line, available, ""));
    const innerWidth = available - 4;
    const rows = nativeRender.call(this, innerWidth);
    const theme = getTheme();
    let start = 0;
    let end = rows.length;
    const plain = (index: number) => stripVTControlCharacters(rows[index]).trim();
    while (start < end && !plain(start)) start++;
    while (end > start && !plain(end - 1)) end--;
    if (start === end) return [];
    // Custom extensions may already supply a complete frame. Keep their own layout.
    if (/^[╭┌].*[╮┐]$/.test(plain(start)) && /^[╰└].*[╯┘]$/.test(plain(end - 1))) {
      const native = nativeRender.call(this, width);
      layout = { width, height: native.length, start: 0, count: native.length, framed: false };
      return native;
    }
    // Replace native DynamicBorder rows while retaining every content row and its offset.
    if (/^─+$/.test(plain(start))) start++;
    if (end > start && /^─+$/.test(plain(end - 1))) end--;
    layout = { width: innerWidth, height: rows.length, start, count: end - start, framed: true };
    const keys = [width, theme];
    const cached = frame.get(keys, rows);
    if (cached) return cached;
    return frame.set(keys, rows, [
      cardEdge(available, "╭", "╮", "", theme),
      ...rows.slice(start, end).map(line => cardRail(line, available, theme)),
      cardEdge(available, "╰", "╯", "", theme),
    ]);
  };
  if (nativeMouse) component.handleMouse = function(event) {
    if (!layout) return undefined;
    if (!layout.framed) return nativeMouse.call(this, event);
    if (event.x < 2 || event.x >= layout.width + 2 || event.y < 1 || event.y >= layout.count + 1) return undefined;
    frame.invalidate();
    return nativeMouse.call(this, { ...event, x: event.x - 2, y: event.y - 1 + layout.start, width: layout.width, height: layout.height });
  };
}

function bindingFor(hooks: Hooks, host: Host): Binding | undefined {
  for (const extension of host.session?.extensionRunner?.extensions ?? []) {
    for (const renderer of extension.messageRenderers?.values() ?? []) {
      if (typeof renderer !== "function") continue;
      const binding = hooks.owners.get(renderer);
      if (binding) return binding;
    }
  }
  return undefined;
}

/** The editor slot is shared by built-in selectors, nested settings and extension dialogs. */
export function installMenuPanels(pi: ExtensionAPI, interactivePrototype: object, owner: object): void {
  const globals = globalThis as Record<string, unknown>;
  const shared = (globals[HOOKS_KEY] ??= {
    owners: new WeakMap(), prototypes: new WeakSet(), containers: new WeakSet(), decorate: decorateMenu,
  }) as Hooks;
  shared.decorate = decorateMenu;
  const binding: Binding = {};
  shared.owners.set(owner, binding);
  pi.on("session_start", (_event, ctx) => {
    const ui = ctx.hasUI && (!("mode" in ctx) || ctx.mode === "tui") ? ctx.ui : undefined;
    binding.theme = ui ? () => ui.theme : undefined;
  });
  if (shared.prototypes.has(interactivePrototype)) return;
  const methods = interactivePrototype as Record<string, unknown>;
  const original = methods.setCustomEditorComponent;
  if (typeof original !== "function") return;
  methods.setCustomEditorComponent = function(this: Host, ...args: unknown[]) {
    const result = original.apply(this, args);
    const container = this.editorContainer;
    if (!bindingFor(shared, this)?.theme || !container || shared.containers.has(container)) return result;
    shared.containers.add(container);
    const addChild = container.addChild;
    container.addChild = (component) => {
      const theme = bindingFor(shared, this)?.theme;
      if (theme && component !== this.editor && component !== this.defaultEditor) shared.decorate(component, theme);
      return addChild.call(container, component);
    };
    return result;
  };
  shared.prototypes.add(interactivePrototype);
}
