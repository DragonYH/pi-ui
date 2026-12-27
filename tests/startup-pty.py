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
PACKAGES = {
    '@fixture/rpiv-ask-user-question': '1.2.3', '@fixture/rpiv-todo': '1.2.300', '@fixture/rpiv-btw': '1.2.3',
    '@fixture/pi-hermes-memory': '10.20.30', '@fixture/pi-balance': '1.2.3', '@fixture/pi-hypa': '1.2.3',
    '@fixture/pi-tps-extensions': '1.2.3',
}
MODELS = ['fixture-alpha', 'fixture-beta', 'fixture-gamma-long-model-identifier']
ANSI = re.compile(r'\x1b\[[0-?]*[ -/]*[@-~]')
CARD_BODY = re.compile(r'\s*│ (.*) │')
RESOURCE_SEPARATOR = '  ·  '
PACKAGE_ENTRY = re.compile(r'(\S+) {2,}(v\S+)')


def aligned_resource_rows(header, skill_count, extension_count):
    lines = [line[:match.end(1)].rstrip() for line in header.splitlines() if (match := CARD_BODY.fullmatch(line))]
    quick_keys = next(line for line in lines if '▎ Quick keys' in line)
    left = quick_keys.index('│ ') + 2
    content_start = quick_keys.index('▎ Quick keys')
    rail = content_start - 2
    assert quick_keys[rail:content_start] == '│ ', quick_keys
    start = next(index for index, line in enumerate(lines) if line[left:].startswith('▎ Skills '))
    extension_start = next(index for index, line in enumerate(lines) if line[left:].startswith('▎ Extensions '))
    end = next(index for index, line in enumerate(lines) if line[left:].startswith('▎ Model scope '))
    assert start < extension_start < end, header
    blank = quick_keys[:left].rstrip()
    assert lines[extension_start - 1] == blank, header
    assert lines[end - 1] == blank, header

    def pane_contents(rows, title):
        assert rows, header
        contents = []
        for index, line in enumerate(rows):
            expected_rail = '│'
            if len(rows) > 1:
                expected_rail = '╷' if index == 0 else '╵' if index == len(rows) - 1 else '│'
            assert line[:left] == quick_keys[:left] and line[rail:content_start] == expected_rail + ' ', line
            assert line[left:rail] == (title + ' ' if index == 0 else ' ' * (rail - left)), line
            content = line[content_start:]
            assert content and not content.startswith(' '), line
            contents.append(content)
        return contents

    return (
        pane_contents(lines[start:extension_start - 1], f'▎ Skills      ‹{skill_count:02}›'),
        pane_contents(lines[extension_start:end - 1], f'▎ Extensions  ‹{extension_count:02}›'),
    )


def assert_resource_layout(header, skills, source_count, label):
    skill_rows, extension_rows = aligned_resource_rows(header, len(skills), len(PACKAGES) + source_count)
    skill_labels = [name for row in skill_rows for name in row.split(RESOURCE_SEPARATOR)]
    assert skill_labels == sorted(skills), skill_rows  # Pi's native compact list sorts these names.
    assert any(RESOURCE_SEPARATOR in row for row in skill_rows), f'{label}: no skills share a row'

    assert extension_rows[0] == f'Packages     ‹{len(PACKAGES):02}›', extension_rows
    source_heading = f'Source paths ‹{source_count:02}›'
    assert source_heading in extension_rows, extension_rows
    source_start = extension_rows.index(source_heading)
    package_rows = extension_rows[1:source_start]
    assert sum(RESOURCE_SEPARATOR in row for row in package_rows) >= 2, f'{label}: no repeated grid columns'
    package_labels = []
    columns = {}
    # Package fixture text is ASCII; the middle-dot separator and badge delimiters each occupy one cell.
    for row in package_rows:
        offset = 0
        for column, cell in enumerate(row.split(RESOURCE_SEPARATOR)):
            entry = PACKAGE_ENTRY.fullmatch(cell.rstrip())
            assert entry, row
            package_labels.append(entry.groups())
            starts = (offset, offset + entry.start(2))
            assert columns.setdefault(column, starts) == starts, (label, row, column, starts)
            offset += len(cell) + len(RESOURCE_SEPARATOR)
    assert package_labels == [(name, f'v{PACKAGES[name]}') for name in sorted(PACKAGES)], package_rows
    source_rows = extension_rows[source_start + 1:]
    assert all(any(name in row for row in source_rows) for name in ['observer', 'slow-plugin']), source_rows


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
        for name, version in PACKAGES.items():
            package = agent / 'npm/node_modules' / name
            package.mkdir(parents=True)
            (package / 'package.json').write_text(json.dumps({'name': name, 'version': version, 'pi': {'extensions': ['./index.ts']}}))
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
                            for expected in ['╭─ ◈ pi-ui', '▎ Quick keys  ·  ▸ [Alt+T] more keys', '› Ask Pi', f'Pi v{pi_version}',
                                             '▎ Model scope ‹03›  ·  [Alt+J] next model', MODELS[0] + ':medium', *MODELS[1:]]:
                                assert expected in header, f'{label}: {expected} absent from {header}'
                            assert resources['headerTree'].count('Model scope') == 1, resources
                            assert 'Model scope:' not in resources['headerTree'], resources
                            assert_resource_layout(header, skills, len(extensions), label)
                            if commands_sent and commands[commands_sent - 1] == '/new':
                                assert resources['chat'].strip() == '✓ New session started', resources['chat']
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
                assert '✓ New session started' in plain, f'{label}: native /new notice never rendered'
                assert 'New conversation' not in plain, f'{label}: extra /new card rendered'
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
