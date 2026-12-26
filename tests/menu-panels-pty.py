"""Verify native slash submenus, nested settings and extension dialogs without model calls."""
import fcntl
import json
import os
from pathlib import Path
import pty
import select
import signal
import struct
import subprocess
import tempfile
import termios
import time

REPO = Path(__file__).resolve().parent.parent
SCRATCH = REPO / '.pi'
SCRATCH.mkdir(exist_ok=True)

with tempfile.TemporaryDirectory(prefix='menus-pty-', dir=SCRATCH) as temporary:
    root = Path(temporary)
    observer = root / 'observer.ts'
    observer.write_text('''import { appendFileSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import { visibleWidth, Container, Text } from "@earendil-works/pi-tui";
const key = Symbol.for("pi-ui:test:menus");
const state = globalThis[key] ??= {};
function record(value) { appendFileSync(process.env.PI_UI_TEST_MENUS, JSON.stringify(value) + "\\n"); }
if (!state.installed) {
  state.installed = true;
  const original = InteractiveMode.prototype.setCustomEditorComponent;
  InteractiveMode.prototype.setCustomEditorComponent = function(...args) {
    const result = original.apply(this, args);
    state.host = this;
    const container = this.editorContainer;
    if (!container[key]) {
      container[key] = true;
      const render = container.render;
      let previous;
      container.render = width => {
        const rows = render.call(container, width);
        const child = container.children[0];
        const value = { phase: "render", width, rows: rows.map(stripVTControlCharacters),
          maxWidth: Math.max(0, ...rows.map(visibleWidth)), editor: child === this.editor,
          component: child?.constructor.name, focus: this.ui.getFocusedComponent()?.constructor.name,
          text: this.editor.getText() };
        const serialized = JSON.stringify(value);
        if (serialized !== previous) { previous = serialized; record(value); }
        return rows;
      };
    }
    return result;
  };
}
export default function(pi) {
  pi.on("session_start", () => { setTimeout(() => record({ phase: "start" }), 250); });
  pi.registerCommand("fixture-select", { description: "Isolated selector", handler: async (_args, ctx) => {
    const value = await ctx.ui.select("测试二级菜单", ["一级选项", "中文选项 🧪", "取消"]);
    if (value) await ctx.ui.input("输入名称", value);
  }});
  pi.registerCommand("fixture-custom", { description: "Isolated custom screen", handler: async (_args, ctx) => {
    await ctx.ui.custom((_tui, _theme, _keys, done) => {
      const component = new Container();
      component.addChild(new Text("自定义二级菜单", 0, 0));
      component.addChild(new Text("Esc 返回", 0, 0));
      component.handleInput = data => { if (data === "\\x1b") done(undefined); };
      return component;
    });
  }});
}
''')
    for mode, initial_width in [('regular', 100), ('fullscreen', 52)]:
        agent = root / mode
        agent.mkdir()
        (agent / 'settings.json').write_text(json.dumps({
            'lastChangelogVersion': '1.4.0', 'checkForUpdates': False,
            'extensions': [str(observer), str(REPO / 'src/index.ts')],
            'themes': [str(REPO / 'themes/catppuccin-dark.json')], 'theme': 'catppuccin-dark',
        }))
        (agent / 'auth.json').write_text(json.dumps({'anthropic': {'type': 'api_key', 'key': 'menu-fixture-unused'}}))
        snapshots_file = root / f'{mode}.jsonl'
        env = os.environ.copy()
        for name in list(env):
            if name.endswith('_API_KEY') or name.endswith('_AUTH_TOKEN'):
                env.pop(name)
        env.update({'PI_CODING_AGENT_DIR': str(agent), 'PI_OFFLINE': '1', 'TERM': 'xterm-256color',
                    'JITI_FS_CACHE': '0', 'PI_UI_TEST_MENUS': str(snapshots_file)})
        master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 45, initial_width, 0, 0))
        process = subprocess.Popen(['pi', '--offline', '--no-session', '--no-mcp', '--no-context-files',
                                    '--no-prompt-templates', '--no-approve', '--tui-mode', mode],
                                   cwd=root, env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
        os.close(slave)
        capture = bytearray()
        snapshots = []

        def wait_for(predicate, label, timeout=8):
            global snapshots
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline and process.poll() is None:
                ready, _, _ = select.select([master], [], [], .04)
                if ready:
                    try:
                        capture.extend(os.read(master, 65536))
                    except OSError:
                        break
                if snapshots_file.exists():
                    snapshots = [json.loads(line) for line in snapshots_file.read_text().splitlines()]
                if predicate():
                    return
            latest = next((row for row in reversed(snapshots) if row['phase'] == 'render'), None)
            raise AssertionError(f'{mode}: {label}; latest={latest}; see .pi/menus-{mode}.ansi')

        def send(text):
            os.write(master, text.encode())

        def screen():
            return next((row for row in reversed(snapshots) if row['phase'] == 'render'), None)

        def menu(command, component):
            start = len(snapshots)
            send(command + '\r')
            wait_for(lambda: len(snapshots) > start and screen()['component'] == component and not screen()['editor'], command)
            check_frame(screen())

        def check_frame(value):
            rows = value['rows']
            assert rows[0].startswith('╭') and rows[0].endswith('╮'), value
            assert rows[-1].startswith('╰') and rows[-1].endswith('╯'), value
            assert all(row.startswith('│ ') and row.endswith(' │') for row in rows[1:-1]), value
            assert value['maxWidth'] == value['width'] - 1, value

        def close():
            send('\x1b')
            wait_for(lambda: screen()['editor'], 'Esc back to editor')

        try:
            wait_for(lambda: any(row['phase'] == 'start' for row in snapshots) and screen(), 'startup')
            # The actual / completion path should enter the same styled selectors.
            send('/set')
            wait_for(lambda: screen()['text'] == '/set', 'slash search')
            send('\t')
            wait_for(lambda: screen()['text'].strip() == '/settings', 'slash completion')
            send('\r')
            wait_for(lambda: screen()['component'] == 'SettingsSelectorComponent', 'slash autocomplete to settings')
            check_frame(screen())
            send('Theme\r')
            wait_for(lambda: any('Select a theme' in row for row in screen()['rows']), 'nested theme submenu')
            check_frame(screen())
            send('\x1b')
            wait_for(lambda: any('Color theme for the interface' in row for row in screen()['rows']), 'theme back to settings')
            close()
            for command, component in [('/model', 'ModelSelectorComponent'), ('/scoped-models', 'ScopedModelsSelectorComponent'),
                                       ('/resume', 'SessionSelectorComponent'), ('/login', 'RadiusLoginMenuComponent'),
                                       ('/logout', 'OAuthSelectorComponent')]:
                menu(command, component)
                close()
            menu('/fixture-select', 'ExtensionSelectorComponent')
            send('\x1b[B\r')
            wait_for(lambda: screen()['component'] == 'ExtensionInputComponent', 'selector to input')
            check_frame(screen())
            send('中文名称')
            wait_for(lambda: any('中文名称' in row for row in screen()['rows']), 'CJK input')
            close()
            menu('/fixture-custom', 'Container')
            close()
            menu('/settings', 'SettingsSelectorComponent')
            resized = 52 if initial_width == 100 else 100
            fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH', 30, resized, 0, 0))
            os.killpg(process.pid, signal.SIGWINCH)
            wait_for(lambda: screen()['width'] == resized, 'active menu resize')
            check_frame(screen())
            close()
            starts = sum(row['phase'] == 'start' for row in snapshots)
            send('/reload\r')
            wait_for(lambda: sum(row['phase'] == 'start' for row in snapshots) > starts, 'reload')
            menu('/settings', 'SettingsSelectorComponent')
            close()
            print(f'{mode}: slash completion, nested settings, model/scoped/session/OAuth selectors, extension select/input/custom, resize and reload passed', flush=True)
        finally:
            (SCRATCH / f'menus-{mode}.ansi').write_bytes(capture)
            (SCRATCH / f'menus-{mode}-snapshots.json').write_text(json.dumps(snapshots, ensure_ascii=False, indent=2))
            if process.poll() is None:
                os.killpg(process.pid, signal.SIGTERM)
                try:
                    process.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait(timeout=2)
            os.close(master)
