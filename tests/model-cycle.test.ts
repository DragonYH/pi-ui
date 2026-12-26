import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { getCycleModels } from "../src/model-cycle.ts";
import { renderModelCycle, type WelcomeChrome, type WelcomeModelScope } from "../src/welcome-chrome.ts";

const theme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => `\x1b[44m${text}\x1b[49m`,
  bold: (text: string) => text,
} as Theme;
const model = (id: string, provider = "fixture") => ({ id, provider }) as NonNullable<WelcomeModelScope["active"]>;
const first = model("first");
const second = model("second");
const sameId = model("second", "other");
const third = model("third");
const unavailable = model("unavailable");

test("effective rotation respects scoped order, auth filtering, overrides and unscoped catalogue order", () => {
  const available = [second, third, first, sameId];
  assert.deepEqual(getCycleModels([], available), available.map((model) => ({ model })));
  assert.deepEqual(getCycleModels([
    { model: third, thinkingLevel: "high" }, { model: unavailable }, { model: sameId }, { model: first },
  ], available), [{ model: third, thinkingLevel: "high" }, { model: sameId }, { model: first }]);
  assert.deepEqual(getCycleModels([{ model: unavailable }], available), []);
});

test("dock spells out order, remapped directions and highlights only the active provider", () => {
  const scope = { active: sameId, models: [{ model: first }, { model: second }, { model: sameId, thinkingLevel: "low" as const }] };
  const keybindings: WelcomeChrome["keybindings"] = {
    getKeys: (key) => key === "app.model.cycleForward" ? ["alt+j"] : ["alt+k"],
  };
  const rows = renderModelCycle(theme, 100, 40, { scope, keybindings });
  const frame = rows.map(stripVTControlCharacters);
  const text = frame.join("\n");
  assert.match(frame[0], /^╭─ Model cycle {2}‹03› · \[Alt\+J\] next {2}\[Alt\+K\] prev ─+╮$/);
  assert.equal(frame.length, 3);
  assert.match(frame[1], /^│ 01 first {2}→ {2}02 fixture\/second {2}→ {3}● 03 other\/second:low +│$/);
  assert.match(frame.at(-1)!, /^╰─+╯$/);
  assert(rows.every((line) => visibleWidth(line) === 100));
  assert.equal(text.match(/●/g)?.length, 1);
  assert(rows.some((line) => line.includes("\x1b[44m ● 03 other/second:low")));
  assert.doesNotMatch(text, /Ctrl\+P|◈ pi-ui/);
});

test("narrow rotation cards keep their shortcut hints on the lower border, not the model rows", () => {
  const scope = { active: second, models: [{ model: first }, { model: second }] };
  const render = (width: number) => renderModelCycle(theme, width, 25, { scope }).map(stripVTControlCharacters);
  const frame = render(41);
  assert.match(frame[0], /^╭─ Model cycle {2}‹02› ─+╮$/);
  assert.equal(frame.length, 3);
  assert.match(frame[1], /^│ 01 first {2}→ {3}● 02 second +│$/);
  assert.match(frame[2], /^╰─+ \[Ctrl\+P\] next {2}\[Shift\+Ctrl\+P\] prev ─╯$/);
  assert.match(render(33).at(-1)!, /\[Ctrl\+P\] {2}\[Shift\+Ctrl\+P\] ─╯$/);
});

test("short terminals page around the selected model, including after wrapping to the start", () => {
  const models = Array.from({ length: 38 }, (_, i) => ({ model: model(`模型-${String(i + 1).padStart(2, "0")}-🍓-long-name`) }));
  const render = (activeIndex: number, width: number, height: number) => renderModelCycle(theme, width, height, {
    scope: { active: models[activeIndex].model, models },
  });
  for (const [index, numbered] of [[0, "01"], [15, "16"], [37, "38"]] as const) {
    const rows = render(index, 40, 20);
    const frame = rows.map(stripVTControlCharacters);
    const body = frame.slice(1, -1).join("\n");
    assert.match(body, new RegExp(`● ${numbered} ${models[index].model.id}`));
    assert.match(`${frame[0]}\n${frame.at(-1)}`, /… \d+–\d+ of 38/);
    assert.doesNotMatch(body, /…|\[Ctrl\+P\]|Model cycle/);
    assert(rows.length <= 8);
  }
  for (const width of [1, 2, 4, 16, 17, 29, 52, 80, 320]) {
    const rows = render(20, width, 25);
    assert(rows.every((line) => visibleWidth(line) <= width), `overflow at width ${width}`);
    assert.equal(stripVTControlCharacters(rows[0]).startsWith("╭─ Model cycle"), width >= 17);
  }
});

test("lists with no alternatives and an out-of-scope model have honest feedback", () => {
  const empty = renderModelCycle(theme, 80, 30, { scope: { models: [], active: first } }).map(stripVTControlCharacters);
  assert.match(empty.at(-1)!, /No models available to cycle\./);
  assert.match(empty[1], /Current \(outside rotation\): fixture\/first/);
  const single = renderModelCycle(theme, 80, 30, { scope: { models: [{ model: first }], active: first } }).join("\n");
  assert.match(single, /● 01 first/);
  assert.doesNotMatch(single, /outside rotation|→/);
});
