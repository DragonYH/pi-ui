import { modelsAreEqual } from "@earendil-works/pi-ai";
import { VERSION, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, truncateToWidth, type Keybinding, type KeybindingsManager, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { cardEdge, cardRail } from "./card-frame.ts";
import { PI_LOGO } from "./startup/progress.ts";
import { formatVersionChange } from "./update-notices.ts";
import { GRID_COLUMN_GAP } from "./welcome-layout.ts";

const LOGO_TOP_PADDING = 2;
const LOGO_BOTTOM_PADDING = 1;
// Terminal cells are roughly twice as tall as they are wide.
const LOGO_HORIZONTAL_PADDING = LOGO_TOP_PADDING * 2;
const LOGO_WIDTH = Math.max(...PI_LOGO.map(visibleWidth));
// The outer frame supplies one space and the pane gutter supplies the rest.
export const WELCOME_BRAND_WIDTH = LOGO_WIDTH + 2 * LOGO_HORIZONTAL_PADDING + 1 - GRID_COLUMN_GAP;
// Leave one cell before the pane rail after a normally sized count.
const WELCOME_COUNT_WIDTH = WELCOME_BRAND_WIDTH + GRID_COLUMN_GAP - 3;

export interface WelcomeModelScope {
  models: ExtensionContext["scopedModels"];
  active: ExtensionContext["model"];
}

export interface WelcomeChrome {
  keybindings?: Pick<KeybindingsManager, "getKeys">;
  expanded?: boolean;
  scope?: WelcomeModelScope;
}

function formatWelcomeKey(id: string): string {
  return id.split("+").map((part) => {
    if (part === "escape" || part === "esc") return "Esc";
    return part.charAt(0).toUpperCase() + part.slice(1);
  }).join("+");
}

function keys(chrome: WelcomeChrome, id: Keybinding, fallback = ""): string {
  return chrome.keybindings ? chrome.keybindings.getKeys(id).map(formatWelcomeKey).join("/") : fallback;
}

function keycap(key: string, label: string, theme: Theme, secondary = false): string {
  const cap = theme.fg("muted", "[") + theme.bold(theme.fg("accent", key)) + theme.fg("muted", "]");
  return theme.bg("selectedBg", cap) + (label ? theme.fg(secondary ? "muted" : "text", ` ${label}`) : "");
}

/** Pack whole entries first; oversized entries wrap on their own. Keep indices for the model-cycle viewport. */
function flowRows(items: string[], separator: string, width: number, avoidOrphan = false) {
  const rows: { text: string; index: number }[][] = [];
  let row: (typeof rows)[number] = [];
  let remaining = width;
  const gap = visibleWidth(separator);
  for (const [index, item] of items.entries()) {
    const itemWidth = visibleWidth(item);
    if (row.length && itemWidth + gap > remaining) {
      rows.push(row);
      row = [];
      remaining = width;
    }
    if (itemWidth > width) {
      rows.push(...wrapTextWithAnsi(item, width).map((text) => [{ text, index }]));
      continue;
    }
    remaining -= itemWidth + (row.length ? gap : 0);
    row.push({ text: item, index });
  }
  if (row.length) rows.push(row);
  const last = rows.at(-1);
  const previous = rows.at(-2);
  if (avoidOrphan && last?.length === 1 && previous && previous.length >= 3 &&
    visibleWidth(previous.at(-1)!.text) + gap + visibleWidth(last[0].text) <= width) {
    last.unshift(previous.pop()!);
  }
  return rows.map((row) => ({ text: row.map(({ text }) => text).join(separator), first: row[0].index, last: row.at(-1)!.index }));
}

export function flowWelcomeEntries(items: string[], separator: string, width: number, avoidOrphan = false): string[] {
  return flowRows(items, separator, width, avoidOrphan).map(({ text }) => text);
}

export function welcomeRibbon(title: string, theme: Theme, count?: number, width: number | "pane" = WELCOME_COUNT_WIDTH): string {
  const label = theme.fg("accent", "▎ ") + theme.bold(theme.fg("text", title));
  if (count === undefined) return label;
  const badge = theme.fg("muted", `‹${String(count).padStart(2, "0")}›`);
  const badgeWidth = visibleWidth(badge);
  const gap = WELCOME_COUNT_WIDTH - visibleWidth(label) - badgeWidth;
  if (gap >= 0 && (width === "pane" || width >= WELCOME_COUNT_WIDTH)) return label + " ".repeat(gap) + badge;
  // Use the spare cell before the rail before shortening the title; keep the whole count.
  if (width === "pane") return truncateToWidth(label, WELCOME_COUNT_WIDTH + 1 - badgeWidth, "…") + badge;
  return label + "  " + badge;
}

export function renderWelcomeRibbon(label: string, width: number, theme: Theme, action?: string): string[] {
  if (action) {
    const inline = label + theme.fg("dim", "  ·  ") + action;
    if (visibleWidth(inline) <= width) return [inline];
    const inset = visibleWidth(action) + 2 <= width ? "  " : "";
    return [...wrapTextWithAnsi(label, width), ...wrapTextWithAnsi(inset + action, width)];
  }
  const room = width - visibleWidth(label);
  return room >= 4
    ? [label + theme.fg("dim", `  ${"─".repeat(Math.min(room - 2, 8))}`)]
    : wrapTextWithAnsi(label, width);
}

export function renderWelcomeVersion(theme: Theme, latestPiVersion?: string): string {
  return theme.fg("muted", "Pi ") + formatVersionChange(VERSION, latestPiVersion, theme);
}

/** The rail occupies the third cell of the gap and remains aligned between sections. */
export function joinWelcomePanes(left: string[], leftWidth: number, right: string[], theme: Theme): string[] {
  const height = Math.max(left.length, right.length);
  return Array.from({ length: height }, (_, index) => {
    const content = left[index] ?? "";
    const rail = height === 1 ? "│" : index === 0 ? "╷" : index === height - 1 ? "╵" : "│";
    const gap = " ".repeat(Math.max(0, leftWidth + GRID_COLUMN_GAP - 2 - visibleWidth(content)));
    return (content + gap + theme.fg("dim", rail) + " " + (right[index] ?? "")).trimEnd();
  });
}

export function renderWelcomeMasthead(theme: Theme, width: number, brandWidth: number, chrome: WelcomeChrome): string[] {
  const controlWidth = brandWidth ? width - brandWidth - GRID_COLUMN_GAP : width;
  const expand = keys(chrome, "app.tools.expand", "Ctrl+O");
  const toggle = expand ? theme.fg("accent", chrome.expanded ? "▾ " : "▸ ") +
    keycap(expand, chrome.expanded ? "fewer keys" : "more keys", theme, true) : undefined;
  const entryPoints: [string, string][] = [["/", "commands"], ["!", "shell"]];
  const sessionKeys: [string, string][] = [
    [keys(chrome, "app.interrupt", "Esc"), "interrupt"],
    [keys(chrome, "app.clear", "Ctrl+C"), "clear"],
    [keys(chrome, "app.exit", "Ctrl+D"), "exit"],
  ];
  const extra: [string, string][] = chrome.expanded ? [
    [keys(chrome, "app.suspend", "Ctrl+Z"), "suspend"],
    [keys(chrome, "tui.editor.deleteToLineEnd", "Ctrl+K"), "delete to line end"],
    [keys(chrome, "app.model.select", "Ctrl+L"), "select model"],
    // Scoped sessions already show the forward binding next to the model list.
    [chrome.scope?.models.length ? "" : keys(chrome, "app.model.cycleForward", "Ctrl+P"), "next model"],
    [keys(chrome, "app.model.cycleBackward", "Shift+Ctrl+P"), "previous model"],
    [keys(chrome, "app.thinking.cycle", "Shift+Tab"), "thinking level"],
    [keys(chrome, "app.thinking.toggle", "Ctrl+T"), "toggle thinking"],
    [keys(chrome, "app.editor.external", "Ctrl+G"), "external editor"],
    [keys(chrome, "app.message.followUp", "Alt+Enter"), "queue follow-up"],
    [keys(chrome, "app.message.dequeue", "Alt+Up"), "edit queued messages"],
    [keys(chrome, "app.clipboard.pasteImage", "Ctrl+V"), "paste image"],
    ["!!", "shell without context"],
    ["Drop files", "attach"],
  ] : [];
  const hintRows = (hints: [string, string][]) =>
    flowWelcomeEntries(hints.filter(([key]) => key).map(([key, label]) => keycap(key, label, theme)), "  ", controlWidth);
  const rowGap = brandWidth ? [""] : [];
  const controls = [
    ...rowGap,
    ...renderWelcomeRibbon(welcomeRibbon("Quick keys", theme), controlWidth, theme, toggle),
    ...rowGap,
    ...hintRows(entryPoints),
    ...rowGap,
    ...hintRows(sessionKeys),
  ];
  const extraRows = hintRows(extra);
  const details = extraRows.length
    ? [...renderWelcomeRibbon(welcomeRibbon("Extra keys", theme), controlWidth, theme), ...extraRows] : [];
  const tip = wrapTextWithAnsi(theme.fg("accent", "› ") + theme.fg("muted", "Ask Pi about its features, docs, or extensions."), controlWidth);
  if (!brandWidth) return [...controls, ...tip, ...(details.length ? ["", ...details] : [])];

  const inset = " ".repeat(LOGO_HORIZONTAL_PADDING - 1);
  const logo = [
    ...Array<string>(LOGO_TOP_PADDING).fill(""),
    ...PI_LOGO.map((line) => inset + line.split(/(█+)/).map((span) =>
      theme.fg(span.startsWith("█") ? "accent" : "muted", span),
    ).join("")),
    ...Array<string>(LOGO_BOTTOM_PADDING).fill(""),
  ];
  // Leave the last line of the logo well free when the guide can fit above it.
  const tipGap = Math.max(1, logo.length - controls.length - tip.length - 1);
  const guide = [...controls, ...Array<string>(tipGap).fill(""), ...tip];
  const continuation = " ".repeat(brandWidth + GRID_COLUMN_GAP);
  const below = [...guide.slice(logo.length), ...(details.length && guide.length >= logo.length ? [""] : []), ...details];
  return [
    ...joinWelcomePanes(logo, brandWidth, guide.slice(0, logo.length), theme),
    ...below.map((line) => line ? continuation + line : ""),
  ];
}

export function sameModel(a: WelcomeModelScope["active"], b: WelcomeModelScope["active"]): boolean {
  return modelsAreEqual(a, b);
}

function modelText(value: string): string {
  return stripTerminalSequences(value).replace(/\p{Cc}/gu, "");
}

function modelEntries(scope: WelcomeModelScope, theme: Theme, numbered = false): string[] {
  const counts = new Map<string, number>();
  const digits = Math.max(2, String(scope.models.length).length);
  for (const { model } of scope.models) counts.set(model.id, (counts.get(model.id) ?? 0) + 1);
  return scope.models.map(({ model, thinkingLevel }, index) => {
    const active = sameModel(scope.active, model);
    const position = numbered ? theme.fg("muted", `${String(index + 1).padStart(digits, "0")} `) : "";
    const origin = (counts.get(model.id) ?? 0) > 1 ? theme.fg("muted", `${modelText(model.provider)}/`) : "";
    const reasoning = thinkingLevel ? theme.fg("muted", `:${thinkingLevel}`) : "";
    const label = position + origin + (active ? theme.bold(theme.fg("accent", modelText(model.id))) : theme.fg("text", modelText(model.id))) + reasoning;
    return active ? theme.bg("selectedBg", theme.fg("accent", " ● ") + label + " ") : label;
  });
}

export function renderWelcomeModelScope(theme: Theme, width: number, chrome: WelcomeChrome): string[] {
  const scope = chrome.scope;
  if (!scope?.models.length) return [];
  const cycle = keys(chrome, "app.model.cycleForward", "Ctrl+P");
  return [
    ...renderWelcomeRibbon(welcomeRibbon("Model scope", theme, scope.models.length, width), width, theme, cycle ? keycap(cycle, "next model", theme, true) : undefined),
    ...flowWelcomeEntries(modelEntries(scope, theme), theme.fg("dim", "  ·  "), width, true),
  ];
}

/** Use the welcome card's frame, with explicit forward order and a bounded viewport above the editor. */
export function renderModelCycle(theme: Theme, width: number, height: number, chrome: WelcomeChrome & { scope: WelcomeModelScope }): string[] {
  if (width < 1) return [];
  const title = theme.bold(theme.fg("accent", "Model cycle"));
  const labelWidth = width - 6;
  const fitsEdge = (label: string) => visibleWidth(label) <= labelWidth;
  const framed = fitsEdge(title);
  const room = width - (framed ? 4 : 0);
  const scope = chrome.scope;
  const activeIndex = scope.models.findIndex(({ model }) => sameModel(scope.active, model));
  const outside = activeIndex < 0 && scope.active
    ? theme.fg("muted", "Current (outside rotation): ") + theme.fg("accent", modelText(`${scope.active.provider}/${scope.active.id}`)) : "";
  const rows = flowRows(modelEntries(scope, theme, true), theme.fg("dim", "  →  "), room);
  const budget = Math.max(2, Math.min(8, Math.floor(height / 4) - (framed ? 2 : 0)));
  const activeRow = rows.findIndex(({ first, last }) => first <= activeIndex && activeIndex <= last);
  const start = Math.max(0, Math.min(rows.length - budget, activeRow - Math.floor(budget / 2)));
  const shown = rows.slice(start, start + budget);
  const body = [...shown.map(({ text }) => text), ...(outside ? [outside] : [])];
  let note = "";
  let shortNote = "";
  if (rows.length > budget) {
    const range = `${shown[0].first + 1}–${shown.at(-1)!.last + 1}`;
    note = `… ${range} of ${scope.models.length}`;
    shortNote = `${range}/${scope.models.length}`;
  } else if (!rows.length) {
    note = "No models available to cycle.";
    shortNote = "No models";
  }
  if (!framed) {
    return [title, ...body, ...(shortNote ? [theme.fg("muted", shortNote)] : [])].map((line) => truncateToWidth(line, width));
  }

  const count = theme.fg("muted", `‹${String(scope.models.length).padStart(2, "0")}›`);
  const titleWithCount = `${title}  ${count}`;
  let top = fitsEdge(titleWithCount) ? titleWithCount : title;
  let bottom = note ? theme.fg("muted", fitsEdge(note) ? note : shortNote) : "";
  const actions = [
    [keys(chrome, "app.model.cycleForward", "Ctrl+P"), "next"],
    [keys(chrome, "app.model.cycleBackward", "Shift+Ctrl+P"), "prev"],
  ].filter(([key]) => key);
  const hints = (compact: boolean) => actions.map(([key, label]) => keycap(key, compact ? "" : label, theme, true)).join("  ");
  const join = (...parts: string[]) => parts.filter(Boolean).join(theme.fg("dim", " · "));
  // When the keycaps cannot share the title rail, try the lower rail before dropping their labels.
  if (actions.length) {
    for (const action of [hints(false), hints(true)]) {
      if (fitsEdge(join(top, action))) { top = join(top, action); break; }
      if (fitsEdge(join(bottom, action))) { bottom = join(bottom, action); break; }
      if (note && fitsEdge(join(top, bottom)) && fitsEdge(action)) {
        top = join(top, bottom);
        bottom = action;
        break;
      }
    }
  }
  return [
    cardEdge(width, "╭", "╮", top, theme),
    ...body.map((line) => cardRail(line, width, theme)),
    cardEdge(width, "╰", "╯", bottom, theme, "borderAccent", "right"),
  ];
}
