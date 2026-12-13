import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

export interface Review {
  command: string;
  cwd: string;
  summary: string;
  severity: string;
  details: string;
}

interface ReviewLine {
  text: string;
  color: "text" | "muted" | "warning";
}

export interface ReviewPage {
  title: string;
  review: Review;
  notice?: string;
  actions: (width: number, ready: boolean) => string;
  keys: string;
  requireEnd?: boolean;
}

// Moshi's Pi hook uses only the confirm title. It strips Markdown, collapses
// whitespace and clips to 256 code points. Never offer an altered command.
const MOSHI_CARD_LIMIT = 256;

function nativeReviewTitle(review: Review): string | undefined {
  const lines = [
    review.severity ? `DCG · ${review.severity}` : "DCG",
    `Run ${review.command} in ${review.cwd}?`,
  ];
  if (review.summary) lines.push(`Reason: ${review.summary}`);

  // Only the separators between our labeled lines may become spaces.
  const card = lines.join(" ");
  if (card.length > 2 * MOSHI_CARD_LIMIT || Array.from(card).length > MOSHI_CARD_LIMIT) return;
  if (/[^\S ]| {2}|[\p{Cc}\p{Cf}]/u.test(card)) return;
  if (/([`*_]).*\1|\]\(/u.test(card) || /\bdcg\s+allow-once\b/i.test(card)) return;
  // Pi uses the first line for terminal status. Keep the command off it.
  return lines.join("\n");
}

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

function layout({ review, notice }: ReviewPage, width: number, inDetails: boolean): ReviewLine[] {
  const lines: ReviewLine[] = [];
  const add = (color: ReviewLine["color"], rows: string[]) => {
    for (const text of rows) lines.push({ text, color });
  };
  if (inDetails) {
    add("text", wrapTextWithAnsi(review.details, width));
  } else {
    add("text", wrapLiteral(`${notice ? "Cmd" : "Run"} ${review.command}`, width));
    add("muted", wrapLiteral(`In  ${review.cwd}`, width));
    if (review.summary) add("warning", wrapTextWithAnsi(review.summary, width));
    for (const paragraph of notice?.split("\n") ?? []) {
      add("text", paragraph.startsWith('"') ? wrapLiteral(paragraph, width) : wrapTextWithAnsi(paragraph, width));
    }
  }
  return lines;
}

function actions(width: number, ready: boolean, hasDetails: boolean, redirect: boolean): string {
  const approve = ready ? "Y approve" : "Y at end";
  const short = ready ? "Y yes" : "Y end";
  const extra = hasDetails ? " D details" : "";
  const steer = redirect ? " R redirect" : "";
  const letters = `${hasDetails ? "D" : ""}${redirect ? "R" : ""}`;
  const options = [
    `${approve} N deny${extra}${steer}`,
    `${approve} N deny${hasDetails ? " D" : ""}${steer}`,
    `${approve} N deny${hasDetails ? " D" : ""}${redirect ? " R steer" : ""}`,
    `${approve} N deny${extra}${redirect ? " R" : ""}`,
    `${approve} N deny${hasDetails ? " D" : ""}${redirect ? " R" : ""}`,
    `${short} N no ${letters}`,
  ];
  return options.find(label => label.length <= width) ?? `${short} N ${letters}`;
}

function navigation(width: number, top: number, end: number, total: number): string {
  const progress = `${end}/${total}`;
  const hint = end === total ? "B back" : top ? "Space next · B back" : "Space next";
  const compact = end === total ? "B back" : "Space";
  const nav = hint.length + progress.length < width ? hint : compact;
  return nav.length + progress.length < width ? nav + progress.padStart(width - nav.length) : nav;
}

export async function reviewCommand(
  ctx: ExtensionContext, review: Review, signal: AbortSignal, redirect: boolean,
): Promise<boolean | "redirect"> {
  const nativeTitle = nativeReviewTitle(review);
  if (nativeTitle) return ctx.ui.confirm(nativeTitle, "", { signal });
  const key = await reviewPanel(ctx, {
    title: `DCG · ${review.severity || "Run command?"}`, review,
    keys: redirect ? "yr" : "y",
    actions: (width, ready) => actions(width, ready, !!review.details, redirect),
  }, signal);
  if (key === "r" && redirect) return "redirect";
  return key === "y";
}

// Only the body scrolls. Approval and policy changes require a rendered last page.
export function reviewPanel(ctx: ExtensionContext, page: ReviewPage, signal: AbortSignal): Promise<string | false> {
  const { review } = page;
  return ctx.ui.custom<string | false>((tui, theme, keys, done) => {
    let lines: ReviewLine[] = [];
    let columns = 0;
    let height = 0;
    let top = 0;
    let savedTop = 0;
    let inDetails = false;
    let canApprove = false;
    let finished = false;
    const finish = (key: string | false) => {
      if (finished) return;
      finished = true;
      signal.removeEventListener("abort", cancel);
      done(signal.aborted ? false : key);
    };
    const cancel = () => finish(false);
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) queueMicrotask(cancel);

    const component = {
      focused: true,
      invalidate() { canApprove = false; },
      dispose: cancel,
      render(width: number) {
        canApprove = false;
        height = 0;
        // A newer Pi dialog may own the keyboard. Do not cover its options.
        if (!this.focused) return [];
        if (width < 16 || tui.terminal.rows < 4) {
          return [truncateToWidth(`${page.notice ? "N close" : "N deny"} · enlarge terminal`, width)];
        }
        const inner = width - 4;
        if (columns !== width) {
          columns = width;
          top = savedTop = 0;
          lines = [];
        }
        if (!lines.length) lines = layout(page, inner, inDetails);
        height = Math.min(16, tui.terminal.rows - 2);
        const scrolling = lines.length > height;
        if (scrolling) height--;
        top = Math.min(top, Math.max(0, lines.length - height));
        const end = Math.min(lines.length, top + height);
        canApprove = !inDetails && end === lines.length;
        const title = inDetails ? "DCG · Details" : page.title;
        const close = page.notice ? "N close" : "N deny";
        const hints = inDetails ? `D back  ${close}` : page.actions(inner, canApprove);
        const edge = (left: string, label: string, right: string) =>
          theme.fg("accent", `${left} ${label} ${"─".repeat(inner - visibleWidth(label))}${right}`);
        const side = theme.fg("accent", "│");
        const row = (text: string) => `${side} ${text}${" ".repeat(inner - visibleWidth(text))} ${side}`;
        const body = lines.slice(top, end).map(line => row(theme.fg(line.color, line.text)));
        if (scrolling) body.push(row(theme.fg("muted", navigation(inner, top, end, lines.length))));
        return [
          edge("╭", truncateToWidth(title, inner, "…"), "╮"),
          ...body,
          edge("╰", truncateToWidth(hints, inner, "…"), "╯"),
        ];
      },
      handleInput(data: string) {
        if (keys.matches(data, "tui.select.cancel") || data === "n" || data === "N") return cancel();
        if (!height || !this.focused) return;
        const key = data.toLowerCase();
        if (key.length === 1 && page.keys.includes(key)) {
          if (!inDetails && (canApprove || (!page.requireEnd && key !== "y"))) finish(key);
          return;
        }
        if ((data === "d" || data === "D") && review.details) {
          inDetails = !inDetails;
          if (inDetails) savedTop = top;
          top = inDetails ? 0 : savedTop;
          lines = [];
        } else if (keys.matches(data, "tui.select.down") || data === "j") top++;
        else if (keys.matches(data, "tui.select.up") || data === "k") top--;
        else if (keys.matches(data, "tui.select.pageDown") || data === " ") top += height;
        else if (keys.matches(data, "tui.select.pageUp") || data === "b" || data === "B") top -= height;
        else return;
        top = Math.max(0, top);
        height = 0; // Do not skip unrendered pages on repeated key events.
        canApprove = false;
        tui.requestRender();
      },
    };
    return component;
  }, { overlay: true, overlayOptions: { width: 76 }, blocked: { kind: "permission", message: "Review dcg warning" } });
}
