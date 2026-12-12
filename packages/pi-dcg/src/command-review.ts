import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

// Prose wrapping trims spaces at line breaks. Shell literals must keep them.
function wrapLiteral(message: string, width: number): string[] {
  const rows: string[] = [];
  const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  for (const line of message.split("\n")) {
    let start = 0;
    let used = 0;
    for (const { index, segment } of segments.segment(line)) {
      const cells = visibleWidth(segment);
      if (used + cells > width) {
        rows.push(line.slice(start, index));
        start = index;
        used = 0;
      }
      used += cells;
    }
    rows.push(line.slice(start));
  }
  return rows;
}

/** Keep the decision controls visible even when the command spans many screens. */
export function reviewCommand(ctx: ExtensionContext, message: string, signal: AbortSignal): Promise<boolean> {
  return ctx.ui.custom<boolean>((tui, theme, keys, done) => {
    let lines: string[] = [];
    let columns = 0;
    let height = 0;
    let top = 0;
    let canApprove = false;
    let finished = false;
    const finish = (approved: boolean) => {
      if (finished) return;
      finished = true;
      signal.removeEventListener("abort", cancel);
      done(approved && !signal.aborted);
    };
    const cancel = () => finish(false);
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) queueMicrotask(cancel);

    return {
      invalidate() { columns = 0; canApprove = false; },
      dispose: cancel,
      render(width) {
        height = Math.min(24, Math.max(0, tui.terminal.rows - 6));
        if (width < 24 || height < 1) {
          height = 0;
          canApprove = false;
          return [truncateToWidth("Enlarge terminal · Esc cancels", width)];
        }
        if (columns !== width) {
          columns = width;
          lines = wrapLiteral(message, width);
          top = 0;
        }
        top = Math.min(top, Math.max(0, lines.length - height));
        const end = Math.min(lines.length, top + height);
        canApprove = end === lines.length;
        const hint = canApprove ? "Y approve · N deny" : "↓ / PgDn to review";
        return [
          theme.fg("accent", truncateToWidth(`dcg · ${top + 1}–${end}/${lines.length}`, width)),
          ...lines.slice(top, end),
          theme.fg("muted", truncateToWidth("↑ ↓ scroll · PgUp PgDn · Esc deny", width)),
          theme.fg("warning", hint),
        ];
      },
      handleInput(data) {
        if (keys.matches(data, "tui.select.cancel") || data === "n" || data === "N") return cancel();
        if (!height || !columns) return;
        if (data === "y" || data === "Y") {
          if (canApprove) finish(true);
          return;
        }
        if (keys.matches(data, "tui.select.down")) top++;
        else if (keys.matches(data, "tui.select.up")) top--;
        else if (keys.matches(data, "tui.select.pageDown")) top += height;
        else if (keys.matches(data, "tui.select.pageUp")) top -= height;
        else return;
        top = Math.max(0, Math.min(top, lines.length - height));
        canApprove = false;
        tui.requestRender();
      },
    };
  }, { overlay: true, overlayOptions: { width: "90%" }, blocked: { kind: "permission", message: "Review dcg warning" } });
}
