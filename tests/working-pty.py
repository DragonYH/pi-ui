"""Verify the Working border in regular and fullscreen Pi with an in-process model fixture."""
import fcntl
import json
import os
from pathlib import Path
import pty
import re
import select
import shlex
import signal
import struct
import subprocess
import tempfile
import termios
import time

REPO = Path(__file__).resolve().parent.parent
SCRATCH = REPO / '.pi'
SCRATCH.mkdir(exist_ok=True)
SPINNER = '[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]'
SGR = r'\x1b\[[0-9;:]*m'

FIXTURE = '''import { appendFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { createAssistantMessageEventStream, Type } from "@earendil-works/pi-ai";
import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";

const installed = Symbol.for("pi-ui:test:working");
function record(event) {
  appendFileSync(process.env.PI_UI_TEST_WORKING, JSON.stringify(event) + "\\n");
}
const host = InteractiveMode.prototype;
if (!host[installed]) {
  host[installed] = true;
  const setEditor = host.setCustomEditorComponent;
  host.setCustomEditorComponent = function(...args) {
    const result = setEditor.apply(this, args);
    const container = this.editorContainer;
    if (args[0] && !container[installed]) {
      container[installed] = true;
      const render = container.render;
      let previous;
      let previousEditor;
      container.render = (width) => {
        const rows = render.call(container, width);
        const state = { width, rows: rows.map(stripVTControlCharacters),
          lineWidths: rows.map(visibleWidth), embedded: this.activeWorkingIndicatorEmbedded,
          autocomplete: this.editor.isShowingAutocomplete?.() ?? false,
          bodyStatus: this.statusContainer.render(width).map(stripVTControlCharacters) };
        const key = JSON.stringify(state);
        if (key !== previous || this.editor !== previousEditor) {
          previous = key;
          previousEditor = this.editor;
          record(state);
        }
        return rows;
      };
    }
    return result;
  };
}

export default function(pi) {
  let calls = 0;
  pi.on("session_start", (event) => record({ start: event.reason }));
  pi.on("agent_end", (event) => {
    record({ stop: event.messages.findLast((message) => message.role === "assistant")?.stopReason });
  });
  pi.registerTool({
    name: "fixture_wait", label: "Fixture wait", description: "Wait without side effects",
    parameters: Type.Object({}),
    async execute(_id, _args, abort) {
      await delay(700, undefined, { signal: abort });
      return { content: [{ type: "text", text: "Done" }], details: {} };
    },
  });
  pi.registerProvider("working-fixture", {
    baseUrl: "http://127.0.0.1", apiKey: "fixture", api: "working-fixture",
    models: [{ id: "working", name: "Working fixture", reasoning: true, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8000, maxTokens: 4096 }],
    streamSimple(model, _ctx, opts) {
      const stream = createAssistantMessageEventStream();
      const message = { role: "assistant", api: model.api, provider: model.provider, model: model.id,
        content: [], timestamp: Date.now(), stopReason: "stop",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      const tools = calls++ % 2 === 0;
      const pause = (ms) => delay(ms, undefined, { signal: opts?.signal });
      void (async () => {
        try {
          await opts?.onPayload?.({}, model);
          await pause(500);
          await opts?.onResponse?.({ status: 200, headers: {} }, model);
          await pause(450);
          stream.push({ type: "start", partial: message });
          if (tools) {
            message.content.push({ type: "thinking", thinking: "Checking the fixture" });
            stream.push({ type: "thinking_start", contentIndex: 0, partial: message });
            message.usage.output = message.usage.totalTokens = 1200;
            stream.push({ type: "thinking_delta", contentIndex: 0, delta: "Checking the fixture", partial: message });
            await pause(3000);
            stream.push({ type: "thinking_end", contentIndex: 0, content: "Checking the fixture", partial: message });
            const toolCall = { type: "toolCall", id: "fixture-wait-" + calls, name: "fixture_wait", arguments: {} };
            message.content.push(toolCall);
            stream.push({ type: "toolcall_start", contentIndex: 1, partial: message });
            stream.push({ type: "toolcall_delta", contentIndex: 1, delta: "{}", partial: message });
            await pause(350);
            stream.push({ type: "toolcall_end", contentIndex: 1, toolCall, partial: message });
            message.stopReason = "toolUse";
          } else {
            message.content.push({ type: "text", text: "Working fixture complete" });
            stream.push({ type: "text_start", contentIndex: 0, partial: message });
            stream.push({ type: "text_delta", contentIndex: 0, delta: "Working fixture complete", partial: message });
            await pause(450);
            stream.push({ type: "text_end", contentIndex: 0, content: "Working fixture complete", partial: message });
            message.usage.output = message.usage.totalTokens = 15;
          }
          stream.push({ type: "done", reason: message.stopReason, message });
        } catch (error) {
          const reason = opts?.signal?.aborted ? "aborted" : "error";
          Object.assign(message, { stopReason: reason, errorMessage: String(error) });
          stream.push({ type: "error", reason, error: message });
        }
        stream.end();
      })();
      return stream;
    },
  });
}
'''


def check(mode, root):
    agent = root / mode
    agent.mkdir()
    fixture = root / 'fixture.ts'
    fixture.write_text(FIXTURE)
    (agent / 'settings.json').write_text(json.dumps({
        'checkForUpdates': False, 'extensions': [str(fixture), str(REPO / 'src/index.ts')],
    }))
    snapshots = agent / 'snapshots.jsonl'
    env = {key: value for key, value in os.environ.items()
           if not key.endswith(('_API_KEY', '_AUTH_TOKEN'))}
    env.update({'PI_CODING_AGENT_DIR': str(agent), 'PI_OFFLINE': '1', 'TERM': 'xterm-256color',
                'JITI_FS_CACHE': '0', 'PI_UI_TEST_WORKING': str(snapshots)})
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 35, 90, 0, 0))
    cli = shlex.split(os.environ.get('PI_UI_TEST_PI', 'pi'))
    process = subprocess.Popen([*cli, '--offline', '--no-session', '--no-mcp', '--no-context-files',
                                '--no-prompt-templates', '--no-approve', '--tui-mode', mode,
                                '--model', 'working-fixture/working'], cwd=root, env=env,
                               stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
    os.close(slave)
    capture = bytearray()
    entries = []
    snapshot_offset = 0
    pending = b''

    def wait_for(predicate, label, timeout=9):
        nonlocal snapshot_offset, pending
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline and process.poll() is None:
            ready, _, _ = select.select([master], [], [], .05)
            if ready:
                try:
                    capture.extend(os.read(master, 65536))
                except OSError:
                    break
            if snapshots.exists():
                with snapshots.open('rb') as stream:
                    stream.seek(snapshot_offset)
                    data = stream.read()
                    snapshot_offset = stream.tell()
                *lines, pending = (pending + data).split(b'\n')
                entries.extend(json.loads(line) for line in lines)
            if predicate():
                return
        raise AssertionError(f'{mode}: {label}; recent snapshots: {entries[-4:]}; see .pi/working-{mode}.ansi')

    def screen():
        return next((entry for entry in reversed(entries) if 'rows' in entry), {})

    def border(entry):
        return entry.get('rows', [''])[0]

    def bottom_border(entry):
        return next((row for row in entry.get('rows', []) if row.startswith('╰') and row.endswith('╯')), '')

    def idle():
        return re.fullmatch(r'╭─+╮', border(screen())) and re.fullmatch(r'╰─+╯', bottom_border(screen()))

    def phase(label):
        def matches(row):
            return re.match(rf'^╭─ {SPINNER} {label}(?: |…)', border(row))
        wait_for(lambda: any(matches(row) for row in entries), label)
        for row in entries:
            if matches(row):
                assert row['embedded'] and not any(row['bodyStatus']), row

    try:
        wait_for(lambda: border(screen()).startswith('╭'), 'idle editor')
        os.write(master, b'Test the working border\r')
        for label in ['Connecting', 'Waiting for model', 'Reasoning']:
            phase(label)
        wait_for(lambda: len(set(re.findall(rf'({SPINNER}) Reasoning', '\n'.join(map(border, entries))))) > 1,
                 'native spinner animates')
        assert re.fullmatch(rf'╭─ {SPINNER} Reasoning ─+╮', border(screen())), screen()
        assert re.fullmatch(r'╰─ ↓ 1\.2k tokens · \d+s ─+╯', bottom_border(screen())), screen()
        # The two borders can be redrawn separately. Compare the ANSI style of each label.
        phase_style = re.compile(rf'{SPINNER}(?:{SGR})* ((?:{SGR})+)Reasoning')
        stats_style = re.compile(rf'╰(?:{SGR})*─((?:{SGR})+) ↓ 1\.2k tokens · \d+s ')

        def shares_style():
            terminal = capture.decode(errors='replace')
            phases = phase_style.findall(terminal)
            stats = stats_style.findall(terminal)
            if not phases or not stats:
                return False
            # The prefix after the rail may include SGR resets from the rail itself.
            return stats[0].endswith(phases[0])

        wait_for(shares_style, 'phase uses the stats color')
        fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH', 35, 18, 0, 0))
        os.killpg(process.pid, signal.SIGWINCH)
        wait_for(lambda: screen().get('width') == 18 and 'Reasoning' in border(screen()), 'resize during reasoning')
        assert re.fullmatch(r'╰─ ↓ 1\.2k · \d+s ─+╯', bottom_border(screen())), screen()
        fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH', 35, 90, 0, 0))
        os.killpg(process.pid, signal.SIGWINCH)
        wait_for(lambda: screen().get('width') == 90 and '↓ 1.2k tokens' in bottom_border(screen()), 'restore stats')
        os.write(master, b'/set')
        wait_for(lambda: screen().get('autocomplete') and '↓ 1.2k tokens' in bottom_border(screen()),
                 'stats stay on the editor with autocomplete open')
        rows = screen()['rows']
        assert any('settings' in row for row in rows[rows.index(bottom_border(screen())) + 1:]), screen()
        os.write(master, b'\x1b')
        wait_for(lambda: not screen().get('autocomplete'), 'close autocomplete')
        os.write(master, b'\x15')
        for label in ['Preparing tool', 'Running tools', 'Responding']:
            phase(label)
        wait_for(lambda: idle() and b'Working fixture complete' in capture, 'idle after completion')
        for row in entries:
            if row.get('rows') and border(row).startswith('╭'):
                assert len(set(row['lineWidths'])) == 1, row
                assert row['lineWidths'][0] <= row['width'], row
        before_reload = len(entries)
        os.write(master, b'/reload\r')
        wait_for(lambda: any(entry.get('start') == 'reload' for entry in entries[before_reload:])
                 and screen() in entries[before_reload:] and idle(), 'reload')
        # Start a fresh request, then cancel while the provider is still connecting.
        after_reload = len(entries)
        os.write(master, b'Cancel fixture\r')
        wait_for(lambda: any('Connecting' in border(row) and re.fullmatch(r'╰─+╯', bottom_border(row))
                             for row in entries[after_reload:]), 'new run without stale tokens')
        os.write(master, b'\x1b')
        wait_for(lambda: any(entry.get('stop') == 'aborted' for entry in entries[after_reload:])
                 and idle(), 'idle after cancel')
        print(f'{mode}: native spinner, bottom-left stats, autocomplete, resize, completion, reload and cancellation passed')
    finally:
        (SCRATCH / f'working-{mode}.ansi').write_bytes(capture)
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGTERM)
            try:
                process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait(timeout=2)
        os.close(master)


with tempfile.TemporaryDirectory(prefix='working-pty-', dir=SCRATCH) as temporary:
    for terminal_mode in ('regular', 'fullscreen'):
        check(terminal_mode, Path(temporary))
