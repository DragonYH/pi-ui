"""Verify /team, resize, detach and history reload in native Pi terminals, without model calls."""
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
import sys
import tempfile
import termios
import time

REPO = Path(__file__).resolve().parent.parent
TEAMS_ENTRY = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else REPO.parent / 'pi-teams' / 'dist/index.js'
TEAMS = TEAMS_ENTRY.parent
SCRATCH = REPO / '.pi'
SCRATCH.mkdir(exist_ok=True)
assert TEAMS_ENTRY.is_file(), 'Build the pi-teams v1 state producer or pass its dist/index.js path'
PI_VERSION = subprocess.check_output(['pi', '--version'], text=True).strip()


def plain(value):
    return re.sub(r'\x1b\[[0-?]*[ -/]*[@-~]', '', value)


with tempfile.TemporaryDirectory(prefix='teams-pty-', dir=SCRATCH) as temporary:
    root = Path(temporary)
    observer = root / 'observer.ts'
    observer.write_text('''import { appendFileSync } from "node:fs";
import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
const key = Symbol.for("pi-ui:test:team-host");
const state = globalThis[key] ??= {};
if (!state.installed) {
  state.installed = true;
  const original = InteractiveMode.prototype.renderWidgets;
  InteractiveMode.prototype.renderWidgets = function(...args) { state.host = this; return original.apply(this, args); };
}
function record(phase) {
  const host = state.host;
  if (!host) return;
  const width = process.stdout.columns;
  const panel = host.extensionWidgetsAbove.get("pi-teams")?.render(width) ?? [];
  appendFileSync(process.env.PI_UI_TEST_TEAMS, JSON.stringify({ phase, width,
    chat: host.chatContainer.render(width).join("\\n"), panel: panel.join("\\n"),
    panelCount: host.extensionWidgetsAbove.size, maxWidth: Math.max(0, ...panel.map(visibleWidth)),
  }) + "\\n");
}
export default function(pi) {
  const onResize = () => record("resize");
  pi.on("session_start", () => {
    process.stdout.off("resize", onResize).on("resize", onResize);
    setTimeout(() => record("start"), 250);
  });
  pi.on("session_shutdown", () => process.stdout.off("resize", onResize));
  pi.registerCommand("ui-test-snapshot", { description: "Record isolated display fixture", handler: async () => record("requested") });
}
''')
    for mode, columns in [('regular', 100), ('fullscreen', 52)]:
        project = root / f'project-{mode}'
        project.mkdir()
        subprocess.run(['git', 'init', '-q', str(project)], check=True)
        agent = root / f'agent-{mode}'
        agent.mkdir()
        teams_root = root / f'teams-{mode}'
        seed = f'''
import {{ createTeam }} from {json.dumps((TEAMS / 'catalog.js').as_uri())};
import {{ TeamStore }} from {json.dumps((TEAMS / 'store.js').as_uri())};
const created = createTeam({json.dumps(str(teams_root))}, {json.dumps(str(project))});
const store = new TeamStore(created.directory);
store.change("test.display", state => {{
  state.name = "界面验收团队";
  state.members.dev = {{ ...state.members.leader, id: "dev", name: "开发", role: "实现功能", leader: false, suspended: true,
    health: "等待手动恢复", sessionFile: created.directory + "/sessions/dev.jsonl" }};
  state.messages = [
    {{ id: "chat-director", seq: 1, senderId: "director", senderName: "董事", text: "检查 **登录** 功能。", mentions: [], kind: "discussion", createdAt: 1785846896000 }},
    {{ id: "chat-dev", seq: 2, senderId: "dev", senderName: "开发", text: "实现已完成，等待验收。", mentions: [], kind: "result", createdAt: 1785846896000 }},
  ];
}});
store.close();
'''
        subprocess.run(['node', '--input-type=module', '-e', seed], cwd=project, check=True)
        extensions = [str(observer), str(TEAMS_ENTRY), str(REPO / 'src/index.ts')]
        if mode == 'fullscreen':
            extensions[1:] = reversed(extensions[1:])
        (agent / 'settings.json').write_text(json.dumps({
            'lastChangelogVersion': PI_VERSION, 'checkForUpdates': False, 'extensions': extensions,
            'themes': [str(REPO / 'themes/catppuccin-dark.json')], 'theme': 'catppuccin-dark',
        }))
        snapshots_file = root / f'{mode}-snapshots.jsonl'
        env = os.environ.copy()
        for name in list(env):
            if name.endswith('_API_KEY') or name.endswith('_AUTH_TOKEN'):
                env.pop(name)
        env.update({'PI_CODING_AGENT_DIR': str(agent), 'PI_TEAMS_DIR': str(teams_root), 'PI_OFFLINE': '1',
                    'TERM': 'xterm-256color', 'JITI_FS_CACHE': '0', 'PI_UI_TEST_TEAMS': str(snapshots_file),
                    'ANTHROPIC_API_KEY': 'teams-fixture-unused'})
        master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 45, columns, 0, 0))
        process = subprocess.Popen(['pi', '--offline', '--session-dir', str(agent / 'sessions'), '--no-mcp', '--no-context-files',
                                    '--no-prompt-templates', '--no-approve', '--tui-mode', mode],
                                   cwd=project, env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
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
            raise AssertionError(f'{mode}: {label} failed; inspect .pi/teams-{mode}.ansi')

        def send(text):
            os.write(master, text.encode())

        def snapshot():
            count = len(snapshots)
            send('/ui-test-snapshot\r')
            wait_for(lambda: len(snapshots) > count and snapshots[-1]['phase'] == 'requested', 'display snapshot')
            return snapshots[-1]

        def check_cards(value):
            chat = plain(value['chat'])
            assert re.search(r'╭─+ 董事 ─╮', chat), chat
            assert '╭─ 开发 ' in chat, chat
            assert chat.count('╭─ 开发 ') == 1, 'duplicate team cards'
            assert '实现已完成' in chat
            assert '**登录**' not in chat

        try:
            wait_for(lambda: bool(snapshots), 'initial startup')
            send('/team\r')
            wait_for(lambda: '选择团队' in plain(capture.decode(errors='replace')), 'team picker')
            send('\r')
            wait_for(lambda: len(snapshots) > 1 and '界面验收团队' in plain(snapshots[-1]['panel']), 'team session')
            active = snapshot()
            check_cards(active)
            assert active['panelCount'] == 1
            assert '运行中' in plain(active['panel'])
            assert '等待手动恢复' in plain(active['panel'])
            assert active['maxWidth'] <= columns - 1
            resized = 52 if columns == 100 else 100
            fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH', 30, resized, 0, 0))
            os.killpg(process.pid, signal.SIGWINCH)
            wait_for(lambda: snapshots[-1]['phase'] == 'resize' and snapshots[-1]['width'] == resized, 'terminal resize')
            resized_snapshot = snapshot()
            assert resized_snapshot['width'] == resized
            assert resized_snapshot['maxWidth'] == resized - 1
            check_cards(resized_snapshot)
            # Real /reload stops the coordinator and retains history in ordinary conversation.
            starts = sum(item['phase'] == 'start' for item in snapshots)
            send('/reload\r')
            wait_for(lambda: sum(item['phase'] == 'start' for item in snapshots) > starts, 'team reload')
            reloaded = snapshot()
            check_cards(reloaded)
            assert reloaded['panelCount'] == 0, 'reload left a stale active team panel'
            start_offset = len(capture)
            send('/team\r')
            wait_for(lambda: '选择团队' in plain(capture[start_offset:].decode(errors='replace')), 'team re-entry picker')
            send('\r')
            wait_for(lambda: snapshots[-1]['phase'] == 'start' and snapshots[-1]['panelCount'] == 1, 'team re-entry')
            check_cards(snapshot())
            start_offset = len(capture)
            send('/team\r')
            wait_for(lambda: '团队操作' in plain(capture[start_offset:].decode(errors='replace')), 'team operations menu')
            send('\x1b[B' * 9 + '\r')
            wait_for(lambda: snapshots[-1]['phase'] == 'start' and snapshots[-1]['panelCount'] == 0, 'return to ordinary conversation')
            final = snapshot()
            assert final['panelCount'] == 0
            assert not any(teams_root.rglob('*.log')), 'display acceptance unexpectedly launched a worker'
            print(f'{mode}: /team picker, live panel, persisted cards, resize, /reload, re-entry and return passed', flush=True)
        finally:
            (SCRATCH / f'teams-{mode}.ansi').write_bytes(capture)
            (SCRATCH / f'teams-{mode}-snapshots.json').write_text(json.dumps(snapshots, ensure_ascii=False, indent=2))
            if process.poll() is None:
                os.killpg(process.pid, signal.SIGTERM)
                try:
                    process.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait(timeout=2)
            os.close(master)
