#!/usr/bin/env python3
"""Record the offline demo from Pi's real fullscreen terminal."""

from contextlib import suppress
import errno
import fcntl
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

DEMO = Path(__file__).resolve().parent
REPO = DEMO.parent.parent
COLS, ROWS = 96, 34
PROMPT = "Fix slug() to collapse whitespace. Run the tests."
SOURCE = 'export const slug = text => text.trim().toLowerCase().replaceAll(" ", "-");\n'
FIXED = SOURCE.replace('.replaceAll(" ", "-")', r'.replace(/\s+/g, "-")')
TEST = '''import assert from "node:assert/strict";
import { slug } from "./slug.mjs";

assert.equal(slug("Two   Words"), "two-words");
assert.equal(slug("Two\\tWords"), "two-words");
assert.equal(slug("  Hello Pi  "), "hello-pi");
console.log("3 tests passed");
'''

SYNC_END = b"\x1b[?2026l"
CURSOR = re.compile(rb"\x1b\[(\d+);(\d+)H")
ERASE_LINE = b"\x1b[2K"
ESCAPE = re.compile(rb"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))")


class Recording:
    def __init__(self, master, process):
        self.master = master
        self.process = process
        self.pending = bytearray()
        self.prefix = bytearray()
        self.screen = [""] * ROWS
        self.frames = []
        self.last_frame = None

    def receive(self, deadline):
        """Save one complete VT synchronized update, never half of a redraw."""
        while (end := self.pending.find(SYNC_END)) < 0:
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not select.select([self.master], [], [], remaining)[0]:
                return False
            try:
                chunk = os.read(self.master, 65536)
            except OSError as exc:
                if exc.errno != errno.EIO:  # PTY EOF on Linux
                    raise
                chunk = b""
            if not chunk:
                raise RuntimeError(f"Pi closed the PTY unexpectedly (exit {self.process.poll()})")
            self.pending.extend(chunk)
        end += len(SYNC_END)
        data = bytes(self.pending[:end])
        del self.pending[:end]

        # Read-only check of Pi's fullscreen row writes (CUP, EL2, full row).
        # The renderer receives the original ANSI, not these verification strings.
        if b"\x1b[2J" in data:
            self.screen = [""] * ROWS
        row_writes = list(CURSOR.finditer(data))
        for i, match in enumerate(row_writes):
            start = match.end()
            if match[2] == b"1" and data.startswith(ERASE_LINE, start):
                stop = row_writes[i + 1].start() if i + 1 < len(row_writes) else len(data)
                text = ESCAPE.sub(b"", data[start + len(ERASE_LINE):stop])
                self.screen[int(match[1]) - 1] = text.decode("utf-8").rstrip()

        if self.frames:
            now = time.monotonic()
            prev_data, duration = self.frames[-1]
            self.frames[-1] = (prev_data, duration + max(25, round((now - self.last_frame) * 1000)))
            self.frames.append((data, 0))
            self.last_frame = now
        else:
            self.prefix.extend(data)
        return True

    def wait_for(self, label, *needles, absent=(), timeout=8):
        deadline = time.monotonic() + timeout
        while True:
            screen = "\n".join(self.screen)
            if all(text in screen for text in needles) and not any(text in screen for text in absent):
                return
            if not self.receive(deadline):
                raise RuntimeError(f"Timed out waiting for {label}; visible screen:\n{screen}")

    def keep_welcome(self):
        # Replay Pi's setup and intermediate redraws at once, starting at the clean welcome.
        self.frames.append((bytes(self.prefix), 0))
        self.prefix.clear()
        self.last_frame = time.monotonic()
        return len(self.frames) - 1

    def hold(self, milliseconds):
        data, duration = self.frames[-1]
        self.frames[-1] = (data, duration + milliseconds)

    def type(self, text):
        for index, character in enumerate(text):
            os.write(self.master, character.encode("utf-8"))
            deadline = time.monotonic() + (0.085 if character == " " else 0.055 + (index % 4) * 0.009)
            while self.receive(deadline):
                pass


def prepare(root, version, node, tools):
    home = root / "home"
    agent = home / ".pi" / "agent"
    extensions = agent / "extensions"
    themes = agent / "themes"
    sample = home / "slug-demo"  # Pi's native pre-extension footer abbreviates HOME.
    extensions.mkdir(parents=True)
    themes.mkdir()
    sample.mkdir()
    bin_dir = agent / "bin"
    bin_dir.mkdir()
    (bin_dir / "node").symlink_to(node)
    for name, tool in tools.items():
        (bin_dir / name).symlink_to(Path(tool).resolve())
    # Use normal local extension/theme discovery so no absolute paths appear in the welcome panel.
    (extensions / "pi-ui.ts").write_text(
        f"export {{ default }} from {json.dumps(str(REPO / 'src' / 'index.ts'))};\n", encoding="utf-8",
    )
    shutil.copyfile(DEMO / "fixture.ts", extensions / "offline-demo.ts")
    shutil.copyfile(REPO / "themes" / "catppuccin-dark.json", themes / "catppuccin-dark.json")
    (agent / "settings.json").write_text(json.dumps({
        "lastChangelogVersion": version,
        "checkForUpdates": False,
        "theme": "catppuccin-dark",
        "defaultProvider": "offline",
        "defaultModel": "spruce-1",
        "defaultThinkingLevel": "medium",
        "enabledModels": ["offline/spruce-1", "offline/cedar-1", "offline/birch-1"],
        "shellPath": "/bin/bash",
    }), encoding="utf-8")
    (sample / "slug.mjs").write_text(SOURCE, encoding="utf-8")
    (sample / "slug.test.mjs").write_text(TEST, encoding="utf-8")
    return sample, {
        "PATH": os.pathsep.join([str(bin_dir), os.defpath]),
        "HOME": str(home), "PI_CODING_AGENT_DIR": str(agent), "TMPDIR": str(root),
        "XDG_CONFIG_HOME": str(home / ".config"), "XDG_CACHE_HOME": str(home / ".cache"),
        "TERM": "xterm-256color", "COLORTERM": "truecolor", "LANG": "C.UTF-8", "TZ": "UTC",
        "PI_OFFLINE": "1", "PI_PROGRAM_STATUS": "0", "JITI_FS_CACHE": "0",
        "GIT_CONFIG_NOSYSTEM": "1", "GIT_CEILING_DIRECTORIES": str(root),
    }


def node_runtime() -> Path:
    executable = os.environ.get("npm_node_execpath")
    if not executable:
        # Resolve version-manager shims before replacing HOME and PATH for Pi.
        try:
            executable = subprocess.check_output(["node", "-p", "process.execPath"], text=True).strip()
        except (OSError, subprocess.CalledProcessError) as error:
            raise RuntimeError("Could not locate the Node runtime for the demo") from error
    node = Path(executable).resolve()
    if not node.is_file() or not os.access(node, os.X_OK):
        raise RuntimeError(f"Node runtime is not executable: {node}")
    return node


def record(node: Path):
    cli = REPO / "node_modules" / ".bin" / "pi"
    if not cli.is_file():
        raise RuntimeError("Recording requires the repo's local Pi (install with npm ci)")
    tools = {"fd": shutil.which("fd") or shutil.which("fdfind"), "rg": shutil.which("rg")}
    if not all(tools.values()):
        raise RuntimeError("Install fd (or fdfind) and rg before recording to avoid Pi's missing-tool warnings")
    package = REPO / "node_modules" / "@earendil-works" / "pi-coding-agent" / "package.json"
    version = json.loads(package.read_text(encoding="utf-8"))["version"]
    with tempfile.TemporaryDirectory(prefix="pi-ui-demo-", dir="/tmp") as directory:
        root = Path(directory)
        sample, env = prepare(root, version, node, tools)
        master, slave = pty.openpty()
        process = None
        try:
            try:
                fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
                process = subprocess.Popen([
                    node, cli, "--offline", "--no-session", "--no-mcp", "--no-context-files",
                    "--no-prompt-templates", "--no-approve", "--tui-mode", "fullscreen",
                    "--tools", "read,edit,bash", "--model", "offline/spruce-1",
                ], cwd=sample, env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
            finally:
                os.close(slave)

            recording = Recording(master, process)
            recording.wait_for("complete welcome", "◈ pi-ui", "Quick keys", "Model scope", "● spruce-1",
                               "cedar-1", "birch-1", "Skills", "Extensions", "offline-demo", "\n  ╰────────",
                               absent=("Warning:",), timeout=16)
            cover_index = recording.keep_welcome()
            if b"\x1b[38;2;137;180;250m" not in recording.frames[cover_index][0]:
                raise RuntimeError("The Pi welcome did not render with the Catppuccin truecolor accent")
            recording.hold(2600)
            recording.type(PROMPT)
            recording.wait_for("typed prompt", PROMPT)
            os.write(master, b"\r")
            recording.wait_for("user card and model working", "You ─╮", PROMPT, "Connecting")
            recording.wait_for("reasoning", "Reasoning", "Check how slug()", "Assistant")
            recording.wait_for("read result", "✓ read slug.mjs", "lines hidden")
            recording.wait_for("edit diff", "✓ edit slug.mjs", '.replaceAll(" ", "-")', r'.replace(/\s+/g, "-")')
            recording.wait_for("passing test", "✓ $ node slug.test.mjs", "3 tests passed")
            recording.wait_for("first Markdown heading", "Fixed slug()", absent=("Whitespace becomes",))
            recording.wait_for("completed conversation", "You ─╮", PROMPT, "Assistant", "Fixed slug()",
                               "Whitespace becomes one dash. 3 tests passed.", absent=("Responding", "Finishing"))
            if (sample / "slug.mjs").read_text(encoding="utf-8") != FIXED:
                raise RuntimeError("The real edit tool did not produce the expected sample file")
            recording.hold(2200)
            os.write(master, b"\x10")  # Ctrl+P, Pi's native model cycle binding.
            recording.wait_for("model cycle over conversation", "Model cycle", "● 02 cedar-1", "offline/cedar-1",
                               "You ─╮", PROMPT, "Check how slug()", "✓ read slug.mjs", "✓ edit slug.mjs",
                               "✓ $ node slug.test.mjs", "Fixed slug()", "3 tests passed.")
            recording.hold(4200)

            raw = b"".join(data for data, _ in recording.frames)
            plain = ESCAPE.sub(b"", raw)
            for private_path in [root.name, str(REPO), str(Path.home())]:
                path = os.fsencode(private_path)
                if path != b"/" and (path in raw or path in plain):
                    raise RuntimeError("Refusing to render a recording containing a private or temporary path")
            return recording.frames, COLS, ROWS, cover_index
        finally:
            try:
                if process is not None and process.poll() is None:
                    with suppress(ProcessLookupError):
                        os.killpg(process.pid, signal.SIGTERM)
                    try:
                        process.wait(timeout=2)
                    except subprocess.TimeoutExpired:
                        with suppress(ProcessLookupError):
                            os.killpg(process.pid, signal.SIGKILL)
                        process.wait(timeout=2)
            finally:
                os.close(master)


def main():
    from render import render

    node = node_runtime()
    render(*record(node), node=node)


if __name__ == "__main__":
    main()
