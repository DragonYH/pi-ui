import { CustomEditor, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import { type EditorTheme, type TUI, stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { WorkingIndicator, WorkingStatus } from "./working.ts";

type NativeStatus = Parameters<CustomEditor["setWorkingStatusIndicator"]>[0];

function fitStats(status: WorkingStatus, width: number): string {
  const { tokens, elapsed } = status;
  const full = [tokens && `↓ ${tokens} tokens`, elapsed].filter(Boolean).join(" · ");
  const compact = [tokens && `↓ ${tokens}`, elapsed].filter(Boolean).join(" · ");
  for (const text of [full, compact, elapsed, tokens && `↓ ${tokens}`]) {
    if (text && visibleWidth(text) + 2 <= width) return ` ${text} `;
  }
  return "";
}

function padContentLine(width: number, content: string, edge: string): string {
  if (width === 1) return edge;

  const innerWidth = width - 2;
  const truncated = truncateToWidth(content, innerWidth);
  const padding = ' '.repeat(Math.max(0, innerWidth - visibleWidth(truncated)));
  return `${edge}${truncated}${padding}${edge}`;
}

function scrollLabel(direction: "↑" | "↓", hiddenLineCount: number): string {
  return hiddenLineCount > 0 ? ` ${direction} ${hiddenLineCount} more ` : "";
}

function fillRail(width: number, overflow: string): string {
  const labelWidth = visibleWidth(overflow);
  if (!overflow || labelWidth + 2 > width) return '─'.repeat(width);
  const left = Math.floor((width - labelWidth) / 2);
  return `${'─'.repeat(left)}${overflow}${'─'.repeat(width - left - labelWidth)}`;
}

export class BoxedEditor extends CustomEditor {
  private indicator: NativeStatus;
  private bottomBorder = "";

  constructor(
    tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager,
    private readonly working: WorkingIndicator,
    private readonly getTheme: () => Theme,
  ) {
    super(tui, theme, keybindings, { embedWorkingStatus: true });
  }

  override setWorkingStatusIndicator(indicator: NativeStatus): void {
    super.setWorkingStatusIndicator(indicator);
    this.indicator = indicator;
  }

  protected override renderTopBorder(width: number, hiddenLineCount: number): string {
    const indicator = this.indicator;
    const status = this.working.status;
    if (indicator?.kind !== "working" || !status || width < 3) return super.renderTopBorder(width, hiddenLineCount);

    const theme = this.getTheme();
    // Read Pi's own animation frame; do not add another loader or animation timer.
    const leftBudget = width - (width >= 5 ? 4 : 2);
    const frame = stripTerminalSequences(indicator.renderSpinnerInBorder(leftBudget));
    const labelBudget = leftBudget - (frame ? visibleWidth(frame) + 1 : 0);
    const label = labelBudget > 0 ? truncateToWidth(status.phase, labelBudget, "…") : "";
    const phase = [frame && theme.fg(status.tone, frame), label && theme.fg("muted", label)].filter(Boolean).join(" ");
    const left = width >= 5 ? ` ${phase} ` : phase;
    const rail = fillRail(width - visibleWidth(left) - 1, scrollLabel("↑", hiddenLineCount));
    return `${this.borderColor('─')}${left}${this.borderColor(rail)}`;
  }

  protected override renderBottomBorder(width: number, hiddenLineCount: number): string {
    const overflow = scrollLabel("↓", hiddenLineCount);
    const minTrailingRail = overflow ? visibleWidth(overflow) + 2 : 1;
    const status = this.indicator?.kind === "working" ? this.working.status : undefined;
    const stats = status ? fitStats(status, width - 1 - minTrailingRail) : "";
    const body = stats
      ? `${this.borderColor('─')}${this.getTheme().fg("muted", stats)}${this.borderColor(fillRail(width - 1 - visibleWidth(stats), overflow))}`
      : super.renderBottomBorder(width, hiddenLineCount);
    this.bottomBorder = `${this.borderColor('╰')}${body}${this.borderColor('╯')}`;
    return this.bottomBorder;
  }

  override render(width: number): string[] {
    if (width <= 0) return [];
    const innerWidth = Math.max(0, width - 2);
    const lines = [...super.render(innerWidth)];
    if (lines.length < 2) return lines;

    lines[0] = `${this.borderColor('╭')}${lines[0]}${width > 1 ? this.borderColor('╮') : ''}`;
    // Pi appends autocomplete rows after calling renderBottomBorder. Leave them outside the box.
    const bottom = lines.indexOf(this.bottomBorder, 1);
    const side = this.borderColor('│');
    for (let index = 1; index < lines.length; index += 1) {
      if (index === bottom) {
        if (width === 1) lines[index] = this.borderColor('╰');
      } else {
        lines[index] = padContentLine(width, lines[index], index < bottom ? side : ' ');
      }
    }

    return lines;
  }
}
