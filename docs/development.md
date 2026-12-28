# Development

[Home](../README.md) · [User guide](./guide.md) · [简体中文](./development.zh-CN.md)

## Local setup

Use Node.js 22.19.0 or later. The dev dependencies pin Pi 1.12.0, tested in both regular and fullscreen TUI modes. Pi supplies the runtime peer dependencies and loads the TypeScript source through jiti; there is no build step.

```sh
git clone https://github.com/DragonYH/pi-ui.git
cd pi-ui
npm ci
pi install ./
```

Run the remaining commands from the repository root. `pi install ./` registers this checkout as a local package with the `pi` on your `PATH`; run `/reload` in Pi to pick up source changes.

## Source map

| Path | Responsibility |
| --- | --- |
| [`src/index.ts`](../src/index.ts), [`src/ui.ts`](../src/ui.ts) | Extension registration, custom message renderer, and interactive editor, footer, and welcome setup. |
| [`src/startup/`](../src/startup/) | Hooks for Pi's native startup and session rebind, extension initialization timings, and the loading animation. |
| [`src/welcome.ts`](../src/welcome.ts), [`src/welcome-chrome.ts`](../src/welcome-chrome.ts), [`src/welcome-layout.ts`](../src/welcome-layout.ts) | Native resource panel bridge, welcome content, and layout shared with the startup view. |
| [`src/resource-versions.ts`](../src/resource-versions.ts), [`src/update-notices.ts`](../src/update-notices.ts) | Local package metadata and compact notices from Pi's update checks. |
| [`src/editor.ts`](../src/editor.ts), [`src/footer.ts`](../src/footer.ts), [`src/working.ts`](../src/working.ts), [`src/model-cycle.ts`](../src/model-cycle.ts) | Boxed editor, model and usage footer, run progress, and transient model-cycle feedback. |
| [`src/message-cards.ts`](../src/message-cards.ts), [`src/tool-cards.ts`](../src/tool-cards.ts), [`src/widget-cards.ts`](../src/widget-cards.ts), [`src/card-frame.ts`](../src/card-frame.ts) | Transcript, tool, and widget frames around native content; tool cards keep native diffs and extension renderers. |
| [`src/menu-panels.ts`](../src/menu-panels.ts), [`src/integrations/pi-teams.ts`](../src/integrations/pi-teams.ts) | Native menus and dialogs, plus the optional pi-teams message and live-panel integration. |

## Lifecycle and key events

pi-ui adds components to Pi's existing TUI rather than launching a second renderer. The startup hook adapts `InteractiveMode` and `ExtensionRunner` in process: it times extension initialization during `session_start` and runs pi-ui first for that dispatch only. Pi still owns the event dispatcher and its error handling; no installed files or settings are patched.

| Event | Handling |
| --- | --- |
| `session_start` | In interactive TUI sessions, `setupCustomUI()` installs the boxed editor, footer, and welcome header. The working indicator binds to the session UI and transcript cards acquire its theme. |
| `agent_start` / `agent_end` | Reset output totals and start timing at agent start; stop timing and clear the working indicator at agent end. Both request a redraw. |
| `turn_start` / `before_provider_request` / `after_provider_response` | Show connection progress and switch to waiting for the model after a successful response. |
| `message_start` / `message_update` / `message_end` | Estimate assistant output tokens from text, reasoning, and tool-call deltas, reconcile with provider usage when available, and roll the result into the run total. |
| `tool_execution_start` / `tool_execution_end` | Switch to the tool phase on start and track live elapsed time on top-level tool cards until they complete. |
| `thinking_level_select` | Request a redraw so the footer reflects the new thinking level. |
| `session_shutdown` | Dispose of startup and working timers, clear the captured UI context, and drop the render callback. |

## Tests

```sh
npm test
npm run typecheck
npm run lint
```

`npm test` runs `tests/*.test.ts` and includes checks using Pi's real SDK event emitter for startup ordering, timing, errors, and layout. For native TUI regression checks, use a POSIX system with PTYs, Python 3, and Pi on `PATH`. The PTY tests use isolated fixtures without model requests in regular and fullscreen mode.

| Entry point | Coverage |
| --- | --- |
| `python3 tests/startup-pty.py` | Startup and initialization failures, quiet modes, `/new`, `/reload`, and remapped keys. |
| `python3 tests/menu-panels-pty.py` | Slash completion, nested settings, selectors, dialogs, resizing, and reload. |
| `python3 tests/model-cycle-pty.py` | Native model cycling and its status panel above the editor. |
| `python3 tests/working-pty.py` | Working phases, timer, token totals, and spinner state. |
| `python3 tests/tool-cards-pty.py` | Message and tool cards, expansion, and transcript reload. |
| `node tests/message-cards-runtime.mjs` / `node tests/tool-cards-runtime.mjs` | Pi's installed extension loader and native components across themes, widths, and render states. |

For pi-teams integration, run `python3 tests/pi-teams-pty.py` and `node tests/pi-teams-runtime.mjs`; both accept the path to a built pi-teams `dist/index.js` and default to `../pi-teams/dist/index.js`. Runtime previews and PTY captures go under `.pi/`. Rerun the relevant native checks when upgrading Pi: the hooks depend on its event and UI implementation.

## Add a theme

Add a JSON file under [`themes/`](../themes/), using [Catppuccin Dark](../themes/catppuccin-dark.json) as a starting point and following [Pi's theme schema](https://pi.dev/schemas/theme.schema.json). Pi discovers the directory through `package.json` when the package is loaded. Select the theme under `/settings` → **Theme** and check it in both TUI modes.

## Publish

Update the package version and lockfile, run the development checks, then inspect the package contents:

```sh
npm pack --dry-run
```

Before pushing the tag, configure npm Trusted Publishing for `@rokiy/pi-ui`: choose **GitHub Actions**, owner `DragonYH`, repository `pi-ui`, workflow `release.yml`, and leave the environment blank.

```sh
git tag vX.Y.Z
git push origin vX.Y.Z
```

Use the exact version in `package.json`. The [release workflow](../.github/workflows/release.yml) checks the tag, publishes to npm with provenance if the version is not already present, and creates a GitHub release.

<a id="demo"></a>

## Regenerate the demo

Use a POSIX system with PTYs and `/bin/bash` (CI uses Ubuntu), Node.js 24 with npm, Python 3.13 with `venv`, `fd` or `fdfind`, and `rg` (ripgrep). On Ubuntu, install the last two with `sudo apt-get install fd-find ripgrep`.

Install dependencies from the repository root; repeat when the pins change:

```sh
npm ci
python3 -m venv .pi/demo-venv
. .pi/demo-venv/bin/activate
python3 -m pip install -r scripts/demo/requirements.txt
```

In a new shell, activate the environment again before generating and checking the images:

```sh
. .pi/demo-venv/bin/activate
npm run demo
python3 scripts/demo/check.py
```

The generator records the real, locally installed Pi CLI in fullscreen mode with pi-ui and an isolated temporary workspace. A scripted offline provider supplies the model responses; Pi still runs the real tools, so their timings can vary. No model connection or API key is needed.

For offline generation after installing the dependencies, set `MAPLE_FONT_DIR` to a directory containing both pinned Maple Mono NF CN v7.9 faces: `MapleMono-NF-CN-Regular.ttf` and `MapleMono-NF-CN-Bold.ttf`. If the variable is set and a file is missing or fails verification, generation stops without downloading. If unset, the generator checks `~/.local/share/fonts` and `.pi/demo-fonts` in that order and, if needed, downloads and verifies the release archive. Only the two verified font files are cached.

The checker validates the WebP formats, size limits, animation timing and looping, and that the cover matches the first frame. Open the [animation](./demo/overview.webp) and [cover](./demo/cover.webp) for visual review, then commit the two images manually if they look right. The [demo workflow](../.github/workflows/demo.yml) uploads them together as the `readme-demo` artifact; it does not commit, push, publish to npm, or create a release.
