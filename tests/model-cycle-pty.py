"""Verify the real Pi model-cycle actions and the dock above its editor, without API calls."""
import fcntl
import json
import os
from pathlib import Path
import pty
import re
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
MODELS = ['alpha', 'bravo-long-model', 'zeta']
SCOPED = ['zeta', 'alpha', 'bravo-long-model']
ANSI = re.compile(r'\x1b\[[0-?]*[ -/]*[@-~]')

with tempfile.TemporaryDirectory(prefix='model-cycle-pty-', dir=SCRATCH) as temporary:
    root = Path(temporary)
    observer = root / 'observer.ts'
    observer.write_text('''import { appendFileSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
const key = Symbol.for("pi-ui:test:model-cycle");
const state = globalThis[key] ??= { starts: 0 };
if (!state.installed) {
  state.installed = true;
  const original = InteractiveMode.prototype.setCustomEditorComponent;
  InteractiveMode.prototype.setCustomEditorComponent = function(...args) {
    const result = original.apply(this, args);
    state.host = this;
    const container = this.widgetContainerAbove;
    if (!container[key]) {
      container[key] = true;
      const render = container.render;
      let previous;
      container.render = (width) => {
        const rows = render.call(container, width);
        const lines = rows.map(stripVTControlCharacters);
        const component = this.extensionWidgetsAbove.get("pi-ui:model-cycle");
        const value = {
          starts: state.starts, width, lines, maxWidth: Math.max(0, ...rows.map(visibleWidth)),
          dock: !!component, lastAbove: component && container.children.at(-1) === component,
          below: this.extensionWidgetsBelow.has("pi-ui:model-cycle"),
          model: this.session.model?.id,
          catalogue: this.session.modelRuntime.getAvailableSnapshot().map(model => model.id),
          scoped: this.session.scopedModels.map(({ model }) => model.id),
          context: this.session.messages.length, text: this.editor.getText(),
          editorFocused: this.ui.getFocusedComponent() === this.editor,
          welcome: this.customHeader?.render(width).map(stripVTControlCharacters).join("\\n"),
          chat: this.chatContainer.render(width).map(stripVTControlCharacters).join("\\n"),
        };
        const json = JSON.stringify(value);
        if (json !== previous) { previous = json; appendFileSync(process.env.PI_UI_TEST_CYCLE, json + "\\n"); }
        return rows;
      };
    }
    return result;
  };
}
export default function(pi) {
  pi.on("session_start", () => { ++state.starts; });
  pi.registerCommand("fixture-context", { description: "Add offline context", handler() {
    pi.sendMessage({ customType: "fixture-cycle", content: "Existing conversation context", display: true });
  }});
  pi.registerCommand("fixture-single-model", { description: "Set a singleton rotation", handler() {
    const { session, ui } = state.host;
    session.setScopedModels([{ model: session.model }]);
    ui.requestRender();
  }});
}
''')
    version = subprocess.check_output(['pi', '--version'], text=True).strip()
    for mode, scoped in [('regular', True), ('fullscreen', False)]:
        agent = root / mode
        agent.mkdir()
        settings = {
            'lastChangelogVersion': version, 'checkForUpdates': False,
            'extensions': [str(observer), str(REPO / 'src/index.ts')],
            'defaultProvider': 'fixture', 'defaultModel': MODELS[0],
        }
        if scoped:
            settings['enabledModels'] = ['fixture/' + model for model in SCOPED]
            (agent / 'keybindings.json').write_text(json.dumps({
                'app.model.cycleForward': ['alt+j'], 'app.model.cycleBackward': ['alt+k'],
            }))
        (agent / 'settings.json').write_text(json.dumps(settings))
        (agent / 'models.json').write_text(json.dumps({'providers': {'fixture': {
            'api': 'openai-completions', 'baseUrl': 'http://127.0.0.1:1/v1', 'apiKey': 'unused',
            'models': [{'id': model} for model in MODELS],
        }}}))
        log = root / f'{mode}.jsonl'
        env = {k: v for k, v in os.environ.items() if not k.endswith(('_API_KEY', '_AUTH_TOKEN'))}
        env.update({'PI_CODING_AGENT_DIR': str(agent), 'PI_OFFLINE': '1', 'TERM': 'xterm-256color',
                    'JITI_FS_CACHE': '0', 'PI_UI_TEST_CYCLE': str(log)})
        master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 46, 100, 0, 0))
        process = subprocess.Popen(['pi', '--offline', '--no-session', '--no-mcp', '--no-context-files',
                                    '--no-prompt-templates', '--no-approve', '--tui-mode', mode],
                                   cwd=root, env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
        os.close(slave)
        capture = bytearray()
        screen = {}
        forward, backward = (b'\x1bj', b'\x1bk') if scoped else (b'\x10', b'\x1b[112;6u')
        next_hint, previous_hint = ('[Alt+J]', '[Alt+K]') if scoped else ('[Ctrl+P]', '[Shift+Ctrl+P]')

        def wait_for(predicate, label, timeout=8):
            global screen
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline and process.poll() is None:
                ready, _, _ = select.select([master], [], [], .04)
                if ready:
                    try:
                        capture.extend(os.read(master, 65536))
                    except OSError:
                        break
                if log.exists():
                    complete = log.read_text().rsplit('\n', 2)
                    if len(complete) >= 2:
                        screen = json.loads(complete[-2])
                if screen and predicate(screen):
                    return screen
            raise AssertionError(f'{mode}: {label}; latest={screen}; see .pi/model-cycle-{mode}.ansi')

        def command(name):
            os.write(master, (name + '\r').encode())

        def check_cycle(key, expected, order, draft=''):
            os.write(master, key)
            active = f'● {order.index(expected) + 1:02d} {expected}'
            result = wait_for(lambda s: s['dock'] and s['model'] == expected and any(active in line for line in s['lines']),
                              f'cycle to {expected}')
            frame = [line for line in result['lines'] if line.strip()]
            body = '\n'.join(frame[1:-1])
            assert re.fullmatch(r'╭─ Model cycle .*─╮', frame[0]), result
            assert re.fullmatch(r'╰─.*╯', frame[-1]) and len(frame[-1]) == result['width'], result
            assert all(line.startswith('│ ') and line.endswith(' │') for line in frame[1:-1]), result
            hint_edge = frame[0] if result['width'] >= 80 else frame[-1]
            assert next_hint in hint_edge and previous_hint in hint_edge, result
            assert all(label not in body for label in ('Model cycle', next_hint, previous_hint)), result
            assert result['lastAbove'] and not result['below'] and result['editorFocused'], result
            assert result['text'] == draft and result['maxWidth'] <= result['width'], result
            assert [name for _, name in re.findall(r'(\d{2}) (alpha|bravo-long-model|zeta)', body)] == order, result
            assert 'Switched to ' not in result['chat'] and 'Only one model' not in result['chat'], result

        try:
            initial = wait_for(lambda s: s['starts'] and s.get('welcome') and s['editorFocused'], 'startup')
            assert not initial['dock'] and not initial['context'], initial
            order = SCOPED if scoped else initial['catalogue']
            assert sorted(order) == sorted(MODELS), initial
            if scoped:
                initial_model = initial['model']
                next_model = order[(order.index(initial_model) + 1) % len(order)]
                os.write(master, forward)
                fresh = wait_for(lambda s: s['model'] == next_model, 'switch on fresh welcome')
                assert f'● {next_model}' in fresh['welcome'] and not fresh['dock'], fresh
                os.write(master, backward)
                wait_for(lambda s: s['model'] == initial_model, 'back to initial scope model')
            command('/fixture-context')
            before = wait_for(lambda s: s['context'] and 'Existing conversation context' in s['chat'], 'offline context')
            at = order.index(before['model'])
            os.write(master, b'draft')
            wait_for(lambda s: s['text'] == 'draft' and not s['dock'], 'unchanged editor before cycling')
            check_cycle(backward, order[(at - 1) % len(order)], order, 'draft')
            check_cycle(forward, order[at], order, 'draft')
            fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH', 28, 41, 0, 0))
            os.killpg(process.pid, signal.SIGWINCH)
            resized = wait_for(lambda s: s['dock'] and s['width'] == 41, 'resize while cycling')
            assert resized['maxWidth'] <= 41, resized
            for step in range(1, len(order) + 1):
                check_cycle(forward, order[(at + step) % len(order)], order, 'draft')
            wait_for(lambda s: not s['dock'], 'dock expires after inactivity')
            # Preserve the draft on expiry, then clear it using ordinary editor keys.
            assert screen['text'] == 'draft' and screen['editorFocused'], screen
            os.write(master, b'\x7f' * len('draft'))
            wait_for(lambda s: not s['text'], 'clear draft')
            command('/fixture-single-model')
            singleton = wait_for(lambda s: s['scoped'] == [s['model']], 'scope changed to one model')
            check_cycle(forward, singleton['model'], singleton['scoped'])
            starts = screen['starts']
            command('/reload')
            wait_for(lambda s: s['starts'] > starts and not s['dock'] and s['context'] and s['editorFocused'], 'reload removes dock')
            model_after_reload = screen['model']
            order_after_reload = screen['scoped'] or screen['catalogue']
            check_cycle(forward, order_after_reload[(order_after_reload.index(model_after_reload) + 1) % len(order_after_reload)], order_after_reload)
            starts = screen['starts']
            command('/new')
            wait_for(lambda s: s['starts'] > starts and not s['dock'] and not s['context'], '/new removes dock')
            terminal = ANSI.sub('', capture.decode(errors='replace'))
            assert '╭─ Model cycle' in terminal and 'Switched to ' not in terminal, terminal
            print(f'{mode}: scope/order, forward/reverse keys, wraparound, framed editor placement, resize, expiry, /reload and /new passed', flush=True)
        finally:
            (SCRATCH / f'model-cycle-{mode}.ansi').write_bytes(capture)
            if process.poll() is None:
                os.killpg(process.pid, signal.SIGTERM)
                try:
                    process.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait(timeout=2)
            os.close(master)
