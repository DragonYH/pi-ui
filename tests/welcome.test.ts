import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { PI_LOGO } from "../src/startup/progress.ts";
import { renderWelcomeHeader, type WelcomeResources } from "../src/welcome.ts";
import { welcomeRibbon, type WelcomeChrome, type WelcomeModelScope } from "../src/welcome-chrome.ts";

const theme = {
  fg: (color: string, text: string) => `\x1b[${color === "success" ? 32 : color === "dim" ? 90 : color === "muted" ? 37 : 36}m${text}\x1b[39m`,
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
  const end = lines.findIndex((line, index) => index > start && /▎ (Context|Prompts|Themes|Skills|Extensions|Model scope)|╰/.test(line));
  return lines.slice(start + 1, end < 0 ? undefined : end)
    .map((line) => line.replace(/^(\s*)│ (.*) │$/, "$1  $2").trimEnd());
}

// Recover the labels in the narrow fallback, including hanging continuations.
function labels(lines: string[]): string[] {
  const items: string[] = [];
  for (const line of lines) {
    const text = line.trim();
    if (text.startsWith("• ")) items.push(text.slice(2));
    else if (text && items.length) items[items.length - 1] += text;
  }
  return items;
}
const compact = (items: string[]) => items.map((item) => item.replace(/\s+/g, ""));

function pairedResourceRows(rendered: string[]) {
  const lines = rendered.map(stripVTControlCharacters);
  const quickKeys = lines.find((line) => line.includes("▎ Quick keys"))!;
  const rail = quickKeys.indexOf("▎ Quick keys") - 2;
  const railColumn = visibleWidth(quickKeys.slice(0, rail));
  const left = quickKeys.indexOf("│ ") + 2;
  assert.equal(quickKeys[rail], "│");
  assert.equal(visibleWidth(quickKeys.slice(left, rail)), 19);
  const start = lines.findIndex((line) => line.includes("▎ Skills"));
  const extensionsStart = lines.findIndex((line) => line.includes("▎ Extensions"));
  const end = lines.findIndex((line) => line.includes("╰"));
  assert(start > 0 && extensionsStart > start && end > extensionsStart);
  assert.match(lines[extensionsStart - 1], /^\s*│ +│$/, "one blank row separates Skills and Extensions");
  const pane = (rows: string[], hanging: boolean) => {
    const expectedRail = rows.length === 1 ? ["│"] : ["╷", ...rows.slice(1, -1).map(() => "│"), "╵"];
    assert.deepEqual(rows.map((line) => line[rail]), expectedRail);
    for (const [index, line] of rows.entries()) {
      assert.equal(visibleWidth(line.slice(0, rail)), railColumn);
      assert.equal(line[rail + 1], " ");
      if (!hanging || index === 0) assert.equal(line.slice(rail + 2).search(/\S/), 0, "headings and non-hanging entries start one cell after the rail");
    }
    const headings = rows.map((line) => line.slice(left, rail).trimEnd());
    const items = rows.map((line) => line.slice(rail + 2).replace(/ │$/, "").trimEnd());
    assert(headings[0] && headings.slice(1).every((text) => !text), "only the first row has a heading");
    assert(items.every(Boolean), "each resource pane has no empty rows");
    return { title: headings[0], items };
  };
  const skills = pane(lines.slice(start, extensionsStart - 1), false);
  const extensions = pane(lines.slice(extensionsStart, end), true);
  return {
    titles: [skills.title, extensions.title],
    skills: skills.items,
    extensions: extensions.items,
    rightWidth: visibleWidth(quickKeys) - railColumn - 4,
  };
}

const entrySeparator = "  ·  ";
const extensionHeading = /^(Local|Packages|Source paths) +(‹\d{2,}›)(?: {2}(\S.*))?$/;

function extensionCells(row: string, offset = 0) {
  return row.slice(offset).split(entrySeparator).map((cell) => {
    assert.match(cell, /^\S/);
    const text = cell.trimEnd();
    const version = text.match(/^(.*?) {2,}(v\S.*)$/);
    const nameColumn = visibleWidth(row.slice(0, offset));
    offset += cell.length + entrySeparator.length;
    return {
      nameColumn,
      versionColumn: version ? nameColumn + visibleWidth(text.slice(0, -version[2].length)) : undefined,
      label: version ? `${version[1]}  ${version[2]}` : text,
    };
  });
}

function packageGrid(rows: string[]) {
  assert.match(rows[0], /^Packages +‹\d{2,}›$/);
  return rows.slice(1).map((row) => extensionCells(row));
}

test("wide Skills and Extensions fill separate aligned panes with whole entries in order", () => {
  let previousHeight = Infinity;
  for (const width of [80, 100, 150, 240, 320]) {
    const rendered = renderWelcomeHeader(resources, theme, width);
    assert(rendered.every((line) => visibleWidth(line) <= width), `overflow at width ${width}`);
    const rows = pairedResourceRows(rendered);
    assert.deepEqual(rows.titles, ["▎ Skills      ‹13›", "▎ Extensions  ‹09›"]);
    assert.deepEqual(rows.skills.flatMap((line) => line.split(entrySeparator)), skills);
    assert.equal(rows.extensions[0], "Packages ‹09›");
    assert.deepEqual(packageGrid(rows.extensions).flat().map(({ label }) => label), packages);
    assert(Math.max(...rows.skills.map(visibleWidth)) > rows.rightWidth * 0.8, `unused Skills pane at width ${width}`);
    const height = rows.skills.length + rows.extensions.length;
    assert(height < previousHeight, `resources did not compact at width ${width}`);
    previousHeight = height;
    assert(rendered.some((line) => line.includes("\x1b[32mv1.2.4")), "the newer version remains green");
  }
});

const mixedPackages = [
  "插件-long  v1.2.3",
  "beta  v3.4.5->v3.4.6 @abc123",
  "x  v1.2.345",
  "工具包  v42.0.0",
  "无版本-package",
  "z  v2.0.0",
  "solo",
];

test("Packages use the most fitting columns and align names and versions by terminal cell", () => {
  for (const [width, columns] of [[105, 2], [110, 3]] as const) {
    const rendered = renderWelcomeHeader({ ...resources, extensions: mixedPackages, packageExtensions: mixedPackages }, theme, width);
    assert(rendered.every((line) => visibleWidth(line) <= width));
    const { extensions } = pairedResourceRows(rendered);
    assert.equal(extensions[0], "Packages ‹07›");
    const grid = packageGrid(extensions);
    assert.deepEqual(grid.map((row) => row.length), Array.from({ length: Math.ceil(mixedPackages.length / columns) }, (_, index) =>
      Math.min(columns, mixedPackages.length - index * columns)));
    assert.deepEqual(grid.flat().map(({ label }) => label), mixedPackages);
    for (let column = 0; column < columns; column++) {
      const cells = grid.flatMap((row) => row[column] ? [row[column]] : []);
      assert.equal(new Set(cells.map(({ nameColumn }) => nameColumn)).size, 1);
      assert.equal(new Set(cells.flatMap(({ versionColumn }) => versionColumn === undefined ? [] : [versionColumn])).size, 1);
    }
    assert.equal(extensions.at(-1), "solo");
    assert(rendered.some((line) => line.includes("\x1b[32mv3.4.6\x1b[39m\x1b[90m @abc123")));
    assert(rendered.some((line) => line.includes(`\x1b[90m${entrySeparator}\x1b[39m`)));
  }
});

test("single Packages and Source paths entries stay below their headings even when they fit inline", () => {
  const installed = ["pi-tools  v1.2.0"];
  const source = ["./plugin.ts"];
  const grouped = { ...resources, extensions: [...installed, ...source], packageExtensions: installed, sourceExtensions: source };
  for (const width of [80, 320]) {
    const { extensions } = pairedResourceRows(renderWelcomeHeader(grouped, theme, width));
    assert.deepEqual(extensions, ["Packages     ‹01›", installed[0], "Source paths ‹01›", source[0]]);
  }
});

test("single-column Packages keep only the over-budget version unpadded", () => {
  for (const outlier of [false, true]) {
    const installed = [
      "@scope/longer-package-name  v1.0.0",
      `@x/todo  v1.9.1->v1.10.0 @af1529${outlier ? "abcd" : ""}`,
      "x  v2.1.1", "@scope/ui  v1.3.0", "@scope/edge  v1.2.3",
    ];
    const rendered = renderWelcomeHeader({ ...resources, extensions: installed, packageExtensions: installed }, theme, 80);
    assert(rendered.every((line) => visibleWidth(line) <= 80));
    const { extensions } = pairedResourceRows(rendered);
    assert.equal(extensions[0], "Packages ‹05›");
    const grid = packageGrid(extensions);
    assert(grid.every((row) => row.length === 1 && row[0].nameColumn === 0));
    const cells = grid.flat();
    assert.deepEqual(cells.map(({ label }) => label), installed);
    const [first, longVersion, ...rest] = cells.map(({ versionColumn }) => versionColumn);
    assert.deepEqual(rest, [first, first, first]);
    if (outlier) assert.equal(longVersion, visibleWidth("@x/todo  "));
    else assert.equal(longVersion, first);
  }
});

test("narrow Packages align versions without adding wrapped rows", () => {
  const installed = mixedPackages.slice(0, 5);
  for (const width of [40, 52]) {
    const rendered = renderWelcomeHeader({ ...resources, extensions: installed, packageExtensions: installed }, theme, width);
    assert(rendered.every((line) => visibleWidth(line) <= width));
    const rows = section(rendered.map(stripVTControlCharacters), "Extensions");
    assert.equal(rows[0].trim(), "Packages ‹05›");
    assert.equal(rows.filter(Boolean).length, installed.length + 1, "version padding must not add a line");
    const cells = rows.slice(1).filter(Boolean).map((row) => extensionCells(row, row.indexOf("• ") + 2)[0]);
    assert.deepEqual(cells.map(({ label }) => label), installed);
    const [first, beta, third, fourth, unversioned] = cells.map(({ versionColumn }) => versionColumn);
    assert.deepEqual([third, fourth], [first, first]);
    if (width === 40) {
      assert.equal(beta, cells[1].nameColumn + visibleWidth("beta  "));
      assert.notEqual(beta, first);
    } else {
      assert.equal(beta, first);
    }
    assert.equal(unversioned, undefined);
  }
});

test("Skills and Extensions switch between hanging narrow lists and separate wide panes when resized", () => {
  let wide: string[] | undefined;
  for (const width of [18, 32, 40, 52, 72, 150, 32, 150]) {
    const rendered = renderWelcomeHeader(resources, theme, width);
    assert(rendered.every((line) => visibleWidth(line) <= width), `overflow at width ${width}`);
    if (width === 150) {
      assert.deepEqual(pairedResourceRows(rendered).titles, ["▎ Skills      ‹13›", "▎ Extensions  ‹09›"]);
      if (wide) assert.deepEqual(rendered, wide, "restoring the width restores the layout");
      wide = rendered;
      continue;
    }
    const plain = rendered.map(stripVTControlCharacters);
    assert(plain.every((line) => !/[╷╵]/.test(line)));
    if (width >= 32) assert(rendered.some((line) => line.includes("\x1b[32mv1.2.4")), "the newer version remains green in hanging lists");
    for (const [title, expected] of [["Skills", skills], ["Extensions", packages]] as const) {
      const rows = section(plain, title);
      assert(rows.every((line) => (line.match(/• /g)?.length ?? 0) <= 1));
      assert.deepEqual(compact(labels(rows)), compact(expected), `${title} lost text at width ${width}`);
      if (width <= 52) {
        assert(rows.some((line, index) => {
          const bullet = line.indexOf("• ");
          return bullet !== -1 && rows[index + 1]?.search(/\S/) === bullet + 2;
        }), `${title} has no hanging continuation at width ${width}`);
      }
    }
  }
});

test("a single-row Skills pane aligns with all sixteen grouped Extensions and Context", () => {
  const local = ["z-local", "a-local"];
  const installed = ["pi-ui  v1.0.0", "another  v1.2.0", "example.org/pkg  v2.0.0->v2.1.0 @abc123", ...packages.slice(3)];
  const source = ["~/dev/z/src", "./a/src", "./c/src", "./b/src", "./f/src"];
  const grouped = {
    ...resources,
    context: ["AGENTS.md"],
    skills: ["anysearch", "sleep"],
    extensions: [source[0], installed[0], ...local, ...installed.slice(1), ...source.slice(1)],
    packageExtensions: installed,
    sourceExtensions: source,
  };
  const rendered = renderWelcomeHeader(grouped, theme, 320);
  assert(rendered.every((line) => visibleWidth(line) <= 320));
  const rows = pairedResourceRows(rendered);
  assert.deepEqual(rows.titles, ["▎ Skills      ‹02›", "▎ Extensions  ‹16›"]);
  assert.deepEqual(rows.skills, ["anysearch  ·  sleep"]);
  assert.deepEqual(rows.extensions, [
    `Local        ‹02›  ${local.join(entrySeparator)}`,
    "Packages     ‹09›",
    installed.join(entrySeparator),
    "Source paths ‹05›",
    source.join(entrySeparator),
  ]);
  assert(rendered.some((line) => line.includes("\x1b[32mv2.1.0")));
  assert.deepEqual(optionalResourceRows(rendered), [["▎ Context     ‹01›", "│", "AGENTS.md"]]);
  const smaller = renderWelcomeHeader(grouped, theme, 80);
  assert(smaller.every((line) => visibleWidth(line) <= 80));
  assert.deepEqual(pairedResourceRows(smaller).extensions.slice(-3), [
    "Source paths ‹05›",
    source.slice(0, 4).join(entrySeparator),
    source[4],
  ]);
});

test("extension group badges align without changing group order", () => {
  const local = ["local-b", "local-a"];
  const installed = Array.from({ length: 12 }, (_, index) => `@test/pkg-${index}`);
  const source = ["./source", "./other", "./last"];
  const grouped = { ...resources, extensions: [...source, ...installed, ...local], packageExtensions: installed, sourceExtensions: source };
  const groups = [["Local", local], ["Packages", installed], ["Source paths", source]] as const;
  for (const width of [32, 320]) {
    const rendered = renderWelcomeHeader(grouped, theme, width);
    const rows = width === 320 ? pairedResourceRows(rendered).extensions : section(rendered.map(stripVTControlCharacters), "Extensions");
    const headings = rows.map((line) => width === 320 ? line : line.trimStart()).filter((line) => extensionHeading.test(line));
    assert.equal(headings.length, 3);
    assert(rows.every((line) => !/[├└]─/.test(line)));
    for (const [index, [name, items]] of groups.entries()) {
      const line = headings[index];
      const heading = line.match(extensionHeading);
      assert(heading, line);
      assert.equal(heading[1], name);
      assert.equal(heading[2], `‹${String(items.length).padStart(2, "0")}›`);
      assert.equal(visibleWidth(line.slice(0, line.indexOf("›") + 1)), 17);
      assert(rendered.some((line) => line.includes(`\x1b[37m${name}\x1b[39m`) && line.includes(`\x1b[90m${heading[2]}\x1b[39m`)));
      assert.equal(heading[3], width === 320 && name === "Local" ? items.join(entrySeparator) : undefined);
    }
    assert(rendered.every((line) => visibleWidth(line) <= width));
  }
  const withoutSources = renderWelcomeHeader({ ...grouped, extensions: [...installed, ...local] }, theme, 320);
  assert.deepEqual(pairedResourceRows(withoutSources).extensions, [
    `Local    ‹02›  ${local.join(entrySeparator)}`,
    "Packages ‹12›",
    installed.join(entrySeparator),
  ]);
  const narrow = renderWelcomeHeader(grouped, theme, 18).map(stripVTControlCharacters);
  const rows = section(narrow, "Extensions");
  assert(rows.some((line) => line.trim() === "Local ‹02›"), "an incomplete count column uses compact group labels");
  const sourceHeading = rows.findIndex((line) => line.trim() === "Source paths");
  assert(sourceHeading >= 0 && rows[sourceHeading + 1].trim() === "‹03›", "the longest heading wraps without losing its count");
  const entries = rows.map((line) => line.trim()).filter((line) => line.startsWith("• ")).map((line) => line.slice(2));
  assert.deepEqual(entries, [...local, ...installed, ...source]);

  const manyPackages = Array.from({ length: 100 }, (_, index) => `@test/pkg-${index}`);
  const many = renderWelcomeHeader({ ...grouped, extensions: [...local, ...manyPackages, ...source], packageExtensions: manyPackages }, theme, 320);
  const manyRows = pairedResourceRows(many).extensions;
  const badges = manyRows.filter((row) => extensionHeading.test(row));
  assert.deepEqual(badges.map((row) => row.match(extensionHeading)?.[2]), ["‹02›", "‹100›", "‹03›"]);
  assert.deepEqual(badges.map((row) => visibleWidth(row.slice(0, row.indexOf("›") + 1))), [18, 18, 18]);
  const sourceStart = manyRows.findIndex((row) => row.startsWith("Source paths "));
  assert.deepEqual(packageGrid(manyRows.slice(1, sourceStart)).flat().map(({ label }) => label), manyPackages);
});

test("oversized CJK Skills, Packages and Source paths wrap alone without losing text", () => {
  const oversized = "一个很长的技能名称".repeat(7) + "-é-🧪";
  const longPackage = "extension-package-long-name  v1.2.3";
  const oversizedPackage = `example.org/${"长标识".repeat(24)}  v2.0.0->v2.1.0 @abc123`;
  const oversizedPath = `./${"长路径".repeat(24)}-é-🧪`;
  const installed = [longPackage, "x", oversizedPackage, "短  v1.2.3", "yyy  v1.0.0"];
  const source = ["./before", oversizedPath, "./after", "./next"];
  const rendered = renderWelcomeHeader({
    ...resources,
    skills: ["before", oversized, "after", "next"],
    extensions: [...installed, ...source],
    packageExtensions: installed,
    sourceExtensions: source,
  }, theme, 80);
  assert(rendered.every((line) => visibleWidth(line) <= 80));
  const rows = pairedResourceRows(rendered);
  assert.equal(rows.skills[0], "before");
  assert.equal(rows.skills.at(-1), "after  ·  next");
  assert(rows.skills.length > 3);
  assert.equal(rows.skills.slice(1, -1).join(""), oversized);
  assert(rows.extensions.every((row) => /^\S/.test(row)), "wrapped extension entries start at the pane origin");
  const sourceStart = rows.extensions.indexOf("Source paths ‹04›");
  assert(sourceStart > 4, "oversized package wraps before the source group");
  const packageRows = rows.extensions.slice(0, sourceStart);
  assert.deepEqual(packageRows.slice(0, 2), ["Packages     ‹05›", `${longPackage}  ·  x`]);
  const before = extensionCells(packageRows[1]);
  const after = extensionCells(packageRows.at(-1)!);
  assert.deepEqual(after.map(({ label }) => label), installed.slice(-2));
  assert.deepEqual(after.map(({ nameColumn }) => nameColumn), before.map(({ nameColumn }) => nameColumn));
  assert.equal(after[0].versionColumn, before[0].versionColumn);
  assert.equal(visibleWidth(packageRows.at(-1)!), rows.rightWidth);
  assert.equal(compact(packageRows.slice(2, -1)).join(""), compact([oversizedPackage])[0]);
  assert(rendered.some((line) => line.includes("\x1b[32mv2.1.0\x1b[39m\x1b[90m @abc123")));
  const pathRows = rows.extensions.slice(sourceStart + 1);
  assert(pathRows.length > 3);
  assert.equal(pathRows[0], source[0]);
  assert.equal(pathRows.at(-1), source.slice(-2).join(entrySeparator));
  assert.equal(pathRows.slice(1, -1).join(""), oversizedPath);
});

test("empty resource lists and larger Extensions counts stay aligned with Quick keys", () => {
  const empty = { ...resources, skills: [], extensions: [] };
  const narrow = renderWelcomeHeader(empty, theme, 32).map(stripVTControlCharacters);
  assert(narrow.some((line) => line.includes("▎ Skills      ‹00›")));
  assert(narrow.some((line) => line.includes("▎ Extensions  ‹00›")));
  for (const title of ["Skills", "Extensions"]) {
    assert.deepEqual(section(narrow, title).map((line) => line.trim()).filter(Boolean), ["(none)"]);
  }
  for (const count of [0, 100, 1000] as const) {
    const extensions = Array.from({ length: count }, (_, index) => `ext-${index}`);
    const rendered = renderWelcomeHeader({ ...resources, skills: [], extensions, packageExtensions: [] }, theme, 320);
    assert(rendered.every((line) => visibleWidth(line) <= 320));
    const rows = pairedResourceRows(rendered);
    const badge = `‹${String(count).padStart(2, "0")}›`;
    const extensionTitle = "▎ Extensions";
    const gap = { 0: "  ", 100: " ", 1000: "" }[count];
    assert.deepEqual(rows.titles, ["▎ Skills      ‹00›", extensionTitle + gap + badge]);
    assert.deepEqual(rows.titles.map(visibleWidth), [18, 18]);
    assert.deepEqual(rows.skills, ["(none)"]);
    if (!count) {
      assert.deepEqual(rows.extensions, ["(none)"]);
    } else {
      const heading = `Local ${badge}  `;
      assert(rows.extensions[0].startsWith(heading));
      assert.deepEqual(rows.extensions.flatMap((row, index) => {
        const prefix = index === 0 ? heading : " ".repeat(visibleWidth(heading));
        assert(row.startsWith(prefix) && /^\S/.test(row.slice(prefix.length)), row);
        return row.slice(prefix.length).split(entrySeparator);
      }), extensions);
    }
  }
});

function optionalResourceRows(rendered: string[]): [title: string, rail: string, items: string][] {
  const lines = rendered.map(stripVTControlCharacters);
  const quickKeys = lines.find((line) => line.includes("▎ Quick keys"))!;
  const rail = quickKeys.indexOf("▎ Quick keys") - 2;
  assert.equal(quickKeys[rail], "│");
  const start = lines.findIndex((line) => /▎ (Context|Prompts|Themes)/.test(line));
  const end = lines.findIndex((line) => line.includes("▎ Skills"));
  assert(start > 0 && end > start);
  const gap = lines[start - 1];
  assert.match(gap, /^\s*│ +│$/);
  assert.notEqual(lines[start - 2], gap, "one blank row follows the masthead");
  assert.equal(lines[end - 1], gap);
  assert.notEqual(lines[end - 2], gap, "one blank row precedes Skills");
  return lines.slice(start, end - 1).map((line) => {
    if (line === gap) return ["", "", ""];
    assert.match(line.slice(rail), /^[│╷╵] \S/, "optional entries start at the Quick keys column");
    return [
      line.slice(0, rail).replace(/^\s*│ /, "").trimEnd(),
      line[rail],
      line.slice(rail + 2).replace(/ │$/, "").trimEnd(),
    ];
  });
}

test("optional welcome resources use separate panes aligned with Quick keys", () => {
  const context = ["AGENTS.md", "PROJECT.md"];
  const prompts = ["review", "summarize"];
  const themes = ["solarized", "dark"];
  const contextRow = ["▎ Context     ‹02›", "│", "AGENTS.md  ·  PROJECT.md"];
  const promptRow = ["▎ Prompts     ‹02›", "│", "review  ·  summarize"];
  const themeRow = ["▎ Themes      ‹02›", "│", "solarized  ·  dark"];
  const gap = ["", "", ""];
  const width = 150;
  for (const [optional, expected] of [
    [{ context, prompts }, [contextRow, gap, promptRow]],
    [{ themes }, [themeRow]],
    [{ context, themes }, [contextRow, gap, themeRow]],
    [{ context, prompts, themes }, [contextRow, gap, promptRow, gap, themeRow]],
  ] as const) {
    const rendered = renderWelcomeHeader({ ...resources, ...optional }, theme, width);
    assert(rendered.every((line) => visibleWidth(line) <= width));
    assert.deepEqual(optionalResourceRows(rendered), expected);
  }
});

const longContextPath = `./workspace/${"nested-directory/".repeat(5)}AGENTS.md`;
const longChinesePrompt = "用于检查终端欢迎区域是否正确换行的中文提示词".repeat(3);

test("optional welcome entries keep whole items first and wrap oversized paths and Chinese prompts alone", () => {
  const context = ["AGENTS.md", longContextPath, "NOTES.md"];
  const prompts = ["review-recent-configuration-changes", "explain-wrapped-content", longChinesePrompt, "summarize"];
  const width = 80;
  const rendered = renderWelcomeHeader({ ...resources, context, prompts }, theme, width);
  assert(rendered.every((line) => visibleWidth(line) <= width));
  const rows = optionalResourceRows(rendered);
  assert.deepEqual(rows.map(([title]) => title).filter(Boolean), ["▎ Context     ‹03›", "▎ Prompts     ‹04›"]);
  const promptStart = rows.findIndex(([title]) => title.includes("▎ Prompts"));
  assert.deepEqual(rows[promptStart - 1], ["", "", ""]);
  const contextPane = rows.slice(0, promptStart - 1);
  const promptPane = rows.slice(promptStart);
  for (const pane of [contextPane, promptPane]) {
    assert.deepEqual(pane.map(([, rail]) => rail), ["╷", ...pane.slice(1, -1).map(() => "│"), "╵"]);
  }
  const contextRows = contextPane.map(([, , items]) => items);
  const promptRows = promptPane.map(([, , items]) => items);
  assert.deepEqual([contextRows[0], contextRows.at(-1)], [context[0], context[2]]);
  assert(contextRows.length > 3);
  assert.equal(contextRows.slice(1, -1).join(""), longContextPath);
  assert.deepEqual(promptRows.slice(0, 2), prompts.slice(0, 2));
  assert.equal(promptRows.at(-1), prompts.at(-1));
  assert(promptRows.length > 4);
  assert.equal(promptRows.slice(2, -1).join(""), longChinesePrompt);
});

test("optional welcome resources fall back to single-column lists on narrow terminals", () => {
  const context = ["AGENTS.md"];
  const prompts = ["review", "summarize"];
  const themes = ["dark"];
  for (const width of [18, 32, 72]) {
    const rendered = renderWelcomeHeader({ ...resources, context, prompts, themes }, theme, width);
    assert(rendered.every((line) => visibleWidth(line) <= width), `overflow at width ${width}`);
    const lines = rendered.map(stripVTControlCharacters);
    assert(lines.every((line) => !/[╷╵]/.test(line)));
    for (const [title, expected] of [["Context", context], ["Prompts", prompts], ["Themes", themes]] as const) {
      assert.deepEqual(labels(section(lines, title)), expected, `${title} lost text at width ${width}`);
    }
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

test("all welcome count badges share an eighteen-cell right edge when the whole column fits", () => {
  const countedResources = { ...resources, context: ["AGENTS.md"], prompts: ["review"], themes: ["dark"], skills: skills.slice(0, 4) };
  const countedChrome = { ...chrome, scope: { ...scope, models: Array.from({ length: 100 }, (_, index) => ({ model: model(`fixture-${index}`) })) } };
  const counts = [["Context", "01"], ["Prompts", "01"], ["Themes", "01"], ["Skills", "04"], ["Extensions", "09"], ["Model scope", "100"]];
  for (const width of [20, 32, 150]) {
    const rendered = renderWelcomeHeader(countedResources, theme, width, undefined, countedChrome);
    const plain = rendered.map(stripVTControlCharacters);
    const countEdges = counts.map(([title, count]) => {
      const heading = plain.find((line) => line.includes(`▎ ${title}`));
      assert(heading, `${title} missing at ${width} columns`);
      const start = heading.indexOf(`▎ ${title}`);
      const badge = `‹${count}›`;
      const badgeStart = heading.indexOf(badge, start);
      assert(badgeStart >= 0, heading);
      const end = badgeStart + badge.length;
      assert.equal(visibleWidth(heading.slice(start, end)), 18, heading);
      if (width === 150 && title !== "Model scope") assert.match(heading.slice(end), /^ [│╷╵] /);
      return visibleWidth(heading.slice(0, end));
    });
    assert.equal(new Set(countEdges).size, 1, `misaligned count badges at ${width} columns`);
  }
  const tooNarrow = renderWelcomeHeader(countedResources, theme, 18, undefined, countedChrome).map(stripVTControlCharacters).join("\n");
  assert.match(tooNarrow, /▎ Skills {2}‹04›/);
  assert.match(tooNarrow, /▎ Extensions *\n *‹09›/);
  assert.match(tooNarrow, /▎ Model scope *\n *‹100›/);
});

test("welcomeRibbon uses the rail buffer only for pane counts that cannot fit the count column", () => {
  const wider = welcomeRibbon("Extensions", theme, 10_000, "pane");
  assert.equal(stripVTControlCharacters(wider), "▎ Extensions‹10000›");
  assert.equal(visibleWidth(wider), 19);
  const widest = welcomeRibbon("Extensions", theme, 100_000, "pane");
  assert.equal(stripVTControlCharacters(widest), "▎ Extensio…‹100000›");
  assert.equal(visibleWidth(widest), 19);
  assert.equal(stripVTControlCharacters(welcomeRibbon("Model scope", theme, 1000, 80)), "▎ Model scope  ‹1000›");
});

test("welcome card lays out the brand, keycaps, resources, and live model scope within one frame", () => {
  const rendered = renderWelcomeHeader(resources, theme, 115, "99.0.0", chrome);
  const plain = rendered.map(stripVTControlCharacters).join("\n");
  assert.match(plain, /╭─ ◈ pi-ui ─+ Pi v[^ ]+ ?(?:→ ?v[^ ]+ )?─╮/);
  assert.match(plain, /╰─+╯/);
  assert(rendered.join("\n").includes("\x1b[32mv99.0.0"));
  assert.match(plain, /▎ Quick keys {2}· {2}▸ \[Alt\+T\] more keys/);
  assert.match(plain, /\[Esc\] interrupt/);
  assert.match(plain, /› Ask Pi about its features, docs, or extensions\./);
  assert.match(plain, /▎ Skills {6}‹13›/);
  assert.match(plain, /Packages ‹09›/);
  assert.match(plain, /▎ Model scope ‹03› {2}· {2}\[Alt\+J\] next model/);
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
  assert.match(wide, /▎ Model scope ‹03› {2}· {2}\[Ctrl\+P\] next model/);
  assert.match(wide, /\[Shift\+Ctrl\+P\] previous model/);
  assert.equal(wide.match(/\[Ctrl\+P\]/g)?.length, 1);
  const narrow = render(40, false);
  assert.match(narrow, /▎ Quick keys[^\n]*\n +│ {3}▸ \[Ctrl\+O\] more keys/);
  assert.match(narrow, /▎ Model scope ‹03›[^\n]*\n +│ {3}\[Ctrl\+P\] next model/);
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
