"""Verify direct native `pi` startup; fixtures and captures stay in this project."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pty
import re
import select
import shutil
import signal
import struct
import subprocess
import tempfile
import termios
import time

REPO = Path(__file__).resolve().parent.parent
SCRATCH = REPO / '.pi'
SCRATCH.mkdir(exist_ok=True)
SKILLS = [
    'alpha', 'beta', 'debug-pi-status-refresh', 'recover-github-git-transport',
    'verify-archive-interoperability-and-artifacts', 'verify-canvas-pointer-input',
    'verify-native-rust-without-cargo', 'verify-pi-working-token-usage',
    'verify-rust-module-with-existing-dependencies', 'verify-subagent-output',
    'verify-pi-message-cards', 'verify-pi-tool-card-renderers', 'verify-pi-ui-startup-resources',
]
PACKAGES = [
    '@fixture/rpiv-ask-user-question', '@fixture/rpiv-todo', '@fixture/rpiv-btw',
    '@fixture/pi-hermes-memory', '@fixture/pi-balance', '@fixture/pi-hypa',
    '@fixture/pi-tps-extensions',
]
MODELS = ['fixture-alpha', 'fixture-beta', 'fixture-gamma-long-model-identifier']
ANSI = re.compile(r'\x1b\[[0-?]*[ -/]*[@-~]')
PANE_GUTTER = re.compile(r' {2,}[│╵](?: |$)')


def resource_rows(header, title):
    lines = header.splitlines()
    start = next(index for index, line in enumerate(lines) if f'▎ {title}' in line)
    if title == 'Extensions':
        start = next(index for index in range(start + 1, len(lines)) if 'Packages ·' in lines[index])
    end = next((index for index in range(start + 1, len(lines)) if re.search(r'▎ (Skills|Extensions|Model scope)|Source paths ·|╰', lines[index])), len(lines))
    return [re.sub(r'^\s*│ | │$', '', line).rstrip() for line in lines[start + 1:end]]


def resource_labels(rows):
    offsets = sorted({match.start() for row in rows for match in re.finditer('• ', row)})
    labels = []
    for index, offset in enumerate(offsets):
        items = []
        end = offsets[index + 1] if index + 1 < len(offsets) else None
        for row in rows:
            cell = row[offset:end].rstrip()
            if cell.startswith('• '):
                items.append(cell[2:])
            elif cell.strip() and items:
                items[-1] += cell.strip()
        labels.extend(items)
    return labels


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest() if path.exists() else None


cli = Path(shutil.which('pi')).resolve()
pi_version = subprocess.check_output([cli, '--version'], text=True).strip()
core = cli.parent
watched = [Path.home() / '.pi/agent/settings.json', cli]
watched += list((core / 'bundle/chunks').glob('*.js'))
watched += [core / 'core/extensions/loader.js', core / 'core/extensions/runner.js']
before = {path: digest(path) for path in watched}

with tempfile.TemporaryDirectory(prefix='native-startup-', dir=SCRATCH) as temporary:
    root = Path(temporary)
    observer = root / 'observer.ts'
    observer.write_text('''import { appendFileSync } from "node:fs";
import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
const key = Symbol.for("pi-ui:test:resource-snapshots");
const prototype = InteractiveMode.prototype;
if (!prototype[key]) {
  prototype[key] = true;
  const original = prototype.showLoadedResources;
  const strip = text => text.replace(/\\x1b\\[[0-?]*[ -/]*[@-~]/g, "");
  prototype.showLoadedResources = function(...args) {
    const result = original.apply(this, args);
    setTimeout(() => appendFileSync(process.env.PI_UI_TEST_RESOURCES, JSON.stringify({
      nativeAttached: this.documentContainer.children.includes(this.loadedResourcesContainer),
      header: strip(this.customHeader?.render(150).join("\\n") ?? ""),
      headerTree: strip(this.headerContainer.render(150).join("\\n")),
      chat: strip(this.chatContainer.render(40).join("\\n")),
      layouts: Object.fromEntries([40, 80, 150, 240, 320].map(width => {
        const lines = this.customHeader?.render(width) ?? [];
        const plain = lines.map(line => line.replace(/\\x1b\\[[0-?]*[ -/]*[@-~]/g, ""));
        return [width, {
          maxWidth: Math.max(0, ...lines.map(visibleWidth)),
          topPadding: plain.slice(0, 2),
          leftPadding: Math.min(...plain.filter(line => line.trim()).map(line => line.length - line.trimStart().length)),
        }];
      })),
    }) + "\\n"), 200);
    return result;
  };
}
export default function(pi) {
  let unsubscribe;
  pi.on("session_start", () => {
    const progress = globalThis["@rokiy/pi-ui:startup"];
    if (!progress) throw new Error("native startup bridge missing");
    const record = () => appendFileSync(process.env.PI_UI_TEST_EVENTS, JSON.stringify(progress.snapshot()) + "\\n");
    record();
    unsubscribe = progress.subscribe(record);
  });
  pi.on("session_shutdown", () => unsubscribe?.());
}
''')
    slow = root / 'slow-plugin.ts'
    slow.write_text('''export default async function(pi) {
  await new Promise(resolve => setTimeout(resolve, 100));
  pi.on("session_start", async () => { await new Promise(resolve => setTimeout(resolve, 550)); });
  pi.on("session_start", async () => { await new Promise(resolve => setTimeout(resolve, 90)); });
}
''')
    broken = root / 'broken-plugin.ts'
    broken.write_text('export default function(pi) { pi.on("session_start", () => { throw new Error("intentional initialization fixture failure"); }); }\n')
    results = []
    for mode, suffix, reload_run, quiet in [
        ('regular', '', False, False), ('fullscreen', '', True, False),
        ('fullscreen', '-compact', False, False), ('fullscreen', '-failure', False, False),
        ('fullscreen', '-quiet-header', False, 'header'), ('regular', '-quiet-True', False, True),
    ]:
        label = mode + suffix
        failing = suffix == '-failure'
        compact = suffix == '-compact'
        skills = SKILLS[:2] if compact else SKILLS
        agent = root / label
        agent.mkdir()
        extensions = [str(observer), str(slow), str(REPO / 'src/index.ts')]
        if failing:
            extensions += [str(broken)]
        (agent / 'settings.json').write_text(json.dumps({
            'lastChangelogVersion': pi_version, 'checkForUpdates': False, 'quietStartup': quiet,
            'extensions': extensions, 'packages': [f'npm:{name}' for name in PACKAGES],
            'defaultProvider': 'fixture', 'defaultModel': MODELS[0],
            'enabledModels': ['fixture/' + MODELS[0] + ':medium', *['fixture/' + model for model in MODELS[1:]]],
        }))
        (agent / 'models.json').write_text(json.dumps({'providers': {'fixture': {
            'api': 'openai-completions', 'baseUrl': 'http://127.0.0.1:1/v1', 'apiKey': 'unused',
            'models': [{'id': model, 'reasoning': True} for model in MODELS],
        }}}))
        (agent / 'keybindings.json').write_text(json.dumps({
            'app.model.cycleForward': ['alt+j'], 'app.tools.expand': ['alt+t'],
        }))
        for name in PACKAGES:
            package = agent / 'npm/node_modules' / name
            package.mkdir(parents=True)
            (package / 'package.json').write_text(json.dumps({'name': name, 'version': '1.2.3', 'pi': {'extensions': ['./index.ts']}}))
            (package / 'index.ts').write_text('export default function() {}\n')
        for name in skills:
            skill = agent / 'skills' / name
            skill.mkdir(parents=True)
            (skill / 'SKILL.md').write_text(f'---\nname: {name}\ndescription: fixture {name}\n---\nFixture.\n')
        events = root / f'{label}.jsonl'
        resources_file = root / f'{label}-resources.jsonl'
        commands = [] if failing or quiet else ['/new', '/new'] + (['/reload', '/new'] if reload_run else [])
        master, slave = pty.openpty()
        # Keep the welcome title in view even when the fullscreen document expands.
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 52, 150, 0, 0))
        env = os.environ.copy()
        env.update({'PI_CODING_AGENT_DIR': str(agent), 'PI_OFFLINE': '1', 'TERM': 'xterm-256color', 'PI_UI_TEST_EVENTS': str(events), 'PI_UI_TEST_RESOURCES': str(resources_file), 'JITI_FS_CACHE': '0'})
        # Ordinary settings load pi-ui LAST; no launcher and no explicit -e override.
        command = ['pi', '--offline', '--no-session', '--no-mcp', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-approve', '--tui-mode', mode]
        start = time.monotonic()
        process = subprocess.Popen(command, cwd=root, env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
        os.close(slave)
        capture = bytearray()
        commands_sent = 0
        finished = None
        snapshots = []
        resource_snapshots = []
        interaction_step = 0
        try:
            while time.monotonic() - start < 15 and process.poll() is None:
                ready, _, _ = select.select([master], [], [], .04)
                if ready:
                    try:
                        data = os.read(master, 65536)
                    except OSError:
                        break
                    if not data:
                        break
                    capture.extend(data)
                if events.exists():
                    snapshots = [json.loads(line) for line in events.read_text().splitlines()]
                if resources_file.exists():
                    resource_snapshots = [json.loads(line) for line in resources_file.read_text().splitlines()]
                final = snapshots[-1] if snapshots else None
                if final and not final['active'] and len(resource_snapshots) >= commands_sent + 1:
                    if finished is None:
                        finished = time.monotonic()
                    if time.monotonic() - finished > .3:
                        resources = resource_snapshots[-1]
                        if quiet:
                            assert resources['nativeAttached'], resources
                            assert 'Model scope' not in resources['headerTree'] and '▎ Skills' not in resources['headerTree'], resources
                            if quiet == 'header':
                                assert '╭─ ◈ pi-ui' in resources['headerTree'] and '▎ Quick keys' in resources['headerTree'], resources
                            else:
                                assert '◈ pi-ui' not in resources['headerTree'] and not resources['header'], resources
                        if not failing and not quiet:
                            header = resources['header']
                            assert not resources['nativeAttached'], f'{label}: native comma list returned after {commands[:commands_sent]}'
                            assert f'▎ Skills  ‹{len(skills):02}›' in header, resources
                            for expected in ['╭─ ◈ pi-ui', '▎ Quick keys  ·  ▸ [Alt+T] more keys', '› Ask Pi', f'Pi v{pi_version}',
                                             '▎ Model scope  ‹03›  ·  [Alt+J] next model', MODELS[0] + ':medium', *MODELS[1:]]:
                                assert expected in header, f'{label}: {expected} absent from {header}'
                            assert resources['headerTree'].count('Model scope') == 1, resources
                            assert 'Model scope:' not in resources['headerTree'], resources
                            skill_rows = resource_rows(header, 'Skills')
                            package_rows = resource_rows(header, 'Extensions')
                            if compact:
                                assert re.search(r'▎ Skills .*╷ ▎ Extensions', header), header
                                skill_rows = [PANE_GUTTER.split(row, maxsplit=1)[0] for row in skill_rows]
                                package_rows = [PANE_GUTTER.split(row, maxsplit=1)[-1] for row in package_rows]
                            else:
                                assert any(row.count('• ') >= 2 for row in skill_rows), f'{label}: Skills unexpectedly collapsed to one column'
                            skill_labels = sorted(resource_labels(skill_rows))
                            package_labels = sorted(re.sub(r'\s+', '', label) for label in resource_labels(package_rows))
                            assert skill_labels == sorted(skills), (skill_rows, skill_labels)
                            assert package_labels == sorted(f'{name}v1.2.3' for name in PACKAGES), (package_rows, package_labels)
                            assert any(row.count('• ') >= 2 for row in package_rows), f'{label}: Extensions unexpectedly collapsed to one column'
                            assert re.search(r'▎ Extensions  ‹\d+›', header), resources
                            assert all(name in resources['header'] for name in ['observer', 'slow-plugin']), resources
                            if commands_sent and commands[commands_sent - 1] == '/new':
                                chat = resources['chat']
                                assert chat.count('◈ pi-ui') == 1 and 'New conversation' in chat, chat
                                assert all(hint in chat for hint in ['[/] commands', '[!] shell', '[/hotkeys] keys', '● Ready']), chat
                                assert '✓ New session started' not in chat, chat
                            else:
                                assert '◈ pi-ui' not in resources['chat'], resources
                            for width, layout in resources['layouts'].items():
                                assert layout['maxWidth'] <= int(width), f'{label}: welcome overflow at {width} columns: {layout}'
                                assert layout['topPadding'] == ['', ''], f'{label}: welcome lost top spacing: {layout}'
                                margin = 4 if int(width) >= 100 else 2
                                assert layout['leftPadding'] >= margin, f'{label}: welcome lost side spacing: {layout}'
                        if commands and commands_sent == 0 and interaction_step < 4:
                            # The real remapped shortcuts should cycle the model and toggle the extra keys.
                            terminal_text = ANSI.sub('', capture.decode(errors='replace'))
                            if interaction_step == 0:
                                assert '● ' + MODELS[0] in terminal_text, terminal_text
                                os.write(master, b'\x1bj')
                                interaction_step = 1
                            elif interaction_step == 1 and '● ' + MODELS[1] in terminal_text:
                                os.write(master, b'\x1bt')
                                interaction_step = 2
                            elif interaction_step == 2 and '▾ [Alt+T] fewer keys' in terminal_text and 'shell without context' in terminal_text:
                                os.write(master, b'\x1bt')
                                interaction_step = 3
                            elif interaction_step == 3 and '▸ [Alt+T] more keys' in terminal_text.rpartition('▾ [Alt+T] fewer keys')[2]:
                                interaction_step = 4
                                finished = time.monotonic()
                            continue
                        if commands_sent < len(commands):
                            os.write(master, (commands[commands_sent] + '\r').encode())
                            commands_sent += 1
                            finished = None
                        else:
                            break
                elif final and final['active']:
                    finished = None
            if events.exists():
                snapshots = [json.loads(line) for line in events.read_text().splitlines()]
            (SCRATCH / f'native-startup-{label}.ansi').write_bytes(capture)
            (SCRATCH / f'native-startup-{label}.json').write_text(json.dumps(snapshots, ensure_ascii=False, indent=2))
            (SCRATCH / f'native-startup-{label}-resources.json').write_text(json.dumps(resource_snapshots, ensure_ascii=False, indent=2))
            if commands:
                assert interaction_step == 4, f'{label}: remapped key did not update the welcome screen (step {interaction_step})'
            assert commands_sent == len(commands) and len(resource_snapshots) == len(commands) + 1, f'{label}: session transitions did not finish'
            assert snapshots and not snapshots[-1]['active'], f'{label}: startup did not complete; see .pi/native-startup-{label}.ansi'
            final = snapshots[-1]
            row = next(entry for entry in final['entries'] if entry['name'] == 'slow-plugin')
            assert row['initializeMs'] >= 610, row
            assert all('importMs' not in entry and 'registerMs' not in entry for entry in final['entries'])
            assert snapshots[0]['entries'][0]['name'] == '@rokiy/pi-ui', snapshots[0]
            assert not any(entry['name'] == 'slow-plugin' for entry in snapshots[0]['entries']), 'later extensions must appear progressively'
            assert any(any(entry['state'] == 'initializing' for entry in item['entries']) for item in snapshots)
            plain = ANSI.sub('', capture.decode(errors='replace'))
            assert 'Model scope:' not in plain, f'{label}: native model scope flashed outside the card'
            if commands:
                assert 'New conversation' in plain, f'{label}: new-session card never rendered in the terminal'
            assert '(init ' not in plain, f'{label}: completed initialization timings leaked into the welcome screen'
            assert 'show full startup help' not in plain, f'{label}: native onboarding flashed before pi-ui'
            if quiet is True:
                assert '━'.encode() not in capture, f'{label}: animation ignored quietStartup'
            else:
                assert '━'.encode() in capture, f'{label}: logo animation missing'
            assert len({item['frame'] for item in snapshots if item['active']}) >= 4
            if failing:
                assert any('intentional initialization fixture failure' in entry.get('error', '') for entry in final['entries'])
                assert 'intentional initialization fixture failure' in plain
            if reload_run:
                assert len({item['startedAt'] for item in snapshots}) >= 2, 'reload did not start a new timing run'
            result = {'mode': label, 'entry': 'pi', 'pi_ui_source_order': 'last', 'pi_ui_initialization_order': 'first', 'reload': reload_run, 'commands': commands, 'resource_snapshots': len(resource_snapshots), 'entries': len(final['entries']), 'slow_initialize_ms': round(row['initializeMs'])}
            results.append(result)
            print(json.dumps(result), flush=True)
        finally:
            if process.poll() is None:
                os.killpg(process.pid, signal.SIGTERM)
                try:
                    process.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait(timeout=2)
            os.close(master)
    assert all(digest(path) == value for path, value in before.items()), 'An installed Pi file or global configuration changed'
    print('Installed Pi files and global settings: unchanged', flush=True)
    (SCRATCH / 'native-startup-verification.json').write_text(json.dumps(results, indent=2))
