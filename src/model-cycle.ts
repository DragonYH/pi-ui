import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { KeybindingsManager } from "@earendil-works/pi-tui";
import { renderModelCycle, type WelcomeModelScope } from "./welcome-chrome.ts";
import { showsWelcomeModelScope } from "./welcome.ts";

const HOOK_KEY = Symbol.for("@rokiy/pi-ui:model-cycle");
const WIDGET = "pi-ui:model-cycle";
const VISIBLE_MS = 5_000;

type Model = NonNullable<WelcomeModelScope["active"]>;
interface CycleSession {
  extensionRunner?: { extensions?: { messageRenderers?: Map<string, unknown> }[] };
  modelRuntime?: { getAvailableSnapshot(): readonly Model[] };
  scopedModels: WelcomeModelScope["models"];
  model: WelcomeModelScope["active"];
  messages: readonly unknown[];
}
interface Host {
  session?: CycleSession;
  customHeader?: unknown;
  keybindings?: KeybindingsManager;
  ui?: { requestRender(): void };
}

/** Match Pi 1.12's scoped filter and its unscoped snapshot order, without another provider lookup. */
export function getCycleModels(scoped: WelcomeModelScope["models"], available: readonly Model[]): WelcomeModelScope["models"] {
  if (!scoped.length) return available.map((model) => ({ model }));
  const key = (model: Model) => `${model.provider}\0${model.id}`;
  const availableIds = new Set(available.map(key));
  return scoped.filter(({ model }) => availableIds.has(key(model)));
}

class CycleDock {
  private closeCurrent?: () => void;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly ui: ExtensionContext["ui"];

  constructor(ui: ExtensionContext["ui"]) {
    this.ui = ui;
  }

  show(models: WelcomeModelScope["models"], readActive: () => WelcomeModelScope["active"], keybindings?: KeybindingsManager): void {
    this.ui.setWidget(WIDGET, (tui, theme) => {
      const close = () => this.ui.setWidget(WIDGET, undefined);
      let cached: { width: number; height: number; active: WelcomeModelScope["active"]; lines: string[] } | undefined;
      this.closeCurrent = close;
      this.timer = setTimeout(close, VISIBLE_MS);
      this.timer.unref();
      return {
        render: (width) => {
          const height = tui.terminal.rows;
          // Pi updates the model before it finishes broadcasting model_select.
          const active = readActive();
          if (cached?.width === width && cached.height === height && cached.active === active) return cached.lines;
          const lines = renderModelCycle(theme, width, height, { scope: { active, models }, keybindings });
          cached = { width, height, active, lines };
          return lines;
        },
        invalidate() { cached = undefined; },
        dispose: () => {
          if (this.closeCurrent !== close) return;
          clearTimeout(this.timer);
          this.timer = undefined;
          this.closeCurrent = undefined;
        },
      };
    }, { placement: "aboveEditor" });
  }

  clear(): void {
    this.closeCurrent?.();
  }
}

interface HookState {
  patched: WeakSet<object>;
  docks: WeakMap<object, CycleDock>;
  inCycle: WeakMap<Host, { session: CycleSession; dock: CycleDock; pending: number }>;
  show: typeof showCycleStatus;
}

function dockFor(state: HookState, session: CycleSession | undefined): CycleDock | undefined {
  for (const extension of session?.extensionRunner?.extensions ?? []) {
    for (const renderer of extension.messageRenderers?.values() ?? []) {
      if (typeof renderer !== "function") continue;
      const dock = state.docks.get(renderer);
      if (dock) return dock;
    }
  }
  return undefined;
}

function showCycleStatus(state: HookState, host: Host, message: string): boolean {
  const cycle = state.inCycle.get(host);
  const session = host.session;
  if (!session || !cycle || cycle.session !== session || dockFor(state, session) !== cycle.dock) return false;

  // A prior async cycle can report after another keypress has already changed the model.
  // Use the live model for the highlight, not the name echoed by that status.
  const switched = message.startsWith("Switched to ");
  const noNext = message === (session.scopedModels.length ? "Only one model in scope" : "Only one model available");
  if (!switched && !noNext) return false;

  const available = session.modelRuntime?.getAvailableSnapshot();
  if (!available) return false;
  const models = getCycleModels(session.scopedModels, available);
  // In a fresh scoped session the welcome panel already shows the same live list.
  if (!session.messages.length && showsWelcomeModelScope(host.customHeader, models)) {
    if (switched) host.ui?.requestRender();
    return switched;
  }

  cycle.dock.show(models, () => session.model, host.keybindings);
  return true;
}

/** Bridge Pi's native shortcut and success/no-op feedback; never select a model here. */
export function installModelCycle(pi: ExtensionAPI, prototype: object, owner: object): void {
  const globals = globalThis as Record<symbol, unknown>;
  const state = (globals[HOOK_KEY] ??= {
    patched: new WeakSet(), docks: new WeakMap(), inCycle: new WeakMap(), show: showCycleStatus,
  }) as HookState;
  state.show = showCycleStatus;

  let dock: CycleDock | undefined;
  const clear = () => dock?.clear();
  pi.on("session_start", (_event, ctx) => {
    clear();
    dock = ctx.hasUI && ctx.mode === "tui" ? new CycleDock(ctx.ui) : undefined;
    if (dock) state.docks.set(owner, dock);
    else state.docks.delete(owner);
  });
  pi.on("session_shutdown", () => {
    clear();
    state.docks.delete(owner);
    dock = undefined;
  });
  pi.on("before_agent_start", clear);
  pi.on("session_tree", clear);
  pi.on("model_select", (event) => {
    if (event.source !== "cycle") clear();
  });

  if (state.patched.has(prototype)) return;
  const methods = prototype as Record<string, unknown>;
  const cycleModel = methods.cycleModel;
  const showStatus = methods.showStatus;
  if (typeof cycleModel !== "function" || typeof showStatus !== "function") return;

  methods.cycleModel = async function(this: Host, ...args: unknown[]) {
    const session = this.session;
    const dock = dockFor(state, session);
    if (!session || !dock) return cycleModel.apply(this, args);
    let cycle = state.inCycle.get(this);
    if (!cycle || cycle.session !== session || cycle.dock !== dock) {
      cycle = { session, dock, pending: 0 };
      state.inCycle.set(this, cycle);
    }
    cycle.pending += 1;
    try {
      return await cycleModel.apply(this, args);
    } finally {
      cycle.pending -= 1;
      if (!cycle.pending && state.inCycle.get(this) === cycle) state.inCycle.delete(this);
    }
  };
  methods.showStatus = function(this: Host, message: string, ...args: unknown[]) {
    if (!state.show(state, this, message)) return showStatus.call(this, message, ...args);
  };
  state.patched.add(prototype);
}
