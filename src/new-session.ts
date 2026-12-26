import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { cardEdge, cardRail } from "./card-frame.ts";

const HOOK_KEY = Symbol.for("@rokiy/pi-ui:new-session");
const NATIVE_NOTICE = "✓ New session started";

type ThemeSource = () => Theme;
interface Host {
  session?: { extensionRunner?: { extensions?: { messageRenderers?: Map<string, unknown> }[] } };
  chatContainer?: { children: Component[] };
  ui?: { requestRender(): void };
}
interface HookState {
  patched: WeakSet<object>;
  themes: WeakMap<object, ThemeSource>;
  render: typeof renderNewSessionCard;
}

export function renderNewSessionCard(width: number, theme: Theme): string[] {
  // Leave the same space for Pi's scrollbar as the transcript cards.
  const cardWidth = Math.min(56, Math.max(0, width - 1));
  if (!cardWidth) return [];
  const title = theme.bold(theme.fg("text", "New conversation"));
  if (cardWidth < 24) return [truncateToWidth(`◈ ${title}`, cardWidth)];

  const innerWidth = cardWidth - 4;
  const chips = [["/", "commands"], ["!", "shell"], ["/hotkeys", "keys"]].map(([key, caption]) =>
    theme.fg("dim", "[") + theme.bold(theme.fg("accent", key)) + theme.fg("dim", "]") + theme.fg("muted", ` ${caption}`),
  );
  const hints: string[] = [];
  for (const chip of chips) {
    const combined = `${hints.at(-1) ?? ""}  ${chip}`;
    if (hints.length && visibleWidth(combined) <= innerWidth) hints[hints.length - 1] = combined;
    else hints.push(chip);
  }

  return [
    cardEdge(cardWidth, "╭", "╮", theme.bold(theme.fg("accent", "◈ pi-ui")), theme),
    ...[title, ...wrapTextWithAnsi(theme.fg("muted", "Type a prompt to get started."), innerWidth), "", ...hints]
      .map((line) => cardRail(line, cardWidth, theme)),
    cardEdge(cardWidth, "╰", "╯", theme.fg("success", "● Ready"), theme, "borderAccent", "right"),
  ];
}

function themeFor(state: HookState, host: Host): ThemeSource | undefined {
  for (const extension of host.session?.extensionRunner?.extensions ?? []) {
    for (const renderer of extension.messageRenderers?.values() ?? []) {
      if (typeof renderer !== "function") continue;
      const theme = state.themes.get(renderer);
      if (theme) return theme;
    }
  }
  return undefined;
}

/** Restyle the native success row, without taking over the /new command or session creation. */
export function installNewSessionCard(pi: ExtensionAPI, prototype: object, owner: object): void {
  const globals = globalThis as Record<symbol, unknown>;
  const shared = (globals[HOOK_KEY] ??= {
    patched: new WeakSet(), themes: new WeakMap(), render: renderNewSessionCard,
  }) as HookState;
  shared.render = renderNewSessionCard;
  pi.on("session_start", (_event, ctx) => {
    if (!ctx.hasUI || ("mode" in ctx && ctx.mode !== "tui")) return;
    const ui = ctx.ui;
    shared.themes.set(owner, () => ui.theme);
  });

  if (shared.patched.has(prototype)) return;
  const methods = prototype as Record<string, unknown>;
  const original = methods.handleClearCommand;
  if (typeof original !== "function") return;
  methods.handleClearCommand = async function(this: Host, ...args: unknown[]) {
    const previous = this.chatContainer?.children.at(-1);
    const result: unknown = await original.apply(this, args);
    const getTheme = themeFor(shared, this);
    const notice = this.chatContainer?.children.at(-1);
    if (!getTheme || !notice || notice === previous) return result;
    // Cancellation, errors and changes in Pi's native component layout are left alone.
    if (stripVTControlCharacters(notice.render(120).join("\n")).trim() !== NATIVE_NOTICE) return result;
    notice.render = (width) => shared.render(width, getTheme());
    this.ui?.requestRender();
    return result;
  };
  shared.patched.add(prototype);
}
