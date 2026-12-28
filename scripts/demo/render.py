"""Replay incremental PTY output and render the demo and its cover."""

from base64 import b64encode
from contextlib import closing
from functools import lru_cache, partial
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

from fontTools.ttLib import TTFont
from PIL import Image, ImageChops, ImageColor, ImageDraw, ImageFont, _webp

from maple_font import maple_font_paths

ROOT = Path(__file__).resolve().parents[2]
OUTPUT_DIR = ROOT / "docs/demo"
THEME = json.loads((ROOT / "themes/catppuccin-dark.json").read_text(encoding="utf-8"))
BG = ImageColor.getrgb(THEME["export"]["cardBg"])
FG = ImageColor.getrgb(THEME["vars"]["text"])
PAGE_BG = ImageColor.getrgb(THEME["export"]["pageBg"])
ANSI = tuple(map(ImageColor.getrgb, (
    "#45475a", "#f38ba8", "#a6e3a1", "#f9e2af", "#89b4fa", "#f5c2e7", "#94e2d5", "#bac2de",
    "#585b70", "#f38ba8", "#a6e3a1", "#f9e2af", "#89b4fa", "#f5c2e7", "#94e2d5", "#a6adc8",
)))
FONT_SIZE, CELL_W, CELL_H, BASELINE = 26, 16, 31, 25
PADDING = 24


@lru_cache(maxsize=512)
def color(value, default):
    if value == -1:
        return default
    if value < 0x1000000:
        return (value >> 16, (value >> 8) & 255, value & 255)
    index = value - 0x1000000
    if index < 16:
        return ANSI[index]
    if index >= 232:
        return (8 + 10 * (index - 232),) * 3
    ramp = (0, 95, 135, 175, 215, 255)
    r, remainder = divmod(index - 16, 36)
    g, b = divmod(remainder, 6)
    return (ramp[r], ramp[g], ramp[b])


def replay(frames, cols, rows, node: Path):
    command = [node, str(Path(__file__).with_name("terminal.mjs")), str(cols), str(rows)]
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as terminal:
        try:
            for data, _ in frames:
                terminal.stdin.write(b64encode(data) + b"\n")
                terminal.stdin.flush()
                line = terminal.stdout.readline()
                if not line:
                    raise RuntimeError("xterm replay stopped; install the demo's Node dependency with npm ci")
                yield line
            terminal.stdin.close()
            if terminal.wait():
                raise RuntimeError("xterm replay failed")
        finally:
            if terminal.poll() is None:
                terminal.terminate()


def glyph_mask(fonts, box_fonts, cmaps, text, width, bold):
    for char in text:
        if cmaps[bold].get(ord(char), ".notdef") == ".notdef":
            face = "Bold" if bold else "Regular"
            raise ValueError(f"Maple Mono NF CN v7.9 {face} has no glyph for U+{ord(char):04X} ({char!r})")

    if len(text) == 1 and 0x2500 <= ord(text) <= 0x259F:
        # Crop Maple's box/block outlines to its 600-by-1320 design cell.
        # Normal text spacing would leave gaps or shift the joins between rows.
        box = Image.new("L", (60, 132))
        ImageDraw.Draw(box).text((0, 102), text, font=box_fonts[bold], fill=255, anchor="ls")
        return box.resize((CELL_W * width, CELL_H), Image.Resampling.BOX)

    font = fonts[bold]
    pixel_width = CELL_W * width
    left, top, right, bottom = font.getbbox(text, anchor="ls")
    mask = Image.new("L", (pixel_width, CELL_H))
    x = round((pixel_width - font.getlength(text)) / 2)
    if left + x >= 0 and right + x <= pixel_width and 0 <= BASELINE + top <= BASELINE + bottom <= CELL_H:
        ImageDraw.Draw(mask).text((x, BASELINE), text, font=font, fill=255, anchor="ls")
    else:
        # Some Nerd Font outlines are wider than their reported one-cell advance.
        glyph = Image.new("L", (right - left, bottom - top))
        ImageDraw.Draw(glyph).text((-left, -top), text, font=font, fill=255, anchor="ls")
        glyph.thumbnail((pixel_width, CELL_H), Image.Resampling.LANCZOS)
        y = round(BASELINE + (top + bottom - glyph.height) / 2)
        mask.paste(glyph, ((pixel_width - glyph.width) // 2, max(0, min(y, CELL_H - glyph.height))))
    return mask


class TerminalRenderer:
    def __init__(self, cols, rows):
        paths = maple_font_paths(ROOT / ".pi/demo-fonts")
        cmaps = []
        for path in paths:
            with TTFont(path, lazy=True) as font:
                cmaps.append(font.getBestCmap())
        fonts = tuple(ImageFont.truetype(path, FONT_SIZE) for path in paths)
        box_fonts = tuple(ImageFont.truetype(path, 100) for path in paths)
        self.glyph = lru_cache(maxsize=4096)(partial(glyph_mask, fonts, box_fonts, cmaps))
        self.size = (cols * CELL_W + 2 * PADDING, rows * CELL_H + 2 * PADDING)
        w, h = self.size
        self.canvas = Image.new("RGB", self.size, PAGE_BG)
        mask = Image.new("L", (2 * w, 2 * h))
        ImageDraw.Draw(mask).rounded_rectangle((12, 12, 2 * w - 13, 2 * h - 13), radius=36, fill=255)
        self.canvas.paste(BG, (0, 0, w, h), mask.resize(self.size, Image.Resampling.LANCZOS))

    def draw(self, snapshot):
        image = self.canvas.copy()
        for y, row in enumerate(snapshot):
            top = PADDING + y * CELL_H
            ink = []
            for x, text, width, fg, bg, attrs in row:
                left = PADDING + x * CELL_W
                fg, bg = color(fg, FG), color(bg, BG)
                if "r" in attrs:
                    fg, bg = bg, fg
                if bg != BG:
                    image.paste(bg, (left, top, left + CELL_W, top + CELL_H))
                if text or any(attr in attrs for attr in "uso"):
                    if "d" in attrs:
                        fg = tuple((a + b) // 2 for a, b in zip(fg, bg))
                    ink.append((left, text, width, fg, attrs))
            for left, text, width, fg, attrs in ink:
                if text:
                    mask = self.glyph(text, width, "b" in attrs)
                    image.paste(fg, (left, top, left + mask.width, top + mask.height), mask)
                for attr, offset in (("u", BASELINE + 3), ("s", BASELINE - 8), ("o", 3)):
                    if attr in attrs:
                        image.paste(fg, (left, top + offset, left + CELL_W * width, top + offset + 1))
        return image


def render(frames: list[tuple[bytes, int]], cols: int, rows: int, cover_index: int, *, node: Path) -> None:
    if cols < 2 or rows < 1 or not 0 <= cover_index < len(frames):
        raise ValueError("Terminal dimensions or demo cover_index are invalid")
    if any(duration < 0 for _, duration in frames) or not any(duration for _, duration in frames):
        raise ValueError("Demo frame durations must be nonnegative and include a positive hold")

    renderer = TerminalRenderer(cols, rows)
    # Pillow's save_all keeps every full image in memory. Feed the same libwebp
    # encoder one frame at a time, with lossless deltas and no periodic keyframes.
    background = int.from_bytes(bytes((255, *PAGE_BG)), "big")
    encoder = _webp.WebPAnimEncoder(renderer.size, background, 0, False, 0, 0, False, False)
    previous = pending = None
    hold = timestamp = 0
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=OUTPUT_DIR, prefix=".render-") as directory, closing(replay(frames, cols, rows, node)) as snapshots:
        cover = Path(directory) / "cover.webp"
        overview = Path(directory) / "overview.webp"
        for index, (snapshot, (_, duration)) in enumerate(zip(snapshots, frames, strict=True)):
            if not duration and index != cover_index:
                continue  # Applied by xterm, but not displayed.
            image = pending if snapshot == previous else renderer.draw(json.loads(snapshot))
            if index == cover_index:
                image.save(cover, lossless=True, method=4)
            if not duration:
                continue
            if pending is not None and (image is pending or not ImageChops.difference(pending, image).getbbox()):
                hold += duration
            else:
                if pending is not None:
                    encoder.add(pending.getim(), timestamp, True, 75, 100, 4)
                    timestamp += hold
                pending, hold = image, duration
            previous = snapshot
        encoder.add(pending.getim(), timestamp, True, 75, 100, 4)
        encoder.add(None, timestamp + hold, True, 75, 100, 0)
        overview.write_bytes(encoder.assemble("", "", ""))
        cover.replace(OUTPUT_DIR / cover.name)
        overview.replace(OUTPUT_DIR / overview.name)
