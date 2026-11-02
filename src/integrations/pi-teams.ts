import { stripVTControlCharacters } from "node:util";
import { getMarkdownTheme, type ExtensionAPI, type ExtensionUIContext, type Theme } from "@earendil-works/pi-coding-agent";
import { Markdown, Text, type Component } from "@earendil-works/pi-tui";
import { CardFrameCache, cardEdge, cardRail } from "../card-frame.ts";
import { decorateMessage } from "../message-cards.ts";

export const TEAM_MESSAGE = "pi-teams.message";
const TEAM_WIDGET = "pi-teams";
const HOOKS_KEY = "@rokiy/pi-ui:team-renderer-hooks";
type Renderer = Parameters<ExtensionAPI["registerMessageRenderer"]>[1];
type Status = "idle" | "queued" | "starting" | "working" | "waiting" | "stopping" | "paused" | "error";
interface TeamMember {
  name: string; role: string; leader: boolean; status: Status;
  taskId?: string; health?: string; wait?: { reason: string }; suspended?: boolean; run?: unknown;
}
interface TeamTask { title: string; status: string }
/** The versioned public pi-teams projection; no dependency on its implementation. */
export interface TeamProjection {
  version: 1; teamId: string; name?: string; mode: "running" | "paused" | "stopped"; seq: number;
  members: Record<string, TeamMember>;
  tasks: Record<string, TeamTask>;
  workItems: Record<string, { status: string }>;
}
const statuses: Record<Status, string> = {
  idle: "空闲", queued: "排队", starting: "启动中", working: "工作中", waiting: "等待", stopping: "停止中", paused: "已暂停", error: "异常",
};
const modes = { running: "运行中", paused: "已暂停", stopped: "已停止" };

function safeText(value: string): string {
  // Team content is plain text, never terminal commands or inherited ANSI styling.
  // eslint-disable-next-line no-control-regex
  return stripVTControlCharacters(value.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}
function label(value: string): string { return safeText(value).replace(/\s+/g, " ").trim(); }
function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
function isProjection(value: unknown): value is TeamProjection {
  return record(value) && value.version === 1 && typeof value.teamId === "string"
    && typeof value.seq === "number" && typeof value.mode === "string" && Object.hasOwn(modes, value.mode)
    && record(value.members) && Object.values(value.members).every(member => record(member)
      && typeof member.name === "string" && typeof member.role === "string"
      && typeof member.status === "string" && Object.hasOwn(statuses, member.status))
    && record(value.tasks) && Object.values(value.tasks).every(task => record(task) && typeof task.title === "string" && typeof task.status === "string")
    && record(value.workItems) && Object.values(value.workItems).every(item => record(item) && typeof item.status === "string");
}

export const renderTeamMessage: Renderer = (message, _options, theme) => {
  const details = record(message.details) ? message.details : undefined;
  const chat = details && typeof details.senderId === "string" && typeof details.senderName === "string" && typeof details.text === "string" ? details : undefined;
  const fallback = typeof message.content === "string" ? message.content : message.content.filter(part => part.type === "text").map(part => part.text).join("\n");
  const body = new Markdown(safeText(chat ? chat.text as string : fallback), 0, 0, getMarkdownTheme());
  const user = chat?.senderId === "director";
  const system = chat?.senderId === "system" || chat?.kind === "system";
  decorateMessage(body, {
    role: user ? "user" : "assistant",
    timestamp: typeof chat?.createdAt === "number" ? chat.createdAt : message.timestamp,
  }, () => theme, {
    title: chat ? label(chat.senderName as string) || "团队" : "团队",
    color: user ? "thinkingHigh" : system ? "borderAccent" : "success",
    // The native CustomMessageComponent already inserts the transcript spacer.
    gap: 0,
  });
  return body;
};

function memberLine(member: TeamMember, state: TeamProjection, theme: Theme): string {
  const task = member.taskId ? state.tasks[member.taskId] : undefined;
  const detail = member.health || member.wait?.reason || task?.title || member.role;
  const color = member.health || member.status === "error" ? "error"
    : member.suspended || member.status === "waiting" || member.status === "paused" ? "warning"
    : member.run || member.status === "working" || member.status === "starting" ? "success" : "muted";
  const status = member.suspended ? "已停止" : statuses[member.status];
  return theme.fg(member.leader ? "accent" : "muted", `${member.leader ? "◆" : "·"} ${label(member.name)}`)
    + "  " + theme.fg(color, status) + "  " + theme.fg("muted", label(detail));
}

export function renderTeamPanel(state: TeamProjection, width: number, theme: Theme, height = 40): string[] {
  const size = Math.max(0, Math.floor(width) - 1);
  if (!size) return [];
  const members = Object.values(state.members).sort((a, b) => Number(b.leader) - Number(a.leader));
  const running = members.filter(member => member.run).length;
  const queued = members.filter(member => member.status === "queued").length;
  const tasks = Object.values(state.tasks).filter(task => task.status !== "cancelled");
  const accepted = tasks.filter(task => task.status === "accepted").length;
  const submitted = tasks.filter(task => task.status === "submitted").length;
  const items = Object.values(state.workItems).filter(item => item.status !== "cancelled" && item.status !== "removed");
  const delivered = items.filter(item => item.status === "delivered" || item.status === "completed").length;
  const summary = [`${members.length} 位成员`, `执行 ${running}`, `排队 ${queued}`];
  if (tasks.length) summary.push(`任务 ${accepted}/${tasks.length}${submitted ? ` · 待验收 ${submitted}` : ""}`);
  if (items.length) summary.push(`交付 ${delivered}/${items.length}`);
  const summaryRows = new Text(theme.fg("muted", summary.join(" · ")), 0, 0).render(Math.max(1, size - 4));
  const maximum = Math.max(1, Math.floor(height / 3) - 3 - summaryRows.length);
  const rows = members.slice(0, maximum).map(member => memberLine(member, state, theme));
  if (members.length > maximum) rows.push(theme.fg("dim", `… 另有 ${members.length - maximum} 位成员 · /team 查看全部`));
  const modeColor = state.mode === "running" ? "success" : "warning";
  const title = theme.fg("accent", theme.bold(`团队 · ${label(typeof state.name === "string" ? state.name : state.teamId)}`))
    + " · " + theme.fg(modeColor, modes[state.mode]);
  return [
    cardEdge(size, "╭", "╮", title, theme),
    ...summaryRows.map(row => cardRail(row, size, theme)),
    ...rows.map(row => cardRail(row, size, theme)),
    cardEdge(size, "╰", "╯", theme.fg("dim", "/team 菜单"), theme, "borderAccent", "right"),
  ];
}

/** Prefer our renderer only in runners that loaded pi-ui, regardless of extension order. */
function installRenderer(runnerPrototype: object, renderer: Renderer): void {
  interface Runner { extensions: { messageRenderers: Map<string, Renderer> }[] }
  interface Hooks { owners: WeakSet<object>; patched: WeakSet<object> }
  const globals = globalThis as Record<string, unknown>;
  const shared = (globals[HOOKS_KEY] ??= { owners: new WeakSet(), patched: new WeakSet() }) as Hooks;
  shared.owners.add(renderer);
  if (shared.patched.has(runnerPrototype)) return;
  const methods = runnerPrototype as Record<string, unknown>;
  const original = methods.getMessageRenderer;
  if (typeof original !== "function") return;
  methods.getMessageRenderer = function(this: Runner, customType: string) {
    if (customType === TEAM_MESSAGE) {
      for (const extension of this.extensions) {
        const candidate = extension.messageRenderers.get(customType);
        if (candidate && shared.owners.has(candidate)) return candidate;
      }
    }
    return original.call(this, customType);
  };
  shared.patched.add(runnerPrototype);
}

export function registerTeamUI(pi: ExtensionAPI, runnerPrototype: object): void {
  // Each load owns a distinct identity, including /reload in the same process.
  const renderer: Renderer = (...args) => renderTeamMessage(...args);
  pi.registerMessageRenderer(TEAM_MESSAGE, renderer);
  installRenderer(runnerPrototype, renderer);
  let unsubscribe: (() => void) | undefined;
  let ui: ExtensionUIContext | undefined;
  let state: TeamProjection | undefined;
  pi.on("session_start", (_event, ctx) => {
    unsubscribe?.(); unsubscribe = undefined;
    ui = ctx.hasUI && (!("mode" in ctx) || ctx.mode === "tui") ? ctx.ui : undefined;
    state = undefined;
    if (!ui) return;
    unsubscribe = pi.events.on("pi-teams:state", value => {
      if (!ui || !isProjection(value)) return;
      // Sequences are local to a team; a newly selected team can start at a lower seq.
      if (state?.teamId === value.teamId && value.seq < state.seq) return;
      state = value;
      // TeamView sets this same key before broadcasting, so there is only one panel.
      ui.setWidget(TEAM_WIDGET, (tui, theme): Component => {
        const frame = new CardFrameCache();
        return {
          render(width) {
            const keys = [state, width, theme, tui.terminal.rows];
            return frame.get(keys, []) ?? frame.set(keys, [], state ? renderTeamPanel(state, width, theme, tui.terminal.rows) : []);
          },
          invalidate() { frame.invalidate(); },
        };
      });
    });
  });
  pi.on("session_shutdown", () => {
    unsubscribe?.(); unsubscribe = undefined;
    ui?.setWidget(TEAM_WIDGET, undefined);
    ui = undefined;
    state = undefined;
  });
}
