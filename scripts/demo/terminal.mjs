import { Buffer } from "node:buffer";
import { once } from "node:events";
import process from "node:process";
import { createInterface } from "node:readline";
import xterm from "@xterm/headless";

const [cols, rows] = process.argv.slice(2).map(Number);
const terminal = new xterm.Terminal({ cols, rows, scrollback: 0, allowProposedApi: true });

// Signed default marker, packed RGB, or a palette index above the RGB range.
function color(rgb, value) {
  return rgb ? value : 0x1000000 + value;
}

function snapshot() {
  const buffer = terminal.buffer.active;
  const cell = buffer.getNullCell();
  return Array.from({ length: rows }, (_, y) => {
    const line = buffer.getLine(buffer.viewportY + y);
    const cells = [];
    for (let x = 0; x < cols && line?.getCell(x, cell); x++) {
      const width = cell.getWidth();
      const visible = width > 0 && !cell.isInvisible();
      const text = visible ? cell.getChars().replace(/^ $/, "") : "";
      const attrs = (visible && cell.isUnderline() ? "u" : "") + (visible && cell.isStrikethrough() ? "s" : "")
        + (visible && cell.isOverline() ? "o" : "") + (cell.isInverse() ? "r" : "")
        + (text && cell.isBold() ? "b" : "") + (visible && cell.isDim() ? "d" : "");
      if (!text && !/[usor]/.test(attrs) && cell.isBgDefault()) continue;
      const fg = cell.isFgDefault() ? -1 : color(cell.isFgRGB(), cell.getFgColor());
      const bg = cell.isBgDefault() ? -1 : color(cell.isBgRGB(), cell.getBgColor());
      // Width-zero cells can still carry the background of a wide glyph.
      cells.push([x, text, width, fg, bg, attrs]);
    }
    return cells;
  });
}

try {
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    // Give xterm bytes, not independently decoded strings: UTF-8 and ANSI can both span writes.
    await new Promise((done) => terminal.write(Buffer.from(line, "base64"), done));
    if (!process.stdout.write(`${JSON.stringify(snapshot())}\n`)) await once(process.stdout, "drain");
  }
} finally {
  terminal.dispose();
}
