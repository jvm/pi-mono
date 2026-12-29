import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { formatPercent, formatReset, usageBar } from "./format.js";
import type { Reading, UsageMonitor } from "./monitor.js";
import { PROVIDER_NAMES, type UsageWindow } from "./types.js";

function updated(at: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  if (seconds < 5) return "Updated just now";
  return `Updated ${seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m`} ago`;
}

function localTime(at: number): string {
  const d = new Date(at);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

function windowLines(window: UsageWindow, width: number, now: number, theme: Theme): string[] {
  const { usedPercent, resetsAt } = window;
  const percent = formatPercent(usedPercent);
  const color = usedPercent >= 100 ? "error" : usedPercent >= 80 ? "warning" : "text";
  const value = width >= 38
    ? `${window.label.padEnd(12)} ${usageBar(usedPercent, 10)} ${percent.padStart(8)} used`
    : `${window.label}  ${percent} used`;
  const lines = wrapTextWithAnsi(theme.fg(color, value), width);
  if (resetsAt !== undefined) {
    const hours = Math.floor((resetsAt - now) / 3_600_000);
    const reset = resetsAt <= now ? "Reset pending" : hours >= 24
      ? `↻${Math.floor(hours / 24)}d${hours % 24}h` : formatReset(resetsAt, now);
    const time = `${reset} · ${localTime(resetsAt)}`;
    if (value.length + time.length + 2 <= width) lines[0] += theme.fg("muted", time.padStart(width - value.length));
    else lines.push(...wrapTextWithAnsi(theme.fg("muted", time), width));
  }
  return lines;
}

function readingLines(reading: Reading, current: boolean, width: number, now: number, theme: Theme): string[] {
  const { provider, snapshot, message, fetchedAt } = reading;
  const title = PROVIDER_NAMES[provider] + (current ? " · current" : "");
  const lines = [theme.fg("accent", theme.bold(title))];
  if (fetchedAt !== undefined) {
    const age = updated(fetchedAt, now);
    if (title.length + age.length + 2 <= width) lines[0] += theme.fg("muted", age.padStart(width - title.length));
    else lines.push(theme.fg("muted", age));
  }
  const note = (text: string) => lines.push(...wrapTextWithAnsi(text, width));
  if (!snapshot) {
    note(theme.fg(message === "loading" ? "muted" : "warning", message));
    return lines;
  }
  if (provider === "openai") note(theme.fg("warning", "Codex login · may be a different account"));
  if (provider === "mistral") note(theme.fg("muted", "Organization budgets"));
  if (provider === "radius") note(theme.fg("muted", "Monthly seat allowance"));
  for (const window of snapshot.windows) lines.push(...windowLines(window, width, now, theme));
  for (const text of snapshot.notes) note(text);
  for (const credits of snapshot.resetCredits ?? []) {
    const counts = [`${credits.available} available`];
    if (credits.earned !== undefined) counts.push(`${credits.earned} earned`);
    if (credits.redeemed !== undefined) counts.push(`${credits.redeemed} redeemed`);
    if (credits.expired !== undefined) counts.push(`${credits.expired} expired`);
    note(`${credits.window ? `${credits.window} resets` : "Resets"}  ${counts.join(" · ")}`);
    if (credits.nextExpiry !== undefined) note(theme.fg("muted", `Next reset credit expires ${localTime(credits.nextExpiry)}`));
  }
  return lines;
}

export async function showUsage(ctx: ExtensionContext, monitor: UsageMonitor): Promise<void> {
  await ctx.ui.custom<void>((tui, theme, keys, done) => {
    let all = !monitor.details().hasCurrent;
    let top = 0;
    let page = 1;
    let maxTop = 0;
    const redraw = () => tui.requestRender();
    const dispose = monitor.watch(redraw);
    // Display cached readings immediately, even when a provider takes the full timeout.
    void monitor.refresh();
    return {
      dispose,
      invalidate() {},
      handleInput(data) {
        if (keys.matches(data, "tui.select.cancel")) return done();
        if (keys.matches(data, "tui.input.tab") && monitor.details().hasCurrent) {
          all = !all;
          top = 0;
        } else if (matchesKey(data, "r") || matchesKey(data, "shift+r")) void monitor.refresh();
        else if (keys.matches(data, "tui.select.up")) top--;
        else if (keys.matches(data, "tui.select.down")) top++;
        else if (keys.matches(data, "tui.select.pageUp")) top -= page;
        else if (keys.matches(data, "tui.select.pageDown")) top += page;
        else return;
        top = Math.max(0, Math.min(top, maxTop));
        redraw();
      },
      render(width) {
        const height = tui.terminal.rows - 2;
        if (width < 24 || height < 6) return [truncateToWidth("Enlarge terminal · Esc closes", width)];
        const inner = width - 4;
        const state = monitor.details();
        const now = Date.now();
        const body: string[] = [];
        if (state.message) body.push(...wrapTextWithAnsi(state.message, inner));
        for (const [i, reading] of state.readings.entries()) {
          if (i) body.push("");
          body.push(...readingLines(reading, all && state.hasCurrent && i === 0, inner, now, theme));
          if (!all) break;
        }
        page = height - 4;
        maxTop = Math.max(0, body.length - page);
        top = Math.min(top, maxTop);
        const position = maxTop ? ` ${top + 1}–${top + page}/${body.length}` : "";
        const title = `Usage · ${all ? "All" : "Current"}${position}${state.refreshing ? " · Refreshing…" : ""}`;
        const hints = [state.hasCurrent && `Tab ${all ? "Current" : "All"}`, "R Refresh", maxTop && "↑↓ Scroll", "Esc Close"]
          .filter(Boolean).join("   ");
        const shortcuts = `${state.hasCurrent ? "Tab  " : ""}R  ${maxTop ? "↑↓  " : ""}Esc`;
        const border = (text: string) => theme.fg("border", text);
        const row = (text: string) => border("│ ") + truncateToWidth(text, inner, "…", true) + border(" │");
        return [
          border(`╭${"─".repeat(width - 2)}╮`),
          row(theme.bold(title)),
          ...body.slice(top, top + page).map(row),
          row(theme.fg("muted", state.message ? "Esc Close" : hints.length <= inner ? hints : shortcuts)),
          border(`╰${"─".repeat(width - 2)}╯`),
        ];
      },
    };
  }, { overlay: true, overlayOptions: { width: 78, margin: 1 } });
}
