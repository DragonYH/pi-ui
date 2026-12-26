import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { PI_LOGO } from "../src/startup/progress.ts";
import { renderWelcomeHeader, type WelcomeResources } from "../src/welcome.ts";
import type { WelcomeChrome, WelcomeModelScope } from "../src/welcome-chrome.ts";

const theme = {
  fg: (color: string, text: string) => `\x1b[${color === "success" ? 32 : 36}m${text}\x1b[39m`,
  bg: (color: string, text: string) => color === "selectedBg" ? `\x1b[44m${text}\x1b[49m` : text,
  bold: (text: string) => text,
} as Theme;
const skills = [
  "anysearch",
  "debug-pi-status-refresh",
  "recover-github-git-transport",
  "verify-archive-interoperability-and-artifacts",
  "verify-canvas-pointer-input",
  "verify-native-rust-without-cargo",
  "verify-pi-working-token-usage",
  "verify-rust-module-with-existing-dependencies",
  "verify-subagent-output",
  "verify-pi-message-cards",
  "verify-pi-tool-card-renderers",
  "verify-pi-ui-startup-resources",
  "一个很长的技能名称-with-combining-é-and-emoji-🧪",
];
const packages = [
  "@juicesharp/rpiv-ask-user-question  v1.2.3->v1.2.4",
  "@juicesharp/rpiv-todo  v2.0.0",
  "@juicesharp/rpiv-btw  v1.0.0",
  "pi-hermes-memory  v3.0.0",
  "pi-balance  v0.1.0",
  "@hypabolic/pi-hypa  v1.2.0",
  "@kinarajv/pi-tps-extensions  v1.0.0",
  "pi-commandcode-provider  v0.1.0",
  "billion-context-pi  v0.1.83",
];
const resources: WelcomeResources = {
  context: [], prompts: [], themes: [], skills, extensions: packages, packageExtensions: packages,
};

function section(lines: string[], title: string): string[] {
  const start = lines.findIndex((line) => line.includes(`▎ ${title}`));
  assert(start >= 0, `${title} heading missing`);
  const end = lines.findIndex((line, index) => index > start && /▎ (Skills|Extensions|Model scope)|╰/.test(line));
  return lines.slice(start + 1, end < 0 ? undefined : end)
    .map((line) => line.replace(/^(\s*)│ (.*) │$/, "$1  $2").trimEnd());
}

// Recover the labels a reader sees in each visual column, including wrapped lines.
function labels(lines: string[]): string[] {
  const offsets = Array.from(new Set(lines.flatMap((line) =>
    Array.from(line.matchAll(/• /g), (match) => visibleWidth(line.slice(0, match.index))),
  ))).sort((a, b) => a - b);
  return offsets.flatMap((offset, index) => {
    const items: string[] = [];
    for (const line of lines) {
      const start = stripVTControlCharacters(truncateToWidth(line, offset, "")).length;
      const end = stripVTControlCharacters(truncateToWidth(line, offsets[index + 1] ?? 1000, "")).length;
      const cell = line.slice(start, end).trimEnd();
      if (cell.startsWith("• ")) items.push(cell.slice(2));
      else if (cell.trim() && items.length) items[items.length - 1] += cell.trim();
    }
    return items;
  });
}
const compact = (items: string[]) => items.map((item) => item.replace(/\s+/g, ""));

test("long skill and package names keep multiple columns and all text on ordinary terminal widths", () => {
  for (const width of [80, 100, 150, 240, 320]) {
    const rendered = renderWelcomeHeader(resources, theme, width);
    assert(rendered.every((line) => visibleWidth(line) <= width), `overflow at width ${width}`);
    const plain = rendered.map(stripVTControlCharacters);
    for (const [title, expected] of [["Skills", skills], ["Extensions", packages]] as const) {
      const rows = section(plain, title);
      assert(rows.some((line) => (line.match(/• /g)?.length ?? 0) >= 2), `${title} collapsed to one column at width ${width}`);
      assert.deepEqual(compact(labels(rows)), compact(expected), `${title} lost or reordered text at width ${width}`);
      if (width >= 240) {
        assert(rows.some((line) => (line.match(/• /g)?.length ?? 0) === 3), `${title} did not gain a third column at width ${width}`);
        assert(Math.max(...rows.map(visibleWidth)) > width * 0.75, `${title} left the extra terminal width unused at width ${width}`);
      }
    }
    assert(rendered.join("\n").includes("\x1b[32mv1.2.4"), "the newer version remains green after wrapping");
  }
});

test("welcome lists fall back on narrow terminals and reflow after resizing", () => {
  for (const width of [18, 32, 40, 52, 150, 32, 150]) {
    const rendered = renderWelcomeHeader(resources, theme, width);
    assert(rendered.every((line) => visibleWidth(line) <= width), `overflow at width ${width}`);
    const plain = rendered.map(stripVTControlCharacters);
    for (const [title, expected] of [["Skills", skills], ["Extensions", packages]] as const) {
      const rows = section(plain, title);
      if (width <= 40) assert(rows.every((line) => (line.match(/• /g)?.length ?? 0) <= 1));
      assert.deepEqual(compact(labels(rows)), compact(expected), `${title} lost text at width ${width}`);
    }
  }
});

test("short lists stay compact and longer short-name lists use three columns", () => {
  const short = Array.from({ length: 18 }, (_, index) => `skill-${index}`);
  const rendered = renderWelcomeHeader({ ...resources, skills: short, extensions: [] }, theme, 150).map(stripVTControlCharacters);
  const rows = section(rendered, "Skills");
  assert(rows.some((line) => (line.match(/• /g)?.length ?? 0) === 3));
  assert.deepEqual(labels(rows), short);
  const few = renderWelcomeHeader({ ...resources, skills: short.slice(0, 3), extensions: [] }, theme, 150).map(stripVTControlCharacters);
  assert(section(few, "Skills").every((line) => (line.match(/• /g)?.length ?? 0) <= 1));
});

test("short skill lists reuse the logo well without squeezing longer lists or package names", () => {
  const compact = { ...resources, skills: ["anysearch", "sleep"], sourceExtensions: ["~/dev/pi-ui/src"] };
  compact.extensions = [...packages, ...compact.sourceExtensions];
  const wide = renderWelcomeHeader(compact, theme, 150).map(stripVTControlCharacters);
  const rows = wide.slice(wide.findIndex((line) => line.includes("▎ Skills"))).filter((line) => line.includes("▎ Extensions") || line.includes("•"));
  assert.match(rows[0], /▎ Skills +‹02›.*╷ ▎ Extensions +‹10›/);
  assert.match(rows[1], /• anysearch.*│.*├─ Packages · 9/);
  assert(wide.some((line) => line.includes("• sleep")));
  assert(wide.some((line) => line.includes("~/dev/pi-ui/src")));
  const controls = wide.find((line) => line.includes("▎ Quick keys"))!;
  assert.equal(controls.indexOf("▎ Quick keys"), rows[0].indexOf("▎ Extensions"));
  for (const lines of [
    renderWelcomeHeader(compact, theme, 80).map(stripVTControlCharacters),
    renderWelcomeHeader({ ...compact, skills: ["一个很长的技能名称-with-combining-é-and-emoji-🧪"] }, theme, 150).map(stripVTControlCharacters),
  ]) {
    assert(lines.some((line) => line.includes("▎ Skills") && !line.includes("▎ Extensions")));
  }
});

const model = (id: string, provider = "fixture") => ({ id, provider }) as NonNullable<WelcomeModelScope["active"]>;
const alpha = model("alpha-with-a-long-model-name");
const beta = model("beta-model");
const gamma = model("第三个模型-🧪");
const scope: WelcomeModelScope = {
  active: beta, models: [{ model: alpha, thinkingLevel: "medium" }, { model: beta }, { model: gamma }],
};
const chrome: WelcomeChrome = {
  scope,
  keybindings: {
    getKeys(id) {
      if (id === "app.interrupt") return ["escape"];
      if (id === "app.model.cycleForward") return ["alt+j"];
      if (id === "app.model.select") return ["alt+m"];
      if (id === "app.tools.expand") return ["alt+t"];
      return [];
    },
  },
};

test("welcome card lays out the brand, keycaps, resources, and live model scope within one frame", () => {
  const rendered = renderWelcomeHeader(resources, theme, 115, "99.0.0", chrome);
  const plain = rendered.map(stripVTControlCharacters).join("\n");
  assert.match(plain, /╭─ ◈ pi-ui ─+ Pi v[^ ]+ ?(?:→ ?v[^ ]+ )?─╮/);
  assert.match(plain, /╰─+╯/);
  assert(rendered.join("\n").includes("\x1b[32mv99.0.0"));
  assert.match(plain, /▎ Quick keys {2}· {2}▸ \[Alt\+T\] more keys/);
  assert.match(plain, /\[Esc\] interrupt/);
  assert.match(plain, /› Ask Pi about its features, docs, or extensions\./);
  assert.match(plain, /▎ Skills +‹13›/);
  assert.match(plain, /└─ Packages · 9/);
  assert.match(plain, /▎ Model scope {2}‹03› {2}· {2}\[Alt\+J\] next model/);
  assert.match(plain, /alpha-with-a-long-model-name:medium +· +● beta-model +· +第三个模型-🧪/);
  assert(rendered.some((line) => /\[44m[^\n]*● .*beta-model/.test(line)));
  assert.doesNotMatch(plain, /Model scope:|Ctrl\+P|select model/);

  const expanded = renderWelcomeHeader(undefined, theme, 80, undefined, { ...chrome, expanded: true });
  const expandedPlain = expanded.map(stripVTControlCharacters).join("\n");
  assert.match(expandedPlain, /▾ \[Alt\+T\] fewer keys/);
  assert.match(expandedPlain, /▎ Extra keys/);
  assert.equal(expandedPlain.match(/\[Alt\+J\]/g)?.length, 1);
  assert.match(expandedPlain, /\[Alt\+M\] select model/);
  assert.doesNotMatch(expandedPlain, /▎ Skills/);
  assert.doesNotMatch(renderWelcomeHeader(undefined, theme, 80).join("\n"), /Model scope/);
});

test("the logo has equal side gaps and one row of bottom padding, and stays fixed when shortcuts expand", () => {
  for (const width of [74, 80, 100, 150, 320]) {
    const render = (expanded: boolean) => renderWelcomeHeader(undefined, theme, width, undefined, { scope, expanded })
      .map(stripVTControlCharacters);
    const collapsed = render(false);
    const frame = collapsed.findIndex((line) => line.includes("╭─ ◈ pi-ui"));
    const first = collapsed.findIndex((line) => line.includes(PI_LOGO[0]));
    const end = collapsed.findIndex((line) => line.includes("╵"));
    const topGap = first - frame - 1;
    const bottomGap = end - first - PI_LOGO.length + 1;
    assert.equal(topGap, 2);
    assert.equal(bottomGap, 1);
    const logoPane = (lines: string[]) => lines.slice(frame + 1, end + 1).map((line) => line.slice(0, collapsed[end].indexOf("╵") + 1));
    assert.deepEqual(logoPane(render(true)), logoPane(collapsed));
    for (const [index, logo] of PI_LOGO.entries()) {
      const line = collapsed[first + index];
      const leftGap = line.indexOf(logo) - line.indexOf("│") - 1;
      const rightGap = line.indexOf("│", line.indexOf(logo)) - line.indexOf(logo) - visibleWidth(logo);
      assert.equal(leftGap, topGap * 2);
      assert.equal(rightGap, leftGap);
    }
  }
});

test("default actions stay next to their headings or hang beneath them without losing key bindings", () => {
  const render = (width: number, expanded: boolean, modelScope: WelcomeChrome["scope"] = scope) =>
    renderWelcomeHeader(undefined, theme, width, undefined, { scope: modelScope, expanded }).map(stripVTControlCharacters).join("\n");
  const wide = render(150, true);
  assert.match(wide, /▎ Quick keys {2}· {2}▾ \[Ctrl\+O\] fewer keys/);
  assert.match(wide, /▎ Model scope {2}‹03› {2}· {2}\[Ctrl\+P\] next model/);
  assert.match(wide, /\[Shift\+Ctrl\+P\] previous model/);
  assert.equal(wide.match(/\[Ctrl\+P\]/g)?.length, 1);
  const narrow = render(40, false);
  assert.match(narrow, /▎ Quick keys[^\n]*\n +│ {3}▸ \[Ctrl\+O\] more keys/);
  assert.match(narrow, /▎ Model scope {2}‹03›[^\n]*\n +│ {3}\[Ctrl\+P\] next model/);
  const emptyScope = render(100, true, { active: undefined, models: [] });
  assert.doesNotMatch(emptyScope, /Model scope/);
  assert.match(emptyScope, /\[Ctrl\+P\] next model/);
});

test("narrow cards wrap hints and model labels; unbound actions and nonmatching providers are not marked", () => {
  const unbound: WelcomeChrome = {
    keybindings: { getKeys: () => [] },
    scope: { ...scope, active: model(beta.id, "another-provider") },
  };
  const narrow = renderWelcomeHeader(undefined, theme, 32, undefined, unbound).map(stripVTControlCharacters);
  const text = narrow.join("\n");
  assert.doesNotMatch(text, /next model|more keys|●|Ctrl\+P|████/);
  assert.match(text, /\[\/\] commands/);
  assert.match(text, /\[!\] shell/);
  const modelText = narrow.slice(narrow.findIndex((line) => line.includes("Model scope")) + 1)
    .map((line) => line.replace(/^[^│]*│ | │$/g, "").trim()).join("");
  assert(modelText.includes("alpha-with-a-long-model-name:medium"), modelText);
  assert(modelText.includes(gamma.id), modelText);
  for (const width of [1, 2, 6, 12, 18, 30, 50, 72, 80, 104, 160, 320]) {
    assert(renderWelcomeHeader(resources, theme, width, "99.0.0", chrome).every((line) => visibleWidth(line) <= width), `overflow at width ${width}`);
  }
});

test("the model strip balances a wrapped row rather than isolating one final entry", () => {
  const ids = ["alpha-model-fixture1", "beta-model-fixture-2", "gamma-model-fixture3", "delta-model-fixture4"];
  const models = ids.map((id) => ({ model: model(id) }));
  const lines = renderWelcomeHeader(undefined, theme, 80, undefined, {
    scope: { active: undefined, models },
  }).map(stripVTControlCharacters);
  assert.deepEqual(lines.filter((line) => ids.some((id) => line.includes(id)))
    .map((line) => ids.filter((id) => line.includes(id))), [ids.slice(0, 2), ids.slice(2)]);
});

test("scoped models show provider labels only when needed and keep active state unambiguous", () => {
  const first = model("shared", "provider-one");
  const second = model("shared", "provider-two");
  const lines = renderWelcomeHeader(undefined, theme, 100, undefined, {
    ...chrome, scope: { active: second, models: [{ model: first }, { model: second }, { model: beta }] },
  }).map(stripVTControlCharacters).join("\n");
  assert.match(lines, /provider-one\/shared +· +● provider-two\/shared +· +beta-model/);
  assert.doesNotMatch(lines, /● provider-one|fixture\/beta-model/);
});
