# User guide

[Home](../README.md) · [Development](./development.md) · [简体中文](./guide.zh-CN.md)

pi-ui gives Pi's terminal interface a welcome dashboard, a rounded editor and cards, and a footer for session status. It works with the theme and keybindings you've chosen in Pi.

## Install and verify

First, follow the [terminal font requirements](../README.md#terminal-font-requirements): choose a monospace font with Nerd Font icons. If icons appear as boxes or borders don't line up, check your terminal's font setting.

- **npm (recommended):** `pi install npm:@rokiy/pi-ui`
- **GitHub:** `pi install git:github.com/DragonYH/pi-ui`
- **Local checkout:**

  ```bash
  git clone https://github.com/DragonYH/pi-ui.git
  cd pi-ui
  pi install ./
  ```

Restart Pi and look for the rounded input box and custom footer. Run `pi` as usual; there's no separate launcher or pi-ui configuration to set up.

## Choose a theme

Pi registers the bundled `catppuccin-dark` theme on install. To use it, open **`/settings` → Theme** and select **`catppuccin-dark`**. Installation does not switch your active theme.

The [Catppuccin Mocha](https://github.com/catppuccin/catppuccin) palette covers Markdown, syntax highlighting, thinking levels, UI elements and HTML export backgrounds. You can keep another Pi theme; the cards and footer use its colors. See [Pi's theme guide](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/themes.md) for more options.

## See what's loaded at startup

- **Welcome dashboard:** On startup or in a new conversation, see the Pi version, quick keys, configured model scope and loaded resources (context files, prompts, themes, skills and extensions). Lists adapt to the terminal width and show installed npm or Git package versions when available.
- **More keys:** Press `Ctrl+O` by default to show or hide extra shortcuts. The dashboard displays your actual bindings, including the next-model shortcut alongside the model scope.
- **Updates:** Pi's background checks can highlight a newer Pi or npm package version in place (for example, `v1.2.0->v1.2.1`). Packages without a dashboard row get a compact notice instead.

To show less at startup, set Pi's `quietStartup` in `settings.json`:

| Value | What you see |
| --- | --- |
| `false` | Full welcome dashboard. |
| `"header"` | Branding, version and quick keys; no resource or model-scope lists. |
| `true` | No welcome dashboard or loading animation. |

### Read the startup progress

During interactive session initialization, a sweep under the Pi logo accompanies a list of extensions with their current state and elapsed time. pi-ui sets up its interface first; the other extensions keep their order. When initialization finishes, the dashboard replaces the progress list. Failures are shown in the list and still reported by Pi.

- Timings cover **session initialization only**, not earlier extension imports or registration. An extension with no session initializer shows `0 ms`. Synchronous work can pause the animation until it finishes.
- `/reload` and session changes start a new timing run. Non-interactive modes skip the animation.

## Switch models

Use `/model` to pick a model or `/scoped-models` to set the rotation list. By default, `Ctrl+P` cycles forward and `Ctrl+Shift+P` cycles backward (`Alt+P` on Windows and WSL). Remapped Pi shortcuts are respected.

- In a conversation, **Model cycle** appears above the editor. It shows Pi's actual order and marks the active model with `●` and a highlight. It uses the available models in your scope, or all available models if you haven't set a scope. Long lists keep the active model in view; provider names distinguish duplicate model IDs.
- The card hides five seconds after the last cycle or when a new turn starts. In a fresh session with a visible model scope, the welcome dashboard updates instead.

## Read session status and running progress

The footer shows provider/model, thinking level, working directory, Git branch, context usage, input/output tokens and API cost. Extension statuses appear on a second line when available. On narrow terminals, fields drop away with priority given to the directory and branch.

The editor's top border shows Pi's spinner and the current phase, from `Connecting` and `Waiting for model` through `Reasoning`, `Responding`, `Preparing tool`, `Running tools` and `Finishing`.

| Spinner color | Time since the last assistant stream update |
| --- | --- |
| Green | Under 10 seconds. |
| Yellow | 10 seconds to under 30 seconds; waiting or idle. |
| Red | 30 seconds or more; a possible stall, not necessarily an error. |

The bottom border shows output tokens and elapsed time for the current run (for example, `↓ 1.2k tokens · 12s`). Counts carry across tool calls. Time spent waiting for the model or a tool is included; before any output, the timer appears after three seconds.

Provider-reported output corrects the live estimate when available, including hidden reasoning but excluding input and cached tokens. Narrow windows may shorten or hide the display.

## Navigate menus and read messages

- **Menus:** `/settings`, `/model`, `/scoped-models`, `/resume`, `/login` and `/logout` use rounded panels, as do nested settings and extension dialogs in the editor area. Search, keyboard selection, text entry and `Esc` to go back keep their normal behavior. Extensions with their own frames keep them.
- **Chat:** Your messages align right and assistant replies align left. Cards fit the content up to two-thirds of the available width, wrapping longer lines. Local `HH:mm:ss` timestamps are on your bottom-right and the assistant's bottom-left and stay the same on reload or resume.
- **Assistant replies:** Streaming, Markdown, code highlighting, links, errors and Pi's thinking controls (`Ctrl+T` by default) still work. Replies containing only tool calls don't create empty message cards.
- **Extension messages:** Visible extension entries such as `pi-subagents` notices get left-aligned `Extension` cards without losing their text, highlights or expand controls. Content with its own frame isn't wrapped again. Custom renderers can use the full transcript width apart from the scrollbar; Pi's Markdown fallback uses the two-thirds limit.

## Inspect tool calls

Tool cards distinguish preparation, queued and running calls, and `done` or `fail` results. Live elapsed time appears after one second and shows tenths of a second; completed calls show the recorded duration, or `—` when unavailable.

| Collapsed output | What stays visible |
| --- | --- |
| Shell | Up to four rows from the end, with any hidden-line hint above. |
| Most other tools | Up to four rows from the beginning, with any hidden-line hint below. |
| Successful `read` | A hidden-line hint instead of file contents. |

- Use Pi's tool expansion shortcut (`Ctrl+O` by default), or click the card in fullscreen mode, to expand or fold the output. Errors keep a preview; truncation warnings and full-log paths are shown separately when available.
- Built-in results retain syntax highlighting and Pi handles images. Native edit diffs and extension tools share the frame, with interactive controls available even when folded.
- Tool cards change the display only, not execution, model context or saved results. Pi versions without the tool-renderer API keep their native tool display.

## Use extension widgets and team mode

Above-editor widgets such as `pi-subagents` and `@juicesharp/rpiv-todo` get themed borders and keep their controls. Borders add no rows to the fullscreen input dock; below-editor widgets aren't changed.

With `pi-teams` also installed, use `/team` to manage the team. Director messages align right, member messages align left and system notices use an accent color. Cards show sender names and recorded times, including in restored history.

- A compatible live panel above the editor shows team mode, member status and current tasks, active and queued members, task acceptance, pending submissions and delivery progress. Open `/team` for the full list on a small terminal.
- Both extension load orders work. The pi-ui team panel requires a `pi-teams` build that publishes `pi-teams:state` v1; newer organizational workbenches draw their own panel. `pi-teams` stays in charge of the coordinator.

## Compatibility

- Verified with **Pi 1.12.0** in both regular and fullscreen terminal modes. The package requires **Node.js 22.19.0 or newer**.
- pi-ui doesn't change which model providers Pi supports. For the team integration, the verified combination was Pi **1.12.0** and `pi-teams` commit `0fa2899`.
