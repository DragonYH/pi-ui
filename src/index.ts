import { ExtensionRunner, InteractiveMode, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installNativeStartup } from "./startup/native.ts";
import { registerMessageRenderer, setupCustomUI } from "./ui.ts";
import { registerWorkingIndicator } from "./working.ts";
import { registerToolCards } from "./tool-cards.ts";
import { installMessageCards } from "./message-cards.ts";
import { registerTeamUI } from "./integrations/pi-teams.ts";

export default function (pi: ExtensionAPI) {
  const renderer = registerMessageRenderer(pi);
  installNativeStartup(ExtensionRunner.prototype, InteractiveMode.prototype, renderer);
  installMessageCards(pi, InteractiveMode.prototype, renderer);
  registerTeamUI(pi, ExtensionRunner.prototype);
  const working = registerWorkingIndicator(pi);
  registerToolCards(pi);
  pi.on('session_start', async (event, ctx) => {
    if (ctx.hasUI && (!("mode" in ctx) || ctx.mode === "tui")) setupCustomUI(pi, ctx, event.reason, working);
  });
}
