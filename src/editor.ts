import { CustomEditor, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import { type EditorTheme, type TUI, stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { WorkingIndicator, WorkingStatus } from "./working.ts";

type NativeStatus = Parameters<CustomEditor["setWorkingStatusIndicator"]>[0];

function fitStats(status: WorkingStatus, width: number): string {
  const { tokens, elapsed } = status;
  const full = [tokens && `↓ ${tokens} tokens`, elapsed].filter(Boolean).join(" · ");
  const compact = [tokens && `↓ ${tokens}`, elapsed].filter(Boolean).join(" · ");
  for (const text of [full, compact, elapsed, tokens && `↓ ${tokens}`]) {
    if (text && text.length <= width) return ` ${text} `;
  }
  return "";
}

function buildBoxedContentLine(
  width: number,
  content: string,
  borderColor: (text: string) => string,
): string {
  if (width <= 0) {
    return "";
  }

  if (width === 1) {
    return borderColor('│');
  }

  const innerWidth = Math.max(0, width - 2);
  const truncated = truncateToWidth(content, innerWidth);
  const padding = ' '.repeat(Math.max(0, innerWidth - visibleWidth(truncated)));
  return `${borderColor('│')}${truncated}${padding}${borderColor('│')}`;
}

export class BoxedEditor extends CustomEditor {
  private indicator: NativeStatus;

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

    const rail = (columns: number) => this.borderColor('─'.repeat(columns));
    const theme = this.getTheme();
    // Read Pi's own animation frame; do not add another loader or animation timer.
    const leftBudget = width - (width >= 5 ? 4 : 2);
    const frame = stripTerminalSequences(indicator.renderSpinnerInBorder(leftBudget));
    const labelBudget = leftBudget - (frame ? visibleWidth(frame) + 1 : 0);
    const label = labelBudget > 0 ? truncateToWidth(status.phase, labelBudget, "…") : "";
    const phase = [frame && theme.fg(status.tone, frame), label && theme.fg("muted", label)].filter(Boolean).join(" ");
    const left = width >= 5 ? ` ${phase} ` : phase;
    const leftWidth = visibleWidth(left);
    const right = fitStats(status, width - leftWidth - 5);
    const gap = width - leftWidth - visibleWidth(right) - 2;
    const overflow = hiddenLineCount > 0 ? ` ↑ ${hiddenLineCount} more ` : "";
    let middle = rail(gap);
    if (overflow && overflow.length + 2 <= gap) {
      const leftGap = Math.floor((gap - overflow.length) / 2);
      middle = `${rail(leftGap)}${this.borderColor(overflow)}${rail(gap - leftGap - overflow.length)}`;
    }
    return `${rail(1)}${left}${middle}${right ? theme.fg("muted", right) : ""}${rail(1)}`;
  }

  override render(width: number): string[] {
    if (width <= 0) return [];
    const innerWidth = Math.max(0, width - 2);
    const lines = [...super.render(innerWidth)];
    if (lines.length < 2) return lines;

    const borderColor = (text: string) => this.borderColor(text);
    lines[0] = `${borderColor('╭')}${lines[0]}${width > 1 ? borderColor('╮') : ''}`;
    lines[lines.length - 1] = borderColor(width === 1 ? '╰' : `╰${'─'.repeat(innerWidth)}╯`);

    for (let index = 1; index < lines.length - 1; index += 1) {
      lines[index] = buildBoxedContentLine(width, lines[index], borderColor);
    }

    return lines;
  }
}
