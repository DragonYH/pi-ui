# 开发指南

[首页](../README.zh-CN.md) · [使用指南](./guide.zh-CN.md) · [English](./development.md)

## 本地开发

使用 Node.js 22.19.0 或更高版本。开发依赖锁定 Pi 1.12.0，已在普通和全屏 TUI 模式下验证。运行时的 peer dependencies 由 Pi 提供，TypeScript 源码由 jiti 直接加载，无需构建。

```sh
git clone https://github.com/DragonYH/pi-ui.git
cd pi-ui
npm ci
pi install ./
```

后续命令均在仓库根目录执行。`pi install ./` 会用 `PATH` 上的 `pi` 把当前检出目录注册为本地包；修改源码后可在 Pi 中执行 `/reload`。

## 代码结构

| 路径 | 职责 |
| --- | --- |
| [`src/index.ts`](../src/index.ts)、[`src/ui.ts`](../src/ui.ts) | 注册扩展和自定义消息渲染器，设置交互界面的输入框、状态栏和欢迎页。 |
| [`src/startup/`](../src/startup/) | 接入 Pi 原生启动和会话重绑流程，记录扩展初始化耗时，显示加载动画。 |
| [`src/welcome.ts`](../src/welcome.ts)、[`src/welcome-chrome.ts`](../src/welcome-chrome.ts)、[`src/welcome-layout.ts`](../src/welcome-layout.ts) | 接入原生资源面板，组织欢迎页内容，并与加载页共用布局。 |
| [`src/resource-versions.ts`](../src/resource-versions.ts)、[`src/update-notices.ts`](../src/update-notices.ts) | 读取本地包元数据，把 Pi 的更新检查结果显示为紧凑提示。 |
| [`src/editor.ts`](../src/editor.ts)、[`src/footer.ts`](../src/footer.ts)、[`src/working.ts`](../src/working.ts)、[`src/model-cycle.ts`](../src/model-cycle.ts) | 带边框的输入框、模型与用量状态栏、任务进度和临时模型切换提示。 |
| [`src/message-cards.ts`](../src/message-cards.ts)、[`src/tool-cards.ts`](../src/tool-cards.ts)、[`src/widget-cards.ts`](../src/widget-cards.ts)、[`src/card-frame.ts`](../src/card-frame.ts) | 为原生消息、工具和小组件加上卡片边框；工具卡片保留原生 diff 和扩展渲染器。 |
| [`src/menu-panels.ts`](../src/menu-panels.ts)、[`src/integrations/pi-teams.ts`](../src/integrations/pi-teams.ts) | 原生菜单和弹窗，以及可选的 pi-teams 消息与实时面板适配。 |

## 生命周期与关键事件

pi-ui 将组件接入 Pi 现有的 TUI，不另起渲染器。启动钩子在进程内适配 `InteractiveMode` 和 `ExtensionRunner`，在 `session_start` 派发期间记录扩展初始化耗时，并仅在这次派发中让 pi-ui 先执行。事件派发和错误处理仍由 Pi 负责，不修改已安装文件或设置。

| 事件 | 处理 |
| --- | --- |
| `session_start` | 在交互 TUI 会话中，`setupCustomUI()` 安装带边框输入框、状态栏和欢迎页；工作指示器绑定会话 UI，消息卡片从中获取主题。 |
| `agent_start` / `agent_end` | 开始时重置输出累计并计时，结束时停止计时并清除工作指示；两者均请求重绘。 |
| `turn_start` / `before_provider_request` / `after_provider_response` | 显示连接进度，服务商成功响应后切换到等待模型。 |
| `message_start` / `message_update` / `message_end` | 按正文、思考和工具调用增量估算助手输出 token，有服务商用量时校准，再计入任务总量。 |
| `tool_execution_start` / `tool_execution_end` | 开始执行时切换到工具阶段；顶层调用的工具卡片会显示实时耗时，直到执行完成。 |
| `thinking_level_select` | 请求重绘，让状态栏显示新的思考级别。 |
| `session_shutdown` | 清理启动和工作计时器，释放保存的 UI 上下文和重绘回调。 |

## 测试

```sh
npm test
npm run typecheck
npm run lint
```

`npm test` 运行 `tests/*.test.ts`，其中包含使用 Pi 真实 SDK 事件派发器验证启动顺序、耗时、错误和布局的测试。原生 TUI 回归测试需要支持 PTY 的 POSIX 系统、Python 3，以及 `PATH` 上的 Pi。PTY 测试在隔离的测试环境中验证普通和全屏模式，无需向模型发送请求。

| 入口 | 覆盖范围 |
| --- | --- |
| `python3 tests/startup-pty.py` | 启动与初始化失败、静默模式、`/new`、`/reload` 和自定义快捷键。 |
| `python3 tests/menu-panels-pty.py` | 斜杠补全、多层设置、选择器、弹窗、窗口缩放及重载。 |
| `python3 tests/model-cycle-pty.py` | 原生模型轮换和输入框上方的状态面板。 |
| `python3 tests/working-pty.py` | 工作阶段、计时、token 累计和工作动画状态。 |
| `python3 tests/tool-cards-pty.py` | 消息与工具卡片、展开操作和会话记录重载。 |
| `node tests/message-cards-runtime.mjs` / `node tests/tool-cards-runtime.mjs` | 使用已安装 Pi 的扩展加载器和原生组件，验证不同主题、宽度和渲染状态。 |

验证 pi-teams 集成可运行 `python3 tests/pi-teams-pty.py` 和 `node tests/pi-teams-runtime.mjs`；两者都可传入构建好的 pi-teams `dist/index.js` 路径，默认为 `../pi-teams/dist/index.js`。运行时预览和 PTY 录制输出保存在 `.pi/` 下。升级 Pi 后应重跑相关原生测试，因为这些钩子依赖 Pi 的事件和 UI 实现。

## 添加主题

在 [`themes/`](../themes/) 下添加 JSON 文件，可参考 [Catppuccin Dark](../themes/catppuccin-dark.json)，并遵循 [Pi 主题 schema](https://pi.dev/schemas/theme.schema.json)。Pi 加载包时会通过 `package.json` 找到该目录。在 `/settings` → **Theme** 中选择新主题，并在两种 TUI 模式下检查效果。

## 发布

更新包版本及锁文件，运行开发检查，再确认包内文件：

```sh
npm pack --dry-run
```

推送标签前，为 `@rokiy/pi-ui` 配置 npm Trusted Publishing：发布方选 **GitHub Actions**，拥有者填 `DragonYH`，仓库填 `pi-ui`，工作流填 `release.yml`，环境留空。

```sh
git tag vX.Y.Z
git push origin vX.Y.Z
```

标签版本必须与 `package.json` 一致。[发布工作流](../.github/workflows/release.yml) 会校验标签；若 npm 上尚无该版本，则附带来源证明发布，并创建 GitHub Release（已存在该版本时只跳过 npm 发布）。

<a id="demo"></a>

## 重新生成演示

需要具备 PTY 和 `/bin/bash` 的 POSIX 系统（CI 使用 Ubuntu）、Node.js 24 和 npm、带 `venv` 的 Python 3.13、`fd` 或 `fdfind`，以及 `rg`（ripgrep）。在 Ubuntu 上可用 `sudo apt-get install fd-find ripgrep` 安装后两类工具。

在仓库根目录安装依赖；锁定版本变更时重新执行：

```sh
npm ci
python3 -m venv .pi/demo-venv
. .pi/demo-venv/bin/activate
python3 -m pip install -r scripts/demo/requirements.txt
```

在新的 shell 中，先激活虚拟环境，再生成并校验图片：

```sh
. .pi/demo-venv/bin/activate
npm run demo
python3 scripts/demo/check.py
```

生成器在隔离的临时工作区运行本地安装的真实 Pi CLI，录制 pi-ui 的全屏界面。离线脚本提供预设的模型响应，Pi 仍会执行真实工具，因此各次运行耗时可能不同。无需连接模型服务，也不需要 API 密钥。

安装好依赖后，如需完全离线生成，可将 `MAPLE_FONT_DIR` 指向含有两个固定版本 Maple Mono NF CN v7.9 字体文件的目录：`MapleMono-NF-CN-Regular.ttf` 和 `MapleMono-NF-CN-Bold.ttf`。若已设置该变量，缺少文件或校验失败时会直接停止，不会下载。未设置时，生成器依次检查 `~/.local/share/fonts` 和 `.pi/demo-fonts`，必要时下载并校验发布压缩包。只缓存通过校验的两个字体文件。

校验脚本检查 WebP 格式、体积上限、动画时长与循环，以及封面是否与首帧一致。打开[动画](./demo/overview.webp)和[封面](./demo/cover.webp)目视确认，满意后手动提交两张图片。[演示工作流](../.github/workflows/demo.yml) 会将二者打包上传为 `readme-demo` 构建产物，不会提交、推送、发布到 npm 或创建 Release。
