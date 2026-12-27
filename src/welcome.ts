import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  getAgentDir,
  type ExtensionContext,
  type SessionStartEvent,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  type Container,
  type TUI,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
  createPackageVersionResolver,
  type PackageVersionResolver,
} from "./resource-versions.ts";
import { getStartupProgress } from "./startup/progress.ts";
import { cardEdge, cardRail } from "./card-frame.ts";
import {
  flowWelcomeEntries,
  joinWelcomePanes,
  renderWelcomeMasthead,
  renderWelcomeModelScope,
  renderWelcomeRibbon,
  renderWelcomeVersion,
  sameModel,
  welcomeRibbon,
  WELCOME_BRAND_WIDTH,
  type WelcomeChrome,
  type WelcomeModelScope,
} from "./welcome-chrome.ts";
import { renderStartupProgress } from "./startup/view.ts";
import {
  getWelcomeLayout,
  GRID_COLUMN_GAP,
  MIN_RESOURCE_COLUMN_WIDTH,
  WELCOME_BOTTOM_PADDING,
  WELCOME_TOP_PADDING,
} from "./welcome-layout.ts";
import {
  formatVersionChange,
  isNewerVersion,
  subscribeToUpdates,
  type PackageUpdateNotice,
} from "./update-notices.ts";

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

export { BRAND_COLUMN_WIDTH, GRID_COLUMN_GAP, MIN_RESOURCE_COLUMN_WIDTH } from "./welcome-layout.ts";
// 资源面板轮询间隔
export const RESOURCE_POLL_INTERVAL_MS = 50;
// 资源面板捕获的最大重试次数
export const MAX_RESOURCE_RETRIES = 3;
// 核心 loaded-resources 面板在 header 所在容器中的下标
export const RESOURCE_PANEL_INDEX = 1;
// 挂在 TUI 上防止重复桥接的标记
export const RESOURCE_BRIDGE_KEY = "@rokiy/pi-ui:welcome:resource-bridge";

// ---------------------------------------------------------------------------
// 资源解析（桥接核心 loaded-resources 面板）
// ---------------------------------------------------------------------------

type WelcomeSection = "Context" | "Skills" | "Prompts" | "Extensions" | "Themes";
const WELCOME_SECTIONS: readonly WelcomeSection[] = [
  "Context",
  "Skills",
  "Prompts",
  "Extensions",
  "Themes",
];

export interface WelcomeResources {
  context: string[];
  skills: string[];
  prompts: string[];
  themes: string[];
  extensions: string[];
  /** Extensions loaded from npm or git packages. */
  packageExtensions?: string[];
  /** Local extension entry points outside Pi's extension directories. */
  sourceExtensions?: string[];
  /** @deprecated Use packageExtensions. */
  vendoredExtensions?: string[];
}

interface CollapsedTextComponent extends Component {
  getCollapsedText?: () => string;
  getExpandedText?: () => string;
  setExpanded?: (expanded: boolean) => void;
  state?: { expanded: boolean };
}

interface ResourcePanel extends Component {
  children: Component[];
}

interface ResourceBridge {
  panel: ResourcePanel;
  parent: ResourcePanel;
  originalIndex: number;
}

interface ResourcePanelSnapshot {
  resourceText: string;
  expandedExtensionsText?: string;
  requiresNativePanel: boolean;
}

type BridgeTui = TUI & {
  [RESOURCE_BRIDGE_KEY]?: ResourceBridge;
};

// 用 fromCharCode 构造 ESC 控制字符，避免 eslint no-control-regex
const ANSI_ESCAPE_RE = new RegExp(
  `${String.fromCharCode(27)}(?:[@-Z\\-_]|\\[[0-?]*[ -/]*[@-~])`,
  "g",
);

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "");
}

function isResourcePanel(
  component: unknown,
): component is ResourcePanel {
  if (!component || typeof component !== "object") return false;
  return Array.isArray((component as Partial<Container>).children);
}

function getSectionHeading(text: string): string | undefined {
  return stripAnsi(text.split("\n", 1)[0] ?? "")
    .trim()
    .match(/^\[([^\]]+)\]$/)?.[1];
}

/** Pi 0.x exposes text getters; Pi 1.x renders its expandable text on demand. */
function readResourceText(component: Component): {
  collapsed: string;
  expanded?: string;
} | undefined {
  const expandable = component as CollapsedTextComponent;
  if (typeof expandable.getCollapsedText === "function") {
    return {
      collapsed: expandable.getCollapsedText(),
      expanded: expandable.getExpandedText?.(),
    };
  }
  if (
    typeof expandable.setExpanded !== "function" ||
    typeof expandable.state?.expanded !== "boolean"
  ) return undefined;

  const wasExpanded = expandable.state.expanded;
  try {
    expandable.setExpanded(false);
    const collapsed = expandable.render(16_384).join("\n");
    expandable.setExpanded(true);
    const expanded = expandable.render(16_384).join("\n");
    return { collapsed, expanded };
  } finally {
    expandable.setExpanded(wasExpanded);
  }
}

function inspectResourcePanel(panel: ResourcePanel): ResourcePanelSnapshot {
  const sections: string[] = [];
  let expandedExtensionsText: string | undefined;

  for (const child of panel.children) {
    const text = readResourceText(child);
    if (text) {
      const heading = getSectionHeading(text.collapsed);
      if (WELCOME_SECTIONS.some((section) => section === heading)) {
        sections.push(text.collapsed);
        if (heading === "Extensions") {
          expandedExtensionsText = text.expanded;
        }
      } else {
        // 未知的原生区段可能包含可操作信息，恢复原生面板而不是冒险猜测。
        return { resourceText: "", requiresNativePanel: true };
      }
      continue;
    }

    const hasVisibleContent = child
      .render(1_000)
      .some((line) => stripAnsi(line).trim().length > 0);
    if (hasVisibleContent) {
      return { resourceText: "", requiresNativePanel: true };
    }
  }

  return {
    resourceText: sections.join("\n"),
    ...(expandedExtensionsText ? { expandedExtensionsText } : {}),
    requiresNativePanel: false,
  };
}

function splitList(body: string[]): string[] {
  return body
    .join(" ")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function normalizeExtensionName(label: string): string {
  let name = label.trim().replace(/^npm:/, "").replace(/\\/g, "/");
  // Windows drive letters use a colon as part of the path, not as the
  // separator between a package name and its extension entry point.
  const packageSeparator = /^[A-Za-z]:\//.test(name) ? -1 : name.indexOf(":");
  const isPackageLabel = packageSeparator !== -1;
  if (isPackageLabel) name = name.slice(0, packageSeparator);

  name = name.replace(/\/$/, "");
  if (!isPackageLabel && !name.startsWith("@")) {
    if (/\/(?:index)\.(?:[cm]?[jt]s)$/.test(name)) return name;
    const segments = name.split("/").filter(Boolean);
    const fileName = segments.pop() ?? name;
    name = fileName;
  }
  return name.replace(/\.(?:[cm]?[jt]s)$/, "");
}

function isSelfExtension(name: string): boolean {
  name = name.split(/\s{2}v/)[0] ?? name;
  const normalized = name.replace(/\\/g, "/");
  return (
    /^pi-ui(?:@|$)/.test(name) ||
    /^@rokiy\/pi-ui(?:@|$)/.test(name) ||
    name === "src" ||
    normalized === "./src/index.ts" ||
    normalized.endsWith("/src/index.ts") ||
    normalized.endsWith("/src")
  );
}

export function sortExtensionNames(names: string[]): string[] {
  return [...names].sort((left, right) => {
    const scopeOrder =
      Number(left.startsWith("@")) - Number(right.startsWith("@"));
    return scopeOrder || left.localeCompare(right);
  });
}

function unique(items: string[]): string[] {
  return [...new Set(items.filter(Boolean))];
}

interface ExtensionGroups {
  localExtensions: string[];
  packageExtensions: string[];
  sourceExtensions: string[];
}

function isPackageSource(label: string): boolean {
  return label.startsWith("npm:") || label.startsWith("git:");
}

function normalizePackageSource(label: string): string {
  return label.replace(/^(?:npm|git):/, "");
}

interface GitPackageSource {
  label: string;
  revision: string | undefined;
}

function splitGitRevision(pathWithRevision: string): {
  path: string;
  revision: string | undefined;
} {
  const separator = pathWithRevision.indexOf("@");
  if (separator === -1) return { path: pathWithRevision, revision: undefined };
  return {
    path: pathWithRevision.slice(0, separator),
    revision: pathWithRevision.slice(separator + 1),
  };
}

function parseGitPackageSource(source: string): GitPackageSource {
  const value = source.replace(/^git:/, "");
  const scpMatch = value.match(/^git@([^:]+):(.+)$/);
  if (scpMatch) {
    const { path, revision } = splitGitRevision(scpMatch[2] ?? "");
    return {
      label: `${scpMatch[1] ?? ""}/${path}`.replace(/\.git$/, ""),
      revision,
    };
  }

  if (value.includes("://")) {
    try {
      const url = new URL(value);
      const { path, revision } = splitGitRevision(
        url.pathname.replace(/^\/+/, ""),
      );
      return {
        label: `${url.hostname}/${path}`.replace(/\.git$/, ""),
        revision,
      };
    } catch {
      return { label: value, revision: undefined };
    }
  }

  const slash = value.indexOf("/");
  if (slash === -1) return { label: value, revision: undefined };
  const { path, revision } = splitGitRevision(value.slice(slash + 1));
  return {
    label: `${value.slice(0, slash)}/${path}`.replace(/\.git$/, ""),
    revision,
  };
}

function formatPackageExtensionLabel(
  source: string,
  resolveVersion?: PackageVersionResolver,
  scope?: "user" | "project",
): string {
  const version = resolveVersion?.(source, scope);
  if (!source.startsWith("git:")) {
    const label = normalizePackageSource(source);
    // Replace a configured range/tag with the actual installed version when available.
    const name = label.match(/^(@[^/]+\/[^@]+|[^@]+)(?:@.*)?$/)?.[1] ?? label;
    return version ? `${name}  v${version}` : label;
  }

  const { label, revision } = parseGitPackageSource(source);
  return [
    label,
    ...(version ? [` v${version}`] : []),
    ...(revision ? [`@${revision.slice(0, 6)}`] : []),
  ].join(" ");
}

function isExplicitSourcePath(label: string): boolean {
  const normalized = label.replace(/\\/g, "/");
  return (
    normalized.startsWith("/") ||
    normalized.startsWith("~/") ||
    normalized.startsWith("./") ||
    normalized.startsWith("../") ||
    /^[A-Za-z]:\//.test(normalized) ||
    /\/(?:index)\.(?:[cm]?[jt]s)$/.test(normalized)
  );
}

function parseExpandedExtensionGroups(
  text: string | undefined,
  localExtensionNames: Set<string>,
  resolveVersion?: PackageVersionResolver,
): ExtensionGroups | undefined {
  if (!text || getSectionHeading(text) !== "Extensions") return undefined;

  const localExtensions: string[] = [];
  const packageExtensions: string[] = [];
  const sourceExtensions: string[] = [];
  let foundItem = false;
  let currentPackageSource: string | undefined;
  let scope: "user" | "project" | undefined;
  const flushPackage = () => {
    if (!currentPackageSource) return;
    packageExtensions.push(formatPackageExtensionLabel(currentPackageSource, resolveVersion, scope));
    currentPackageSource = undefined;
  };

  for (const rawLine of text.split("\n").slice(1)) {
    const line = stripAnsi(rawLine).replace(/\s+$/, "");
    const scopeLabel = line.match(/^ {2}(user|project|path)$/)?.[1];
    if (scopeLabel) {
      flushPackage();
      scope = scopeLabel === "path" ? undefined : scopeLabel as "user" | "project";
      continue;
    }
    const packageSource = line.match(/^ {4}((?:npm|git):.+)$/)?.[1];
    if (packageSource) {
      flushPackage();
      currentPackageSource = packageSource;
      foundItem = true;
      continue;
    }

    const packagePath = line.match(/^ {6}(\S.*)$/)?.[1];
    if (packagePath && currentPackageSource) continue;

    flushPackage();
    const path = line.match(/^ {4}(\S.*)$/)?.[1];
    if (!path || /^(?:project|user|path)$/.test(path)) continue;

    const name = normalizeExtensionName(path);
    if (
      localExtensionNames.has(name) ||
      /(?:^|\/)\.pi\/(?:agent\/)?extensions(?:\/|$)/.test(
        path.replace(/\\/g, "/"),
      )
    ) {
      localExtensions.push(name);
    } else {
      sourceExtensions.push(path.replace(/\\/g, "/"));
    }
    foundItem = true;
  }

  flushPackage();

  if (!foundItem) return undefined;
  return {
    localExtensions: sortExtensionNames(unique(localExtensions)),
    packageExtensions: sortExtensionNames(unique(packageExtensions)),
    sourceExtensions: sortExtensionNames(unique(sourceExtensions)),
  };
}

function classifyCompactExtensionLabels(
  labels: string[],
  localExtensionNames: Set<string>,
  resolveVersion?: PackageVersionResolver,
): ExtensionGroups {
  const localExtensions: string[] = [];
  const packageExtensions: string[] = [];
  const sourceExtensions: string[] = [];

  for (const label of labels) {
    const name = normalizeExtensionName(label);
    const indexParent = label
      .replace(/\\/g, "/")
      .match(/(?:^|\/)([^/]+)\/index\.(?:[cm]?[jt]s)$/)?.[1];
    if (
      localExtensionNames.has(name) ||
      localExtensionNames.has(indexParent ?? "")
    ) {
      localExtensions.push(name);
    } else if (isPackageSource(label) || name.startsWith("@")) {
      packageExtensions.push(formatPackageExtensionLabel(
        isPackageSource(label) ? label : `npm:${name}`,
        resolveVersion,
      ));
    } else if (isExplicitSourcePath(label)) {
      sourceExtensions.push(name);
    } else {
      packageExtensions.push(formatPackageExtensionLabel(`npm:${name}`, resolveVersion));
    }
  }

  return {
    localExtensions: sortExtensionNames(unique(localExtensions)),
    packageExtensions: sortExtensionNames(unique(packageExtensions)),
    sourceExtensions: sortExtensionNames(unique(sourceExtensions)),
  };
}

let cachedLocalExtensionNames: Set<string> | undefined;

function getLocalExtensionNames(): Set<string> {
  if (cachedLocalExtensionNames) return cachedLocalExtensionNames;

  const extensionsDir = join(getAgentDir(), "extensions");
  try {
    cachedLocalExtensionNames = new Set(
      readdirSync(extensionsDir, { withFileTypes: true }).flatMap((entry) => {
        if (/\.[cm]?[jt]s$/.test(entry.name))
          return normalizeExtensionName(entry.name);
        if (
          entry.isDirectory() &&
          existsSync(join(extensionsDir, entry.name, "index.ts"))
        ) {
          return entry.name;
        }
        return [];
      }),
    );
  } catch {
    cachedLocalExtensionNames = new Set();
  }
  return cachedLocalExtensionNames;
}

export function parseWelcomeResources(
  text: string,
  localExtensionNames = getLocalExtensionNames(),
  expandedExtensionsText?: string,
  resolveVersion?: PackageVersionResolver,
): WelcomeResources {
  const bodies = new Map<WelcomeSection, string[]>();
  let currentSection: WelcomeSection | undefined;

  for (const rawLine of text.split("\n")) {
    const line = stripAnsi(rawLine).trim();
    const header = line.match(/^\[([^\]]+)\]$/)?.[1];
    if (header) {
      currentSection = WELCOME_SECTIONS.find((section) => section === header);
      if (currentSection && !bodies.has(currentSection)) {
        bodies.set(currentSection, []);
      }
      continue;
    }

    if (line && currentSection) bodies.get(currentSection)?.push(line);
  }

  const context = unique(splitList(bodies.get("Context") ?? []));
  const skills = unique(splitList(bodies.get("Skills") ?? []));
  const prompts = unique(splitList(bodies.get("Prompts") ?? []));
  const themes = unique(splitList(bodies.get("Themes") ?? []));
  const extensionLabels = unique(splitList(bodies.get("Extensions") ?? []));
  const groups =
    parseExpandedExtensionGroups(expandedExtensionsText, localExtensionNames, resolveVersion) ??
    classifyCompactExtensionLabels(extensionLabels, localExtensionNames, resolveVersion);
  const extensions = [
    ...groups.localExtensions,
    ...groups.packageExtensions,
    ...groups.sourceExtensions,
  ];

  return {
    context,
    skills,
    prompts,
    themes,
    extensions,
    packageExtensions: groups.packageExtensions,
    sourceExtensions: groups.sourceExtensions,
  };
}

function findResourceParent(component: unknown): ResourcePanel | undefined {
  if (!isResourcePanel(component)) return undefined;
  const [header, panel] = component.children;
  if (
    isResourcePanel(header) && isResourcePanel(panel) &&
    header.children.some((child) => {
      const expandable = child as CollapsedTextComponent;
      return child instanceof WelcomeHeader ||
        typeof expandable.getCollapsedText === "function" ||
        (typeof expandable.setExpanded === "function" &&
          typeof expandable.state?.expanded === "boolean");
    })
  ) return component;

  // Newer Pi versions keep header/resources/chat inside a document container.
  for (const child of component.children) {
    const parent = findResourceParent(child);
    if (parent) return parent;
  }
  return undefined;
}

function takeResourcePanel(tui: TUI): ResourceBridge | undefined {
  const host = tui as BridgeTui;
  if (host[RESOURCE_BRIDGE_KEY]) return undefined;

  // The early progress header replaces the native ExpandableText before this
  // factory runs. Its controller supplies the verified container location.
  const location = getStartupProgress()?.resourcePanel?.();
  const hinted = location && isResourcePanel(location.parent) &&
    isResourcePanel(location.panel) && location.parent.children.includes(location.panel)
    ? { parent: location.parent, panel: location.panel }
    : undefined;
  const parent = hinted?.parent ?? findResourceParent(tui);
  if (!parent) return undefined;
  const originalIndex = hinted ? parent.children.indexOf(hinted.panel) : RESOURCE_PANEL_INDEX;
  const panel = parent.children[originalIndex];
  if (!isResourcePanel(panel)) return undefined;

  const bridge = { panel, parent, originalIndex };
  parent.children.splice(originalIndex, 1);
  host[RESOURCE_BRIDGE_KEY] = bridge;
  return bridge;
}

function restoreResourcePanel(
  tui: TUI,
  bridge: ResourceBridge | undefined,
): void {
  if (!bridge) return;

  if (!bridge.parent.children.includes(bridge.panel)) {
    const index = Math.min(bridge.originalIndex, bridge.parent.children.length);
    bridge.parent.children.splice(index, 0, bridge.panel);
  }
  // Pi 1.x forwards property writes through its TUI proxy, but not delete.
  (tui as BridgeTui)[RESOURCE_BRIDGE_KEY] = undefined;
}

// ---------------------------------------------------------------------------
// 布局渲染
// ---------------------------------------------------------------------------

function wrapPrefixed(prefix: string, text: string, width: number): string[] {
  const prefixWidth = visibleWidth(prefix);
  if (width <= prefixWidth) return wrapTextWithAnsi(text, width);

  const wrapped = wrapTextWithAnsi(text, width - prefixWidth);
  const continuation = " ".repeat(prefixWidth);
  return wrapped.map(
    (line, index) => `${index === 0 ? prefix : continuation}${line}`,
  );
}

interface ResourceItemParts {
  name: string;
  tail: string;
}

function formatResourceItemParts(item: string, theme: Theme): ResourceItemParts {
  const versioned = item.match(/^(.*?) {2}v(\S+)(.*)$/);
  if (!versioned) return { name: theme.fg("text", item), tail: "" };
  const [, name, versions, revision] = versioned;
  const [current, latest] = versions.split("->v");
  return {
    name: theme.fg("text", name),
    tail: formatVersionChange(current, latest, theme) + theme.fg("dim", revision),
  };
}

function joinResourceItem({ name, tail }: ResourceItemParts, namePadding = 0): string {
  return tail ? name + " ".repeat(namePadding + 2) + tail : name;
}

function formatResourceItem(item: string, theme: Theme): string {
  return joinResourceItem(formatResourceItemParts(item, theme));
}

function renderSingleColumnRows(items: string[], theme: Theme, width: number): string[] {
  if (items.length === 0) return [theme.fg("dim", "  (none)")];
  const prefix = theme.fg("dim", "  • ");
  return items.flatMap((item) => wrapPrefixed(prefix, formatResourceItem(item, theme), width));
}

function appendSection(
  lines: string[],
  title: WelcomeSection,
  count: number,
  rows: string[],
  theme: Theme,
  width: number,
): void {
  if (lines.length > 0) lines.push("");
  lines.push(...renderWelcomeRibbon(welcomeRibbon(title, theme, count, width), width, theme), ...rows);
}

interface PackageColumnWidths {
  nameWidth: number;
  tailWidth: number;
}

interface ExtensionEntry extends ResourceItemParts, PackageColumnWidths {
  width: number;
}

function resourceItemWidth({ nameWidth, tailWidth }: PackageColumnWidths): number {
  return nameWidth + (tailWidth ? 2 + tailWidth : 0);
}

function findPackageVersionAlignment(entries: ExtensionEntry[], width: number): number {
  // Find the start shared by the most versions; on a tie, favor wider names over longer tails.
  const changes = new Map<number, number>();
  for (const { nameWidth, tailWidth } of entries) {
    const lastNameWidth = width - 2 - tailWidth;
    if (!tailWidth || nameWidth > lastNameWidth) continue;
    changes.set(nameWidth, (changes.get(nameWidth) ?? 0) + 1);
    changes.set(lastNameWidth + 1, (changes.get(lastNameWidth + 1) ?? 0) - 1);
  }
  let bestNameWidth = 0;
  let best = 0;
  let overlap = 0;
  for (const [nameWidth, change] of [...changes].sort(([a], [b]) => a - b)) {
    overlap += change;
    if (overlap > 0 && overlap >= best) {
      best = overlap;
      bestNameWidth = nameWidth;
    }
  }
  return bestNameWidth;
}

function renderPackageRows(entries: ExtensionEntry[], separator: string, width: number): string[] {
  const blocks: { entries: ExtensionEntry[]; oversized: boolean }[] = [];
  let longestRun = 0;
  let minWidth = Infinity;
  for (const entry of entries) {
    const previous = blocks.at(-1);
    const oversized = entry.width > width;
    const block = !oversized && previous && !previous.oversized ? previous : { entries: [], oversized };
    if (block !== previous) blocks.push(block);
    block.entries.push(entry);
    if (!oversized) {
      longestRun = Math.max(longestRun, block.entries.length);
      minWidth = Math.min(minWidth, entry.width);
    }
  }

  const gap = visibleWidth(separator);
  const maxColumns = Math.min(longestRun, Math.floor((width + gap) / (minWidth + gap)));
  let columns: PackageColumnWidths[] = [];
  for (let count = maxColumns; count > 0; count--) {
    const candidate = Array.from({ length: count }, () => ({ nameWidth: 0, tailWidth: 0 }));
    let used = (count - 1) * gap;
    for (const { entries, oversized } of blocks) {
      if (oversized) continue;
      for (const [index, entry] of entries.entries()) {
        const column = candidate[index % count];
        const previousWidth = resourceItemWidth(column);
        column.nameWidth = Math.max(column.nameWidth, entry.nameWidth);
        column.tailWidth = Math.max(column.tailWidth, entry.tailWidth);
        used += resourceItemWidth(column) - previousWidth;
        if (used > width) break;
      }
      if (used > width) break;
    }
    if (used <= width) {
      columns = candidate;
      break;
    }
  }

  // The widest name and tail can belong to different entries, even in one column.
  const alignment = columns.length ? 0 : findPackageVersionAlignment(entries, width);
  return blocks.flatMap(({ entries, oversized }) => {
    if (oversized) return wrapTextWithAnsi(joinResourceItem(entries[0]), width);
    if (!columns.length) return entries.map((entry) => {
      const padding = alignment - entry.nameWidth;
      return joinResourceItem(entry, padding >= 0 && entry.width + padding <= width ? padding : 0);
    });
    const rows: string[] = [];
    for (let first = 0; first < entries.length; first += columns.length) {
      const row = entries.slice(first, first + columns.length);
      rows.push(row.map((entry, index) => {
        const column = columns[index];
        const namePadding = entry.tail ? column.nameWidth - entry.nameWidth : 0;
        const label = joinResourceItem(entry, namePadding);
        return index === row.length - 1 ? label : label + " ".repeat(resourceItemWidth(column) - entry.width - namePadding);
      }).join(separator));
    }
    return rows;
  });
}

function renderNarrowExtensionEntries(entries: ExtensionEntry[], theme: Theme, width: number): string[] {
  const prefix = theme.fg("dim", width >= 6 ? "  • " : width >= 4 ? "• " : "");
  const room = width - visibleWidth(prefix);
  const target = findPackageVersionAlignment(entries, room);
  return entries.flatMap((entry) => {
    const padding = target - entry.nameWidth;
    const namePadding = entry.tail && padding >= 0 && entry.width + padding <= room ? padding : 0;
    return wrapPrefixed(prefix, joinResourceItem(entry, namePadding), width);
  });
}

function renderExtensionRows(resources: WelcomeResources, theme: Theme, width: number, inline: boolean): string[] {
  const { extensions } = resources;
  if (extensions.length === 0) return [theme.fg("dim", inline ? "(none)" : "  (none)")];

  const packageExtensions = new Set(
    // Keep direct callers that provide only `extensions` backward compatible.
    resources.packageExtensions ?? resources.vendoredExtensions ?? extensions.filter((name) => name.startsWith("@")),
  );
  const sourceExtensions = new Set(resources.sourceExtensions ?? []);
  const groups = [
    { title: "Local", items: extensions.filter((name) => !packageExtensions.has(name) && !sourceExtensions.has(name)) },
    { title: "Packages", items: extensions.filter((name) => packageExtensions.has(name)) },
    { title: "Source paths", items: extensions.filter((name) => sourceExtensions.has(name)) },
  ].filter(({ items }) => items.length > 0);

  const separator = theme.fg("dim", "  ·  ");
  const titleWidth = Math.max(...groups.map(({ title }) => visibleWidth(title)));
  const badgeFor = (count: number) => `‹${String(count).padStart(2, "0")}›`;
  const badgeWidth = Math.max(...groups.map(({ items }) => visibleWidth(badgeFor(items.length))));
  const headingWidth = titleWidth + 1 + badgeWidth;
  const align = headingWidth <= width;
  const inset = !inline && headingWidth + 2 <= width ? "  " : "";
  return groups.flatMap(({ title, items }, index) => {
    const badge = badgeFor(items.length);
    const space = align ? headingWidth - visibleWidth(title) - visibleWidth(badge) : 1;
    const heading = inset + theme.fg("muted", title) + " ".repeat(space) + theme.fg("dim", badge);
    const entries = items.map((item): ExtensionEntry => {
      const parts = formatResourceItemParts(item, theme);
      const widths = { nameWidth: visibleWidth(parts.name), tailWidth: visibleWidth(parts.tail) };
      return { ...parts, ...widths, width: resourceItemWidth(widths) };
    });
    if (!inline) {
      return [
        ...(index > 0 ? [""] : []),
        ...wrapTextWithAnsi(heading, width),
        ...renderNarrowExtensionEntries(entries, theme, width),
      ];
    }

    if (title === "Packages") return [heading, ...renderPackageRows(entries, separator, width)];

    const labels = entries.map((entry) => joinResourceItem(entry));
    if (title === "Local") {
      const indent = visibleWidth(heading) + 2;
      if (entries.every((entry) => entry.width <= width - indent)) {
        const [first, ...rest] = flowWelcomeEntries(labels, separator, width - indent);
        return [`${heading}  ${first}`, ...rest.map((row) => " ".repeat(indent) + row)];
      }
    }
    return [heading, ...flowWelcomeEntries(labels, separator, width)];
  });
}

function renderOptionalResourceSections(
  resources: WelcomeResources,
  theme: Theme,
  columnWidth: number,
  brandWidth: number,
): string[] {
  const sections = [
    ["Context", resources.context],
    ["Prompts", resources.prompts],
    ["Themes", resources.themes],
  ] as const;
  const lines: string[] = [];
  const rightWidth = columnWidth - brandWidth - GRID_COLUMN_GAP;
  for (const [title, items] of sections) {
    if (!items.length) continue;
    if (!brandWidth) {
      appendSection(lines, title, items.length, renderSingleColumnRows(items, theme, columnWidth), theme, columnWidth);
      continue;
    }
    const rows = flowWelcomeEntries(items.map((item) => theme.fg("text", item)), theme.fg("dim", "  ·  "), rightWidth);
    const ribbon = welcomeRibbon(title, theme, items.length, "pane");
    if (lines.length) lines.push("");
    lines.push(...joinWelcomePanes([ribbon], brandWidth, rows, theme));
  }
  return lines;
}

function renderResourceColumn(
  resources: WelcomeResources,
  theme: Theme,
  columnWidth: number,
  brandWidth: number,
): string[] {
  const lines = renderOptionalResourceSections(resources, theme, columnWidth, brandWidth);
  if (!brandWidth) {
    appendSection(lines, "Skills", resources.skills.length, renderSingleColumnRows(resources.skills, theme, columnWidth), theme, columnWidth);
    appendSection(lines, "Extensions", resources.extensions.length, renderExtensionRows(resources, theme, columnWidth, false), theme, columnWidth);
    return lines;
  }

  const rightWidth = columnWidth - brandWidth - GRID_COLUMN_GAP;
  const skills = resources.skills.length
    ? flowWelcomeEntries(resources.skills.map((item) => theme.fg("text", item)), theme.fg("dim", "  ·  "), rightWidth)
    : [theme.fg("dim", "(none)")];
  const extensions = renderExtensionRows(resources, theme, rightWidth, true);
  if (lines.length) lines.push("");
  lines.push(
    ...joinWelcomePanes([welcomeRibbon("Skills", theme, resources.skills.length, "pane")], brandWidth, skills, theme),
    "",
    ...joinWelcomePanes([welcomeRibbon("Extensions", theme, resources.extensions.length, "pane")], brandWidth, extensions, theme),
  );
  return lines;
}

export function renderWelcomeHeader(
  resources: WelcomeResources | undefined,
  theme: Theme,
  width: number,
  latestPiVersion?: string,
  chrome: WelcomeChrome = {},
): string[] {
  if (width <= 0) return [];
  const layout = getWelcomeLayout(width);
  const framed = layout.width >= 28;
  const bodyWidth = layout.width - (framed ? 4 : 0);
  const brandWidth = bodyWidth - WELCOME_BRAND_WIDTH - GRID_COLUMN_GAP >= MIN_RESOURCE_COLUMN_WIDTH
    ? WELCOME_BRAND_WIDTH : 0;
  const title = theme.bold(theme.fg("accent", "◈ pi-ui"));
  const version = renderWelcomeVersion(theme, latestPiVersion);
  const edgeRuleLength = layout.width - visibleWidth(title) - visibleWidth(version) - 8;
  const versionFitsEdge = framed && edgeRuleLength >= 3;
  const body = renderWelcomeMasthead(theme, bodyWidth, brandWidth, chrome);
  if (!versionFitsEdge) body.unshift(...wrapTextWithAnsi(version, bodyWidth), "");
  if (resources) body.push("", ...renderResourceColumn(resources, theme, bodyWidth, brandWidth));
  const scope = renderWelcomeModelScope(theme, bodyWidth, chrome);
  if (scope.length) body.push("", ...scope);

  const fit = (line: string) => visibleWidth(line) <= bodyWidth ? line : truncateToWidth(line, bodyWidth, "");
  const lines = framed
    ? [versionFitsEdge
        ? theme.fg("borderAccent", "╭─ ") + title + theme.fg("borderAccent", ` ${"─".repeat(edgeRuleLength)} `) + version + theme.fg("borderAccent", " ─╮")
        : cardEdge(layout.width, "╭", "╮", title, theme),
        ...body.map((line) => cardRail(fit(line), layout.width, theme)),
        cardEdge(layout.width, "╰", "╯", "", theme)]
    : [fit(title), ...body.map(fit)];
  const inset = " ".repeat(layout.leftPadding);
  return [
    ...Array<string>(WELCOME_TOP_PADDING).fill(""),
    ...lines.map((line) => line ? `${inset}${line}` : ""),
    ...Array<string>(WELCOME_BOTTOM_PADDING).fill(""),
  ];
}

// ---------------------------------------------------------------------------
// 自定义 header
// ---------------------------------------------------------------------------

class WelcomeHeader implements Component {
  private resourceReadyTimer: ReturnType<typeof setTimeout> | undefined;
  private resources: WelcomeResources | undefined;
  private cache?: { width: number; scope: WelcomeChrome["scope"]; lines: string[] };
  private expanded = false;
  private latestPiVersion: string | undefined;
  private readonly latestPackageVersions = new Map<string, string>();
  private readonly unsubscribeUpdates: () => void;
  private readonly startup = getStartupProgress();
  private readonly unsubscribeStartup: (() => void) | undefined;
  private disposed = false;
  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly bridge: ResourceBridge | undefined;
  private readonly resolveVersion: PackageVersionResolver;
  private readonly keybindings: WelcomeChrome["keybindings"];
  private readonly readScope: () => WelcomeChrome["scope"];

  constructor(
    tui: TUI,
    theme: Theme,
    bridge: ResourceBridge | undefined,
    resolveVersion: PackageVersionResolver,
    forceInitialRender: boolean,
    cwd: string,
    keybindings: WelcomeChrome["keybindings"],
    readScope: () => WelcomeChrome["scope"],
  ) {
    this.tui = tui;
    this.theme = theme;
    this.bridge = bridge;
    this.resolveVersion = resolveVersion;
    this.keybindings = keybindings;
    this.readScope = readScope;
    this.unsubscribeStartup = this.startup?.subscribe(() => {
      this.clearRenderCache();
      this.tui.requestRender();
      if (!this.startup?.snapshot().active) {
        if (this.resourceReadyTimer) clearTimeout(this.resourceReadyTimer);
        this.resourceReadyTimer = setTimeout(() => this.captureResourcesWhenReady(false, 0), 0);
      }
    });
    this.unsubscribeUpdates = subscribeToUpdates(tui, {
      cwd,
      theme,
      onPiUpdate: (version) => {
        this.latestPiVersion = version;
        this.clearRenderCache();
        this.tui.requestRender();
      },
      onPackageUpdates: (updates) => this.receivePackageUpdates(updates),
    });
    // session_start 在核心填充 loaded-resources 面板之前触发，稍后再捕获。
    this.resourceReadyTimer = setTimeout(
      () => this.captureResourcesWhenReady(forceInitialRender, 0),
      0,
    );
  }

  private receivePackageUpdates(updates: PackageUpdateNotice[]): Set<string> {
    const handled = new Set<string>();
    for (const { name, latestVersion } of updates) {
      if (!latestVersion) continue;
      this.latestPackageVersions.set(name, latestVersion);
      if (this.resources?.extensions.some((item) => item.startsWith(`${name}  v`))) {
        handled.add(name);
      }
    }
    this.clearRenderCache();
    this.tui.requestRender();
    return handled;
  }

  private resourcesWithUpdates(): WelcomeResources | undefined {
    if (!this.resources) return this.resources;
    const updateLabel = (item: string): string => {
      const versioned = item.match(/^(.*?) {2}v(\S+)(.*)$/);
      if (!versioned) return item;
      const [, name, current, revision] = versioned;
      const latest = this.latestPackageVersions.get(name);
      return latest && isNewerVersion(latest, current)
        ? `${name}  v${current}->v${latest.replace(/^v/, "")}${revision}`
        : item;
    };
    return {
      ...this.resources,
      extensions: this.resources.extensions.map(updateLabel),
      packageExtensions: this.resources.packageExtensions?.map(updateLabel),
      sourceExtensions: this.resources.sourceExtensions?.map(updateLabel),
      vendoredExtensions: this.resources.vendoredExtensions?.map(updateLabel),
    };
  }

  private captureResourcesWhenReady(
    forceInitialRender: boolean,
    attempt: number,
  ): void {
    if (this.disposed) return;
    if (!this.bridge) {
      this.resourceReadyTimer = undefined;
      if (attempt === 0) this.tui.requestRender(forceInitialRender);
      return;
    }

    let snapshot: ResourcePanelSnapshot;
    try {
      snapshot = inspectResourcePanel(this.bridge.panel);
    } catch {
      this.showNativePanel(forceInitialRender);
      return;
    }
    if (snapshot.requiresNativePanel) {
      this.showNativePanel(forceInitialRender);
      return;
    }

    const { resourceText, expandedExtensionsText } = snapshot;
    const candidateResources = resourceText
      ? parseWelcomeResources(
          resourceText,
          getLocalExtensionNames(),
          expandedExtensionsText,
          this.resolveVersion,
        )
      : undefined;
    // 完整性检查：扩展列表必须包含 pi-ui 自身，防止抓到半填充的快照。
    const resourcePanelIsComplete = Boolean(
      candidateResources?.extensions.some(isSelfExtension),
    );
    if (resourcePanelIsComplete) {
      this.resources = candidateResources;
      this.clearRenderCache();
      this.resourceReadyTimer = undefined;
      this.tui.requestRender(forceInitialRender);
      return;
    }

    if (attempt === 0) {
      // 先渲染品牌列，等完整快照到达后再原子切换为完整布局。
      this.tui.requestRender(forceInitialRender);
    }
    if (this.startup?.snapshot().active) {
      this.resourceReadyTimer = setTimeout(
        () => this.captureResourcesWhenReady(false, attempt), RESOURCE_POLL_INTERVAL_MS,
      );
    } else if (attempt < MAX_RESOURCE_RETRIES) {
      this.resourceReadyTimer = setTimeout(
        () => this.captureResourcesWhenReady(false, attempt + 1),
        RESOURCE_POLL_INTERVAL_MS,
      );
    } else {
      this.showNativePanel(false);
    }
  }

  private showNativePanel(forceRender: boolean): void {
    this.resourceReadyTimer = undefined;
    restoreResourcePanel(this.tui, this.bridge);
    this.clearRenderCache();
    this.tui.requestRender(forceRender);
  }

  private clearRenderCache(): void {
    this.cache = undefined;
  }

  showsModelScope(models: WelcomeModelScope["models"]): boolean {
    const scope = this.readScope();
    return Boolean(models.length && scope?.models.length === models.length &&
      scope.models.every(({ model }, index) => sameModel(model, models[index].model)));
  }

  // Pi calls this alongside its native tool-output expansion handler.
  setExpanded(expanded: boolean): void {
    if (expanded === this.expanded) return;
    this.expanded = expanded;
    this.clearRenderCache();
  }

  render(width: number): string[] {
    const startup = this.startup?.snapshot();
    if (startup?.active) {
      return renderStartupProgress(startup, width, (tone, text) => this.theme.fg(tone, text), Math.max(1, this.tui.terminal.rows - 8));
    }
    const scope = this.readScope();
    const cache = this.cache;
    if (cache?.width === width && cache.scope?.models === scope?.models && cache.scope?.active === scope?.active) {
      return cache.lines;
    }

    const lines = renderWelcomeHeader(this.resourcesWithUpdates(), this.theme, width, this.latestPiVersion, {
      keybindings: this.keybindings, expanded: this.expanded, scope,
    });
    this.cache = { width, scope, lines };
    return lines;
  }

  invalidate(): void {
    this.clearRenderCache();
    this.bridge?.panel.invalidate();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeStartup?.();
    this.unsubscribeUpdates();
    if (this.resourceReadyTimer) clearTimeout(this.resourceReadyTimer);
    restoreResourcePanel(this.tui, this.bridge);
  }
}

export function showsWelcomeModelScope(header: unknown, models: WelcomeModelScope["models"]): boolean {
  return header instanceof WelcomeHeader && header.showsModelScope(models);
}

/** Install the welcome card in Pi's header slot; Pi disposes it on replacement. */
export function installWelcomeHeader(
  ctx: ExtensionContext,
  reason: SessionStartEvent["reason"],
  keybindings?: WelcomeChrome["keybindings"],
): void {
  try {
    const visibility = getStartupProgress()?.welcomeVisibility?.();
    if (visibility?.header === false) return;
    const details = visibility?.details ?? true;
    const readScope = (): WelcomeChrome["scope"] => {
      if (!details) return undefined;
      try {
        const models = ctx.scopedModels;
        return models?.length ? { models, active: ctx.model } : undefined;
      } catch {
        // The previous session's context may be inactive during replacement.
        return undefined;
      }
    };
    ctx.ui.setHeader(
      (tui, theme) => new WelcomeHeader(
        tui, theme, details ? takeResourcePanel(tui) : undefined,
        createPackageVersionResolver(ctx.cwd), reason === "startup", ctx.cwd, keybindings, readScope,
      ),
    );
  } catch {
    // ctx 在 session 替换/重载后可能已失效，静默忽略。
  }
}
